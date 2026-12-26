/**
 * OpenAI 兼容 chat completions 的流式客户端（SSE）。
 *
 * 只发标准字段：model / messages / tools / stream / stream_options。
 * 不发任何隐藏 system prompt（提示词零内嵌红线；system 消息只能由调用方显式传入）。
 */
import { abortError, isAbortError, raceWithAbort, throwIfAborted } from "./abort.ts";
import { ProviderError, redactSecret } from "./errors.ts";
import { parseSse, type SseEvent, type SseSource } from "./sse.ts";
import type { ChatMessage, ChatProvider, ChatRequest, ProviderEvent, StreamChatOptions, TokenUsage } from "./types.ts";

/** 仅需 POST url + headers + body → Response，方便测试注入假 fetch。 */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<Response>;

export interface OpenAIProviderOptions {
  /** 模型 id（来自 config.json 的 model）。 */
  model: string;
  /** provider 的 baseUrl（例如 http://127.0.0.1:8080/v1）。 */
  baseUrl: string;
  apiKey: string;
  fetch?: FetchLike;
}

export const CHAT_COMPLETIONS_PATH = "/chat/completions";
/** 错误响应摘要的最大长度（字符）。 */
export const ERROR_EXCERPT_LIMIT = 600;

/** baseUrl → chat completions 端点 URL（容忍尾部斜杠与已写全路径）。 */
export function resolveChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith(CHAT_COMPLETIONS_PATH)) return trimmed;
  return `${trimmed}${CHAT_COMPLETIONS_PATH}`;
}

/** 把与协议无关的消息转成 OpenAI chat completions 的 messages 数组。 */
export function toOpenAIMessages(messages: readonly ChatMessage[]): Record<string, unknown>[] {
  return messages.map((message) => {
    switch (message.role) {
      case "system":
      case "user":
        return { role: message.role, content: message.content };
      case "assistant": {
        const calls = message.toolCalls ?? [];
        const content = message.content.length > 0 ? message.content : calls.length > 0 ? null : "";
        const out: Record<string, unknown> = { role: "assistant", content };
        if (calls.length > 0) {
          out["tool_calls"] = calls.map((call) => ({
            id: call.id,
            type: "function",
            function: { name: call.name, arguments: call.arguments },
          }));
        }
        return out;
      }
      case "tool":
        return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
    }
  });
}

/** 组装请求体（不含任何硬编码提示词）。 */
export function buildOpenAIChatRequest(model: string, request: ChatRequest): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    model,
    messages: toOpenAIMessages(request.messages),
    stream: true,
    stream_options: { include_usage: true },
  };
  const tools = request.tools ?? [];
  if (tools.length > 0) {
    payload["tools"] = tools.map((tool) => ({
      type: "function",
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }));
  }
  // 思考强度（ticket 10）：off/缺省不发该字段（默认请求体不变）；low/medium/high 透传 reasoning_effort。
  if (request.effort !== undefined && request.effort !== "off") {
    payload["reasoning_effort"] = request.effort;
  }
  return payload;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** 解析 usage 对象；三个字段都缺失时返回 undefined（不是用量块）。 */
export function parseUsage(raw: unknown): TokenUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const input = nonNegativeNumber(raw["prompt_tokens"]);
  const output = nonNegativeNumber(raw["completion_tokens"]);
  const total = nonNegativeNumber(raw["total_tokens"]);
  if (input === undefined && output === undefined && total === undefined) return undefined;
  const inputTokens = input ?? 0;
  const outputTokens = output ?? 0;
  return { inputTokens, outputTokens, totalTokens: total ?? inputTokens + outputTokens };
}

/** 压缩错误响应/坏数据摘要到单行并截断（Anthropic provider 复用同一口径）。 */
export function excerpt(text: string): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > ERROR_EXCERPT_LIMIT ? `${compact.slice(0, ERROR_EXCERPT_LIMIT)}…` : compact;
}

function describeStreamError(raw: unknown): string {
  if (isRecord(raw)) {
    const message = nonEmptyString(raw["message"]);
    const code = raw["code"] ?? raw["type"];
    if (message !== undefined) {
      const codeText = typeof code === "string" || typeof code === "number" ? `（${code}）` : "";
      return `${message}${codeText}`;
    }
    return excerpt(JSON.stringify(raw));
  }
  return typeof raw === "string" ? excerpt(raw) : excerpt(JSON.stringify(raw) ?? String(raw));
}

