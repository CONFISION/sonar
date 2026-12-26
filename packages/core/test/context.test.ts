import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionRecord } from "@sonar/core";
import {
  COMPACTION_INSTRUCTION,
  COMPACTION_SECTIONS,
  DEFAULT_KEEP_RECENT_TOKENS,
  DEFAULT_OUTPUT_RESERVE_TOKENS,
  DEFAULT_SUMMARY_RESERVE_TOKENS,
  TOKEN_ESTIMATE_RULES,
  buildCompactionRequest,
  estimateChatMessages,
  estimateContextBreakdown,
  estimateRecordTokens,
  estimateTextTokens,
  formatTokenCount,
  formatTranscriptForCompaction,
  isCompactionRecord,
  normalizeKeepRecentTokens,
  normalizeReserveTokens,
  planContextRetention,
  resolveContextStatus,
  resolveEffectiveContext,
  resolveKeepBudget,
  sessionFilePath,
  summarizeUsage,
} from "@sonar/core";
import { SessionStore } from "@sonar/core";

let tempRoot: string;
let projectDir: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-context-test-"));
  projectDir = join(tempRoot, "project");
  mkdirSync(projectDir, { recursive: true });
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function makeSession(sessionId = "s-context"): SessionStore {
  let counter = 0;
  return new SessionStore({
    dataDir: join(tempRoot, "data"),
    cwd: projectDir,
    sessionId,
    now: () => new Date("2026-12-25T10:00:00.000Z"),
    generateId: () => `node_${(counter += 1)}`,
  });
}

function record(partial: Partial<SessionRecord> & Pick<SessionRecord, "id" | "role" | "content">): SessionRecord {
  return {
    type: "message",
    parentId: null,
    timestamp: "2026-12-25T10:00:00.000Z",
    ...partial,
  };
}

