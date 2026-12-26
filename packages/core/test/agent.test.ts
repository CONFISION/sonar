import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatProvider, ChatRequest, ProviderEvent, TokenUsage } from "@sonar/ai";
import { ProviderError } from "@sonar/ai";
import {
  createReadTool,
  DEFAULT_MAX_STEPS,
  runTurn,
  SessionStore,
  type AgentEvent,
  type SessionRecord,
  type ToolDefinition,
} from "@sonar/core";

let tempRoot: string;
let projectDir: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-agent-test-"));
  projectDir = join(tempRoot, "project");
  mkdirSync(projectDir, { recursive: true });
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

type ScriptStep = readonly ProviderEvent[] | Error;

/** 脚本化假 provider：每次 streamChat 消费一段脚本，并记录收到的请求。 */
class ScriptedProvider implements ChatProvider {
  readonly model = "scripted-model";
  readonly requests: ChatRequest[] = [];
  private cursor = 0;

  constructor(private readonly script: readonly ScriptStep[]) {}

  async *streamChat(request: ChatRequest): AsyncGenerator<ProviderEvent, void, void> {
    // 快照：runTurn 会继续往 transcript 里追加消息，避免请求记录被后续步骤改写。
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
function reasoning(delta: string): ProviderEvent {
  return { type: "reasoning_delta", delta };
}
function usage(inputTokens: number, outputTokens: number): ProviderEvent {
  return { type: "usage", usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens } };
}
function finish(reason: string | null): ProviderEvent {
  return { type: "finish", reason };
}
/** 一个完整（或多片）tool_call 的流事件：id/name 先到，arguments 可按片段拆开。 */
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

function echoTool(): ToolDefinition {
  return {
    name: "echo",
    description: "回显 text 参数",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    execute: (args) => ({ ok: true, content: `echo:${String(args["text"] ?? "")}` }),
  };
}

function makeSession(): SessionStore {
  let counter = 0;
  return new SessionStore({
    dataDir: join(tempRoot, "data"),
    cwd: projectDir,
    sessionId: "s-agent-test",
    now: () => new Date("2026-12-23T10:00:00.000Z"),
    generateId: () => `m-${(counter += 1)}`,
  });
}

function readSession(file: string): SessionRecord[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as SessionRecord);
}

describe("runTurn：文本 / 思考 / 用量 / 结束", () => {
  test("一步文本流：边收边发 text 事件，usage + done，且不往请求塞隐藏 system 提示词", async () => {
    const provider = new ScriptedProvider([
      [text("你"), text("好"), usage(12, 3), finish("stop")],
    ]);
    const session = makeSession();

    const events = await collect(runTurn({ provider, cwd: projectDir, session }, "打个招呼"));

    expect(events).toEqual([
      { type: "text", step: 1, delta: "你" },
      { type: "text", step: 1, delta: "好" },
      { type: "usage", step: 1, usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 } },
      {
        type: "done",
        reason: "stop",
        steps: 1,
        usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
        sessionId: "s-agent-test",
        sessionFile: session.file,
      },
    ]);

    // 零内嵌红线：请求里只有用户消息，没有任何 system 消息（也没有工具）。
    expect(provider.requests).toHaveLength(1);
    const request = provider.requests[0] as ChatRequest;
    expect(request.messages).toEqual([{ role: "user", content: "打个招呼" }]);
    expect(request.messages.some((message) => message.role === "system")).toBe(false);
    expect(request.tools).toBeUndefined();

    // 会话：user → assistant，线性 parentId 链。
    const records = readSession(session.file);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ id: "m-1", parentId: null, role: "user", content: "打个招呼" });
    expect(records[1]).toMatchObject({
      id: "m-2",
      parentId: "m-1",
      role: "assistant",
      content: "你好",
      usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
      finishReason: "stop",
    });
  });

  test("思考增量转成 thinking 事件，不进 assistant 文本", async () => {
    const provider = new ScriptedProvider([
      [reasoning("想一想"), text("答"), finish("stop")],
    ]);
    const session = makeSession();

    const events = await collect(runTurn({ provider, cwd: projectDir, session }, "问题"));
    expect(events.map((event) => event.type)).toEqual(["thinking", "text", "done"]);
    expect(events[0]).toEqual({ type: "thinking", step: 1, delta: "想一想" });

    const records = readSession(session.file);
    expect(records[1]?.content).toBe("答");
  });

  test("没有 session 时也能跑，done 不带 sessionId / sessionFile", async () => {
    const provider = new ScriptedProvider([[text("ok"), finish("stop")]]);
    const events = await collect(runTurn({ provider, cwd: projectDir }, "hi"));
    const done = events.at(-1);
    expect(done).toMatchObject({ type: "done", reason: "stop", steps: 1 });
    expect(done).not.toHaveProperty("sessionId");
    expect(done).not.toHaveProperty("sessionFile");
  });
});

