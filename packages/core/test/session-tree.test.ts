import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatProvider, ChatRequest, ProviderEvent } from "@sonar/ai";
import {
  BRANCH_PENDING_TOOL_CONTENT,
  latestSessionSummary,
  listSessions,
  loadSession,
  reloadPersonaInjection,
  runTurn,
  SessionError,
  sessionFilePath,
  sessionMetaFilePath,
  SessionStore,
  type AgentEvent,
  type SessionRecord,
  type ToolDefinition,
} from "@sonar/core";

let tempRoot: string;
let projectDir: string;
let dataDir: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-session-tree-test-"));
  projectDir = join(tempRoot, "project");
  dataDir = join(tempRoot, "data");
  mkdirSync(projectDir, { recursive: true });
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function readJsonl(file: string): SessionRecord[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as SessionRecord);
}

function makeStore(sessionId: string, startCounter = 0): { store: SessionStore; nextId: () => string } {
  let counter = startCounter;
  const store = new SessionStore({
    dataDir,
    cwd: projectDir,
    sessionId,
    now: () => new Date("2026-12-23T10:00:00.000Z"),
    generateId: () => `m-${(counter += 1)}`,
  });
  return { store, nextId: () => `m-${counter}` };
}

function writeRawSession(sessionId: string, text: string): string {
  const file = sessionFilePath({ dataDir, cwd: projectDir, sessionId });
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text, "utf8");
  return file;
}

function rawRecord(overrides: Record<string, unknown>): string {
  return `${JSON.stringify({
    type: "message",
    id: "m1",
    parentId: null,
    role: "user",
    content: "内容",
    timestamp: "2026-12-23T10:00:00.000Z",
    ...overrides,
  })}\n`;
}

// ---------------------------------------------------------------------------
// 脚本化假 provider（runTurn 分支上下文测试）
// ---------------------------------------------------------------------------

type ScriptStep = readonly ProviderEvent[] | Error;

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
    if (step === undefined) throw new Error("脚本已用尽");
    if (step instanceof Error) throw step;
    for (const event of step) yield event;
  }
}

function text(delta: string): ProviderEvent {
  return { type: "text_delta", delta };
}
function finish(reason: string | null): ProviderEvent {
  return { type: "finish", reason };
}
function toolCallEvents(index: number, id: string, name: string, args: string): ProviderEvent[] {
  return [
    { type: "tool_call_delta", index, id, name },
    { type: "tool_call_delta", index, argumentsDelta: args },
  ];
}
function toolResultEvents(calls: Array<{ id: string; name: string; args: string }>): ProviderEvent[] {
  return [...calls.flatMap((call, index) => toolCallEvents(index, call.id, call.name, call.args)), finish("tool_calls")];
}