describe("token 估算函数（CJK 感知、可解释、无新依赖）", () => {
  test("ASCII：4 字符约有 1 token；CJK：1 字符 1 token；空串 0", () => {
    expect(estimateTextTokens("")).toBe(0);
    expect(estimateTextTokens("abcd")).toBe(1);
    expect(estimateTextTokens("abcde")).toBe(2);
    expect(estimateTextTokens("hello world")).toBe(3); // 11 ASCII → ceil(11/4)=3
    expect(estimateTextTokens("你好世界")).toBe(4);
    expect(estimateTextTokens("hi你好")).toBe(3); // ceil(2/4)=1 + 2
    expect(estimateTextTokens("abcdefg你好")).toBe(4); // ceil(7/4)=2 + 2
    expect(estimateTextTokens("🙂")).toBe(1);
    expect(TOKEN_ESTIMATE_RULES.asciiCharsPerToken).toBe(4);
    expect(TOKEN_ESTIMATE_RULES.nonAsciiCharsPerToken).toBe(1);
  });

  test("记录估算：每条消息固定开销、assistant 的 toolCalls、tool 结果的开销都可解释", () => {
    expect(
      estimateRecordTokens(record({ id: "u", role: "user", content: "abcd" })),
    ).toBe(TOKEN_ESTIMATE_RULES.messageOverheadTokens + 1);
    expect(
      estimateRecordTokens(record({ id: "i", role: "injected", content: "你好" })),
    ).toBe(TOKEN_ESTIMATE_RULES.messageOverheadTokens + 2);
    // assistant 文本 + 一个工具调用：4 + 0 + 8 + "read"(1) + '{"path":"a"}'（12 ASCII→3）
    const call = { id: "call_1", name: "read", arguments: '{"path":"a"}' };
    expect(
      estimateRecordTokens(
        record({ id: "a", role: "assistant", content: "", toolCalls: [call] }),
      ),
    ).toBe(
      TOKEN_ESTIMATE_RULES.messageOverheadTokens +
        TOKEN_ESTIMATE_RULES.toolCallOverheadTokens +
        estimateTextTokens("read") +
        estimateTextTokens(call.arguments),
    );
    // tool 消息：4 + 4 + name(1) + toolCallId(2) + content(1)
    expect(
      estimateRecordTokens(
        record({ id: "t", role: "tool", content: "x", toolCallId: "call_1", name: "read" }),
      ),
    ).toBe(4 + 4 + 1 + 2 + 1);
    expect(estimateRecordTokens(record({ id: "e", role: "user", content: "" }))).toBe(4);
  });

  test("分段估算：system / injected / user / assistant / tool 各自独立，total = 求和，空输入全 0", () => {
    const empty = estimateContextBreakdown({ records: [] });
    expect(empty).toEqual({ system: 0, injected: 0, user: 0, assistant: 0, tool: 0, total: 0 });

    const records: SessionRecord[] = [
      record({ id: "i", role: "injected", kind: "agents", label: "AGENTS", content: "约定" }),
      record({ id: "u", role: "user", content: "问题" }),
      record({
        id: "a",
        role: "assistant",
        content: "回答",
        toolCalls: [{ id: "call_1", name: "read", arguments: "{}" }],
      }),
      record({ id: "t", role: "tool", content: "结果", name: "read", toolCallId: "call_1" }),
    ];
    const breakdown = estimateContextBreakdown({ system: "SYSTEM", records });
    // system: 4 + ceil(6/4)=2 → 6
    expect(breakdown.system).toBe(6);
    expect(breakdown.injected).toBe(4 + 2);
    expect(breakdown.user).toBe(4 + 2);
    expect(breakdown.assistant).toBe(
      4 + 2 + 8 + estimateTextTokens("read") + estimateTextTokens("{}"),
    );
    expect(breakdown.tool).toBe(4 + 4 + 1 + 2 + 2);
    expect(breakdown.total).toBe(
      breakdown.system + breakdown.injected + breakdown.user + breakdown.assistant + breakdown.tool,
    );
    // 空 system 原文不计 token（不造假占用）
    expect(estimateContextBreakdown({ system: "", records: [] }).system).toBe(0);
  });

  test("内存 ChatMessage 估算：system / user / assistant(toolCalls) / tool", () => {
    const breakdown = estimateChatMessages([
      { role: "system", content: "abcd" },
      { role: "user", content: "你好" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read", arguments: "{}" }] },
      { role: "tool", toolCallId: "c1", name: "read", content: "结果" },
    ]);
    expect(breakdown.system).toBe(4 + 1);
    expect(breakdown.user).toBe(4 + 2);
    expect(breakdown.assistant).toBe(4 + 8 + 1 + 1);
    expect(breakdown.tool).toBe(4 + 4 + 1 + 1 + 2);
    expect(breakdown.total).toBe(
      breakdown.system + breakdown.user + breakdown.assistant + breakdown.tool,
    );
  });

  test("formatTokenCount：紧凑显示，不溢出（12.3k / 128k / 999）", () => {
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(999)).toBe("999");
    expect(formatTokenCount(1000)).toBe("1k");
    expect(formatTokenCount(12300)).toBe("12.3k");
    expect(formatTokenCount(128000)).toBe("128k");
    expect(formatTokenCount(123904)).toBe("124k");
    expect(formatTokenCount(1234567)).toBe("1235k");
    expect(formatTokenCount(Number.NaN)).toBe("0");
  });
});

