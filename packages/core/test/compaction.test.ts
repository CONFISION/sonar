import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatProvider, ChatRequest, ProviderEvent, TokenUsage } from "@sonar/ai";
import { ProviderError } from "@sonar/ai";
import {
  COMPACTION_INSTRUCTION,
  COMPACTION_SECTIONS,
  CompactionError,
  compactSession,
  estimateContextBreakdown,
  resolveEffectiveContext,
  runTurn,
  SessionStore,
  type AgentEvent,
  type SessionRecord,
  type ToolDefinition,
} from "@sonar/core";

let tempRoot: string;
let projectDir: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-compaction-test-"));
  projectDir = join(tempRoot, "project");
  mkdirSync(projectDir, { recursive: true });
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

type ScriptStep = readonly ProviderEvent[] | Error;

/** 脚本化假 provider：记录每次请求，按脚本消费（含压缩摘要请求与正常请求）。 */
class ScriptedProvider implements ChatProvider {
  readonly model = "scripted-model";
  readonly requests: ChatRequest[] = [];
  private cursor = 0;

  constructor(private readonly script: readonly ScriptStep[]) {}

  async *streamChat(request: ChatRequest): AsyncGenerator<ProviderEvent, void, void> {
    this.requests.push({
      messages: [...request.messages],
      ...(request.tools !== undefined ? { tools: [...request.tools] } : {}),
    });
    const step = this.script[this.cursor];
    this.cursor += 1;
    if (step === undefined) throw new Error("脚本已用尽：模型被请求了多余的一步");
    if (step instanceof Error) throw step;
    for (const event of step) yield event;
  }
}

function text(delta: string): ProviderEvent {
  return { type: "text_delta", delta };
}
function usage(inputTokens: number, outputTokens: number): ProviderEvent {
  return {
    type: "usage",
    usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
  };
}
function finish(reason: string | null): ProviderEvent {
  return { type: "finish", reason };
}
function toolCallEvents(index: number, id: string, name: string, argumentFragments: string[]): ProviderEvent[] {
  const events: ProviderEvent[] = [{ type: "tool_call_delta", index, id, name }];
  for (const fragment of argumentFragments) {
    events.push({ type: "tool_call_delta", index, argumentsDelta: fragment });
  }
  return events;
}

async function collect(stream: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

const SUMMARY = [
  "## 目标",
  "完成上下文压缩并继续实现",
  "## 进展",
  "已完成前置消息收集",
  "## 决定",
  "保留最近消息并写回摘要",
  "## 下一步",
  "继续回答用户当前问题",
  "## 改动文件",
  "- packages/core/src/context.ts",
].join("\n");

function summaryStep(usageInput = 60, usageOutput = 20): ScriptStep {
  return [text(SUMMARY), usage(usageInput, usageOutput), finish("stop")];
}

function makeSession(sessionId: string, now?: () => Date): SessionStore {
  let counter = 0;
  return new SessionStore({
    dataDir: join(tempRoot, "data"),
    cwd: projectDir,
    sessionId,
    ...(now !== undefined ? { now } : {}),
    generateId: () => `m-${(counter += 1)}`,
  });
}

function readRecords(file: string): SessionRecord[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as SessionRecord);
}

/** 每条固定 17 token（4 开销 + 2 汉字 + 2 位数字 + 10 个「测」）。 */
function bulkyContent(index: number): string {
  return `消息${String(index).padStart(2, "0")}${"测".repeat(10)}`;
}

function preloadBulkySession(session: SessionStore): void {
  for (let index = 0; index < 12; index += 1) {
    session.append({
      role: index % 2 === 0 ? "user" : "assistant",
      content: bulkyContent(index),
    });
  }
}

function echoTool(): ToolDefinition {
  return {
    name: "echo",
    description: "回显 text 参数",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    execute: (args) => ({ ok: true, content: `echo:${String(args["text"] ?? "")}` }),
  };
}

function requestJson(request: ChatRequest): string {
  return JSON.stringify(request.messages);
}

