import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatProvider, ChatRequest, ProviderEvent, StreamChatOptions } from "@sonar/ai";
import {
  ABORTED_MESSAGE,
  ABORTED_TOOL_CONTENT,
  runTurn,
  SessionStore,
  type AgentEvent,
  type SessionRecord,
  type ToolDefinition,
} from "@sonar/core";

let tempRoot: string;
let projectDir: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-agent-abort-test-"));
  projectDir = join(tempRoot, "project");
  mkdirSync(projectDir, { recursive: true });
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`等待超时（${ms}ms）：取消后仍挂起`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function makeSession(): SessionStore {
  return new SessionStore({ dataDir: join(tempRoot, "data"), cwd: projectDir });
}

function finish(reason: string | null): ProviderEvent {
  return { type: "finish", reason };
}

function toolCallEvents(id: string, name: string, args: string): ProviderEvent[] {
  return [
    { type: "tool_call_delta", index: 0, id, name },
    { type: "tool_call_delta", index: 0, argumentsDelta: args },
  ];
}

/** 永远不 resolve 的等待（模拟忽略 signal 的慢 provider / 慢工具）。 */
function never<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

/** 脚本化 provider：不消费 signal，用来验证 runTurn 自身的取消 race。 */
class HangingStreamProvider implements ChatProvider {
  readonly model = "hanging-model";
  readonly requests: ChatRequest[] = [];
  /** 每次 streamChat 收到的 options.signal（断言 runTurn 确实把同一 signal 透传给 provider）。 */
  readonly signals: (AbortSignal | undefined)[] = [];
  private readonly mode: "hang-after-text" | "tool-then-hang";

  constructor(mode: "hang-after-text" | "tool-then-hang") {
    this.mode = mode;
  }

  async *streamChat(
    request: ChatRequest,
    options?: StreamChatOptions,
  ): AsyncGenerator<ProviderEvent, void, void> {
    this.signals.push(options?.signal);
    this.requests.push({ messages: [...request.messages], ...(request.tools !== undefined ? { tools: [...request.tools] } : {}) });
    if (this.mode === "hang-after-text") {
      yield { type: "text_delta", delta: "半截回" };
      await never<void>();
      return;
    }
    yield* toolCallEvents("call_a", "slow", '{"task":"a"}');
    yield { type: "tool_call_delta", index: 1, id: "call_b", name: "slow" };
    yield { type: "tool_call_delta", index: 1, argumentsDelta: '{"task":"b"}' };
    yield finish("tool_calls");
  }
}

function slowTool(): ToolDefinition {
  return {
    name: "slow",
    description: "永远等待的工具（用于取消测试）",
    parameters: { type: "object", properties: { task: { type: "string" } }, required: ["task"] },
    execute: () => never(),
  };
}

function assertConsistentSession(records: readonly SessionRecord[]): void {
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    const previous = records[index - 1];
    expect(record.parentId).toBe(previous === undefined ? null : previous.id);
    if (record.role === "assistant" && record.toolCalls !== undefined) {
      const resultIds = records
        .slice(index + 1)
        .filter((item) => item.role === "tool")
        .map((item) => item.toolCallId);
      for (const call of record.toolCalls) {
        expect(resultIds).toContain(call.id);
      }
    }
  }
}