describe("有效上下文与压缩边界（append-only 树上的摘要记录）", () => {
  test("无压缩：原样返回当前分支记录，compacted=false，无摘要记录", () => {
    const branch = [
      record({ id: "u1", role: "user", content: "你好" }),
      record({ id: "a1", role: "assistant", content: "答复" }),
    ];
    const effective = resolveEffectiveContext(branch);
    expect(effective.compacted).toBe(false);
    expect(effective.summaryRecord).toBeUndefined();
    expect(effective.records).toEqual(branch);
  });

  test("压缩后：摘要置顶 + keepFrom 到摘要点之间的保留记录 + 摘要点之后的新记录；旧史不进请求但在树里", () => {
    const branch = [
      record({ id: "u1", role: "user", content: "旧问题" }),
      record({ id: "a1", role: "assistant", content: "旧答案" }),
      record({ id: "u2", role: "user", content: "保留问题" }),
      record({
        id: "c1",
        role: "injected",
        kind: "compaction",
        label: "压缩摘要",
        content: "## 目标\n摘要一",
        keepFrom: "u2",
      }),
      record({ id: "u3", role: "user", content: "压缩后新问题" }),
    ];
    const effective = resolveEffectiveContext(branch);
    expect(effective.compacted).toBe(true);
    expect(effective.summaryRecord?.id).toBe("c1");
    expect(effective.records.map((item) => item.id)).toEqual(["c1", "u2", "u3"]);
    // 被摘要掉的旧记录仍在会话树（branch）里，只是不进请求。
    expect(branch.map((item) => item.id)).toContain("u1");
    expect(branch.map((item) => item.id)).toContain("a1");
  });

  test("多次压缩：只取最后一条摘要；旧摘要记录被新摘要覆盖，保留段里的旧摘要记录自动跳过", () => {
    const branch = [
      record({ id: "u1", role: "user", content: "最早问题" }),
      record({ id: "a1", role: "assistant", content: "最早回答" }),
      record({ id: "u2", role: "user", content: "第二轮问题" }),
      record({
        id: "c1",
        role: "injected",
        kind: "compaction",
        label: "压缩摘要",
        content: "## 目标\n摘要一",
        keepFrom: "u2",
      }),
      record({ id: "a2", role: "assistant", content: "第二轮回答" }),
      record({
        id: "c2",
        role: "injected",
        kind: "compaction",
        label: "压缩摘要",
        content: "## 目标\n摘要二",
        keepFrom: "u2",
      }),
      record({ id: "u3", role: "user", content: "第三轮问题" }),
    ];
    const effective = resolveEffectiveContext(branch);
    // 新摘要置顶；保留段 u2..c2 之间跳过旧摘要 c1 → u2、a2；再加摘要点后的 u3。
    expect(effective.records.map((item) => item.id)).toEqual(["c2", "u2", "a2", "u3"]);
    expect(effective.summaryRecord?.id).toBe("c2");
  });

  test("keepFrom 指向不存在的节点：中文明文报错（不静默丢历史）", () => {
    const branch = [
      record({
        id: "c1",
        role: "injected",
        kind: "compaction",
        label: "压缩摘要",
        content: "摘要",
        keepFrom: "missing",
      }),
    ];
    expect(() => resolveEffectiveContext(branch)).toThrow(/保留边界不存在/);
  });

  test("isCompactionRecord 只认 injected + kind=compaction（普通注入块/用户消息不算）", () => {
    expect(isCompactionRecord(record({ id: "c", role: "injected", kind: "compaction", content: "x" }))).toBe(true);
    expect(isCompactionRecord(record({ id: "i", role: "injected", kind: "agents", content: "x" }))).toBe(false);
    expect(isCompactionRecord(record({ id: "u", role: "user", content: "x" }))).toBe(false);
  });
});

