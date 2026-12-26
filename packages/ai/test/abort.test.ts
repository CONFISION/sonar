import { describe, expect, test } from "bun:test";
import {
  createAnthropicProvider,
  createOpenAIProvider,
  parseAnthropicMessagesStream,
  parseOpenAIChatStream,
  type FetchLike,
} from "@sonar/ai";

function dataLine(payload: unknown): string {
  return `data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`;
}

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

describe("取消（AbortSignal）：SSE 解析与 OpenAI provider", () => {
  test("parseOpenAIChatStream：已取消的 signal 立即以 AbortError 拒绝，不读取数据源", async () => {
    const controller = new AbortController();
    controller.abort();
    const iter = parseOpenAIChatStream((async function* () {
      yield dataLine({ choices: [{ index: 0, delta: { content: "不应被读取" } }] });
    })(), { signal: controller.signal })[Symbol.asyncIterator]();

    const error = await withTimeout(iter.next(), 500).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("AbortError");
  });

  test("parseOpenAIChatStream：读取挂起期间取消立刻停止（不等待 source），不挂起", async () => {
    const controller = new AbortController();
    const source = (async function* () {
      yield dataLine({ choices: [{ index: 0, delta: { content: "先到" } }] });
      await new Promise<void>(() => {}); // 永远不结束的数据源，模拟挂起的 SSE 读取。
    })();
    const iter = parseOpenAIChatStream(source, { signal: controller.signal })[Symbol.asyncIterator]();

    const first = await withTimeout(iter.next(), 500);
    expect(first.done).toBe(false);
    expect(first.value).toEqual({ type: "text_delta", delta: "先到" });

    // 关键时序：先把下一次读取挂起（next() 已经在 await source 的下一帧），再取消。
    // 只有循环顶部的 throwIfAborted 不够用 —— 那样 next() 永远不会返回；
    // 必须是读取本身的 raceWithAbort 在取消时立刻拒绝。
    const pending = iter.next();
    await Bun.sleep(5);
    controller.abort();
    const error = await withTimeout(pending, 500).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("AbortError");
  });

  test("createOpenAIProvider：AbortSignal 传入 fetch，取消后以 AbortError 结束（不包装成 ProviderError）", async () => {
    let receivedSignal: AbortSignal | undefined;
    const fetchImpl: FetchLike = (_url, init) => {
      receivedSignal = init.signal;
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      });
    };
    const provider = createOpenAIProvider({
      model: "m",
      baseUrl: "http://127.0.0.1:1/v1",
      apiKey: "secret",
      fetch: fetchImpl,
    });
    const controller = new AbortController();
    const pending = provider
      .streamChat({ messages: [{ role: "user", content: "你好" }] }, { signal: controller.signal })
      [Symbol.asyncIterator]()
      .next();
    // 等 fetch 被调用后再取消。
    await Bun.sleep(1);
    expect(receivedSignal).toBe(controller.signal);
    controller.abort();

    const error = await withTimeout(pending, 500).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("AbortError");
  });

  test("createOpenAIProvider：已读取响应流后取消，读取立即停止且不挂起", async () => {
    const encoder = new TextEncoder();
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
    const fetchImpl: FetchLike = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controllerRef = controller;
            controller.enqueue(
              encoder.encode(dataLine({ choices: [{ index: 0, delta: { content: "第一段" } }] })),
            );
            // 故意保持流打开：后续没有任何数据块，取消必须立刻生效。
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    const provider = createOpenAIProvider({
      model: "m",
      baseUrl: "http://127.0.0.1:1/v1",
      apiKey: "secret",
      fetch: fetchImpl,
    });
    const controller = new AbortController();
    const iter = provider
      .streamChat({ messages: [{ role: "user", content: "你好" }] }, { signal: controller.signal })
      [Symbol.asyncIterator]();

    const first = await withTimeout(iter.next(), 500);
    expect(first.done).toBe(false);
    expect(first.value).toEqual({ type: "text_delta", delta: "第一段" });

    // 关键时序：让下一次读取先挂起在同一响应流上，再取消。
    const pending = iter.next();
    await Bun.sleep(5);
    controller.abort();
    const error = await withTimeout(pending, 500).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("AbortError");
    try {
      controllerRef?.close();
    } catch {
      // 已取消关闭。
    }
  });

  test("createOpenAIProvider：non-2xx 响应体读取挂起时取消（04 债 ②：safeReadText race abort）", async () => {
    const fetchImpl: FetchLike = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("错误响应体先到"));
            // 故意保持流打开：response.text() 永远等不到流结束。
          },
        }),
        { status: 500, statusText: "Internal Server Error" },
      );
    const provider = createOpenAIProvider({
      model: "m",
      baseUrl: "http://127.0.0.1:1/v1",
      apiKey: "secret",
      fetch: fetchImpl,
    });
    const controller = new AbortController();
    const iter = provider
      .streamChat({ messages: [{ role: "user", content: "你好" }] }, { signal: controller.signal })
      [Symbol.asyncIterator]();

    // 下一次读取会挂在 non-2xx 的响应体上；取消必须立刻以 AbortError 拒绝（不等待 body 结束）。
    const pending = iter.next();
    await Bun.sleep(10);
    controller.abort();
    const error = await withTimeout(pending, 500).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("AbortError");
  });
});