describe("runTurn 取消（AbortSignal）", () => {
  test("开始前已取消：不发请求、不写会话，返回 step 0 的 aborted 事件", async () => {
    const controller = new AbortController();
    controller.abort();
    const provider = new HangingStreamProvider("hang-after-text");
    const session = makeSession();
    const events: AgentEvent[] = [];
    for await (const event of runTurn({ provider, cwd: projectDir, signal: controller.signal, session }, "你好")) {
      events.push(event);
    }
    expect(events).toEqual([{ type: "aborted", step: 0, message: ABORTED_MESSAGE }]);
    expect(provider.requests).toHaveLength(0);
    expect(session.list()).toHaveLength(0);
  });

  test("流式中途取消：立刻返回 aborted（不挂起），会话只留下用户消息，无半截 assistant", async () => {
    const controller = new AbortController();
    const provider = new HangingStreamProvider("hang-after-text");
    const session = makeSession();
    const iter = runTurn({ provider, cwd: projectDir, signal: controller.signal, session }, "你好")[
      Symbol.asyncIterator
    ]();

    const first = await withTimeout(iter.next(), 500);
    expect(first.value).toEqual({ type: "text", step: 1, delta: "半截回" });
    expect(provider.requests).toHaveLength(1);
    expect(provider.signals[0]).toBe(controller.signal);

    controller.abort();
    const second = await withTimeout(iter.next(), 500);
    expect(second.value).toEqual({ type: "aborted", step: 1, message: ABORTED_MESSAGE });
    const end = await withTimeout(iter.next(), 500);
    expect(end.done).toBe(true);

    const records = [...session.list()];
    expect(records.map((record) => record.role)).toEqual(["user"]);
    expect(records[0]!.content).toBe("你好");
    assertConsistentSession(records);
  });

  test("读取挂起期间取消：立刻返回 aborted（不挂起），且 runTurn 把同一 signal 透传给 provider.streamChat", async () => {
    const controller = new AbortController();
    const provider = new HangingStreamProvider("hang-after-text");
    const session = makeSession();
    const iter = runTurn({ provider, cwd: projectDir, signal: controller.signal, session }, "你好")[
      Symbol.asyncIterator
    ]();

    const first = await withTimeout(iter.next(), 500);
    expect(first.done).toBe(false);
    expect(first.value).toEqual({ type: "text", step: 1, delta: "半截回" });
    // signal 透传：runTurn 必须把调用方的 signal 原样交给 provider.streamChat(options)。
    expect(provider.signals).toHaveLength(1);
    expect(provider.signals[0]).toBe(controller.signal);

    // 关键时序：下一次 next() 已经挂起在 provider 的读取上（该 provider 故意不消费 signal）。
    // 取消只能靠 runTurn 自身的 raceWithAbort 脱身；否则 next() 会永远挂起。
    const pending = iter.next();
    await Bun.sleep(5);
    controller.abort();
    const next = await withTimeout(pending, 500);
    expect(next.done).toBe(false);
    expect(next.value).toEqual({ type: "aborted", step: 1, message: ABORTED_MESSAGE });
    expect((await withTimeout(iter.next(), 500)).done).toBe(true);

    const records = [...session.list()];
    expect(records.map((record) => record.role)).toEqual(["user"]);
    assertConsistentSession(records);
  });

  test("工具等待中取消：立刻返回；当前与剩余工具调用都补上已中断结果，会话链一致", async () => {
    const controller = new AbortController();
    const provider = new HangingStreamProvider("tool-then-hang");
    const session = makeSession();
    const iter = runTurn({ provider, cwd: projectDir, tools: [slowTool()], signal: controller.signal, session }, "做两件事")[
      Symbol.asyncIterator
    ]();

    expect((await withTimeout(iter.next(), 500)).value).toEqual({
      type: "tool_call",
      step: 1,
      id: "call_a",
      name: "slow",
      arguments: '{"task":"a"}',
    });
    expect((await withTimeout(iter.next(), 500)).value).toEqual({
      type: "tool_call",
      step: 1,
      id: "call_b",
      name: "slow",
      arguments: '{"task":"b"}',
    });

    // 请求下一个事件会开始执行第一个（永远等待的）工具；此时取消。
    const pendingNext = iter.next();
    await Bun.sleep(5);
    controller.abort();

    const events: AgentEvent[] = [];
    const next = await withTimeout(pendingNext, 500);
    if (next.done !== true) events.push(next.value);
    while (true) {
      const step = await withTimeout(iter.next(), 500);
      if (step.done === true) break;
      events.push(step.value);
    }

    expect(events).toEqual([
      {
        type: "tool_result",
        step: 1,
        toolCallId: "call_a",
        name: "slow",
        ok: false,
        content: ABORTED_TOOL_CONTENT,
        aborted: true,
      },
      {
        type: "tool_result",
        step: 1,
        toolCallId: "call_b",
        name: "slow",
        ok: false,
        content: ABORTED_TOOL_CONTENT,
        aborted: true,
      },
      { type: "aborted", step: 1, message: ABORTED_MESSAGE },
    ]);
    expect(provider.requests).toHaveLength(1);
    const records = [...session.list()];
    expect(records.map((record) => record.role)).toEqual(["user", "assistant", "tool", "tool"]);
    expect(records[2]!.toolCallId).toBe("call_a");
    expect(records[3]!.toolCallId).toBe("call_b");
    expect(records[2]!.content).toBe(ABORTED_TOOL_CONTENT);
    assertConsistentSession(records);
  });

  test("工具结果后、下一步请求前取消：不再请求模型，返回 aborted 且会话保持完整", async () => {
    const controller = new AbortController();
    const provider = new HangingStreamProvider("tool-then-hang");
    const fastTool: ToolDefinition = {
      ...slowTool(),
      execute: (args) => ({ ok: true, content: `tool:${String(args["task"] ?? "")}` }),
    };
    const session = makeSession();
    const iter = runTurn({ provider, cwd: projectDir, tools: [fastTool], signal: controller.signal, session }, "做两件事")[
      Symbol.asyncIterator
    ]();

    const seen: AgentEvent[] = [];
    for (let count = 0; count < 4; count += 1) {
      const next = await withTimeout(iter.next(), 500);
      expect(next.done).toBe(false);
      if (next.done !== true) seen.push(next.value);
    }
    // 真正跑出结果的工具调用不带 aborted 标记（它只属于取消时补的占位结果）。
    const results = seen.filter((event) => event.type === "tool_result");
    expect(results).toHaveLength(2);
    expect(results.every((event) => event.type === "tool_result" && event.aborted === undefined)).toBe(true);
    // 现在已收到两个 tool_result，下一步开始前（循环顶部）检查取消。
    controller.abort();
    const next = await withTimeout(iter.next(), 500);
    expect(next.done).toBe(false);
    expect(next.value).toEqual({ type: "aborted", step: 2, message: ABORTED_MESSAGE });
    expect((await withTimeout(iter.next(), 500)).done).toBe(true);

    expect(provider.requests).toHaveLength(1);
    const records = [...session.list()];
    expect(records.map((record) => record.role)).toEqual(["user", "assistant", "tool", "tool"]);
    expect(records[2]!.content).toBe("tool:a");
    expect(records[3]!.content).toBe("tool:b");
    assertConsistentSession(records);
  });

  test("04 债 ①：yield usage 之后、done 之前的窄窗命中取消 → 返回 aborted 而非 done", async () => {
    const controller = new AbortController();
    const scripted: ProviderEvent[] = [
      { type: "text_delta", delta: "完整回答" },
      { type: "usage", usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } },
      { type: "finish", reason: "stop" },
    ];
    const provider: ChatProvider = {
      model: "usage-then-finish",
      async *streamChat(): AsyncGenerator<ProviderEvent, void, void> {
        for (const event of scripted) yield event;
      },
    };
    const session = makeSession();
    const iter = runTurn({ provider, cwd: projectDir, signal: controller.signal, session }, "问一句")[
      Symbol.asyncIterator
    ]();

    const first = await withTimeout(iter.next(), 500);
    expect(first.value).toEqual({ type: "text", step: 1, delta: "完整回答" });
    const usage = await withTimeout(iter.next(), 500);
    expect(usage.value).toMatchObject({ type: "usage", step: 1 });

    // 消费方收到 usage 后立刻取消（done 还没发出）：必须走 aborted 事件。
    controller.abort();
    const after = await withTimeout(iter.next(), 500);
    expect(after.value).toEqual({ type: "aborted", step: 1, message: ABORTED_MESSAGE });
    expect((await withTimeout(iter.next(), 500)).done).toBe(true);

    const records = [...session.list()];
    expect(records.map((record) => record.role)).toEqual(["user", "assistant"]);
    assertConsistentSession(records);
  });

  test("04 债 ③：ToolContext 带可选 signal 并透传给工具；工具观察到取消后仍补「已中断」占位结果", async () => {
    const controller = new AbortController();
    const provider: ChatProvider = {
      model: "single-tool-call",
      async *streamChat() {
        yield* toolCallEvents("call_s", "watcher", "{}");
        yield finish("tool_calls");
      },
    };
    let seenSignal: AbortSignal | undefined;
    let abortNotified = false;
    const watcher: ToolDefinition = {
      name: "watcher",
      description: "等待取消的工具",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      execute: (_args, context) => {
        seenSignal = context.signal;
        return new Promise((resolve) => {
          context.signal?.addEventListener(
            "abort",
            () => {
              abortNotified = true;
              resolve({ ok: false, content: "工具自身观察到取消" });
            },
            { once: true },
          );
        });
      },
    };
    const session = makeSession();
    const iter = runTurn(
      { provider, cwd: projectDir, tools: [watcher], signal: controller.signal, session },
      "观察取消",
    )[Symbol.asyncIterator]();

    const first = await withTimeout(iter.next(), 500);
    expect(first.value).toMatchObject({ type: "tool_call", name: "watcher" });
    const pending = iter.next();
    await Bun.sleep(10);
    controller.abort();
    const next = await withTimeout(pending, 500);
    // 工具真正观察到取消（不是只取消等待）。
    expect(seenSignal).toBe(controller.signal);
    expect(abortNotified).toBe(true);
    // 会话里记录的是补偿占位（不是工具自己返回的文本）。
    expect(next.value).toEqual({
      type: "tool_result",
      step: 1,
      toolCallId: "call_s",
      name: "watcher",
      ok: false,
      content: ABORTED_TOOL_CONTENT,
      aborted: true,
    });
    expect((await withTimeout(iter.next(), 500)).value).toEqual({
      type: "aborted",
      step: 1,
      message: ABORTED_MESSAGE,
    });
    const records = [...session.list()];
    expect(records[2]).toMatchObject({ role: "tool", content: ABORTED_TOOL_CONTENT });
    assertConsistentSession(records);
  });

  test("04 债 ①（有工具调用分支）：usage 后取消仍先补「已中断」工具结果再 aborted，链合法", async () => {
    const controller = new AbortController();
    const scripted: ProviderEvent[] = [
      ...toolCallEvents("call_u1", "write", '{"path":"x.txt"}'),
      { type: "usage", usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 } },
      finish("tool_calls"),
    ];
    let streamCalls = 0;
    const provider: ChatProvider = {
      model: "usage-with-tool-call",
      async *streamChat(): AsyncGenerator<ProviderEvent, void, void> {
        streamCalls += 1;
        for (const event of scripted) yield event;
      },
    };
    const session = makeSession();
    const iter = runTurn({ provider, cwd: projectDir, signal: controller.signal, session }, "写文件")[
      Symbol.asyncIterator
    ]();

    // 先收到 usage（此时 assistant(toolCalls) 已写入会话）。
    let usageEvent: AgentEvent | undefined;
    while (true) {
      const next = await withTimeout(iter.next(), 500);
      if (next.done === true) break;
      if (next.value.type === "usage") {
        usageEvent = next.value;
        break;
      }
    }
    expect(usageEvent).toMatchObject({ type: "usage", step: 1 });

    controller.abort();
    const rest: AgentEvent[] = [];
    while (true) {
      const next = await withTimeout(iter.next(), 500);
      if (next.done === true) break;
      rest.push(next.value);
    }
    // tool_call 事件仍会先发出（卡片能落到「已中断」），随后补占位结果 + aborted。
    expect(rest.map(event => event.type)).toEqual(["tool_call", "tool_result", "aborted"]);
    expect(rest[1]).toMatchObject({
      type: "tool_result",
      toolCallId: "call_u1",
      name: "write",
      ok: false,
      content: ABORTED_TOOL_CONTENT,
      aborted: true,
    });
    expect(rest[2]).toEqual({ type: "aborted", step: 1, message: ABORTED_MESSAGE });
    expect(rest.some(event => event.type === "done")).toBe(false);
    expect(streamCalls).toBe(1);
    const records = [...session.list()];
    expect(records.map(record => record.role)).toEqual(["user", "assistant", "tool"]);
    expect(records[2]).toMatchObject({ toolCallId: "call_u1", content: ABORTED_TOOL_CONTENT });
    assertConsistentSession(records);
  });
});