describe("planContextRetention：保留最近约 20k、整批不切工具调用", () => {
  const msg = (id: string, content = "测".repeat(10)): SessionRecord =>
    record({ id, role: id.startsWith("u") ? "user" : "assistant", content });

  test("按预算从最新向前累加；预算内先到为准（历史用尽就全留）", () => {
    const records = [msg("u1"), msg("a1"), msg("u2"), msg("a2"), msg("u3")];
    const per = estimateRecordTokens(records[0]!); // 4 + 10 = 14
    expect(per).toBe(14);
    const partial = planContextRetention(records, 30);
    // 最新 u3(14) + a2(14)=28 ≤30；再加 u2=42 超预算 → 停。
    expect(partial.kept.map((item) => item.id)).toEqual(["a2", "u3"]);
    expect(partial.keepFrom).toBe("a2");
    expect(partial.dropped.map((item) => item.id)).toEqual(["u1", "a1", "u2"]);
    expect(partial.keptTokens).toBe(28);

    const all = planContextRetention(records, DEFAULT_KEEP_RECENT_TOKENS);
    expect(all.kept.map((item) => item.id)).toEqual(["u1", "a1", "u2", "a2", "u3"]);
    expect(all.keepFrom).toBe("u1");
    expect(all.dropped).toEqual([]);
  });

  test("默认保留预算就是 20k token：超预算时只保留最近约 20k 的整批，normalize 默认值可解释", () => {
    expect(DEFAULT_KEEP_RECENT_TOKENS).toBe(20_000);
    expect(normalizeKeepRecentTokens(undefined)).toBe(20_000);
    expect(normalizeKeepRecentTokens(-1)).toBe(20_000);
    expect(normalizeReserveTokens(undefined)).toBe(4096);
    expect(DEFAULT_OUTPUT_RESERVE_TOKENS).toBe(4096);
    const big = (id: string): SessionRecord =>
      record({ id, role: id.startsWith("u") ? "user" : "assistant", content: "测".repeat(15_000) });
    const first = big("u1"); // 4 + 15000 = 15004 token
    const second = big("a1"); // 另外 15004 token
    expect(estimateRecordTokens(first)).toBe(15_004);
    const plan = planContextRetention([first, second], DEFAULT_KEEP_RECENT_TOKENS);
    // 最后一条 15004 必留；再加前一条 30008 > 20000 → 只留最近一条（默认约 20k 口径）。
    expect(plan.kept.map((item) => item.id)).toEqual(["a1"]);
    expect(plan.keepFrom).toBe("a1");
    expect(plan.dropped.map((item) => item.id)).toEqual(["u1"]);
  });

  test("tool_call → tool_result 批次不可切：最后一批即使超预算也整批保留", () => {
    const call = record({
      id: "a_call",
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call_1", name: "read", arguments: '{"path":"x"}' }],
    });
    const result = record({
      id: "t_result",
      role: "tool",
      content: "工具结果",
      name: "read",
      toolCallId: "call_1",
      ok: true,
    });
    const records = [record({ id: "u1", role: "user", content: "旧问题" }), call, result];
    const batchTokens = estimateRecordTokens(call) + estimateRecordTokens(result);
    const kept = planContextRetention(records, 1); // 预算极小，最后一批仍必留
    expect(kept.kept.map((item) => item.id)).toEqual(["a_call", "t_result"]);
    expect(kept.keepFrom).toBe("a_call");
    expect(kept.keptTokens).toBe(batchTokens);
    expect(kept.dropped.map((item) => item.id)).toEqual(["u1"]);
  });

  test("预算只够保留后续消息时，工具批次整批一起被摘要掉（不留孤儿 tool 结果）", () => {
    const call = record({
      id: "a_call",
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call_1", name: "read", arguments: "{}" }],
    });
    const result = record({ id: "t_result", role: "tool", content: "结果", name: "read", toolCallId: "call_1" });
    const final = record({ id: "a_final", role: "assistant", content: "最终答复" });
    const records = [record({ id: "u1", role: "user", content: "问" }), call, result, final];
    const finalTokens = estimateRecordTokens(final);
    const plan = planContextRetention(records, finalTokens + 2);
    expect(plan.kept.map((item) => item.id)).toEqual(["a_final"]);
    expect(plan.dropped.map((item) => item.id)).toEqual(["u1", "a_call", "t_result"]);
  });

  test("没有记录时返回空保留段（不崩）", () => {
    const plan = planContextRetention([], 100);
    expect(plan.kept).toEqual([]);
    expect(plan.dropped).toEqual([]);
    expect(plan.keepFrom).toBeUndefined();
    expect(plan.keptTokens).toBe(0);
  });
});