describe("runTurn：工具调用与多步循环", () => {
  test("单 tool_call（参数分片）：执行工具 → 追加 tool 结果 → 续跑出最终答复", async () => {
    writeFileSync(join(projectDir, "README.md"), "README 内容\n", "utf8");
    const provider = new ScriptedProvider([
      [
        ...toolCallEvents(0, "call_1", "read", ['{"pa', 'th":"README.md"}']),
        finish("tool_calls"),
      ],
      [text("总结："), text("README 内容"), usage(20, 4), finish("stop")],
    ]);
    const session = makeSession();

    const events = await collect(
      runTurn({ provider, cwd: projectDir, tools: [createReadTool()], session }, "读一下 README 并总结"),
    );

    expect(events.map((event) => event.type)).toEqual([
      "tool_call",
      "tool_result",
      "text",
      "text",
      "usage",
      "done",
    ]);
    expect(events[0]).toEqual({
      type: "tool_call",
      step: 1,
      id: "call_1",
      name: "read",
      arguments: '{"path":"README.md"}',
    });
    expect(events[1]).toEqual({
      type: "tool_result",
      step: 1,
      toolCallId: "call_1",
      name: "read",
      ok: true,
      content: "README 内容",
    });
    expect(events.at(-1)).toMatchObject({ type: "done", reason: "stop", steps: 2 });

    // 第二次请求带上了 assistant(tool_calls) 与 role=tool 的 tool_call_id 消息。
    expect(provider.requests).toHaveLength(2);
    const second = provider.requests[1] as ChatRequest;
    expect(second.messages).toEqual([
      { role: "user", content: "读一下 README 并总结" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call_1", name: "read", arguments: '{"path":"README.md"}' }],
      },
      { role: "tool", toolCallId: "call_1", name: "read", content: "README 内容" },
    ]);
    // 工具定义只发 schema（不含 execute）。
    expect(second.tools).toEqual([
      {
        name: "read",
        description: expect.any(String),
        parameters: expect.any(Object),
      },
    ]);
    expect(second.tools?.[0]).not.toHaveProperty("execute");

    // 会话落盘链：user → assistant(toolCalls) → tool(toolCallId) → assistant(最终)。
    const records = readSession(session.file);
    expect(records.map((record) => record.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(records.map((record) => record.id)).toEqual(["m-1", "m-2", "m-3", "m-4"]);
    expect(records.map((record) => record.parentId)).toEqual([null, "m-1", "m-2", "m-3"]);
    expect(records[1]?.toolCalls).toEqual([{ id: "call_1", name: "read", arguments: '{"path":"README.md"}' }]);
    expect(records[1]?.finishReason).toBe("tool_calls");
    expect(records[2]).toMatchObject({ role: "tool", toolCallId: "call_1", name: "read", content: "README 内容" });
    expect(records[3]).toMatchObject({ role: "assistant", content: "总结：README 内容", finishReason: "stop" });
  });

  test("一轮内多个 tool_call：按 index 顺序聚合、逐个执行并保持消息顺序", async () => {
    const provider = new ScriptedProvider([
      [
        ...toolCallEvents(1, "call_b", "echo", ['{"text":"B"}']),
        ...toolCallEvents(0, "call_a", "echo", ['{"text":"A"}']),
        finish("tool_calls"),
      ],
      [text("都做完了"), finish("stop")],
    ]);
    const session = makeSession();

    const events = await collect(
      runTurn({ provider, cwd: projectDir, tools: [echoTool()], session }, "两个都做"),
    );

    expect(events.filter((event) => event.type === "tool_call").map((event) => event["id"])).toEqual([
      "call_a",
      "call_b",
    ]);
    expect(events.filter((event) => event.type === "tool_result").map((event) => event["content"])).toEqual([
      "echo:A",
      "echo:B",
    ]);

    const second = provider.requests[1] as ChatRequest;
    expect(second.messages.map((message) => message.role)).toEqual(["user", "assistant", "tool", "tool"]);
    const assistant = second.messages[1];
    expect(assistant).toMatchObject({
      role: "assistant",
      toolCalls: [
        { id: "call_a", name: "echo", arguments: '{"text":"A"}' },
        { id: "call_b", name: "echo", arguments: '{"text":"B"}' },
      ],
    });
    const toolMessages = second.messages.slice(2);
    expect(toolMessages[0]).toMatchObject({ role: "tool", toolCallId: "call_a", content: "echo:A" });
    expect(toolMessages[1]).toMatchObject({ role: "tool", toolCallId: "call_b", content: "echo:B" });

    const records = readSession(session.file);
    expect(records.map((record) => record.role)).toEqual(["user", "assistant", "tool", "tool", "assistant"]);
    expect(records.map((record) => record.parentId)).toEqual([null, "m-1", "m-2", "m-3", "m-4"]);
  });

  test("三步链路（连续两次工具调用）累计用量并保持线性 parentId", async () => {
    const provider = new ScriptedProvider([
      [...toolCallEvents(0, "c1", "echo", ['{"text":"1"}']), usage(10, 2), finish("tool_calls")],
      [...toolCallEvents(0, "c2", "echo", ['{"text":"2"}']), usage(20, 4), finish("tool_calls")],
      [text("完成"), usage(30, 6), finish("stop")],
    ]);
    const session = makeSession();

    const events = await collect(runTurn({ provider, cwd: projectDir, tools: [echoTool()], session }, "三步"));
    const done = events.at(-1);
    expect(done).toEqual({
      type: "done",
      reason: "stop",
      steps: 3,
      usage: { inputTokens: 60, outputTokens: 12, totalTokens: 72 },
      sessionId: "s-agent-test",
      sessionFile: session.file,
    });
    const records = readSession(session.file);
    expect(records.map((record) => record.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
      "tool",
      "assistant",
    ]);
    for (let index = 1; index < records.length; index += 1) {
      expect(records[index]?.parentId).toBe(records[index - 1]?.id);
    }
  });

  test("达到 maxSteps 上限：发 error(code=max_steps) 并停止，不再执行工具", async () => {
    const looping: ProviderEvent[] = [...toolCallEvents(0, "c1", "echo", ['{"text":"x"}']), finish("tool_calls")];
    const provider = new ScriptedProvider([looping, looping, looping]);
    const tool = echoTool();
    let executed = 0;
    const countingTool: ToolDefinition = {
      ...tool,
      execute: (args, context) => {
        executed += 1;
        return tool.execute(args, context);
      },
    };
    const session = makeSession();

    const events = await collect(
      runTurn({ provider, cwd: projectDir, tools: [countingTool], session, maxSteps: 2 }, "死循环"),
    );

    expect(provider.requests).toHaveLength(2);
    expect(executed).toBe(1);
    expect(events.at(-1)).toEqual({
      type: "error",
      code: "max_steps",
      step: 2,
      message: "已达到最大步数（2），模型仍在请求工具调用，回合中止。",
    });
    expect(events.some((event) => event.type === "done")).toBe(false);
    // 第 2 步的 tool_call 也不发事件（不会出现没有结果的悬空调用）。
    expect(events.filter((event) => event.type === "tool_call")).toHaveLength(1);
    expect(DEFAULT_MAX_STEPS).toBe(20);
  });

  test("模型不给 tool_call id 时兜底生成稳定 id", async () => {
    const provider = new ScriptedProvider([
      [{ type: "tool_call_delta", index: 0, name: "echo", argumentsDelta: '{"text":"x"}' }, finish("tool_calls")],
      [text("ok"), finish("stop")],
    ]);
    const session = makeSession();
    const events = await collect(runTurn({ provider, cwd: projectDir, tools: [echoTool()], session }, "hi"));
    expect(events.find((event) => event.type === "tool_call")).toMatchObject({ id: "call_1_0" });
  });

  test("兼容端点每个参数分片都重复带 name：只取首个非空 name，不累加（readreadread 回归）", async () => {
    const provider = new ScriptedProvider([
      [
        // 第一片只有 id 与部分参数；第二片才带 name；第三片再次重复 name。
        { type: "tool_call_delta", index: 0, id: "call_1", argumentsDelta: '{"text":' },
        { type: "tool_call_delta", index: 0, name: "echo", argumentsDelta: '"重复"' },
        { type: "tool_call_delta", index: 0, name: "echo", argumentsDelta: "}" },
        finish("tool_calls"),
      ],
      [text("好了"), finish("stop")],
    ]);
    const events = await collect(runTurn({ provider, cwd: projectDir, tools: [echoTool()] }, "重复 name"));

    expect(events.find((event) => event.type === "tool_call")).toEqual({
      type: "tool_call",
      step: 1,
      id: "call_1",
      name: "echo",
      arguments: '{"text":"重复"}',
    });
    const result = events.find((event) => event.type === "tool_result");
    expect(result).toMatchObject({ name: "echo", ok: true, content: "echo:重复" });
    expect(events.at(-1)).toMatchObject({ type: "done", reason: "stop", steps: 2 });
  });
});

describe("runTurn：错误路径", () => {
  test("provider 抛错 → error 事件（带分类 code），不落 assistant 消息，不发 done", async () => {
    const provider = new ScriptedProvider([
      new ProviderError("http", "模型接口返回错误：HTTP 500 Internal Server Error（http://x）\n响应摘要：boom", {
        status: 500,
      }),
    ]);
    const session = makeSession();

    const events = await collect(runTurn({ provider, cwd: projectDir, session }, "会失败"));

    expect(events).toEqual([
      {
        type: "error",
        code: "provider_http",
        step: 1,
        message: "模型接口返回错误：HTTP 500 Internal Server Error（http://x）\n响应摘要：boom",
      },
    ]);
    const records = readSession(session.file);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ role: "user", content: "会失败" });
  });

  test("非 ProviderError 的异常也转成 error 事件", async () => {
    const provider = new ScriptedProvider([new Error("意外错误")]);
    const events = await collect(runTurn({ provider, cwd: projectDir }, "x"));
    expect(events).toEqual([{ type: "error", code: "provider_error", step: 1, message: "意外错误" }]);
  });

  test("未知工具 / 坏 JSON 参数 / 工具抛异常：都变成 ok=false 的工具结果继续回合", async () => {
    const throwingTool: ToolDefinition = {
      name: "boom",
      description: "总是抛错",
      parameters: { type: "object" },
      execute: () => {
        throw new Error("炸了");
      },
    };
    const provider = new ScriptedProvider([
      [
        ...toolCallEvents(0, "c1", "nope", ["{}"]),
        ...toolCallEvents(1, "c2", "boom", ["{}"]),
        ...toolCallEvents(2, "c3", "read", ["{not-json"]),
        finish("tool_calls"),
      ],
      [text("处理完了"), finish("stop")],
    ]);
    const session = makeSession();

    const events = await collect(
      runTurn({ provider, cwd: projectDir, tools: [createReadTool(), throwingTool], session }, "各种错误"),
    );
    const results = events.filter((event) => event.type === "tool_result");
    expect(results).toHaveLength(3);
    expect(results[0]).toMatchObject({ toolCallId: "c1", ok: false });
    expect(results[0]?.["content"]).toContain("未知工具：nope");
    expect(results[0]?.["content"]).toContain("read");
    expect(results[1]).toMatchObject({ toolCallId: "c2", ok: false });
    expect(results[1]?.["content"]).toContain("工具执行出错");
    expect(results[1]?.["content"]).toContain("炸了");
    expect(results[2]).toMatchObject({ toolCallId: "c3", ok: false });
    expect(results[2]?.["content"]).toContain("不是合法的 JSON");
    expect(events.at(-1)).toMatchObject({ type: "done", reason: "stop", steps: 2 });

    // 失败结果也作为 tool 消息送回模型并落盘。
    const second = provider.requests[1] as ChatRequest;
    expect(second.messages.filter((message) => message.role === "tool")).toHaveLength(3);
    expect(readSession(session.file).map((record) => record.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "tool",
      "tool",
      "assistant",
    ]);
  });

  test("工具失败结果照常送回模型，read 缺失文件不崩", async () => {
    const provider = new ScriptedProvider([
      [...toolCallEvents(0, "c1", "read", ['{"path":"no-such-file.txt"}']), finish("tool_calls")],
      [text("文件不存在"), finish("stop")],
    ]);
    const events = await collect(
      runTurn({ provider, cwd: projectDir, tools: [createReadTool()] }, "读一个不存在的文件"),
    );
    const result = events.find((event) => event.type === "tool_result");
    expect(result).toMatchObject({ ok: false });
    expect(result?.["content"]).toContain("文件不存在");
    expect(events.at(-1)).toMatchObject({ type: "done", reason: "stop", steps: 2 });
  });

  test("非法 maxSteps 直接抛 RangeError（不消耗 provider）", async () => {
    const provider = new ScriptedProvider([]);
    await expect(collect(runTurn({ provider, cwd: projectDir, maxSteps: 0 }, "x"))).rejects.toThrow(RangeError);
    expect(provider.requests).toHaveLength(0);
  });
});

test("工具流里 usage 也累计到 done 的 usage", async () => {
  const provider = new ScriptedProvider([
    [...toolCallEvents(0, "c1", "echo", ['{"text":"hi"}']), usage(5, 1), finish("tool_calls")],
    [text("end"), usage(7, 2), finish("stop")],
  ]);
  const events = await collect(runTurn({ provider, cwd: projectDir, tools: [echoTool()] }, "x"));
  const usageEvents = events.filter((event) => event.type === "usage") as Array<Extract<AgentEvent, { type: "usage" }>>;
  expect(usageEvents.map((event) => event.step)).toEqual([1, 2]);
  const done = events.at(-1) as Extract<AgentEvent, { type: "done" }>;
  const expected: TokenUsage = { inputTokens: 12, outputTokens: 3, totalTokens: 15 };
  expect(done.usage).toEqual(expected);
});
