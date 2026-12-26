import { describe, expect, test } from "bun:test";
import {
  ANTHROPIC_THINKING_BUDGETS,
  buildAnthropicMessagesRequest,
  buildOpenAIChatRequest,
  createAnthropicProvider,
  createOpenAIProvider,
  resolveAnthropicThinkingBudget,
  type ChatRequest,
  type FetchLike,
  type ProviderEvent,
} from "@sonar/ai";

const BASE_MESSAGES: ChatRequest = { messages: [{ role: "user", content: "你好" }] };

async function drain(stream: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function fakeSseFetch(captured: Record<string, unknown>[], payload: string): FetchLike {
  return async (_url, init) => {
    captured.push(JSON.parse(init.body) as Record<string, unknown>);
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(payload));
          controller.close();
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  };
}

describe("effort 透传：OpenAI reasoning_effort", () => {
  test("默认 / off 不发 reasoning_effort（默认请求体不变）；low/medium/high 原样发送", () => {
    expect(buildOpenAIChatRequest("m", BASE_MESSAGES)["reasoning_effort"]).toBeUndefined();
    expect(buildOpenAIChatRequest("m", { ...BASE_MESSAGES, effort: "off" })["reasoning_effort"]).toBeUndefined();
    for (const level of ["low", "medium", "high"] as const) {
      const body = buildOpenAIChatRequest("m", { ...BASE_MESSAGES, effort: level });
      expect(body["reasoning_effort"]).toBe(level);
      expect(body["model"]).toBe("m");
      expect(body["messages"]).toEqual([{ role: "user", content: "你好" }]);
    }
  });

  test("createOpenAIProvider 实际请求体带 reasoning_effort（off 不带）", async () => {
    const captured: Record<string, unknown>[] = [];
    const payload = 'data: {"choices":[{"index":0,"delta":{"content":"好"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
    const provider = createOpenAIProvider({
      model: "m",
      baseUrl: "http://127.0.0.1:1/v1",
      apiKey: "k",
      fetch: fakeSseFetch(captured, payload),
    });
    await drain(provider.streamChat({ ...BASE_MESSAGES, effort: "high" }));
    await drain(provider.streamChat({ ...BASE_MESSAGES, effort: "off" }));
    await drain(provider.streamChat(BASE_MESSAGES));
    expect(captured[0]?.["reasoning_effort"]).toBe("high");
    expect(captured[1]?.["reasoning_effort"]).toBeUndefined();
    expect(captured[2]?.["reasoning_effort"]).toBeUndefined();
  });
});

describe("effort 透传：Anthropic thinking budget", () => {
  test("映射 budget 合法（>=1024 且 < max_tokens）；off/缺省不发 thinking", () => {
    expect(resolveAnthropicThinkingBudget(undefined, 4096)).toBeUndefined();
    expect(resolveAnthropicThinkingBudget("off", 4096)).toBeUndefined();
    expect(resolveAnthropicThinkingBudget("low", 4096)).toBe(ANTHROPIC_THINKING_BUDGETS.low);
    expect(resolveAnthropicThinkingBudget("medium", 4096)).toBe(ANTHROPIC_THINKING_BUDGETS.medium);
    expect(resolveAnthropicThinkingBudget("high", 4096)).toBe(ANTHROPIC_THINKING_BUDGETS.high);
    for (const level of ["low", "medium", "high"] as const) {
      const budget = resolveAnthropicThinkingBudget(level, 4096)!;
      expect(budget).toBeGreaterThanOrEqual(1024);
      expect(budget).toBeLessThan(4096);
    }
    // max_tokens 太小无法合法启用 thinking → 不发非法字段。
    expect(resolveAnthropicThinkingBudget("high", 1024)).toBeUndefined();
    expect(resolveAnthropicThinkingBudget("high", 1000)).toBeUndefined();
    // max_tokens 介于最低预算与目标预算之间：钳制到 max_tokens - 1（仍合法）。
    expect(resolveAnthropicThinkingBudget("high", 2048)).toBe(2047);
    expect(resolveAnthropicThinkingBudget("medium", 1500)).toBe(1499);
  });

  test("buildAnthropicMessagesRequest：thinking 字段按档位发出、off/缺省没有", () => {
    expect(buildAnthropicMessagesRequest("m", BASE_MESSAGES)["thinking"]).toBeUndefined();
    expect(buildAnthropicMessagesRequest("m", { ...BASE_MESSAGES, effort: "off" })["thinking"]).toBeUndefined();
    expect(buildAnthropicMessagesRequest("m", { ...BASE_MESSAGES, effort: "low" })["thinking"]).toEqual({
      type: "enabled",
      budget_tokens: 1024,
    });
    expect(buildAnthropicMessagesRequest("m", { ...BASE_MESSAGES, effort: "high" })["thinking"]).toEqual({
      type: "enabled",
      budget_tokens: 3072,
    });
    // 自定义 maxTokens 较小时预算钳制且仍小于 max_tokens。
    expect(
      buildAnthropicMessagesRequest("m", { ...BASE_MESSAGES, effort: "high" }, { maxTokens: 2048 })["thinking"],
    ).toEqual({ type: "enabled", budget_tokens: 2047 });
    // 无 thinking 时字段不存在，默认请求体不变。
    expect(Object.keys(buildAnthropicMessagesRequest("m", BASE_MESSAGES))).not.toContain("thinking");
  });

  test("createAnthropicProvider 实际请求体带 thinking 字段（off 不带）", async () => {
    const captured: Record<string, unknown>[] = [];
    const payload =
      'event: message_stop\ndata: {"type":"message_stop"}\n\n';
    const provider = createAnthropicProvider({
      model: "m",
      baseUrl: "http://127.0.0.1:1",
      apiKey: "k",
      fetch: fakeSseFetch(captured, payload),
    });
    await drain(provider.streamChat({ ...BASE_MESSAGES, effort: "medium" }));
    await drain(provider.streamChat({ ...BASE_MESSAGES, effort: "off" }));
    expect(captured[0]?.["thinking"]).toEqual({ type: "enabled", budget_tokens: 2048 });
    expect(captured[0]?.["max_tokens"]).toBe(4096);
    expect(captured[1]?.["thinking"]).toBeUndefined();
  });
});