describe("resolveContextStatus：真实 usage 优先、估算兜底、阈值 = 窗口 − 预留", () => {
  test("无 usage：估算兜底；未配置窗口时不显示假总数/阈值/百分比", () => {
    const branch = [
      record({ id: "u1", role: "user", content: "abcd" }),
      record({ id: "a1", role: "assistant", content: "abcd" }),
    ];
    const status = resolveContextStatus({ branch, system: "abcd" });
    expect(status.estimatedTokens).toBe(5 + 5 + 5);
    expect(status.usedTokens).toBe(15);
    expect(status.source).toBe("estimate");
    expect(status.reportedTokens).toBeUndefined();
    expect(status.contextWindow).toBeUndefined();
    expect(status.thresholdTokens).toBeUndefined();
    expect(status.percent).toBeUndefined();
    expect(status.compacted).toBe(false);
    expect(status.reserveTokens).toBe(DEFAULT_OUTPUT_RESERVE_TOKENS);
  });

  test("有 usage：优先用真实 usage（input+output），并补上其后新追加消息的估算", () => {
    const branch = [
      record({ id: "u1", role: "user", content: "abcd" }),
      record({
        id: "a1",
        role: "assistant",
        content: "abcd",
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      }),
    ];
    const status = resolveContextStatus({
      branch,
      system: "abcd",
      contextWindow: 1000,
      reserveTokens: 100,
    });
    expect(status.reportedTokens).toBe(120);
    expect(status.usedTokens).toBe(120);
    expect(status.source).toBe("usage");
    expect(status.contextWindow).toBe(1000);
    expect(status.reserveTokens).toBe(100);
    expect(status.thresholdTokens).toBe(900);
    expect(status.percent).toBe(12);

    // 追加一条用户消息（尚未请求）：在真实 usage 上加上它的估算。
    const withTrailing = [...branch, record({ id: "u2", role: "user", content: "abcd" })];
    const next = resolveContextStatus({ branch: withTrailing, system: "abcd" });
    expect(next.reportedTokens).toBe(125);
    expect(next.usedTokens).toBe(125);
    expect(next.source).toBe("usage");
  });

  test("默认输出预留 4096：只给窗口不给 reserveTokens 时阈值 = 窗口 − 4096", () => {
    const branch = [record({ id: "u1", role: "user", content: "abcd" })];
    const status = resolveContextStatus({ branch, contextWindow: 128_000 });
    expect(status.reserveTokens).toBe(4096);
    expect(status.thresholdTokens).toBe(123_904);
    expect(status.percent).toBe(0);
  });

  test("小窗口保留预算 resolveKeepBudget：受窗口/阈值约束（窗口 <=24k 不再保留 20k），手动/自动同口径", () => {
    expect(DEFAULT_SUMMARY_RESERVE_TOKENS).toBe(2048);
    // 窗口 8192 / 预留 4096 → 阈值 4096；target=3072，摘要头寸 2048 → 保留预算 1024。
    expect(resolveKeepBudget({ contextWindow: 8192, reserveTokens: 4096 })).toBe(1024);
    // 窗口 16384 / 预留 4096 → 阈值 12288；target=9216，摘要头寸 2048 → 保留预算 7168。
    expect(resolveKeepBudget({ contextWindow: 16384, reserveTokens: 4096 })).toBe(7168);
    // 大窗口（128k）仍按默认 20k 保留；显式更小的 keepRecentTokens 取更小值。
    expect(resolveKeepBudget({ contextWindow: 128000, reserveTokens: 4096 })).toBe(20_000);
    expect(resolveKeepBudget({ contextWindow: 128000, keepRecentTokens: 5000 })).toBe(5000);
    expect(resolveKeepBudget({ contextWindow: 8192, keepRecentTokens: 30 })).toBe(30);
    // system 提示词占用先从预算里扣掉。
    expect(resolveKeepBudget({ contextWindow: 8192, reserveTokens: 4096, systemTokens: 100 })).toBe(924);
    // 未配置窗口 / 窗口不大于预留：只按 keepRecentTokens（不与窗口挂钩）。
    expect(resolveKeepBudget({})).toBe(20_000);
    expect(resolveKeepBudget({ keepRecentTokens: 1234 })).toBe(1234);
    expect(resolveKeepBudget({ contextWindow: 3000, reserveTokens: 4096, keepRecentTokens: 777 })).toBe(777);
    // 阈值极小/被 system 吃满：保留预算钳到 0（最后一批仍由 planContextRetention 强制保留）。
    expect(resolveKeepBudget({ contextWindow: 4100, reserveTokens: 4096, systemTokens: 5 })).toBe(0);
  });

  test("压缩后：压缩摘要之前的旧 usage 失效（不冒充当前占用），用估算；压缩后的新 usage 再生效", () => {
    const branch = [
      record({ id: "u1", role: "user", content: "旧问题" }),
      record({
        id: "a1",
        role: "assistant",
        content: "旧回答",
        usage: { inputTokens: 5000, outputTokens: 1000, totalTokens: 6000 },
      }),
      record({ id: "u2", role: "user", content: "保留问题" }),
      record({
        id: "c1",
        role: "injected",
        kind: "compaction",
        label: "压缩摘要",
        content: "## 目标\n摘要",
        keepFrom: "u2",
      }),
    ];
    const afterCompaction = resolveContextStatus({ branch, system: "abcd" });
    expect(afterCompaction.compacted).toBe(true);
    expect(afterCompaction.summaryRecordId).toBe("c1");
    expect(afterCompaction.source).toBe("estimate");
    expect(afterCompaction.reportedTokens).toBeUndefined();
    // 估算只含摘要 + 保留问题 + system（不含旧历史）
    expect(afterCompaction.estimatedTokens).toBe(
      estimateContextBreakdown({
        system: "abcd",
        records: resolveEffectiveContext(branch).records,
      }).total,
    );
    expect(afterCompaction.usedTokens).toBe(afterCompaction.estimatedTokens);

    const postBranch = [
      ...branch,
      record({
        id: "a2",
        role: "assistant",
        content: "压缩后回答",
        usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      }),
    ];
    const post = resolveContextStatus({ branch: postBranch, system: "abcd" });
    expect(post.source).toBe("usage");
    expect(post.reportedTokens).toBe(100);
    expect(post.usedTokens).toBe(100);
  });

  test("窗口不大于预留输出：不启用自动压缩（thresholdTokens 为 undefined），但窗口/百分比仍可显示", () => {
    const branch = [record({ id: "u1", role: "user", content: "abcd" })];
    const status = resolveContextStatus({ branch, contextWindow: 3000, reserveTokens: 4096 });
    expect(status.contextWindow).toBe(3000);
    expect(status.reserveTokens).toBe(4096);
    expect(status.thresholdTokens).toBeUndefined();
    expect(status.percent).toBe(0);
  });

  test("非法/缺省 contextWindow 归一：不造总数；非法 reserve/窗口回退默认值", () => {
    const branch = [record({ id: "u1", role: "user", content: "abcd" })];
    expect(resolveContextStatus({ branch, contextWindow: 0 }).contextWindow).toBeUndefined();
    expect(resolveContextStatus({ branch, contextWindow: -5 }).contextWindow).toBeUndefined();
    expect(resolveContextStatus({ branch, contextWindow: Number.NaN }).contextWindow).toBeUndefined();
    expect(resolveContextStatus({ branch, reserveTokens: -1 }).reserveTokens).toBe(DEFAULT_OUTPUT_RESERVE_TOKENS);
    expect(DEFAULT_KEEP_RECENT_TOKENS).toBe(20_000);
  });
});

