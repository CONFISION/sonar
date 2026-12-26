import { describe, expect, test } from "bun:test";
import {
  buildAnthropicMessagesRequest,
  createAnthropicProvider,
  DEFAULT_ANTHROPIC_MAX_TOKENS,
  DEFAULT_ANTHROPIC_VERSION,
  mapAnthropicStopReason,
  parseAnthropicMessagesStream,
  ProviderError,
  resolveAnthropicMessagesUrl,
  toAnthropicMessages,
  type ChatMessage,
  type FetchLike,
  type ProviderEvent,
} from "@sonar/ai";

function chunksOf(lines: string[]): AsyncGenerator<string, void, void> {
  return (async function* () {
    for (const line of lines) yield line;
  })();
}

/** 真实 Anthropic 流同时带 event: 行与 data.type；这里两者都发，模拟线上格式。 */
function eventLine(payload: Record<string, unknown>): string {
  const name = typeof payload["type"] === "string" ? payload["type"] : "message";
  return `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;
}

async function collectEvents(lines: string[]): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of parseAnthropicMessagesStream(chunksOf(lines))) events.push(event);
  return events;
}

function messageStart(usage?: Record<string, number>): string {
  return eventLine({
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-sonnet",
      content: [],
      ...(usage === undefined ? {} : { usage }),
    },
  });
}

describe("Anthropic URL 与请求体", () => {
  test("baseUrl → messages URL：追加 /v1/messages，容忍尾部斜杠与已写全路径", () => {
    expect(resolveAnthropicMessagesUrl("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080/v1/messages");
    expect(resolveAnthropicMessagesUrl("http://127.0.0.1:8080/")).toBe("http://127.0.0.1:8080/v1/messages");
    expect(resolveAnthropicMessagesUrl("http://127.0.0.1:8080///")).toBe("http://127.0.0.1:8080/v1/messages");
    expect(resolveAnthropicMessagesUrl("http://127.0.0.1:8080/v1/messages")).toBe(
      "http://127.0.0.1:8080/v1/messages",
    );
    expect(resolveAnthropicMessagesUrl("http://127.0.0.1:8080/v1/messages/")).toBe(
      "http://127.0.0.1:8080/v1/messages",
    );
    expect(resolveAnthropicMessagesUrl("http://127.0.0.1:8080/v1")).toBe("http://127.0.0.1:8080/v1/messages");
    expect(resolveAnthropicMessagesUrl("http://127.0.0.1:8080/v1/")).toBe("http://127.0.0.1:8080/v1/messages");
    expect(resolveAnthropicMessagesUrl("  https://api.anthropic.example  ")).toBe(
      "https://api.anthropic.example/v1/messages",
    );
  });

  test("消息映射：system 单独、assistant tool_use、tool_result、无隐藏 system", () => {
    const converted = toAnthropicMessages([
      { role: "system", content: "你是声呐" },
      { role: "user", content: "读一下 README" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call_1", name: "read", arguments: '{"path":"README.md"}' }],
      },
      { role: "tool", toolCallId: "call_1", name: "read", content: "文件内容" },
      { role: "assistant", content: "总结如下" },
    ]);

    expect(converted).toEqual({
      system: "你是声呐",
      messages: [
        { role: "user", content: "读一下 README" },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "call_1", name: "read", input: { path: "README.md" } }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "call_1", content: "文件内容" }],
        },
        { role: "assistant", content: "总结如下" },
      ],
    });

    const noSystem = toAnthropicMessages([{ role: "user", content: "hi" }]);
    expect(noSystem.system).toBeUndefined();
    expect(Object.keys(noSystem)).not.toContain("system");
    expect(noSystem.messages).toEqual([{ role: "user", content: "hi" }]);
  });

  test("空 assistant（content 为空且无 toolCalls）整条跳过；带 toolCalls 的空文本 assistant 仍输出 tool_use", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "q" },
      { role: "assistant", content: "" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call_1", name: "read", arguments: '{"path":"a.txt"}' }],
      },
      { role: "user", content: "next" },
    ];
    expect(toAnthropicMessages(messages).messages).toEqual([
      { role: "user", content: "q" },
      { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "read", input: { path: "a.txt" } }] },
      { role: "user", content: "next" },
    ]);
    expect(toAnthropicMessages([{ role: "assistant", content: "" }]).messages).toEqual([]);
  });

  test("assistant 文本 + 多个 toolCalls 保留顺序；多个 tool_result 合并进同一条 user 消息；多个 system 拼接", () => {
    const converted = toAnthropicMessages([
      { role: "system", content: "第一段" },
      { role: "system", content: "第二段" },
      { role: "user", content: "看看文件" },
      {
        role: "assistant",
        content: "先看看",
        toolCalls: [
          { id: "c1", name: "read", arguments: '{"path":"a.txt"}' },
          { id: "c2", name: "glob", arguments: '{"pattern":"*.ts"}' },
        ],
      },
      { role: "tool", toolCallId: "c1", name: "read", content: "A" },
      { role: "tool", toolCallId: "c2", name: "glob", content: "B" },
    ]);

    expect(converted.system).toBe("第一段\n\n第二段");
    expect(converted.messages).toEqual([
      { role: "user", content: "看看文件" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "先看看" },
          { type: "tool_use", id: "c1", name: "read", input: { path: "a.txt" } },
          { type: "tool_use", id: "c2", name: "glob", input: { pattern: "*.ts" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "c1", content: "A" },
          { type: "tool_result", tool_use_id: "c2", content: "B" },
        ],
      },
    ]);
  });

  test("assistant 非法 arguments 兜底为空 input 对象；空 arguments 也是 {}", () => {
    const converted = toAnthropicMessages([
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "c1", name: "read", arguments: "{broken" },
          { id: "c2", name: "read", arguments: "" },
          { id: "c3", name: "read", arguments: "[1,2]" },
        ],
      },
    ]);
    expect(converted.messages).toEqual([
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "c1", name: "read", input: {} },
          { type: "tool_use", id: "c2", name: "read", input: {} },
          { type: "tool_use", id: "c3", name: "read", input: {} },
        ],
      },
    ]);
  });

  test("请求体包含 model / max_tokens / stream / messages / system / tools(input_schema)，无工具时省略 tools", () => {
    const body = buildAnthropicMessagesRequest("claude-sonnet", {
      messages: [
        { role: "system", content: "系统提示" },
        { role: "user", content: "hi" },
      ],
      tools: [{ name: "read", description: "读文件", parameters: { type: "object", required: ["path"] } }],
    });

    expect(body).toEqual({
      model: "claude-sonnet",
      max_tokens: DEFAULT_ANTHROPIC_MAX_TOKENS,
      stream: true,
      system: "系统提示",
      messages: [{ role: "user", content: "hi" }],
      tools: [
        {
          name: "read",
          description: "读文件",
          input_schema: { type: "object", required: ["path"] },
        },
      ],
    });

    const customMax = buildAnthropicMessagesRequest(
      "m",
      { messages: [{ role: "user", content: "hi" }] },
      { maxTokens: 1024 },
    );
    expect(customMax["max_tokens"]).toBe(1024);
    expect(Object.keys(customMax)).not.toContain("tools");
    expect(Object.keys(customMax)).not.toContain("system");

    // 无隐藏 system：不含 system 消息时请求体里绝不存在 system 字段。
    expect(JSON.stringify(customMax)).not.toContain("system");
  });

  test("stop_reason 映射：end_turn→stop、max_tokens→length、tool_use→tool_use、未知透传、缺失 null", () => {
    expect(mapAnthropicStopReason("end_turn")).toBe("stop");
    expect(mapAnthropicStopReason("stop_sequence")).toBe("stop");
    expect(mapAnthropicStopReason("max_tokens")).toBe("length");
    expect(mapAnthropicStopReason("tool_use")).toBe("tool_use");
    expect(mapAnthropicStopReason("refusal")).toBe("refusal");
    expect(mapAnthropicStopReason("future_reason")).toBe("future_reason");
    expect(mapAnthropicStopReason(null)).toBeNull();
    expect(mapAnthropicStopReason(undefined)).toBeNull();
    expect(mapAnthropicStopReason("")).toBeNull();
  });
});

describe("Anthropic SSE 解析（parseAnthropicMessagesStream）", () => {
  test("文本增量 + usage（message_start input / message_delta output）+ finish(end_turn→stop)", async () => {
    const events = await collectEvents([
      messageStart({ input_tokens: 11, output_tokens: 1 }),
      eventLine({
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      }),
      eventLine({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "你好" } }),
      eventLine({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "，世界" } }),
      eventLine({ type: "content_block_stop", index: 0 }),
      eventLine({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } }),
      eventLine({ type: "message_stop" }),
    ]);

    expect(events).toEqual([
      { type: "text_delta", delta: "你好" },
      { type: "text_delta", delta: "，世界" },
      { type: "usage", usage: { inputTokens: 11, outputTokens: 7, totalTokens: 18 } },
      { type: "finish", reason: "stop" },
    ]);
  });

  test("thinking_delta → reasoning_delta；max_tokens → finish length", async () => {
    const events = await collectEvents([
      messageStart({ input_tokens: 3 }),
      eventLine({
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "" },
      }),
      eventLine({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "先想" } }),
      eventLine({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "再想" } }),
      eventLine({ type: "content_block_stop", index: 0 }),
      eventLine({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }),
      eventLine({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "答案" } }),
      eventLine({ type: "content_block_stop", index: 1 }),
      eventLine({ type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 4 } }),
      eventLine({ type: "message_stop" }),
    ]);

    expect(events).toEqual([
      { type: "reasoning_delta", delta: "先想" },
      { type: "reasoning_delta", delta: "再想" },
      { type: "text_delta", delta: "答案" },
      { type: "usage", usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 } },
      { type: "finish", reason: "length" },
    ]);
  });

  test("tool_use：多个 content block index 各自保留 id/name 与 input_json_delta 参数分片", async () => {
    const events = await collectEvents([
      messageStart({ input_tokens: 5 }),
      eventLine({
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "toolu_a", name: "read", input: {} },
      }),
      eventLine({
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: '{"pa' },
      }),
      eventLine({
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: 'th":"a.txt"}' },
      }),
      eventLine({ type: "content_block_stop", index: 1 }),
      eventLine({
        type: "content_block_start",
        index: 2,
        content_block: { type: "tool_use", id: "toolu_b", name: "glob", input: {} },
      }),
      eventLine({
        type: "content_block_delta",
        index: 2,
        delta: { type: "input_json_delta", partial_json: '{"pattern"' },
      }),
      eventLine({
        type: "content_block_delta",
        index: 2,
        delta: { type: "input_json_delta", partial_json: ':"*.ts"}' },
      }),
      eventLine({ type: "content_block_stop", index: 2 }),
      eventLine({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } }),
      eventLine({ type: "message_stop" }),
    ]);

    expect(events).toEqual([
      { type: "tool_call_delta", index: 1, id: "toolu_a", name: "read" },
      { type: "tool_call_delta", index: 1, argumentsDelta: '{"pa' },
      { type: "tool_call_delta", index: 1, argumentsDelta: 'th":"a.txt"}' },
      { type: "tool_call_delta", index: 2, id: "toolu_b", name: "glob" },
      { type: "tool_call_delta", index: 2, argumentsDelta: '{"pattern"' },
      { type: "tool_call_delta", index: 2, argumentsDelta: ':"*.ts"}' },
      { type: "usage", usage: { inputTokens: 5, outputTokens: 9, totalTokens: 14 } },
      { type: "finish", reason: "tool_use" },
    ]);
  });

  test("input_json_delta 缺 index / 非数字 index 被忽略（不归到 block 0），合法 index 仍按 index 拼接", async () => {
    const events = await collectEvents([
      messageStart({ input_tokens: 3 }),
      eventLine({
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_0", name: "read", input: {} },
      }),
      eventLine({
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "toolu_1", name: "glob", input: {} },
      }),
      // 缺 index：不能回退到 block 0。
      eventLine({ type: "content_block_delta", delta: { type: "input_json_delta", partial_json: '{"leak":1}' } }),
      // index 非数字 / null / 负数：同样忽略。
      eventLine({
        type: "content_block_delta",
        index: "0",
        delta: { type: "input_json_delta", partial_json: '{"leak":2}' },
      }),
      eventLine({
        type: "content_block_delta",
        index: null,
        delta: { type: "input_json_delta", partial_json: '{"leak":3}' },
      }),
      eventLine({
        type: "content_block_delta",
        index: -1,
        delta: { type: "input_json_delta", partial_json: '{"leak":4}' },
      }),
      // 合法 index 仍按各自 index 拼接。
      eventLine({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path"' } }),
      eventLine({
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: '{"pattern"' },
      }),
      eventLine({
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: ':"a.txt"}' },
      }),
      eventLine({
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: ':"*.ts"}' },
      }),
      eventLine({ type: "content_block_stop", index: 0 }),
      eventLine({ type: "content_block_stop", index: 1 }),
      eventLine({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 6 } }),
      eventLine({ type: "message_stop" }),
    ]);

    expect(events).toEqual([
      { type: "tool_call_delta", index: 0, id: "toolu_0", name: "read" },
      { type: "tool_call_delta", index: 1, id: "toolu_1", name: "glob" },
      { type: "tool_call_delta", index: 0, argumentsDelta: '{"path"' },
      { type: "tool_call_delta", index: 1, argumentsDelta: '{"pattern"' },
      { type: "tool_call_delta", index: 0, argumentsDelta: ':"a.txt"}' },
      { type: "tool_call_delta", index: 1, argumentsDelta: ':"*.ts"}' },
      { type: "usage", usage: { inputTokens: 3, outputTokens: 6, totalTokens: 9 } },
      { type: "finish", reason: "tool_use" },
    ]);
  });

  test("ping 与未知事件 / 未知 content block 被忽略；payload 缺 type 时回退 event 名", async () => {
    const events = await collectEvents([
      messageStart({ input_tokens: 2 }),
      eventLine({ type: "ping" }),
      "event: future_event\ndata: {\"type\":\"future_event\",\"x\":1}\n\n",
      "event: message_start\ndata: {\"message\":{\"usage\":{\"input_tokens\":2}}}\n\n",
      eventLine({
        type: "content_block_start",
        index: 0,
        content_block: { type: "redacted_thinking", data: "xxx" },
      }),
      eventLine({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } }),
      "event: content_block_delta\ndata: {\"index\":1,\"delta\":{\"text\":\"文本\"}}\n\n",
      eventLine({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }),
      eventLine({ type: "message_stop" }),
      eventLine({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "不应读取" } }),
    ]);

    expect(events).toEqual([
      { type: "text_delta", delta: "文本" },
      { type: "usage", usage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 } },
      { type: "finish", reason: "stop" },
    ]);
  });

  test("无 message_stop 时流结束仍发 finish(null)；无 usage 时只发 finish", async () => {
    const events = await collectEvents([
      messageStart(),
      eventLine({ type: "content_block_start", index: 0, content_block: { type: "text", text: "开" } }),
      eventLine({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "始" } }),
    ]);
    expect(events).toEqual([
      { type: "text_delta", delta: "开" },
      { type: "text_delta", delta: "始" },
      { type: "finish", reason: null },
    ]);
  });

  test("content_block_start 带非空初始文本/思考时也透传", async () => {
    const events = await collectEvents([
      messageStart({ input_tokens: 1 }),
      eventLine({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "想" } }),
      eventLine({ type: "content_block_start", index: 1, content_block: { type: "text", text: "答" } }),
      eventLine({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }),
      eventLine({ type: "message_stop" }),
    ]);
    expect(events).toEqual([
      { type: "reasoning_delta", delta: "想" },
      { type: "text_delta", delta: "答" },
      { type: "usage", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
      { type: "finish", reason: "stop" },
    ]);
  });

  test("流内 error 事件抛 ProviderError(kind=stream)，含错误类型与消息", async () => {
    let caught: unknown;
    try {
      await collectEvents([
        messageStart({ input_tokens: 2 }),
        eventLine({
          type: "error",
          error: { type: "overloaded_error", message: "Overloaded" },
        }),
      ]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    const error = caught as ProviderError;
    expect(error.kind).toBe("stream");
    expect(error.message).toContain("流内返回错误");
    expect(error.message).toContain("Overloaded");
    expect(error.message).toContain("overloaded_error");
  });

  test("坏 JSON / 非对象 JSON / 空流都抛 ProviderError(kind=stream)", async () => {
    for (const lines of [["data: {not json\n\n"], ["data: [1,2]\n\n"], []]) {
      let caught: unknown;
      try {
        await collectEvents(lines);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ProviderError);
      expect((caught as ProviderError).kind).toBe("stream");
    }

    let caught: unknown;
    try {
      await collectEvents(["data: {not json\n\n"]);
    } catch (error) {
      caught = error;
    }
    expect((caught as ProviderError).message).toContain("不是合法的 JSON");

    let empty: unknown;
    try {
      await collectEvents([]);
    } catch (error) {
      empty = error;
    }
    expect((empty as ProviderError).message).toContain("空的流式响应");
  });
});

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

function sseResponse(chunks: string[], status = 200, statusText = ""): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, { status, statusText, headers: { "content-type": "text/event-stream" } });
}

describe("createAnthropicProvider（注入假 fetch）", () => {
  const SECRET = "sk-ant-test-secret-0123456789";

  test("POST {baseUrl}/v1/messages，带 x-api-key 与 anthropic-version，流式事件透传", async () => {
    const captured: CapturedRequest[] = [];
    const fakeFetch: FetchLike = async (url, init) => {
      captured.push({ url, method: init.method, headers: init.headers, body: init.body });
      return sseResponse([
        messageStart({ input_tokens: 9, output_tokens: 1 }),
        eventLine({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        }),
        eventLine({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "收到" } }),
        eventLine({ type: "content_block_stop", index: 0 }),
        eventLine({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }),
        eventLine({ type: "message_stop" }),
      ]);
    };

    const provider = createAnthropicProvider({
      model: "claude-sonnet",
      baseUrl: "http://127.0.0.1:9999",
      apiKey: SECRET,
      fetch: fakeFetch,
    });
    expect(provider.model).toBe("claude-sonnet");

    const events: ProviderEvent[] = [];
    for await (const event of provider.streamChat({ messages: [{ role: "user", content: "你好" }] })) {
      events.push(event);
    }

    expect(events).toEqual([
      { type: "text_delta", delta: "收到" },
      { type: "usage", usage: { inputTokens: 9, outputTokens: 3, totalTokens: 12 } },
      { type: "finish", reason: "stop" },
    ]);

    expect(captured).toHaveLength(1);
    const request = captured[0] as CapturedRequest;
    expect(request.url).toBe("http://127.0.0.1:9999/v1/messages");
    expect(request.method).toBe("POST");
    expect(request.headers["content-type"]).toBe("application/json");
    expect(request.headers["x-api-key"]).toBe(SECRET);
    expect(request.headers["anthropic-version"]).toBe(DEFAULT_ANTHROPIC_VERSION);
    expect(request.headers["authorization"]).toBeUndefined();
    const body = JSON.parse(request.body) as Record<string, unknown>;
    expect(body["model"]).toBe("claude-sonnet");
    expect(body["stream"]).toBe(true);
    expect(body["max_tokens"]).toBe(DEFAULT_ANTHROPIC_MAX_TOKENS);
    expect(body["messages"]).toEqual([{ role: "user", content: "你好" }]);
    expect(body["system"]).toBeUndefined();
  });

  test("自定义 anthropicVersion 与 maxTokens 生效；baseUrl 已写全 /v1/messages 时不再重复追加", async () => {
    const captured: CapturedRequest[] = [];
    const fakeFetch: FetchLike = async (url, init) => {
      captured.push({ url, method: init.method, headers: init.headers, body: init.body });
      return sseResponse([eventLine({ type: "message_stop" })]);
    };
    const provider = createAnthropicProvider({
      model: "m",
      baseUrl: "http://127.0.0.1:9999/v1/messages/",
      apiKey: "k",
      anthropicVersion: "2024-01-01",
      maxTokens: 1024,
      fetch: fakeFetch,
    });
    const events: ProviderEvent[] = [];
    for await (const event of provider.streamChat({ messages: [{ role: "user", content: "hi" }] })) {
      events.push(event);
    }
    expect(events).toEqual([{ type: "finish", reason: null }]);
    const request = captured[0] as CapturedRequest;
    expect(request.url).toBe("http://127.0.0.1:9999/v1/messages");
    expect(request.headers["anthropic-version"]).toBe("2024-01-01");
    const body = JSON.parse(request.body) as Record<string, unknown>;
    expect(body["max_tokens"]).toBe(1024);
  });

  test("工具调用 + 工具结果完整回合的请求映射（tools input_schema、assistant tool_use、tool_result）", async () => {
    const captured: CapturedRequest[] = [];
    const fakeFetch: FetchLike = async (url, init) => {
      captured.push({ url, method: init.method, headers: init.headers, body: init.body });
      return sseResponse([eventLine({ type: "message_stop" })]);
    };
    const provider = createAnthropicProvider({
      model: "m",
      baseUrl: "http://127.0.0.1:9999",
      apiKey: SECRET,
      fetch: fakeFetch,
    });
    for await (const _event of provider.streamChat({
      messages: [
        { role: "system", content: "系统" },
        { role: "user", content: "读文件" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "toolu_1", name: "read", arguments: '{"path":"README.md"}' }],
        },
        { role: "tool", toolCallId: "toolu_1", name: "read", content: "内容" },
      ],
      tools: [{ name: "read", description: "读", parameters: { type: "object" } }],
    })) {
      // 只检查请求体。
    }
    const body = JSON.parse((captured[0] as CapturedRequest).body) as Record<string, unknown>;
    expect(body["system"]).toBe("系统");
    expect(body["messages"]).toEqual([
      { role: "user", content: "读文件" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_1", name: "read", input: { path: "README.md" } }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "内容" }],
      },
    ]);
    expect(body["tools"]).toEqual([
      { name: "read", description: "读", input_schema: { type: "object" } },
    ]);
  });

  test("HTTP 非 2xx：ProviderError(kind=http) 含状态码与响应摘要，且不泄露 apiKey", async () => {
    const fakeFetch: FetchLike = async () =>
      new Response(`{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key：${SECRET}"}}`, {
        status: 401,
        statusText: "Unauthorized",
        headers: { "content-type": "application/json" },
      });
    const provider = createAnthropicProvider({
      model: "m",
      baseUrl: "http://127.0.0.1:9999",
      apiKey: SECRET,
      fetch: fakeFetch,
    });

    let caught: unknown;
    try {
      for await (const _event of provider.streamChat({ messages: [{ role: "user", content: "hi" }] })) {
        // 不应有事件
      }
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ProviderError);
    const error = caught as ProviderError;
    expect(error.kind).toBe("http");
    expect(error.status).toBe(401);
    expect(error.message).toContain("HTTP 401 Unauthorized");
    expect(error.message).toContain("invalid x-api-key");
    expect(error.message).not.toContain(SECRET);
    expect(error.message).toContain("***");
    expect(error.message).toContain("http://127.0.0.1:9999/v1/messages");
  });

  test("网络错误：ProviderError(kind=network) 含端点地址且不泄露 apiKey", async () => {
    const fakeFetch: FetchLike = async () => {
      throw new TypeError(`Unable to connect with key ${SECRET}`);
    };
    const provider = createAnthropicProvider({
      model: "m",
      baseUrl: "http://127.0.0.1:1",
      apiKey: SECRET,
      fetch: fakeFetch,
    });

    let caught: unknown;
    try {
      for await (const _event of provider.streamChat({ messages: [{ role: "user", content: "hi" }] })) {
        // 不应有事件
      }
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    const error = caught as ProviderError;
    expect(error.kind).toBe("network");
    expect(error.message).toContain("无法连接模型端点");
    expect(error.message).toContain("http://127.0.0.1:1/v1/messages");
    expect(error.message).not.toContain(SECRET);
    expect(error.message).toContain("***");
  });

  test("流内 error 携带 apiKey：统一脱敏（kind 仍为 stream，message 不含 key 原文）", async () => {
    const fakeFetch: FetchLike = async () =>
      sseResponse([
        eventLine({
          type: "error",
          error: { type: "authentication_error", message: `invalid x-api-key: ${SECRET}` },
        }),
      ]);
    const provider = createAnthropicProvider({
      model: "m",
      baseUrl: "http://127.0.0.1:9999",
      apiKey: SECRET,
      fetch: fakeFetch,
    });

    let caught: unknown;
    try {
      for await (const _event of provider.streamChat({ messages: [{ role: "user", content: "hi" }] })) {
        // 不应有事件
      }
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ProviderError);
    const error = caught as ProviderError;
    expect(error.kind).toBe("stream");
    expect(error.message).toContain("流内返回错误");
    expect(error.message).toContain("invalid x-api-key");
    expect(error.message).toContain("***");
    expect(error.message).not.toContain(SECRET);
  });

  test("坏 JSON 的 data 摘要同样脱敏", async () => {
    const fakeFetch: FetchLike = async () => sseResponse([`data: {broken ${SECRET}\n\n`]);
    const provider = createAnthropicProvider({
      model: "m",
      baseUrl: "http://127.0.0.1:9999",
      apiKey: SECRET,
      fetch: fakeFetch,
    });

    let caught: unknown;
    try {
      for await (const _event of provider.streamChat({ messages: [{ role: "user", content: "hi" }] })) {
        // 不应有事件
      }
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    const error = caught as ProviderError;
    expect(error.kind).toBe("stream");
    expect(error.message).toContain("不是合法的 JSON");
    expect(error.message).toContain("***");
    expect(error.message).not.toContain(SECRET);
  });

  test("端点不返回响应体：ProviderError(kind=protocol)", async () => {
    const fakeFetch: FetchLike = async () => new Response(null, { status: 200 });
    const provider = createAnthropicProvider({
      model: "m",
      baseUrl: "http://127.0.0.1:9999",
      apiKey: "k",
      fetch: fakeFetch,
    });
    let caught: unknown;
    try {
      for await (const _event of provider.streamChat({ messages: [{ role: "user", content: "hi" }] })) {
        // 不应有事件
      }
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    expect((caught as ProviderError).kind).toBe("protocol");
  });
});