describe("自动压缩：达到阈值在请求前触发，摘要落盘 append-only，后续请求只含摘要 + 最近保留", () => {
  test("阈值触发：压缩摘要请求走 user-role、无 system/tools；旧消息不再进入后续请求；旧历史仍在树里", async () => {
    const session = makeSession("s-auto");
    preloadBulkySession(session);
    const beforeFile = readFileSync(session.file, "utf8");
    const provider = new ScriptedProvider([
      summaryStep(),
      [text("压缩后回答"), usage(30, 10), finish("stop")],
    ]);
    const events = await collect(
      runTurn(
        {
          provider,
          cwd: projectDir,
          session,
          contextWindow: 200,
          reserveTokens: 20,
          keepRecentTokens: 30,
        },
        "当前问题",
      ),
    );
    const branchAfter = session.currentBranch();

    // 事件序列：压缩只在真的发生时出现 compacted + context；不改变普通回合的文本/usage/done 序列。
    expect(events.map((event) => event.type)).toEqual(["compacted", "context", "text", "usage", "done"]);
    const compacted = events[0] as Extract<AgentEvent, { type: "compacted" }>;
    expect(compacted).toMatchObject({
      type: "compacted",
      step: 1,
      trigger: "auto",
      summary: SUMMARY,
      keptMessages: 2,
      keepFrom: "m-12",
      usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
    });
    expect(typeof compacted.id).toBe("string");
    expect(compacted.beforeTokens).toBe(212);
    expect(compacted.afterTokens).toBe(
      estimateContextBreakdown({
        records: [branchAfter[13]!, branchAfter[11]!, branchAfter[12]!],
      }).total,
    );
    const contextEvent = events[1] as Extract<AgentEvent, { type: "context" }>;
    expect(contextEvent).toMatchObject({
      type: "context",
      step: 1,
      contextWindow: 200,
      reserveTokens: 20,
      thresholdTokens: 180,
      compacted: true,
    });
    expect(contextEvent.usedTokens).toBe(compacted.afterTokens);

    // done.usage 计入压缩摘要请求的真实用量 + 正常回答用量。
    const done = events.at(-1) as Extract<AgentEvent, { type: "done" }>;
    expect(done.usage).toEqual({ inputTokens: 90, outputTokens: 30, totalTokens: 120 });

    // 请求 0 是压缩摘要请求：只有一条 user 消息，没有 system / tools。
    expect(provider.requests).toHaveLength(2);
    const summaryRequest = provider.requests[0] as ChatRequest;
    expect(summaryRequest.messages.map((message) => message.role)).toEqual(["user"]);
    expect(summaryRequest.tools).toBeUndefined();
    const summaryPrompt = summaryRequest.messages[0] as { role: "user"; content: string };
    expect(summaryPrompt.content).toContain(COMPACTION_INSTRUCTION);
    for (const section of COMPACTION_SECTIONS) expect(summaryPrompt.content).toContain(`## ${section}`);
    // 被摘要掉的是旧消息 00..10；保留的 m-12（消息 11）与新用户问题不在压缩输入里。
    expect(summaryPrompt.content).toContain("消息00");
    expect(summaryPrompt.content).toContain("消息10");
    expect(summaryPrompt.content).not.toContain("消息11");
    expect(summaryPrompt.content).not.toContain("当前问题");

    // 请求 1 是正常请求：摘要置顶 + 保留的最近消息 + 当前用户问题；旧消息真的不在请求里。
    const normalRequest = provider.requests[1] as ChatRequest;
    expect(normalRequest.messages).toEqual([
      { role: "user", content: SUMMARY },
      { role: "assistant", content: bulkyContent(11) },
      { role: "user", content: "当前问题" },
    ]);
    expect(normalRequest.messages.some((message) => message.role === "system")).toBe(false);
    const normalJson = requestJson(normalRequest);
    expect(normalJson).not.toContain("消息00");
    expect(normalJson).not.toContain("消息01");
    expect(normalJson).not.toContain("消息10");
    // 压缩指令绝不混入正常请求（更不会变成隐藏 system prompt）。
    expect(normalJson).not.toContain("结构化摘要");
    expect(normalJson).not.toContain("不要调用工具");
    expect(normalJson).not.toContain("补充要求");

    // 会话 append-only：旧行逐字节不变；新写入摘要记录 + 回答；旧历史仍在树里可回看。
    const afterFile = readFileSync(session.file, "utf8");
    expect(afterFile.startsWith(beforeFile)).toBe(true);
    const records = readRecords(session.file);
    expect(records).toHaveLength(15);
    expect(records.slice(0, 12).map((record) => record.id)).toEqual(
      Array.from({ length: 12 }, (_, index) => `m-${index + 1}`),
    );
    expect(records[12]).toMatchObject({ id: "m-13", role: "user", content: "当前问题" });
    expect(records[13]).toMatchObject({
      id: "m-14",
      parentId: "m-13",
      role: "injected",
      kind: "compaction",
      label: "压缩摘要",
      content: SUMMARY,
      keepFrom: "m-12",
      usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
    });
    expect(records[14]).toMatchObject({ id: "m-15", role: "assistant", content: "压缩后回答" });
    // 旧历史没有被删除：当前分支 root→叶子仍包含 m-1..m-11（可 /tree / 导出）。
    const branch = session.currentBranch();
    expect(branch.slice(0, 11).map((record) => record.id)).toEqual(
      Array.from({ length: 11 }, (_, index) => `m-${index + 1}`),
    );
    // 有效上下文（下一次请求）只含摘要 + 保留消息 + 回答。
    expect(resolveEffectiveContext(branch).records.map((record) => record.id)).toEqual([
      "m-14",
      "m-12",
      "m-13",
      "m-15",
    ]);
  });

  test("未达阈值不触发：不额外请求、不发 compacted/context 事件、事件序列原样", async () => {
    const session = makeSession("s-no-trigger");
    session.append({ role: "user", content: "早先问题" });
    session.append({ role: "assistant", content: "早先回答" });
    const provider = new ScriptedProvider([[text("普通回答"), usage(12, 3), finish("stop")]]);
    const events = await collect(
      runTurn(
        {
          provider,
          cwd: projectDir,
          session,
          contextWindow: 128_000,
          reserveTokens: 4096,
          keepRecentTokens: 20_000,
        },
        "普通问题",
      ),
    );
    expect(events.map((event) => event.type)).toEqual(["text", "usage", "done"]);
    expect(provider.requests).toHaveLength(1);
    expect(session.list().some((record) => record.kind === "compaction")).toBe(false);
  });

  test("未配置 contextWindow：不启用自动压缩（即使估算很大也不发压缩请求）", async () => {
    const session = makeSession("s-no-window");
    preloadBulkySession(session);
    const provider = new ScriptedProvider([[text("回答"), finish("stop")]]);
    const events = await collect(runTurn({ provider, cwd: projectDir, session }, "问题"));
    expect(provider.requests).toHaveLength(1);
    expect(events.some((event) => event.type === "compacted")).toBe(false);
  });

  test("阈值边界：usedTokens == contextWindow - reserveTokens 触发自动压缩；差 1 不触发", async () => {
    // 单条用户消息 "abcd" 估算 5 token（4 开销 + 1）；没有 system。
    // 窗口 25 / 预留 20 → 阈值 5：恰好等于阈值 → 触发。
    const triggerSession = makeSession("s-threshold-eq");
    const triggerProvider = new ScriptedProvider([[text(SUMMARY), finish("stop")], [text("回答"), finish("stop")]]);
    const triggerEvents = await collect(
      runTurn(
        {
          provider: triggerProvider,
          cwd: projectDir,
          session: triggerSession,
          contextWindow: 25,
          reserveTokens: 20,
          keepRecentTokens: 5,
        },
        "abcd",
      ),
    );
    expect(triggerEvents.some((event) => event.type === "compacted")).toBe(true);
    expect(triggerProvider.requests).toHaveLength(2);

    // 窗口 26 / 预留 20 → 阈值 6：占用 5 < 6 → 不触发。
    const belowSession = makeSession("s-threshold-below");
    const belowProvider = new ScriptedProvider([[text("回答"), finish("stop")]]);
    const belowEvents = await collect(
      runTurn(
        {
          provider: belowProvider,
          cwd: projectDir,
          session: belowSession,
          contextWindow: 26,
          reserveTokens: 20,
          keepRecentTokens: 5,
        },
        "abcd",
      ),
    );
    expect(belowEvents.some((event) => event.type === "compacted")).toBe(false);
    expect(belowProvider.requests).toHaveLength(1);
  });

  test("小窗口 8192 + 长历史（~30k，旧 keep 20k 会超窗）+ 多步 tool 循环：只压缩 1 次，压缩后请求 < 阈值且 < 窗口", async () => {
    const session = makeSession("s-small-window-long");
    const oldContent = (index: number): string =>
      `旧消息${String(index).padStart(2, "0")}${"测".repeat(1000)}`;
    for (let index = 0; index < 30; index += 1) {
      session.append({ role: index % 2 === 0 ? "user" : "assistant", content: oldContent(index) });
    }
    const provider = new ScriptedProvider([
      summaryStep(50, 10),
      [
        ...toolCallEvents(0, "call_1", "echo", ['{"text":"hello"}']),
        finish("tool_calls"),
      ],
      [text("最终答复"), finish("stop")],
    ]);
    const events = await collect(
      runTurn(
        {
          provider,
          cwd: projectDir,
          session,
          tools: [echoTool()],
          // 阈值 = 8192 - 4096 = 4096；默认保留预算按小窗口口径收缩（不再是 20k）。
          contextWindow: 8192,
          reserveTokens: 4096,
        },
        "当前问题",
      ),
    );
    // 只压缩 1 次：摘要请求 + step1 请求 + step2 请求 = 3 次 provider 调用。
    expect(events.filter((event) => event.type === "compacted")).toHaveLength(1);
    expect(provider.requests).toHaveLength(3);
    const compacted = events.find((event) => event.type === "compacted") as Extract<
      AgentEvent,
      { type: "compacted" }
    >;
    expect(compacted.step).toBe(1);
    // 压缩后估算明显低于阈值（4096）且低于窗口（8192）。
    expect(compacted.afterTokens).toBeLessThan(4096);
    expect(compacted.afterTokens).toBeLessThan(8192);
    expect(compacted.keptMessages).toBeLessThanOrEqual(2);
    const contextEvent = events.find((event) => event.type === "context") as Extract<
      AgentEvent,
      { type: "context" }
    >;
    expect(contextEvent.usedTokens).toBe(compacted.afterTokens);
    expect(contextEvent.usedTokens).toBeLessThan(4096);

    // 摘要请求覆盖被丢弃的旧消息；保留的最近记录不进摘要输入。
    const summaryPrompt = ((provider.requests[0] as ChatRequest).messages[0] as { role: "user"; content: string })
      .content;
    expect(summaryPrompt).toContain("旧消息00");
    expect(summaryPrompt).toContain("旧消息28");
    expect(summaryPrompt).not.toContain("旧消息29");
    // step1 请求：摘要置顶 + 保留最近记录（30 条里只有 29 + 当前问题）+ 旧消息确实不在请求里。
    const step1Request = provider.requests[1] as ChatRequest;
    expect(step1Request.messages[0]).toEqual({ role: "user", content: SUMMARY });
    expect(step1Request.messages[1]).toMatchObject({ role: "assistant", content: oldContent(29) });
    expect(step1Request.messages[2]).toEqual({ role: "user", content: "当前问题" });
    expect(requestJson(step1Request)).not.toContain("旧消息00");
    expect(requestJson(step1Request)).not.toContain("旧消息28");
    // step2 请求：没有第二次压缩；工具批次完整保留，旧消息仍不在请求里。
    const step2Request = provider.requests[2] as ChatRequest;
    expect(step2Request.messages[0]).toEqual({ role: "user", content: SUMMARY });
    expect(step2Request.messages.some((message) => message.role === "assistant" && message.toolCalls?.[0]?.id === "call_1")).toBe(true);
    expect(step2Request.messages.some((message) => message.role === "tool" && message.toolCallId === "call_1")).toBe(true);
    expect(requestJson(step2Request)).not.toContain("旧消息00");
    expect(requestJson(step2Request)).not.toContain("旧消息28");
    // 会话 append-only：旧历史 30 条都在树里，但摘要记录只 1 条。
    const branch = session.currentBranch();
    expect(branch.filter((record) => record.kind === "compaction")).toHaveLength(1);
    expect(branch.slice(0, 30).every((record, index) => record.content === oldContent(index))).toBe(true);
  });

  test("小窗口 8192 + 中等历史（~5k，旧 keep=20k 会全留导致多步重复压缩）：保留预算收缩，仍只压 1 次", async () => {
    const session = makeSession("s-small-window-mid");
    const oldContent = (index: number): string =>
      `中消息${String(index).padStart(2, "0")}${"测".repeat(1000)}`;
    for (let index = 0; index < 5; index += 1) {
      session.append({ role: index % 2 === 0 ? "user" : "assistant", content: oldContent(index) });
    }
    const provider = new ScriptedProvider([
      summaryStep(20, 5),
      [
        ...toolCallEvents(0, "call_1", "echo", ['{"text":"ok"}']),
        finish("tool_calls"),
      ],
      [text("完成"), finish("stop")],
    ]);
    const events = await collect(
      runTurn(
        {
          provider,
          cwd: projectDir,
          session,
          tools: [echoTool()],
          contextWindow: 8192,
          reserveTokens: 4096,
        },
        "继续问题",
      ),
    );
    expect(events.filter((event) => event.type === "compacted")).toHaveLength(1);
    expect(provider.requests).toHaveLength(3);
    const compacted = events.find((event) => event.type === "compacted") as Extract<
      AgentEvent,
      { type: "compacted" }
    >;
    expect(compacted.afterTokens).toBeLessThan(4096);
    expect(compacted.keptMessages).toBeLessThanOrEqual(2);
    // 旧历史 5 条都被摘要进摘要请求；保留的最近一条 + 当前问题不进摘要输入。
    const summaryPrompt = ((provider.requests[0] as ChatRequest).messages[0] as { role: "user"; content: string })
      .content;
    expect(summaryPrompt).toContain("中消息00");
    expect(summaryPrompt).toContain("中消息03");
    expect(summaryPrompt).not.toContain("中消息04");
    expect(session.currentBranch().filter((record) => record.kind === "compaction")).toHaveLength(1);
  });

  test("小窗口 16384（阈值 12288）+ 长历史 + 多步 tool 循环：保留预算 7168，压缩后请求 < 阈值且 < 窗口，只压 1 次", async () => {
    const session = makeSession("s-small-window-16k");
    const oldContent = (index: number): string =>
      `宽消息${String(index).padStart(2, "0")}${"测".repeat(1000)}`;
    for (let index = 0; index < 20; index += 1) {
      session.append({ role: index % 2 === 0 ? "user" : "assistant", content: oldContent(index) });
    }
    const provider = new ScriptedProvider([
      summaryStep(40, 8),
      [
        ...toolCallEvents(0, "call_1", "echo", ['{"text":"hello"}']),
        finish("tool_calls"),
      ],
      [text("16k 后答复"), finish("stop")],
    ]);
    const events = await collect(
      runTurn(
        {
          provider,
          cwd: projectDir,
          session,
          tools: [echoTool()],
          contextWindow: 16384,
          reserveTokens: 4096,
        },
        "当前问题",
      ),
    );
    expect(events.filter((event) => event.type === "compacted")).toHaveLength(1);
    expect(provider.requests).toHaveLength(3);
    const compacted = events.find((event) => event.type === "compacted") as Extract<
      AgentEvent,
      { type: "compacted" }
    >;
    // 阈值 12288；保留预算 7168 + 摘要（~90）→ 明显低于阈值且 < 16384。
    expect(compacted.afterTokens).toBeLessThan(12288);
    expect(compacted.afterTokens).toBeLessThan(16384);
    expect(compacted.keptMessages).toBeGreaterThanOrEqual(6);
    expect(compacted.keptMessages).toBeLessThanOrEqual(8);
    expect(compacted.afterTokens).toBeLessThan(8192);
    // 旧消息不进 step1/step2 请求；step2 tool 批次完整；会话只有 1 条摘要记录。
    const step2Request = provider.requests[2] as ChatRequest;
    expect(requestJson(step2Request)).not.toContain("宽消息00");
    expect(requestJson(step2Request)).not.toContain("宽消息11");
    expect(step2Request.messages.some((message) => message.role === "assistant" && message.toolCalls?.[0]?.id === "call_1")).toBe(true);
    expect(step2Request.messages.some((message) => message.role === "tool" && message.toolCallId === "call_1")).toBe(true);
    expect(session.currentBranch().filter((record) => record.kind === "compaction")).toHaveLength(1);
  });

  test("阈值极小的防抖动护栏：压缩后仍 >= 阈值时，同回合后续步骤不再每步重压（只压 1 次）", async () => {
    const session = makeSession("s-suppress");
    session.append({ role: "user", content: "测".repeat(1000) });
    session.append({ role: "assistant", content: "测".repeat(1000) });
    const provider = new ScriptedProvider([
      summaryStep(10, 5),
      [
        ...toolCallEvents(0, "call_1", "echo", ['{"text":"hello"}']),
        finish("tool_calls"),
      ],
      [text("护栏后答复"), finish("stop")],
    ]);
    const events = await collect(
      runTurn(
        {
          provider,
          cwd: projectDir,
          session,
          tools: [echoTool()],
          // 阈值 = 4100 - 4096 = 4：摘要 + 最后一批必留本身就 > 4，压缩后不可能低于阈值。
          contextWindow: 4100,
          reserveTokens: 4096,
        },
        "当前问题",
      ),
    );
    expect(events.filter((event) => event.type === "compacted")).toHaveLength(1);
    // 摘要请求 + step1（工具）请求 + step2（最终答复）请求 = 3 次；step2 前没有第二次摘要请求。
    expect(provider.requests).toHaveLength(3);
    expect(provider.requests.map((request) => request.tools !== undefined)).toEqual([false, true, true]);
    expect(session.currentBranch().filter((record) => record.kind === "compaction")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  test("无 session 内存回合同样受小窗口保留预算与防抖动护栏约束（tool 循环只压 1 次）", async () => {
    const provider = new ScriptedProvider([
      summaryStep(10, 5),
      [
        ...toolCallEvents(0, "call_1", "echo", ['{"text":"hello"}']),
        finish("tool_calls"),
      ],
      [text("内存护栏答复"), finish("stop")],
    ]);
    const events = await collect(
      runTurn(
        {
          provider,
          cwd: projectDir,
          system: "S",
          tools: [echoTool()],
          contextWindow: 40,
          reserveTokens: 10,
        },
        "测".repeat(30),
      ),
    );
    expect(events.filter((event) => event.type === "compacted")).toHaveLength(1);
    expect(provider.requests).toHaveLength(3);
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  test("回合中自动压缩（工具结果后超阈值）：tool_call→tool_result 批次整批保留，不切断", async () => {
    const session = makeSession("s-mid-turn");
    const provider = new ScriptedProvider([
      [
        ...toolCallEvents(0, "call_1", "echo", ['{"text":"hello"}']),
        finish("tool_calls"),
      ],
      summaryStep(15, 5),
      [text("完成了"), usage(30, 10), finish("stop")],
    ]);
    const prompt = "请执行一次工具调用并继续完成任务";
    const events = await collect(
      runTurn(
        {
          provider,
          cwd: projectDir,
          session,
          tools: [echoTool()],
          contextWindow: 60,
          reserveTokens: 10,
          keepRecentTokens: 20,
        },
        prompt,
      ),
    );
    // 压缩发生在第 2 步请求前（工具结果已追加、超过阈值 50）。
    expect(events.map((event) => event.type)).toEqual([
      "tool_call",
      "tool_result",
      "compacted",
      "context",
      "text",
      "usage",
      "done",
    ]);
    const compacted = events[2] as Extract<AgentEvent, { type: "compacted" }>;
    expect(compacted).toMatchObject({ step: 2, trigger: "auto", keptMessages: 2, keepFrom: "m-2" });
    // 请求 0 = 正常第一步（tool_call）；请求 1 = 压缩摘要请求；请求 2 = 压缩后的继续请求。
    expect(provider.requests).toHaveLength(3);
    const summaryRequest = provider.requests[1] as ChatRequest;
    expect(summaryRequest.messages.map((message) => message.role)).toEqual(["user"]);
    const summaryPrompt = (summaryRequest.messages[0] as { role: "user"; content: string }).content;
    expect(summaryPrompt).toContain(prompt); // 被摘要掉的是当前用户消息（最早）
    expect(summaryPrompt).not.toContain("echo:hello");

    const continued = provider.requests[2] as ChatRequest;
    expect(continued.messages[0]).toEqual({ role: "user", content: SUMMARY });
    // 保留的 assistant toolCalls 与 tool 结果整批都在，toolCallId 对齐。
    expect(continued.messages[1]).toMatchObject({
      role: "assistant",
      toolCalls: [{ id: "call_1", name: "echo", arguments: '{"text":"hello"}' }],
    });
    expect(continued.messages[2]).toMatchObject({
      role: "tool",
      toolCallId: "call_1",
      name: "echo",
      content: "echo:hello",
    });
    // 被摘要掉的当前用户消息不再进入后续请求（摘要替代）。
    expect(requestJson(continued)).not.toContain(prompt);
    // 会话：工具批次与摘要记录都在，旧历史完整。
    const records = readRecords(session.file);
    expect(records.some((record) => record.kind === "compaction")).toBe(true);
  });

  test("普通请求的 system 仍只来自传入的 SYSTEM.md 原文；压缩指令只出现在专用 user-role 请求里", async () => {
    const session = makeSession("s-system");
    const system = "SYSTEM原文";
    const provider = new ScriptedProvider([
      summaryStep(),
      [text("回答"), finish("stop")],
    ]);
    const events = await collect(
      runTurn(
        {
          provider,
          cwd: projectDir,
          session,
          system,
          contextWindow: 100,
          reserveTokens: 90,
          keepRecentTokens: 20,
        },
        "abcd",
      ),
    );
    expect(events.some((event) => event.type === "compacted")).toBe(true);
    const summaryRequest = provider.requests[0] as ChatRequest;
    // 压缩请求没有 system（隐藏 prompt 检测：压缩指令是 user-role 文本）。
    expect(summaryRequest.messages.map((message) => message.role)).toEqual(["user"]);
    const summaryPrompt = (summaryRequest.messages[0] as { role: "user"; content: string }).content;
    expect(summaryPrompt).toContain(COMPACTION_INSTRUCTION);
    expect(summaryPrompt).not.toContain(system);

    const normalRequest = provider.requests[1] as ChatRequest;
    expect(normalRequest.messages.map((message) => message.role)).toEqual(["system", "user", "user"]);
    expect(normalRequest.messages[0]).toEqual({ role: "system", content: system });
    expect(normalRequest.messages[1]).toEqual({ role: "user", content: SUMMARY });
    expect(normalRequest.messages[2]).toEqual({ role: "user", content: "abcd" });
    const normalJson = requestJson(normalRequest);
    expect(normalJson).not.toContain(COMPACTION_INSTRUCTION);
    expect(normalJson).not.toContain("结构化摘要");
    expect(normalJson).not.toContain("不要调用工具");
    // 正常请求里只有一条 system，内容字节一致。
    expect(normalRequest.messages.filter((message) => message.role === "system")).toHaveLength(1);
  });

  test("压缩摘要请求失败：发 compaction_error 错误事件、不写摘要、不继续请求模型", async () => {
    const session = makeSession("s-fail");
    preloadBulkySession(session);
    const beforeFile = readFileSync(session.file, "utf8");
    const provider = new ScriptedProvider([new ProviderError("network", "端点连不上")]);
    const events = await collect(
      runTurn(
        { provider, cwd: projectDir, session, contextWindow: 200, reserveTokens: 20, keepRecentTokens: 30 },
        "当前问题",
      ),
    );
    expect(events.map((event) => event.type)).toEqual(["error"]);
    expect(events[0]).toMatchObject({ type: "error", code: "compaction_error", step: 1 });
    expect((events[0] as Extract<AgentEvent, { type: "error" }>).message).toContain("自动压缩失败");
    expect((events[0] as Extract<AgentEvent, { type: "error" }>).message).toContain("端点连不上");
    // 只发了压缩请求，没有继续下一步；会话只多了用户输入，没有摘要/助手记录。
    expect(provider.requests).toHaveLength(1);
    const afterFile = readFileSync(session.file, "utf8");
    expect(afterFile.startsWith(beforeFile)).toBe(true);
    const records = readRecords(session.file);
    expect(records.at(-1)).toMatchObject({ role: "user", content: "当前问题" });
    expect(records.some((record) => record.kind === "compaction")).toBe(false);
    expect(records.some((record) => record.role === "assistant" && record.content.includes("回答"))).toBe(false);
  });

  test("压缩摘要为空文本：中文错误事件（不写空摘要）", async () => {
    const session = makeSession("s-empty-summary");
    preloadBulkySession(session);
    const provider = new ScriptedProvider([[finish("stop")]]);
    const events = await collect(
      runTurn(
        { provider, cwd: projectDir, session, contextWindow: 200, reserveTokens: 20, keepRecentTokens: 30 },
        "当前问题",
      ),
    );
    expect(events.map((event) => event.type)).toEqual(["error"]);
    expect((events[0] as Extract<AgentEvent, { type: "error" }>).message).toContain("未返回文本内容");
    expect(session.list().some((record) => record.kind === "compaction")).toBe(false);
  });

  test("无 session 的内存回合也能自动压缩并继续回答（同一套保留规则）", async () => {
    const provider = new ScriptedProvider([
      summaryStep(),
      [text("内存回答"), finish("stop")],
    ]);
    const prompt = "测".repeat(30);
    const events = await collect(
      runTurn(
        {
          provider,
          cwd: projectDir,
          system: "S",
          contextWindow: 40,
          reserveTokens: 10,
          keepRecentTokens: 0,
        },
        prompt,
      ),
    );
    expect(events.map((event) => event.type)).toEqual(["compacted", "context", "text", "done"]);
    const compacted = events[0] as Extract<AgentEvent, { type: "compacted" }>;
    expect(compacted).toMatchObject({ step: 1, trigger: "auto", summary: SUMMARY, keptMessages: 1 });
    expect(compacted.id).toBeUndefined();
    expect((events[1] as Extract<AgentEvent, { type: "context" }>).compacted).toBe(true);
    const summaryRequest = provider.requests[0] as ChatRequest;
    expect(summaryRequest.messages.map((message) => message.role)).toEqual(["user"]);
    const normalRequest = provider.requests[1] as ChatRequest;
    expect(normalRequest.messages).toEqual([
      { role: "system", content: "S" },
      { role: "user", content: SUMMARY },
      { role: "user", content: prompt },
    ]);
  });
});

describe("手动压缩（/compact 共用核心 compactSession）与重复压缩", () => {
  test("compactSession：摘要请求 user-role + 结构化五节；摘要记录 write-back；下次 runTurn 只带摘要+保留", async () => {
    const session = makeSession("s-manual");
    session.append({ role: "user", content: "第一问" });
    session.append({
      role: "assistant",
      content: "第一答",
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    });
    const u2 = session.append({ role: "user", content: "第二问" });
    const beforeFile = readFileSync(session.file, "utf8");
    const provider = new ScriptedProvider([
      summaryStep(40, 10),
      [text("下一轮回答"), usage(30, 8), finish("stop")],
    ]);

    const result = await compactSession({
      provider,
      session,
      keepRecentTokens: 10,
    });
    expect(result.summary).toBe(SUMMARY);
    expect(result.record).toMatchObject({
      role: "injected",
      kind: "compaction",
      label: "压缩摘要",
      content: SUMMARY,
      keepFrom: u2.id,
    });
    expect(result.keptMessages).toBe(1);
    expect(result.keepFrom).toBe(u2.id);
    expect(result.beforeTokens).toBe(21);
    expect(result.usage).toEqual({ inputTokens: 40, outputTokens: 10, totalTokens: 50 });
    expect(result.afterTokens).toBe(
      estimateContextBreakdown({ records: resolveEffectiveContext(session.currentBranch()).records }).total,
    );

    // 压缩请求：user-role，包含被摘要的旧对话（第一问/第一答），不含保留的第二问。
    const summaryRequest = provider.requests[0] as ChatRequest;
    expect(summaryRequest.messages.map((message) => message.role)).toEqual(["user"]);
    expect(summaryRequest.tools).toBeUndefined();
    const summaryPrompt = (summaryRequest.messages[0] as { role: "user"; content: string }).content;
    for (const section of COMPACTION_SECTIONS) expect(summaryPrompt).toContain(`## ${section}`);
    expect(summaryPrompt).toContain("第一问");
    expect(summaryPrompt).toContain("第一答");
    expect(summaryPrompt).not.toContain("第二问");

    // append-only：旧行逐字节不变；摘要记录新增在末尾。
    const afterFile = readFileSync(session.file, "utf8");
    expect(afterFile.startsWith(beforeFile)).toBe(true);
    const records = readRecords(session.file);
    expect(records).toHaveLength(4);
    expect(records[3]).toMatchObject({ role: "injected", kind: "compaction", keepFrom: u2.id });

    // 手动压缩后继续对话：请求上下文 = 摘要 + 保留最近 + 新输入；旧消息不在请求里。
    const events = await collect(runTurn({ provider, cwd: projectDir, session }, "第三问"));
    expect(events.at(-1)).toMatchObject({ type: "done" });
    const nextRequest = provider.requests[1] as ChatRequest;
    expect(nextRequest.messages).toEqual([
      { role: "user", content: SUMMARY },
      { role: "user", content: "第二问" },
      { role: "user", content: "第三问" },
    ]);
    expect(requestJson(nextRequest)).not.toContain("第一问");
    expect(requestJson(nextRequest)).not.toContain("第一答");
  });

  test("手动压缩带补充指令：指令写进 user-role 压缩请求并保持五节结构；结果记录 instruction", async () => {
    const session = makeSession("s-manual-instruction");
    session.append({ role: "user", content: "abcd" });
    const provider = new ScriptedProvider([summaryStep()]);
    const result = await compactSession({
      provider,
      session,
      instruction: "只保留代码改动与未完成事项",
    });
    expect(result.instruction).toBe("只保留代码改动与未完成事项");
    const request = provider.requests[0] as ChatRequest;
    const prompt = (request.messages[0] as { role: "user"; content: string }).content;
    expect(prompt).toContain("补充要求（来自用户）：只保留代码改动与未完成事项");
    for (const section of COMPACTION_SECTIONS) expect(prompt).toContain(`## ${section}`);
    expect(request.messages.map((message) => message.role)).toEqual(["user"]);
  });

  test("手动 /compact 与自动压缩同口径：小窗口（8192）下保留预算收缩，压缩后估算 < 阈值且 < 窗口", async () => {
    const session = makeSession("s-manual-small-window");
    const oldContent = (index: number): string =>
      `手消息${String(index).padStart(2, "0")}${"测".repeat(1000)}`;
    for (let index = 0; index < 5; index += 1) {
      session.append({ role: index % 2 === 0 ? "user" : "assistant", content: oldContent(index) });
    }
    const provider = new ScriptedProvider([summaryStep(30, 8)]);
    const result = await compactSession({
      provider,
      session,
      contextWindow: 8192,
      reserveTokens: 4096,
    });
    expect(result.afterTokens).toBeLessThan(4096);
    expect(result.afterTokens).toBeLessThan(8192);
    expect(result.keptMessages).toBeLessThanOrEqual(2);
    const summaryPrompt = ((provider.requests[0] as ChatRequest).messages[0] as { role: "user"; content: string })
      .content;
    expect(summaryPrompt).toContain("手消息00");
    expect(summaryPrompt).toContain("手消息03");
    expect(summaryPrompt).not.toContain("手消息04");
    const effective = resolveEffectiveContext(session.currentBranch()).records;
    expect(effective.filter((record) => record.kind === "compaction")).toHaveLength(1);
  });

  test("历史小于保留预算时先到为准：保留全部消息；摘要仍生成且不丢任何消息", async () => {
    const session = makeSession("s-small-history");
    const u1 = session.append({ role: "user", content: "唯一问题" });
    const provider = new ScriptedProvider([summaryStep()]);
    const result = await compactSession({ provider, session, keepRecentTokens: 20_000 });
    expect(result.keptMessages).toBe(1);
    expect(result.keepFrom).toBe(u1.id);
    const effective = resolveEffectiveContext(session.currentBranch()).records;
    expect(effective.map((record) => record.role)).toEqual(["injected", "user"]);
    expect(effective[0]?.content).toBe(SUMMARY);
    expect(effective[1]?.content).toBe("唯一问题");
    // 历史没有丢：摘要输入包含唯一问题本身。
    const prompt = ((provider.requests[0] as ChatRequest).messages[0] as { role: "user"; content: string }).content;
    expect(prompt).toContain("唯一问题");
  });

  test("空会话不能压缩：中文 CompactionError，不请求模型", async () => {
    const session = makeSession("s-empty");
    const provider = new ScriptedProvider([]);
    await expect(compactSession({ provider, session })).rejects.toThrow(CompactionError);
    await expect(compactSession({ provider, session })).rejects.toThrow(/还没有可压缩的内容/);
    expect(provider.requests).toHaveLength(0);
  });

  test("压缩请求失败：compactSession 抛中文 CompactionError；会话无新记录", async () => {
    const session = makeSession("s-manual-fail");
    session.append({ role: "user", content: "abcd" });
    const provider = new ScriptedProvider([new ProviderError("http", "服务端 500")]);
    await expect(compactSession({ provider, session })).rejects.toThrow(CompactionError);
    await expect(compactSession({ provider, session })).rejects.toThrow(/压缩摘要请求失败/);
    expect(session.list()).toHaveLength(1);
  });

  test("重复压缩：第二次摘要输入含旧摘要与旧保留；之后有效上下文只有新摘要 + 最新保留，旧摘要记录仍在树里", async () => {
    const session = makeSession("s-repeat");
    session.append({ role: "user", content: "第一问" });
    session.append({ role: "assistant", content: "第一答" });
    session.append({ role: "user", content: "第二问" });
    const secondUser = session.append({ role: "user", content: "第二保留问" });
    session.append({ role: "assistant", content: "第二保留答" });
    const lastUser = session.append({ role: "user", content: "第三保留问" });

    const SUMMARY_TWO = [
      "## 目标",
      "二次压缩",
      "## 进展",
      "合并旧摘要",
      "## 决定",
      "只留最新",
      "## 下一步",
      "继续",
      "## 改动文件",
      "无",
    ].join("\n");
    const provider = new ScriptedProvider([
      summaryStep(20, 5),
      [text(SUMMARY_TWO), usage(30, 8), finish("stop")],
    ]);
    const first = await compactSession({ provider, session, keepRecentTokens: 20 });
    // 第一次保留最后一条（第三保留问 7 token）+ 第二保留答? 7+7=14<=20 → 保留 2 条。
    expect(first.record.kind).toBe("compaction");
    const firstId = first.record.id;
    const afterFirst = resolveEffectiveContext(session.currentBranch()).records;
    expect(afterFirst[0]?.content).toBe(SUMMARY);

    const second = await compactSession({ provider, session, keepRecentTokens: 10 });
    expect(second.record.id).not.toBe(firstId);
    expect(second.summary).toBe(SUMMARY_TWO);
    // 第一次保留最近 2 条（第二保留答 + 第三保留问）；第二次保留 1 条（第三保留问）。
    // 第二次压缩请求包含旧摘要（把旧摘要折叠进新摘要）+ 第二保留答（被摘要掉的）。
    const secondPrompt = ((provider.requests[1] as ChatRequest).messages[0] as { role: "user"; content: string })
      .content;
    expect(secondPrompt).toContain(SUMMARY);
    expect(secondPrompt).toContain("第二保留答");
    expect(secondPrompt).not.toContain("第三保留问");
    // 有效上下文 = 新摘要 + 最新保留（第三保留问）；旧摘要记录仍在会话树里。
    const effective = resolveEffectiveContext(session.currentBranch()).records;
    expect(effective.map((record) => record.content)).toEqual([SUMMARY_TWO, "第三保留问"]);
    expect(effective[0]?.id).toBe(second.record.id);
    expect(session.currentBranch().some((record) => record.id === firstId)).toBe(true);
    expect(session.currentBranch().some((record) => record.id === secondUser.id)).toBe(true);
    expect(session.currentBranch().some((record) => record.id === lastUser.id)).toBe(true);
  });
});