/**
 * 解析 OpenAI 兼容 chat completions 的 SSE 流，产出统一的 ProviderEvent。
 *
 * - `choices[0].delta.content` → text_delta
 * - `delta.reasoning_content`（或 `delta.reasoning`）→ reasoning_delta
 * - `delta.tool_calls[]` → tool_call_delta（按 index 归属，保留 id / name / arguments 分片）
 * - `usage` → usage
 * - `choices[0].finish_reason` → 流末尾的 finish
 * - `data: [DONE]` 结束；流内 `{"error": ...}` 视为错误
 */
/** SSE 读取循环：读取本身可被 signal 打断（Anthropic provider 复用同一取消语义）。 */
export async function* abortableSse(
  source: SseSource,
  signal: AbortSignal | undefined,
): AsyncGenerator<SseEvent, void, void> {
  const iterator = parseSse(source)[Symbol.asyncIterator]();
  let finished = false;
  try {
    while (true) {
      throwIfAborted(signal);
      const next = await raceWithAbort(iterator.next(), signal);
      if (next.done === true) {
        finished = true;
        break;
      }
      throwIfAborted(signal);
      yield next.value;
    }
  } finally {
    if (!finished) {
      try {
        const closing = iterator.return?.();
        if (closing !== undefined) void closing.catch(() => {});
      } catch {
        // 关闭底层读取失败不影响取消结果。
      }
    }
  }
}

export async function* parseOpenAIChatStream(
  source: SseSource,
  options: StreamChatOptions = {},
): AsyncGenerator<ProviderEvent, void, void> {
  const signal = options.signal;
  let finishReason: string | null = null;
  let sawChunk = false;
  let sawDone = false;

  for await (const sse of abortableSse(source, signal)) {
    throwIfAborted(signal);
    const data = sse.data.trim();
    if (data.length === 0) continue;
    if (data === "[DONE]") {
      sawDone = true;
      break;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      throw new ProviderError("stream", `无法解析模型流式响应：不是合法的 JSON：${excerpt(data)}`);
    }
    if (!isRecord(parsed)) {
      throw new ProviderError("stream", `无法解析模型流式响应：期望 JSON 对象，实际为 ${excerpt(data)}`);
    }

    if (parsed["error"] !== undefined && parsed["error"] !== null) {
      throw new ProviderError("stream", `模型接口在流内返回错误：${describeStreamError(parsed["error"])}`);
    }

    sawChunk = true;

    const usage = parseUsage(parsed["usage"]);
    if (usage !== undefined) yield { type: "usage", usage };

    const choices = parsed["choices"];
    if (!Array.isArray(choices) || choices.length === 0) continue;
    const choice: unknown = choices[0];
    if (!isRecord(choice)) continue;

    if (typeof choice["finish_reason"] === "string" && choice["finish_reason"].length > 0) {
      finishReason = choice["finish_reason"];
    }

    const delta = choice["delta"];
    if (!isRecord(delta)) continue;

    const content = delta["content"];
    if (typeof content === "string" && content.length > 0) {
      yield { type: "text_delta", delta: content };
    }

    const reasoning = nonEmptyString(delta["reasoning_content"]) ?? nonEmptyString(delta["reasoning"]);
    if (reasoning !== undefined) {
      yield { type: "reasoning_delta", delta: reasoning };
    }

    const toolCalls = delta["tool_calls"];
    if (Array.isArray(toolCalls)) {
      for (let position = 0; position < toolCalls.length; position += 1) {
        const rawCall: unknown = toolCalls[position];
        if (!isRecord(rawCall)) continue;
        const rawIndex = rawCall["index"];
        const index =
          typeof rawIndex === "number" && Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : position;
        const id = nonEmptyString(rawCall["id"]);
        const fn = isRecord(rawCall["function"]) ? rawCall["function"] : undefined;
        const name = fn === undefined ? undefined : nonEmptyString(fn["name"]);
        const rawArguments = fn === undefined ? undefined : fn["arguments"];
        const argumentsDelta = typeof rawArguments === "string" && rawArguments.length > 0 ? rawArguments : undefined;
        if (id === undefined && name === undefined && argumentsDelta === undefined) continue;
        const event: {
          type: "tool_call_delta";
          index: number;
          id?: string;
          name?: string;
          argumentsDelta?: string;
        } = { type: "tool_call_delta", index };
        if (id !== undefined) event.id = id;
        if (name !== undefined) event.name = name;
        if (argumentsDelta !== undefined) event.argumentsDelta = argumentsDelta;
        yield event;
      }
    }
  }

  throwIfAborted(signal);
  if (!sawChunk && !sawDone) {
    throw new ProviderError("stream", "模型接口返回了空的流式响应（没有任何数据块）。");
  }
  yield { type: "finish", reason: finishReason };
}