describe("summarizeUsage：会话累计用量（真实 usage + 上次估算）", () => {
  test("累计 input/output/total，计入压缩摘要请求；lastEstimate 为当前有效上下文估算", () => {
    const branch: SessionRecord[] = [
      record({ id: "u1", role: "user", content: "abcd" }),
      record({
        id: "a1",
        role: "assistant",
        content: "abcd",
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      }),
      record({ id: "u2", role: "user", content: "abcd" }),
      record({
        id: "c1",
        role: "injected",
        kind: "compaction",
        label: "压缩摘要",
        content: "摘要",
        keepFrom: "u2",
        usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
      }),
    ];
    const summary = summarizeUsage({ branch, system: "abcd" });
    expect(summary.total).toEqual({ inputTokens: 150, outputTokens: 30, totalTokens: 180 });
    expect(summary.reportedRequests).toBe(2);
    expect(summary.compactionRequests).toBe(1);
    expect(summary.lastEstimateTokens).toBe(
      estimateContextBreakdown({ system: "abcd", records: resolveEffectiveContext(branch).records }).total,
    );
  });

  test("空会话 / 无 usage：全 0，lastEstimate 只算 system", () => {
    const empty = summarizeUsage({ branch: [] });
    expect(empty.total).toEqual({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });
    expect(empty.reportedRequests).toBe(0);
    expect(empty.compactionRequests).toBe(0);
    expect(empty.lastEstimateTokens).toBe(0);
    const withSystem = summarizeUsage({ branch: [], system: "abcd" });
    expect(withSystem.lastEstimateTokens).toBe(5);
  });
});

