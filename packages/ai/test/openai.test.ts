import { describe, expect, test } from "bun:test";
import {
  buildOpenAIChatRequest,
  createOpenAIProvider,
  parseOpenAIChatStream,
  parseUsage,
  ProviderError,
  resolveChatCompletionsUrl,
  toOpenAIMessages,
  type FetchLike,
  type ProviderEvent,
} from "@sonar/ai";

function chunksOf(lines: string[]): AsyncGenerator<string, void, void> {
  return (async function* () {
    for (const line of lines) yield line;
  })();
}

function dataLine(payload: unknown): string {
  return `data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`;
}

async function collectEvents(lines: string[]): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of parseOpenAIChatStream(chunksOf(lines))) events.push(event);
  return events;
}

describe("OpenAI 流式解析（parseOpenAIChatStream）", () => {
  test("文本增量 + finish_reason + [DONE]", async () => {
    const events = await collectEvents([
      dataLine({ choices: [{ index: 0, delta: { role: "assistant", content: "你好" }, finish_reason: null }] }),
      dataLine({ choices: [{ index: 0, delta: { content: "，世界" }, finish_reason: null }] }),
      dataLine({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
      dataLine("[DONE]"),
    ]);

    expect(events).toEqual([
      { type: "text_delta", delta: "你好" },
      { type: "text_delta", delta: "，世界" },
      { type: "finish", reason: "stop" },
    ]);
  });

  test("思考增量透传 reasoning_content 与 reasoning 两种字段", async () => {
    const events = await collectEvents([
      dataLine({ choices: [{ index: 0, delta: { reasoning_content: "先想" } }] }),
      dataLine({ choices: [{ index: 0, delta: { reasoning: "再想" } }] }),
      dataLine({ choices: [{ index: 0, delta: { content: "答案" }, finish_reason: "stop" }] }),
      dataLine("[DONE]"),
    ]);

    expect(events).toEqual([
      { type: "reasoning_delta", delta: "先想" },
      { type: "reasoning_delta", delta: "再想" },
      { type: "text_delta", delta: "答案" },
      { type: "finish", reason: "stop" },
    ]);
  });

  test("tool_call 分片按 index 归属：id/name 先到，arguments 分多次到达", async () => {
    const events = await collectEvents([
      dataLine({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: "" } }],
            },
          },
        ],
      }),
      dataLine({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] } }] }),
      dataLine({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"README.md"}' } }] } }] }),
      dataLine({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
      dataLine("[DONE]"),
    ]);

    expect(events).toEqual([
      { type: "tool_call_delta", index: 0, id: "call_1", name: "read" },
      { type: "tool_call_delta", index: 0, argumentsDelta: '{"pa' },
      { type: "tool_call_delta", index: 0, argumentsDelta: 'th":"README.md"}' },
      { type: "finish", reason: "tool_calls" },
    ]);
  });

  test("同一轮多个 tool_call（不同 index）都保留各自分片", async () => {
    const events = await collectEvents([
      dataLine({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, id: "call_a", function: { name: "read", arguments: '{"path":' } },
                { index: 1, id: "call_b", function: { name: "read", arguments: '{"path":' } },
              ],
            },
          },
        ],
      }),
      dataLine({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, function: { arguments: '"a.txt"}' } },
                { index: 1, function: { arguments: '"b.txt"}' } },
              ],
            },
          },
        ],
      }),
      dataLine("[DONE]"),
    ]);

    expect(events).toEqual([
      { type: "tool_call_delta", index: 0, id: "call_a", name: "read", argumentsDelta: '{"path":' },
      { type: "tool_call_delta", index: 1, id: "call_b", name: "read", argumentsDelta: '{"path":' },
      { type: "tool_call_delta", index: 0, argumentsDelta: '"a.txt"}' },
      { type: "tool_call_delta", index: 1, argumentsDelta: '"b.txt"}' },
      { type: "finish", reason: null },
    ]);
  });

  test("usage 块（choices 为空）解析为 usage 事件", async () => {
    const events = await collectEvents([
      dataLine({ choices: [{ index: 0, delta: { content: "hi" } }] }),
      dataLine({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } }),
      dataLine("[DONE]"),
    ]);

    expect(events).toEqual([
      { type: "text_delta", delta: "hi" },
      { type: "usage", usage: { inputTokens: 11, outputTokens: 7, totalTokens: 18 } },
      { type: "finish", reason: null },
    ]);
  });

  test("usage 缺 total_tokens 时按输入+输出补齐；完全没有用量字段返回 undefined", () => {
    expect(parseUsage({ prompt_tokens: 3, completion_tokens: 4 })).toEqual({
      inputTokens: 3,
      outputTokens: 4,
      totalTokens: 7,
    });
    expect(parseUsage({})).toBeUndefined();
    expect(parseUsage(null)).toBeUndefined();
  });

  test("流内 error 对象抛 ProviderError(kind=stream)，消息含错误描述", async () => {
    let caught: unknown;
    try {
      await collectEvents([dataLine({ error: { message: "invalid api key", code: "invalid_api_key" } })]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    expect((caught as ProviderError).kind).toBe("stream");
    expect((caught as ProviderError).message).toContain("invalid api key");
    expect((caught as ProviderError).message).toContain("invalid_api_key");
  });

  test("非 JSON 的 data 载荷抛 ProviderError(kind=stream)", async () => {
    let caught: unknown;
    try {
      await collectEvents(["data: {not json\n\n"]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    expect((caught as ProviderError).kind).toBe("stream");
    expect((caught as ProviderError).message).toContain("不是合法的 JSON");
  });

  test("空流（无任何数据块）抛 ProviderError；只有 [DONE] 时输出 finish(null)", async () => {
    let caught: unknown;
    try {
      await collectEvents([]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    expect((caught as ProviderError).kind).toBe("stream");

    expect(await collectEvents([dataLine("[DONE]")])).toEqual([{ type: "finish", reason: null }]);
  });
});

describe("OpenAI 请求体与消息转换", () => {
  test("messages 转换覆盖 user / assistant(tool_calls) / tool(tool_call_id)", () => {
    const messages = toOpenAIMessages([
      { role: "user", content: "读一下 README" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call_1", name: "read", arguments: '{"path":"README.md"}' }],
      },
      { role: "tool", toolCallId: "call_1", name: "read", content: "文件内容" },
      { role: "assistant", content: "总结如下" },
    ]);

    expect(messages).toEqual([
      { role: "user", content: "读一下 README" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"README.md"}' } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "文件内容" },
      { role: "assistant", content: "总结如下" },
    ]);
  });

  test("assistant 同时有文本与 tool_calls 时保留文本；无工具调用时不带 tool_calls 字段", () => {
    const [withText, plain] = toOpenAIMessages([
      { role: "assistant", content: "先看看", toolCalls: [{ id: "c1", name: "read", arguments: "{}" }] },
      { role: "assistant", content: "结束" },
    ]);
    expect(withText).toMatchObject({ role: "assistant", content: "先看看" });
    expect(Object.keys(withText as object)).toContain("tool_calls");
    expect(plain).toEqual({ role: "assistant", content: "结束" });
  });

  test("请求体包含 model / messages / stream:true / tools，无工具时省略 tools", () => {
    const body = buildOpenAIChatRequest("local-chat", {
      messages: [{ role: "user", content: "hi" }],
      tools: [{ name: "read", description: "读文件", parameters: { type: "object" } }],
    });

    expect(body).toEqual({
      model: "local-chat",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      stream_options: { include_usage: true },
      tools: [{ type: "function", function: { name: "read", description: "读文件", parameters: { type: "object" } } }],
    });

    const noTools = buildOpenAIChatRequest("m", { messages: [{ role: "user", content: "hi" }] });
    expect(Object.keys(noTools)).not.toContain("tools");
  });

  test("baseUrl → chat completions URL 容忍尾斜杠与已写全路径", () => {
    expect(resolveChatCompletionsUrl("http://127.0.0.1:8080/v1")).toBe("http://127.0.0.1:8080/v1/chat/completions");
    expect(resolveChatCompletionsUrl("http://127.0.0.1:8080/v1/")).toBe(
      "http://127.0.0.1:8080/v1/chat/completions",
    );
    expect(resolveChatCompletionsUrl("http://127.0.0.1:8080/v1/chat/completions")).toBe(
      "http://127.0.0.1:8080/v1/chat/completions",
    );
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

describe("createOpenAIProvider（注入假 fetch）", () => {
  const SECRET = "sk-test-secret-0123456789";

  test("POST {baseUrl}/chat/completions，带 Bearer 凭据，流式事件透传", async () => {
    const captured: CapturedRequest[] = [];
    const fakeFetch: FetchLike = async (url, init) => {
      captured.push({ url, method: init.method, headers: init.headers, body: init.body });
      return sseResponse([
        dataLine({ choices: [{ index: 0, delta: { content: "收到" } }] }),
        dataLine({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
        dataLine("[DONE]"),
      ]);
    };

    const provider = createOpenAIProvider({
      model: "local-chat",
      baseUrl: "http://127.0.0.1:9999/v1",
      apiKey: SECRET,
      fetch: fakeFetch,
    });
    expect(provider.model).toBe("local-chat");

    const events: ProviderEvent[] = [];
    for await (const event of provider.streamChat({ messages: [{ role: "user", content: "你好" }] })) {
      events.push(event);
    }

    expect(events).toEqual([
      { type: "text_delta", delta: "收到" },
      { type: "finish", reason: "stop" },
    ]);
    expect(captured).toHaveLength(1);
    const request = captured[0] as CapturedRequest;
    expect(request.url).toBe("http://127.0.0.1:9999/v1/chat/completions");
    expect(request.method).toBe("POST");
    expect(request.headers["authorization"]).toBe(`Bearer ${SECRET}`);
    expect(request.headers["accept"]).toBe("text/event-stream");
    const body = JSON.parse(request.body) as Record<string, unknown>;
    expect(body["model"]).toBe("local-chat");
    expect(body["stream"]).toBe(true);
    expect(body["messages"]).toEqual([{ role: "user", content: "你好" }]);
  });

  test("HTTP 非 2xx：ProviderError(kind=http) 含状态码与响应摘要，且不泄露 apiKey", async () => {
    const fakeFetch: FetchLike = async () =>
      new Response(`{"error":{"message":"Incorrect API key provided: ${SECRET}"}}`, {
        status: 401,
        statusText: "Unauthorized",
        headers: { "content-type": "application/json" },
      });
    const provider = createOpenAIProvider({
      model: "m",
      baseUrl: "http://127.0.0.1:9999/v1",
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
    expect(error.message).toContain("Incorrect API key provided");
    expect(error.message).not.toContain(SECRET);
    expect(error.message).toContain("***");
  });

  test("网络错误：ProviderError(kind=network) 含端点地址", async () => {
    const fakeFetch: FetchLike = async () => {
      throw new TypeError("Unable to connect");
    };
    const provider = createOpenAIProvider({
      model: "m",
      baseUrl: "http://127.0.0.1:1/v1",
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
    expect(error.message).toContain("http://127.0.0.1:1/v1/chat/completions");
    expect(error.message).not.toContain(SECRET);
  });

  test("流内 error 携带 apiKey：统一脱敏（kind 仍为 stream，message 不含 key 原文）", async () => {
    const fakeFetch: FetchLike = async () =>
      sseResponse([
        dataLine({ error: { message: `invalid api key provided: ${SECRET}`, code: "invalid_api_key" } }),
      ]);
    const provider = createOpenAIProvider({
      model: "m",
      baseUrl: "http://127.0.0.1:9999/v1",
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
    expect(error.message).toContain("invalid api key provided");
    expect(error.message).toContain("***");
    expect(error.message).not.toContain(SECRET);
  });

  test("坏 JSON 的 data 摘要同样脱敏", async () => {
    const fakeFetch: FetchLike = async () => sseResponse([`data: {broken ${SECRET}\n\n`]);
    const provider = createOpenAIProvider({
      model: "m",
      baseUrl: "http://127.0.0.1:9999/v1",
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
});