/** 读取错误响应体（吞掉读取错误；调用方用 raceWithAbort 保证可取消）。 */
export async function safeReadText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

/**
 * 创建 OpenAI 兼容 provider：POST `{baseUrl}/chat/completions`，`stream: true`。
 *
 * 错误均为 ProviderError：
 * - 网络失败 → kind="network"
 * - 非 2xx → kind="http"，消息含状态码与响应摘要（已脱敏，不含 apiKey）
 * - 流内错误/坏数据 → kind="stream"
 */
export function createOpenAIProvider(options: OpenAIProviderOptions): ChatProvider {
  const { model, baseUrl, apiKey } = options;
  const url = resolveChatCompletionsUrl(baseUrl);
  const fetchImpl: FetchLike = options.fetch ?? (globalThis.fetch as unknown as FetchLike);

  return {
    model,
    async *streamChat(request: ChatRequest, options: StreamChatOptions = {}): AsyncGenerator<ProviderEvent, void, void> {
      const signal = options.signal;
      throwIfAborted(signal);
      const body = JSON.stringify(buildOpenAIChatRequest(model, request));
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "text/event-stream",
        authorization: `Bearer ${apiKey}`,
      };

      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: "POST",
          headers,
          body,
          ...(signal === undefined ? {} : { signal }),
        });
      } catch (error) {
        if (signal?.aborted === true || isAbortError(error)) throw abortError(signal);
        const detail = redactSecret(error instanceof Error ? error.message : String(error), apiKey);
        throw new ProviderError("network", `无法连接模型端点：${url}\n${detail}`, { cause: error });
      }

      if (!response.ok) {
        const statusLabel = `${response.status}${response.statusText.length > 0 ? ` ${response.statusText}` : ""}`;
        // 04 债 ②：响应体读取同样要能被取消打断（服务端可能发完状态行后挂住不结束 body）；
        // safeReadText 自身吞掉读取错误，所以这里必须用 raceWithAbort 才能立刻拒绝。
        const text = redactSecret(await raceWithAbort(safeReadText(response), signal), apiKey);
        throwIfAborted(signal);
        const summary = excerpt(text);
        const hint = summary.length > 0 ? `\n响应摘要：${summary}` : "";
        throw new ProviderError("http", `模型接口返回错误：HTTP ${statusLabel}（${url}）${hint}`, {
          status: response.status,
        });
      }

      const stream = response.body;
      if (stream === null || stream === undefined) {
        throw new ProviderError("protocol", "模型端点未返回流式响应体。");
      }
      try {
        yield* parseOpenAIChatStream(
          stream as AsyncIterable<Uint8Array>,
          signal === undefined ? {} : { signal },
        );
      } catch (error) {
        if (signal?.aborted === true || isAbortError(error)) throw abortError(signal);
        // 流内错误/坏数据也可能携带响应原文（可能含凭据）：统一脱敏后再抛出。
        if (error instanceof ProviderError) {
          throw new ProviderError(error.kind, redactSecret(error.message, apiKey), {
            ...(error.status !== undefined ? { status: error.status } : {}),
            cause: error,
          });
        }
        const detail = error instanceof Error ? error.message : String(error);
        throw new ProviderError("stream", `模型流式响应解析失败：${redactSecret(detail, apiKey)}`, { cause: error });
      }
    },
  };
}