describe("压缩请求构造：user-role、透明、五节结构、无隐藏 system", () => {
  test("buildCompactionRequest 返回单一 user 消息，包含五节标题与指令；有/无补充指令都不带 system", () => {
    const request = buildCompactionRequest("### 用户\n问题", "只保留代码改动");
    expect(request.role).toBe("user");
    if (request.role !== "user") throw new Error("unreachable");
    expect(request.content).toContain(COMPACTION_INSTRUCTION);
    for (const section of COMPACTION_SECTIONS) {
      expect(request.content).toContain(`## ${section}`);
    }
    expect(COMPACTION_SECTIONS).toEqual(["目标", "进展", "决定", "下一步", "改动文件"]);
    expect(request.content).toContain("补充要求（来自用户）：只保留代码改动");
    expect(request.content).toContain("### 用户\n问题");

    const plain = buildCompactionRequest("### 用户\n问题");
    if (plain.role !== "user") throw new Error("unreachable");
    expect(plain.content).not.toContain("补充要求（来自用户）");
  });

  test("formatTranscriptForCompaction：可读序列化各类记录（不含任何隐藏 system 指令）", () => {
    const transcript = formatTranscriptForCompaction([
      record({ id: "i", role: "injected", kind: "agents", label: "AGENTS.md（工作区）", content: "约定" }),
      record({ id: "u", role: "user", content: "问题" }),
      record({
        id: "a",
        role: "assistant",
        content: "调用工具",
        toolCalls: [{ id: "call_1", name: "read", arguments: '{"path":"x"}' }],
      }),
      record({ id: "t", role: "tool", content: "内容", name: "read", toolCallId: "call_1", ok: false }),
      record({ id: "c", role: "injected", kind: "compaction", label: "压缩摘要", content: "旧摘要" }),
    ]);
    expect(transcript).toContain("### 注入块（AGENTS.md（工作区））\n约定");
    expect(transcript).toContain("### 用户\n问题");
    expect(transcript).toContain("- 工具调用：read({\"path\":\"x\"})");
    expect(transcript).toContain("### 工具（read，失败）\n内容");
    expect(transcript).toContain("### 注入块（压缩摘要）\n旧摘要");
  });
});

describe("压缩摘要记录的会话校验（append-only、keepFrom 边界）", () => {
  test("kind=compaction + keepFrom 可写入回读；keepFrom 必须指向已存在节点", () => {
    const session = makeSession("s-compaction-record");
    const u1 = session.append({ role: "user", content: "问题" });
    expect(() =>
      session.append({ role: "injected", kind: "compaction", label: "压缩摘要", content: "摘要", keepFrom: "missing" }),
    ).toThrow(/keepFrom 指向不存在的节点/);
    const c = session.append({
      role: "injected",
      kind: "compaction",
      label: "压缩摘要",
      content: "## 目标\n摘要",
      keepFrom: u1.id,
    });
    expect(c).toMatchObject({
      role: "injected",
      kind: "compaction",
      label: "压缩摘要",
      keepFrom: u1.id,
      parentId: u1.id,
    });
    const reloaded = new SessionStore({
      dataDir: join(tempRoot, "data"),
      cwd: projectDir,
      sessionId: "s-compaction-record",
    });
    expect(reloaded.list().map((item) => item.id)).toEqual([u1.id, c.id]);
    expect(reloaded.list()[1]).toMatchObject({ kind: "compaction", keepFrom: u1.id });
  });

  test("读入损坏的 keepFrom（指向不存在节点）→ 中文 SessionError（不静默丢历史）", () => {
    const dataDir = join(tempRoot, "data");
    const cwd = projectDir;
    const file = sessionFilePath({ dataDir, cwd, sessionId: "s-bad-keepfrom" });
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(
      file,
      `${JSON.stringify({
        type: "message",
        id: "m1",
        parentId: null,
        role: "injected",
        kind: "compaction",
        label: "压缩摘要",
        content: "摘要",
        keepFrom: "ghost",
        timestamp: "2026-12-25T10:00:00.000Z",
      })}\n`,
      "utf8",
    );
    expect(() => new SessionStore({ dataDir, cwd, sessionId: "s-bad-keepfrom" })).toThrow(
      /无效的压缩保留边界/,
    );
  });
});