async function collect(stream: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function echoTool(outcomes: Record<string, boolean> = {}): ToolDefinition {
  return {
    name: "echo",
    description: "回显",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    execute: (args) => {
      const key = String(args["text"] ?? "");
      const ok = outcomes[key] ?? true;
      return { ok, content: ok ? `echo:${key}` : `failed:${key}` };
    },
  };
}

function messagePairs(request: ChatRequest): Array<{ role: string; content: string }> {
  return request.messages.map((message) => ({
    role: message.role,
    content: typeof message.content === "string" ? message.content : JSON.stringify(message.content),
  }));
}

describe("SessionStore 树形模型（ADR-0006）", () => {
  test("显式 parentId 开分支：多叶子、任意节点回溯路径、当前节点选择与续写", () => {
    const { store } = makeStore("s-tree");
    // 主干：m1 用户 → m2 助手 → m3 用户
    const m1 = store.append({ role: "user", content: "根问" });
    const m2 = store.append({ role: "assistant", content: "根答" });
    const m3 = store.append({ role: "user", content: "主干问" });
    // 从 m2 显式 fork 出分支 B：m4 用户 → m5 助手
    const m4 = store.append({ role: "user", content: "分支问", parentId: m2.id });
    const m5 = store.append({ role: "assistant", content: "分支答" });

    expect(m4.id).toBe("m-4");
    expect(m4.parentId).toBe("m-2");
    expect(m5.parentId).toBe("m-4");
    expect(store.childrenOf(m2.id).map((record) => record.id)).toEqual(["m-3", "m-4"]);
    expect(store.leaves().map((record) => record.id)).toEqual(["m-3", "m-5"]);
    expect(store.roots().map((record) => record.id)).toEqual(["m-1"]);
    expect(store.currentLeafId()).toBe("m-5");
    expect(store.lastId()).toBe("m-5");

    // 任意节点回溯 root → node（两条分支共享 m1/m2，互不污染）
    expect(store.pathTo(m3.id).map((record) => record.id)).toEqual(["m-1", "m-2", "m-3"]);
    expect(store.pathTo(m4.id).map((record) => record.id)).toEqual(["m-1", "m-2", "m-4"]);
    expect(store.pathTo(m5.id).map((record) => record.id)).toEqual(["m-1", "m-2", "m-4", "m-5"]);
    expect(store.currentBranch().map((record) => record.id)).toEqual(["m-1", "m-2", "m-4", "m-5"]);

    // 切换到主干叶子后缺省 append 接到该节点
    store.setCurrentNode(m3.id);
    expect(store.currentLeafId()).toBe("m-3");
    const m6 = store.append({ role: "assistant", content: "主干答" });
    expect(m6.parentId).toBe(m3.id);
    expect(store.currentBranch().map((record) => record.id)).toEqual(["m-1", "m-2", "m-3", "m-6"]);
    expect(store.pathTo(m5.id).map((record) => record.id)).toEqual(["m-1", "m-2", "m-4", "m-5"]);

    // 重新打开：完整树恢复（旧分支不丢），当前节点为文件最后一条记录
    const reopened = new SessionStore({ dataDir, cwd: projectDir, sessionId: "s-tree" });
    expect(reopened.list().map((record) => record.id)).toEqual(["m-1", "m-2", "m-3", "m-4", "m-5", "m-6"]);
    expect(reopened.childrenOf(m2.id).map((record) => record.id)).toEqual(["m-3", "m-4"]);
    expect(reopened.pathTo(m5.id).map((record) => record.id)).toEqual(["m-1", "m-2", "m-4", "m-5"]);
    expect(reopened.currentLeafId()).toBe("m-6");
  });

  test("节点 id 解析：精确 id、唯一前缀、不唯一/不存在/空 id 报中文 SessionError", () => {
    let counter = 0;
    const store = new SessionStore({
      dataDir,
      cwd: projectDir,
      sessionId: "s-resolve",
      generateId: () => `msg_${(counter += 1)}`,
    });
    const first = store.append({ role: "user", content: "一" });
    const second = store.append({ role: "assistant", content: "二" });
    expect(store.resolveNodeId(first.id)).toBe(first.id);
    expect(store.resolveNodeId("msg_1")).toBe(first.id);
    expect(store.resolveNodeId("msg_2")).toBe(second.id);
    // 唯一前缀
    const prefixed = new SessionStore({
      dataDir,
      cwd: projectDir,
      sessionId: "s-resolve-unique",
      generateId: (() => {
        const ids = ["node_alpha_1", "node_beta_2"];
        let index = 0;
        return () => ids[index++] ?? `x-${index}`;
      })(),
    });
    prefixed.append({ role: "user", content: "a" });
    expect(prefixed.resolveNodeId("node_alpha")).toBe("node_alpha_1");
    // 不唯一前缀
    let ambCounter = 0;
    const ambiguous = new SessionStore({
      dataDir,
      cwd: projectDir,
      sessionId: "s-resolve-ambiguous",
      generateId: () => `node_${(ambCounter += 1)}`,
    });
    ambiguous.append({ role: "user", content: "a" });
    ambiguous.append({ role: "assistant", content: "b" });
    expect(() => ambiguous.resolveNodeId("node_")).toThrow(/不唯一/);
    expect(() => ambiguous.resolveNodeId("ghost")).toThrow(/未找到节点/);
    expect(() => ambiguous.resolveNodeId("   ")).toThrow(/不能为空/);
  });

  test("非法树校验：重复 id / 孤立 parentId / 环 / 自指 / 多根 / ok 非布尔 → 中文 SessionError", () => {
    const duplicateFile = writeRawSession(
      "s-dup",
      rawRecord({ id: "m1", parentId: null }) + rawRecord({ id: "m1", parentId: null }),
    );
    expect(() => new SessionStore({ dataDir, cwd: projectDir, sessionId: "s-dup" })).toThrow(SessionError);
    try {
      new SessionStore({ dataDir, cwd: projectDir, sessionId: "s-dup" });
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain("重复");
      expect(message).toContain("m1");
      expect(message).toContain(duplicateFile);
    }

    writeRawSession("s-orphan", rawRecord({ id: "m1", parentId: null }) + rawRecord({ id: "m2", parentId: "ghost" }));
    expect(() => new SessionStore({ dataDir, cwd: projectDir, sessionId: "s-orphan" })).toThrow(/孤立/);

    writeRawSession("s-cycle", rawRecord({ id: "m1", parentId: "m2" }) + rawRecord({ id: "m2", parentId: "m1" }));
    expect(() => new SessionStore({ dataDir, cwd: projectDir, sessionId: "s-cycle" })).toThrow(/环/);

    writeRawSession("s-self", rawRecord({ id: "m1", parentId: "m1" }));
    expect(() => new SessionStore({ dataDir, cwd: projectDir, sessionId: "s-self" })).toThrow(/环/);

    writeRawSession(
      "s-roots",
      rawRecord({ id: "m1", parentId: null }) + rawRecord({ id: "m2", parentId: null }),
    );
    expect(() => new SessionStore({ dataDir, cwd: projectDir, sessionId: "s-roots" })).toThrow(/多个根节点/);

    writeRawSession(
      "s-bad-ok",
      rawRecord({ id: "m1", parentId: null, role: "tool", content: "x", ok: "yes" }),
    );
    expect(() => new SessionStore({ dataDir, cwd: projectDir, sessionId: "s-bad-ok" })).toThrow(/ok 必须为布尔值/);

    // append 校验：parentId 不存在 / 已有根再写 null / 非法 session id
    const { store } = makeStore("s-append-check");
    expect(() => store.append({ role: "user", content: "x", parentId: "missing" })).toThrow(SessionError);
    store.append({ role: "user", content: "根" });
    expect(() => store.append({ role: "user", content: "second-root", parentId: null })).toThrow(/parentId 不能为 null/);
    expect(() => store.append({ role: "tool", content: "x", ok: "yes" } as never)).toThrow(/ok 必须为布尔值/);
    expect(() => store.append({ role: "tool", content: "x", aborted: "no" } as never)).toThrow(/aborted 必须为布尔值/);
    expect(() =>
      store.append({ role: "injected", kind: "bogus", content: "x" } as never),
    ).toThrow(/kind 必须为 agents \/ persona \/ skills \/ compaction/);
    expect(() => new SessionStore({ dataDir, cwd: projectDir, sessionId: "../escape" })).toThrow(/非法的会话 id/);
  });

  test("append-only：切分支 / fork / 重命名 / 追加后，旧行逐字节不变；元数据独立存储", () => {
    const { store } = makeStore("s-append-only");
    const m1 = store.append({ role: "user", content: "旧行一" });
    const m2 = store.append({ role: "assistant", content: "旧行二" });
    const before = readFileSync(store.file);
    const beforeText = before.toString("utf8");

    // 这些操作都不应改写消息文件
    store.setCurrentNode(m1.id);
    store.setTitle("我的会话标题");
    expect(readFileSync(store.file).equals(before)).toBe(true);
    expect(store.title()).toBe("我的会话标题");
    // 标题在独立 sidecar 元数据文件里，消息 JSONL 不含元数据行
    const metaFile = sessionMetaFilePath({ dataDir, cwd: projectDir, sessionId: "s-append-only" });
    expect(existsSync(metaFile)).toBe(true);
    expect(readJsonl(store.file).map((record) => record.id)).toEqual(["m-1", "m-2"]);
    expect(JSON.parse(readFileSync(metaFile, "utf8"))).toMatchObject({ title: "我的会话标题" });

    // 在旧节点下追加新分支：旧字节仍是新文件的前缀（只 append，不重写）
    const m3 = store.append({ role: "user", content: "新分支问", parentId: m1.id });
    const afterBranch = readFileSync(store.file);
    expect(afterBranch.subarray(0, before.length).equals(before)).toBe(true);
    expect(afterBranch.toString("utf8").startsWith(beforeText)).toBe(true);
    const records = readJsonl(store.file);
    expect(records).toHaveLength(3);
    expect(records[2]).toMatchObject({ id: m3.id, parentId: m1.id, content: "新分支问" });
    expect(records[0]).toEqual({ ...JSON.parse(beforeText.split("\n")[0]!) });
    expect(records[1]).toEqual({ ...JSON.parse(beforeText.split("\n")[1]!) });

    // 损坏的元数据文件不破坏消息解析；标题读取为 undefined，重命名可覆盖修复
    writeFileSync(metaFile, "{broken", "utf8");
    const reopened = new SessionStore({ dataDir, cwd: projectDir, sessionId: "s-append-only" });
    expect(reopened.list().map((record) => record.id)).toEqual(["m-1", "m-2", m3.id]);
    expect(reopened.title()).toBeUndefined();
    reopened.setTitle("修复后的标题");
    expect(reopened.title()).toBe("修复后的标题");
    expect(readFileSync(reopened.file).subarray(0, afterBranch.length).equals(afterBranch)).toBe(true);
  });

  test("工具结果 ok 字段落盘：runTurn 成功/失败/拒绝都记录 ok，resume 后可分辨；旧文件无 ok 仍可读", async () => {
    const { store } = makeStore("s-tool-ok");
    const provider = new ScriptedProvider([
      toolResultEvents([
        { id: "c1", name: "echo", args: '{"text":"good"}' },
        { id: "c2", name: "echo", args: '{"text":"bad"}' },
      ]),
      [text("完成"), finish("stop")],
    ]);
    const events = await collect(
      runTurn({ provider, cwd: projectDir, tools: [echoTool({ bad: false })], session: store }, "两个工具"),
    );
    expect(events.filter((event) => event.type === "tool_result").map((event) => event.ok)).toEqual([true, false]);
    const records = readJsonl(store.file);
    const toolRecords = records.filter((record) => record.role === "tool");
    expect(toolRecords).toEqual([
      expect.objectContaining({ toolCallId: "c1", name: "echo", content: "echo:good", ok: true }),
      expect.objectContaining({ toolCallId: "c2", name: "echo", content: "failed:bad", ok: false }),
    ]);
    // resume 读回 ok
    const resumed = new SessionStore({ dataDir, cwd: projectDir, sessionId: "s-tool-ok" });
    expect(resumed.list().filter((record) => record.role === "tool").map((record) => record.ok)).toEqual([true, false]);

    // 拒绝执行：ok=false 落盘
    const deniedStore = makeStore("s-tool-denied").store;
    const deniedProvider = new ScriptedProvider([
      toolResultEvents([{ id: "c9", name: "echo", args: '{"text":"x"}' }]),
      [text("好的"), finish("stop")],
    ]);
    await collect(
      runTurn(
        {
          provider: deniedProvider,
          cwd: projectDir,
          tools: [echoTool()],
          session: deniedStore,
          approveTool: () => ({ allow: false, content: "拒绝执行" }),
        },
        "拒绝",
      ),
    );
    const deniedTool = readJsonl(deniedStore.file).find((record) => record.role === "tool");
    expect(deniedTool).toMatchObject({ ok: false, content: "拒绝执行" });

    // 旧版记录（无 ok 字段）仍可读入，ok 为 undefined
    writeRawSession(
      "s-legacy-no-ok",
      rawRecord({ id: "m1", parentId: null, role: "user", content: "旧问" }) +
        rawRecord({ id: "m2", parentId: "m1", role: "assistant", content: "旧答" }),
    );
    const legacy = new SessionStore({ dataDir, cwd: projectDir, sessionId: "s-legacy-no-ok" });
    expect(legacy.list()).toHaveLength(2);
    expect(legacy.list()[0]?.ok).toBeUndefined();
  });
});

describe("runTurn 按当前分支还原上下文（resume / fork / tree）", () => {
  interface BranchIds {
    rootUser: string;
    injectedA: string;
    rootAssistant: string;
    aAssistantCall: string;
    aTool: string;
    aAssistant: string;
    bUser: string;
    bAssistant: string;
  }

  function buildBranchTree(): { store: SessionStore; ids: BranchIds } {
    const { store } = makeStore("s-branch-context");
    const rootUser = store.append({ role: "user", content: "根问题" });
    const injectedA = store.append({
      role: "injected",
      kind: "agents",
      label: "AGENTS.md（工作区）",
      content: "分支 A 注入块",
      parentId: rootUser.id,
    });
    const rootAssistant = store.append({ role: "assistant", content: "根回答", parentId: injectedA.id });
    // 分支 A：工具链（assistant toolCalls → tool ok → assistant 最终）
    const aAssistantCall = store.append({
      role: "assistant",
      content: "先读文件",
      toolCalls: [{ id: "call_read", name: "read", arguments: '{"path":"a.txt"}' }],
      parentId: rootAssistant.id,
    });
    const aTool = store.append({
      role: "tool",
      toolCallId: "call_read",
      name: "read",
      content: "A 文件内容",
      ok: true,
      parentId: aAssistantCall.id,
    });
    const aAssistant = store.append({ role: "assistant", content: "分支 A 回答", parentId: aTool.id });
    // 分支 B：从 rootAssistant 分叉（无注入块、无工具链）
    const bUser = store.append({ role: "user", content: "分支 B 问题", parentId: rootAssistant.id });
    const bAssistant = store.append({ role: "assistant", content: "分支 B 回答", parentId: bUser.id });
    return {
      store,
      ids: {
        rootUser: rootUser.id,
        injectedA: injectedA.id,
        rootAssistant: rootAssistant.id,
        aAssistantCall: aAssistantCall.id,
        aTool: aTool.id,
        aAssistant: aAssistant.id,
        bUser: bUser.id,
        bAssistant: bAssistant.id,
      },
    };
  }

  test("切到分支 A 续聊：请求上下文只含 root→节点（含注入块与工具链，顺序正确，无分支 B 污染）", async () => {
    const { store, ids } = buildBranchTree();
    const beforeBytes = readFileSync(store.file);
    store.setCurrentNode(ids.aAssistant);
    const provider = new ScriptedProvider([[text("分支 A 续答"), finish("stop")]]);
    const events = await collect(runTurn({ provider, cwd: projectDir, session: store }, "分支 A 新问题"));
    expect(events.some((event) => event.type === "done")).toBe(true);

    const request = provider.requests[0]!;
    expect(messagePairs(request)).toEqual([
      { role: "user", content: "根问题" },
      { role: "user", content: "分支 A 注入块" },
      { role: "assistant", content: "根回答" },
      { role: "assistant", content: "先读文件" },
      { role: "tool", content: "A 文件内容" },
      { role: "assistant", content: "分支 A 回答" },
      { role: "user", content: "分支 A 新问题" },
    ]);
    // 工具消息保留 toolCallId，assistant 保留 toolCalls
    expect(request.messages[4]).toMatchObject({ role: "tool", toolCallId: "call_read", name: "read" });
    expect(request.messages[3]).toMatchObject({
      role: "assistant",
      toolCalls: [{ id: "call_read", name: "read", arguments: '{"path":"a.txt"}' }],
    });
    const serialized = JSON.stringify(request);
    expect(serialized).not.toContain("分支 B 问题");
    expect(serialized).not.toContain("分支 B 回答");

    // 新消息接到所选节点之后；旧分支记录与旧字节不变
    const records = readJsonl(store.file);
    const newUser = records.find((record) => record.role === "user" && record.content === "分支 A 新问题");
    const newAssistant = records.find((record) => record.role === "assistant" && record.content === "分支 A 续答");
    expect(newUser?.parentId).toBe(ids.aAssistant);
    expect(newAssistant?.parentId).toBe(newUser?.id);
    expect(readFileSync(store.file).subarray(0, beforeBytes.length).equals(beforeBytes)).toBe(true);
    // 分支 B 仍然完整保留
    expect(store.pathTo(ids.bAssistant).map((record) => record.content)).toEqual([
      "根问题",
      "分支 A 注入块",
      "根回答",
      "分支 B 问题",
      "分支 B 回答",
    ]);
  });

  test("切到分支 B 续聊：请求上下文不含分支 A 的注入块/工具链；fork 后新回合以 fork 节点为尾", async () => {
    const { store, ids } = buildBranchTree();
    store.setCurrentNode(ids.bAssistant);
    const provider = new ScriptedProvider([[text("分支 B 续答"), finish("stop")]]);
    await collect(runTurn({ provider, cwd: projectDir, session: store }, "分支 B 新问题"));
    const pairs = messagePairs(provider.requests[0]!);
    expect(pairs).toEqual([
      { role: "user", content: "根问题" },
      { role: "user", content: "分支 A 注入块" },
      { role: "assistant", content: "根回答" },
      { role: "user", content: "分支 B 问题" },
      { role: "assistant", content: "分支 B 回答" },
      { role: "user", content: "分支 B 新问题" },
    ]);
    const serialized = JSON.stringify(provider.requests[0]);
    expect(serialized).not.toContain("A 文件内容");
    expect(serialized).not.toContain("先读文件");
    expect(serialized).not.toContain("分支 A 回答");

    // 在 rootUser 处 fork：新回合上下文以 fork 节点为尾
    store.setCurrentNode(ids.rootUser);
    const forkProvider = new ScriptedProvider([[text("fork 后答复"), finish("stop")]]);
    await collect(runTurn({ provider: forkProvider, cwd: projectDir, session: store }, "fork 问题"));
    expect(messagePairs(forkProvider.requests[0]!)).toEqual([
      { role: "user", content: "根问题" },
      { role: "user", content: "fork 问题" },
    ]);
    const records = readJsonl(store.file);
    const forkUser = records.find((record) => record.role === "user" && record.content === "fork 问题");
    const forkAssistant = records.find((record) => record.role === "assistant" && record.content === "fork 后答复");
    expect(forkUser?.parentId).toBe(ids.rootUser);
    expect(forkAssistant?.parentId).toBe(forkUser?.id);
    // 原分支 A/B 都保留
    expect(store.leaves().map((record) => record.content)).toEqual(
      expect.arrayContaining(["分支 A 回答", "分支 B 续答", "fork 后答复"]),
    );
  });

  test("AGENTS 注入块按当前分支追踪：兄弟分支的新注入块不会污染本分支，也不会阻止本分支补注入", async () => {
    const sonarHome = join(tempRoot, "sonar-home");
    mkdirSync(sonarHome, { recursive: true });
    const agentsPath = join(projectDir, "AGENTS.md");
    writeFileSync(agentsPath, "约定 V1\n", "utf8");
    const { store } = makeStore("s-agents-branch");

    const p1 = new ScriptedProvider([[text("答一"), finish("stop")]]);
    await collect(runTurn({ provider: p1, cwd: projectDir, session: store, sonarHome }, "问一"));
    const recordsAfterFirst = store.list();
    expect(recordsAfterFirst[0]).toMatchObject({ role: "injected", kind: "agents", content: "约定 V1\n" });
    expect(messagePairs(p1.requests[0]!)).toEqual([
      { role: "user", content: "约定 V1\n" },
      { role: "user", content: "问一" },
    ]);
    const a1 = recordsAfterFirst.find((record) => record.role === "assistant")!;

    // 分支 A：改 AGENTS → 从 a1 继续；V2 注入块落在分支 A 上
    store.setCurrentNode(a1.id);
    writeFileSync(agentsPath, "约定 V2\n", "utf8");
    const p2 = new ScriptedProvider([[text("分支A回答"), finish("stop")]]);
    await collect(runTurn({ provider: p2, cwd: projectDir, session: store, sonarHome }, "分支A问"));
    expect(messagePairs(p2.requests[0]!).map((pair) => pair.content)).toEqual([
      "约定 V1\n",
      "问一",
      "答一",
      "约定 V2\n",
      "分支A问",
    ]);
    const branchA = store.currentBranch();
    const injectedV2 = branchA.find((record) => record.role === "injected" && record.content === "约定 V2\n")!;
    expect(injectedV2.parentId).toBe(a1.id);
    const branchAContinue = branchA.find((record) => record.content === "分支A回答")!;

    // 分支 B：跳回 a1（同一节点另开一枝）；虽然分支 A 已有 V2，本分支仍需按自己的分支补注入 V2
    store.setCurrentNode(a1.id);
    const p3 = new ScriptedProvider([[text("分支B回答"), finish("stop")]]);
    await collect(runTurn({ provider: p3, cwd: projectDir, session: store, sonarHome }, "分支B问"));
    const pairB = messagePairs(p3.requests[0]!);
    expect(pairB.map((pair) => pair.content)).toEqual([
      "约定 V1\n",
      "问一",
      "答一",
      "约定 V2\n",
      "分支B问",
    ]);
    const serializedB = JSON.stringify(p3.requests[0]);
    expect(serializedB).not.toContain("分支A问");
    expect(serializedB).not.toContain("分支A回答");
    const branchB = store.currentBranch();
    expect(branchB.filter((record) => record.role === "injected").map((record) => record.content)).toEqual([
      "约定 V1\n",
      "约定 V2\n",
    ]);
    const newInjectedOnB = branchB.filter((record) => record.role === "injected")[1]!;
    expect(newInjectedOnB.id).not.toBe(injectedV2.id);
    expect(newInjectedOnB.parentId).toBe(a1.id);

    // 回到分支 A 尾部继续：分支 A 已有 V2，不重复注入；请求不混入分支 B
    store.setCurrentNode(branchAContinue.id);
    const p4 = new ScriptedProvider([[text("分支A再回答"), finish("stop")]]);
    await collect(runTurn({ provider: p4, cwd: projectDir, session: store, sonarHome }, "分支A再问"));
    const pairA2 = messagePairs(p4.requests[0]!).map((pair) => pair.content);
    expect(pairA2).toEqual(["约定 V1\n", "问一", "答一", "约定 V2\n", "分支A问", "分支A回答", "分支A再问"]);
    expect(JSON.stringify(p4.requests[0])).not.toContain("分支B问");
    expect(JSON.stringify(p4.requests[0])).not.toContain("分支B回答");
    expect(pairA2.filter((content) => content === "约定 V2\n")).toHaveLength(1);
  });

  test("从工具调用节点继续：自动补 ok=false 的未执行工具结果，保持 tool_call→tool_result 链合法", async () => {
    const { store, ids } = buildBranchTree();
    store.setCurrentNode(ids.aAssistantCall);
    const provider = new ScriptedProvider([[text("从工具节点继续"), finish("stop")]]);
    await collect(runTurn({ provider, cwd: projectDir, session: store }, "换条路"));

    const pairs = messagePairs(provider.requests[0]!);
    expect(pairs.map((pair) => pair.role)).toEqual([
      "user",
      "user",
      "assistant",
      "assistant",
      "tool",
      "user",
    ]);
    expect(pairs[4]?.content).toBe(BRANCH_PENDING_TOOL_CONTENT);
    const records = store.currentBranch();
    const toolIndex = records.findIndex((record) => record.content === BRANCH_PENDING_TOOL_CONTENT);
    expect(toolIndex).toBeGreaterThan(0);
    expect(records[toolIndex]).toMatchObject({ role: "tool", toolCallId: "call_read", ok: false });
    expect(records[toolIndex]?.parentId).toBe(ids.aAssistantCall);
    // 链合法：branch 里每个 assistant 的 toolCall 紧随其后的都是对应 tool 结果
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index]!;
      if (record.role === "assistant" && record.toolCalls !== undefined) {
        for (let offset = 0; offset < record.toolCalls.length; offset += 1) {
          const follow = records[index + 1 + offset];
          expect(follow?.role).toBe("tool");
          expect(follow?.toolCallId).toBe(record.toolCalls[offset]!.id);
        }
      }
    }
    // 原分支 A 仍然保留原工具结果 ok=true
    expect(store.pathTo(ids.aAssistant).map((record) => record.content)).toContain("A 文件内容");
  });
  test("多工具批次跳到非末尾 tool 节点续聊：只补缺失的兄弟 tool 结果，链合法、旧分支保留", async () => {
    const { store } = makeStore("s-tool-batch");
    const user = store.append({ role: "user", content: "批量工具" });
    const assistantCall = store.append({
      role: "assistant",
      content: "先调两个工具",
      toolCalls: [
        { id: "c1", name: "echo", arguments: '{"text":"A"}' },
        { id: "c2", name: "echo", arguments: '{"text":"B"}' },
      ],
      parentId: user.id,
    });
    const tool1 = store.append({
      role: "tool",
      toolCallId: "c1",
      name: "echo",
      content: "echo:A",
      ok: true,
      parentId: assistantCall.id,
    });
    const tool2 = store.append({
      role: "tool",
      toolCallId: "c2",
      name: "echo",
      content: "echo:B",
      ok: true,
      parentId: tool1.id,
    });
    const finalA = store.append({ role: "assistant", content: "都完成", parentId: tool2.id });
    const beforeBytes = readFileSync(store.file);

    // 跳到批次里的第一个 tool 节点：c2 没有结果，必须补一个占位 tool 结果（按原 call 顺序）
    store.setCurrentNode(tool1.id);
    const provider = new ScriptedProvider([[text("续聊答复"), finish("stop")]]);
    const events = await collect(runTurn({ provider, cwd: projectDir, session: store }, "从第一个工具后继续"));
    // 占位 tool_result 事件先于文本流出（与落盘顺序一致）
    expect(events[0]).toEqual({
      type: "tool_result",
      step: 0,
      toolCallId: "c2",
      name: "echo",
      ok: false,
      content: BRANCH_PENDING_TOOL_CONTENT,
    });
    const request = provider.requests[0]!;
    expect(messagePairs(request)).toEqual([
      { role: "user", content: "批量工具" },
      { role: "assistant", content: "先调两个工具" },
      { role: "tool", content: "echo:A" },
      { role: "tool", content: BRANCH_PENDING_TOOL_CONTENT },
      { role: "user", content: "从第一个工具后继续" },
    ]);
    expect(request.messages[1]).toMatchObject({
      role: "assistant",
      toolCalls: [
        { id: "c1", name: "echo", arguments: '{"text":"A"}' },
        { id: "c2", name: "echo", arguments: '{"text":"B"}' },
      ],
    });
    expect(request.messages[2]).toMatchObject({ role: "tool", toolCallId: "c1", content: "echo:A" });
    expect(request.messages[3]).toMatchObject({
      role: "tool",
      toolCallId: "c2",
      content: BRANCH_PENDING_TOOL_CONTENT,
    });
    // 分支链：assistant(c1,c2) → tool(c1) → tool(c2 占位 ok=false) → user → assistant
    const branch = store.currentBranch();
    const placeholder = branch.find(
      (record) => record.role === "tool" && record.toolCallId === "c2" && record.content === BRANCH_PENDING_TOOL_CONTENT,
    )!;
    expect(placeholder).toMatchObject({ ok: false, parentId: tool1.id });
    const userAfter = branch.find((record) => record.content === "从第一个工具后继续")!;
    expect(userAfter.parentId).toBe(placeholder.id);
    // 旧行逐字节不动；原分支（含原 tool2 ok=true 与最终答复）完整保留
    expect(readFileSync(store.file).subarray(0, beforeBytes.length).equals(beforeBytes)).toBe(true);
    expect(store.pathTo(finalA.id).map((record) => record.content)).toEqual([
      "批量工具",
      "先调两个工具",
      "echo:A",
      "echo:B",
      "都完成",
    ]);
    expect(store.pathTo(tool2.id).at(-1)).toMatchObject({ toolCallId: "c2", content: "echo:B", ok: true });

    // 跳到批次末尾的 tool 节点（结果已齐）：不补占位，请求链完整
    store.setCurrentNode(tool2.id);
    const completeProvider = new ScriptedProvider([[text("尾部继续"), finish("stop")]]);
    await collect(runTurn({ provider: completeProvider, cwd: projectDir, session: store }, "批次已齐"));
    expect(messagePairs(completeProvider.requests[0]!).map((pair) => pair.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "tool",
      "user",
    ]);
    expect(JSON.stringify(completeProvider.requests[0]!)).not.toContain(BRANCH_PENDING_TOOL_CONTENT);

    // 跳到 assistant 节点（多调用整批缺结果）：两个占位按 c1→c2 顺序追加，parentId 依次相连
    store.setCurrentNode(assistantCall.id);
    const batchProvider = new ScriptedProvider([[text("整批续聊"), finish("stop")]]);
    await collect(runTurn({ provider: batchProvider, cwd: projectDir, session: store }, "从头补工具"));
    const batchPairs = messagePairs(batchProvider.requests[0]!);
    expect(batchPairs.map((pair) => pair.role)).toEqual(["user", "assistant", "tool", "tool", "user"]);
    expect(batchPairs.filter((pair) => pair.content === BRANCH_PENDING_TOOL_CONTENT)).toHaveLength(2);
    const batchBranch = store.currentBranch();
    const placeholders = batchBranch.filter(
      (record) => record.role === "tool" && record.content === BRANCH_PENDING_TOOL_CONTENT,
    );
    expect(placeholders.map((record) => record.toolCallId)).toEqual(["c1", "c2"]);
    expect(placeholders[0]?.parentId).toBe(assistantCall.id);
    expect(placeholders[1]?.parentId).toBe(placeholders[0]?.id);
    expect(batchBranch.find((record) => record.content === "从头补工具")?.parentId).toBe(placeholders[1]?.id);
  });

  test("reloadPersonaInjection 按当前分支判断已注入：兄弟分支同内容的人设块不抑制本分支追加", () => {
    const personasDir = join(projectDir, ".sonar", "personas");
    mkdirSync(personasDir, { recursive: true });
    writeFileSync(join(personasDir, "alice.md"), "人设 V1\n", "utf8");
    const { store } = makeStore("s-persona-branch");
    const user = store.append({ role: "user", content: "问一" });
    const assistant = store.append({ role: "assistant", content: "答一", parentId: user.id });

    // 分支 A：在 assistant 下 reload → 追加 persona V1
    store.setCurrentNode(assistant.id);
    const first = reloadPersonaInjection(store, { cwd: projectDir, name: "alice" });
    expect(first.status).toBe("appended");
    if (first.status !== "appended") throw new Error("unreachable");
    const recordA = first.record;
    expect(recordA).toMatchObject({
      role: "injected",
      kind: "persona",
      label: "人设：alice",
      content: "人设 V1\n",
      parentId: assistant.id,
    });

    // 分支 B：从 assistant 另开一枝，文件内容仍相同；不能因分支 A 已有同内容块而误判 unchanged
    store.setCurrentNode(assistant.id);
    const second = reloadPersonaInjection(store, { cwd: projectDir, name: "alice" });
    expect(second.status).toBe("appended");
    if (second.status !== "appended") throw new Error("unreachable");
    expect(second.record.id).not.toBe(recordA.id);
    expect(second.record.parentId).toBe(assistant.id);
    expect(second.record.content).toBe("人设 V1\n");

    // 同一分支（当前节点已是新注入块）再次 reload：unchanged
    const third = reloadPersonaInjection(store, { cwd: projectDir, name: "alice" });
    expect(third.status).toBe("unchanged");
    if (third.status !== "unchanged") throw new Error("unreachable");
    expect(third.record.id).toBe(second.record.id);

    // 旧分支 A 的人设块仍在
    expect(store.pathTo(recordA.id).map((record) => record.content)).toEqual(["问一", "答一", "人设 V1\n"]);
  });
});