function anthropicEventLine(payload: Record<string, unknown>): string {
  const name = typeof payload["type"] === "string" ? payload["type"] : "message";
  return `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;
}

describe("取消（AbortSignal）：Anthropic provider", () => {
  test("parseAnthropicMessagesStream：已取消的 signal 立即以 AbortError 拒绝，不读取数据源", async () => {
    const controller = new AbortController();
    controller.abort();
    const iter = parseAnthropicMessagesStream(
      (async function* () {
        yield anthropicEventLine({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "不应被读取" },
        });
      })(),
      { signal: controller.signal },
    )[Symbol.asyncIterator]();

    const error = await withTimeout(iter.next(), 500).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("AbortError");
  });

  test("parseAnthropicMessagesStream：读取挂起期间取消立刻停止（不等待 source），不挂起", async () => {
    const controller = new AbortController();
    const source = (async function* () {
      yield anthropicEventLine({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "先到" },
      });
      await new Promise<void>(() => {}); // 永远不结束的数据源，模拟挂起的 SSE 读取。
    })();
    const iter = parseAnthropicMessagesStream(source, { signal: controller.signal })[Symbol.asyncIterator]();

    const first = await withTimeout(iter.next(), 500);
    expect(first.done).toBe(false);
    expect(first.value).toEqual({ type: "text_delta", delta: "先到" });

    const pending = iter.next();
    await Bun.sleep(5);
    controller.abort();
    const error = await withTimeout(pending, 500).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("AbortError");
  });

  test("createAnthropicProvider：AbortSignal 传入 fetch，取消后以 AbortError 结束（不包装成 ProviderError）", async () => {
    let receivedSignal: AbortSignal | undefined;
    const fetchImpl: FetchLike = (_url, init) => {
      receivedSignal = init.signal;
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
          once: true,
        });
      });
    };
    const provider = createAnthropicProvider({
      model: "m",
      baseUrl: "http://127.0.0.1:1",
      apiKey: "secret",
      fetch: fetchImpl,
    });
    const controller = new AbortController();
    const pending = provider
      .streamChat({ messages: [{ role: "user", content: "你好" }] }, { signal: controller.signal })
      [Symbol.asyncIterator]()
      .next();
    await Bun.sleep(1);
    expect(receivedSignal).toBe(controller.signal);
    controller.abort();

    const error = await withTimeout(pending, 500).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("AbortError");
  });

  test("createAnthropicProvider：已读取响应流后取消，读取立即停止且不挂起", async () => {
    const encoder = new TextEncoder();
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
    const fetchImpl: FetchLike = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controllerRef = controller;
            controller.enqueue(
              encoder.encode(
                anthropicEventLine({
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "text_delta", text: "第一段" },
                }),
              ),
            );
            // 故意保持流打开：后续没有任何数据块，取消必须立刻生效。
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    const provider = createAnthropicProvider({
      model: "m",
      baseUrl: "http://127.0.0.1:1",
      apiKey: "secret",
      fetch: fetchImpl,
    });
    const controller = new AbortController();
    const iter = provider
      .streamChat({ messages: [{ role: "user", content: "你好" }] }, { signal: controller.signal })
      [Symbol.asyncIterator]();

    const first = await withTimeout(iter.next(), 500);
    expect(first.done).toBe(false);
    expect(first.value).toEqual({ type: "text_delta", delta: "第一段" });

    // 让下一次读取先挂起在同一响应流上，再取消。
    const pending = iter.next();
    await Bun.sleep(5);
    controller.abort();
    const error = await withTimeout(pending, 500).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("AbortError");
    try {
      controllerRef?.close();
    } catch {
      // 已取消关闭。
    }
  });

  test("createAnthropicProvider：non-2xx 响应体读取挂起时取消（safeReadText race abort）", async () => {
    const fetchImpl: FetchLike = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("错误响应体先到"));
            // 故意保持流打开：response.text() 永远等不到流结束。
          },
        }),
        { status: 500, statusText: "Internal Server Error" },
      );
    const provider = createAnthropicProvider({
      model: "m",
      baseUrl: "http://127.0.0.1:1",
      apiKey: "secret",
      fetch: fetchImpl,
    });
    const controller = new AbortController();
    const iter = provider
      .streamChat({ messages: [{ role: "user", content: "你好" }] }, { signal: controller.signal })
      [Symbol.asyncIterator]();

    const pending = iter.next();
    await Bun.sleep(10);
    controller.abort();
    const error = await withTimeout(pending, 500).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("AbortError");
  });
});