describe("会话列举 / 最近会话 / 读取既有树 / 元数据（--resume 与 /resume 共用）", () => {
  test("listSessions 按最近更新排序、带标题/消息数/分支数/当前节点；latest 取最近；loadSession 读既有树", async () => {
    const first = makeStore("s-old").store;
    first.append({ role: "user", content: "旧会话问" });
    first.append({ role: "assistant", content: "旧会话答" });
    first.setTitle("旧标题");
    await Bun.sleep(25);
    const second = makeStore("s-new").store;
    const u = second.append({ role: "user", content: "新会话问" });
    second.append({ role: "assistant", content: "新会话答" });
    second.append({ role: "user", content: "分叉问", parentId: u.id });

    const sessions = listSessions({ dataDir, cwd: projectDir });
    expect(sessions.map((session) => session.id)).toEqual(["s-new", "s-old"]);
    expect(sessions[0]).toMatchObject({
      id: "s-new",
      messageCount: 3,
      branchCount: 2,
      currentLeafId: "m-3",
    });
    expect(sessions[0]?.file).toBe(sessionFilePath({ dataDir, cwd: projectDir, sessionId: "s-new" }));
    expect(sessions[1]).toMatchObject({ id: "s-old", title: "旧标题", messageCount: 2, branchCount: 1 });

    expect(latestSessionSummary({ dataDir, cwd: projectDir })?.id).toBe("s-new");

    const loaded = loadSession({ dataDir, cwd: projectDir, sessionId: "s-old" });
    expect(loaded.id).toBe("s-old");
    expect(loaded.list().map((record) => record.content)).toEqual(["旧会话问", "旧会话答"]);
    expect(loaded.currentLeafId()).toBe("m-2");

    // 不存在 / 非法 id：中文 SessionError
    expect(() => loadSession({ dataDir, cwd: projectDir, sessionId: "s-missing" })).toThrow(SessionError);
    try {
      loadSession({ dataDir, cwd: projectDir, sessionId: "s-missing" });
    } catch (error) {
      expect((error as Error).message).toContain("未找到会话");
      expect((error as Error).message).toContain("s-missing");
    }
    expect(() => loadSession({ dataDir, cwd: projectDir, sessionId: "../../etc/passwd" })).toThrow(/非法的会话 id/);
  });

  test("损坏的会话文件在列表中以 error 呈现（不崩），loadSession 抛中文错误", () => {
    const file = writeRawSession("s-broken-tree", "{not json}\n");
    const sessions = listSessions({ dataDir, cwd: projectDir });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.id).toBe("s-broken-tree");
    expect(sessions[0]?.error).toContain("无法解析");
    expect(sessions[0]?.file).toBe(file);
    expect(() => loadSession({ dataDir, cwd: projectDir, sessionId: "s-broken-tree" })).toThrow(/无法解析/);

    writeRawSession("s-orphan-list", rawRecord({ id: "m1", parentId: "ghost" }));
    const sessions2 = listSessions({ dataDir, cwd: projectDir });
    const orphan = sessions2.find((session) => session.id === "s-orphan-list");
    expect(orphan?.error).toContain("孤立");
    expect(() => loadSession({ dataDir, cwd: projectDir, sessionId: "s-orphan-list" })).toThrow(/孤立/);
  });
});
