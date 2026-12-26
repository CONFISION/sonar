/**
 * Anthropic Messages 协议的流式客户端（SSE）。
 *
 * 与 OpenAI 兼容 provider 共用 ChatProvider / ProviderEvent：core 不需要知道线上格式差异。
 * 请求体只发标准字段：model / max_tokens / stream / messages /
 * system（仅调用方显式传入 system 消息时）/ tools。
 * 不发任何隐藏 system prompt（提示词零内嵌红线）。
 */
import { abortError, isAbortError, raceWithAbort, throwIfAborted } from "./abort.ts";
import { ProviderError, redactSecret } from "./errors.ts";
import type { SseSource } from "./sse.ts";
import type { ChatMessage, ChatProvider, ChatRequest, ProviderEvent, StreamChatOptions, TokenUsage } from "./types.ts";
import { abortableSse, excerpt, safeReadText, type FetchLike } from "./openai.ts";
import type { EffortLevel } from "./types.ts";

export const ANTHROPIC_MESSAGES_PATH = "/v1/messages";
/** Anthropic Messages 的稳定 API 版本头默认值（可通过 provider 选项覆盖）。 */
export const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";
/** 请求体 max_tokens 默认值（Anthropic 必填字段；可通过 provider 选项覆盖）。 */
export const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096;

export interface AnthropicProviderOptions {
  /** 模型 id（来自 config.json 的 model）。 */
  model: string;
  /** provider 的 baseUrl（例如 https://api.anthropic.com 或已写全的 .../v1/messages）。 */
  baseUrl: string;
  apiKey: string;
  /** `anthropic-version` 头，默认 2023-06-01。 */
  anthropicVersion?: string;
  /** 请求体 max_tokens，默认 4096。 */
  maxTokens?: number;
  fetch?: FetchLike;
}

export interface AnthropicTextBlock {
  type: "text";
  text: string;
}

export interface AnthropicToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface AnthropicToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content: string;
}

export type AnthropicContentBlock = AnthropicTextBlock | AnthropicToolUseBlock | AnthropicToolResultBlock;

export interface AnthropicMessage {
  role: "user" | "assistant";
  content: string | AnthropicContentBlock[];
}

export interface AnthropicMessagesConversion {
  /** 调用方显式传入 system 消息时才有值（多段按空行拼接）。 */
  system?: string;
  messages: AnthropicMessage[];
}

/** stop_reason → 统一 finish 原因（core 只把它记入会话 / done 事件，不做分叉）。 */
export const ANTHROPIC_STOP_REASON_MAP: Readonly<Record<string, string>> = {
  end_turn: "stop",
  stop_sequence: "stop",
  max_tokens: "length",
  tool_use: "tool_use",
  pause_turn: "pause_turn",
  refusal: "refusal",
};

/** stop_reason 映射；未知原因原样透传，缺失/空串为 null。 */
export function mapAnthropicStopReason(reason: string | null | undefined): string | null {
  if (typeof reason !== "string" || reason.length === 0) return null;
  return ANTHROPIC_STOP_REASON_MAP[reason] ?? reason;
}

/**
 * baseUrl → messages 端点 URL（容忍尾部斜杠）：
 * - 已写全 `/v1/messages` → 原样；
 * - 已写 API 版本前缀 `/v1` → 追加 `/messages`（等价于 `/v1/messages`）；
 * - 其余（如官方 origin `https://api.anthropic.com`）→ 追加 `/v1/messages`。
 */
export function resolveAnthropicMessagesUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith(ANTHROPIC_MESSAGES_PATH)) return trimmed;
  if (trimmed.endsWith("/v1")) return `${trimmed}/messages`;
  return `${trimmed}${ANTHROPIC_MESSAGES_PATH}`;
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

/** toolCall.arguments 原文 → Anthropic `input` 对象（非法/非对象按空对象兜底）。 */
function parseArgumentsObject(raw: string): Record<string, unknown> {
  if (raw.trim().length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function appendUserContent(out: AnthropicMessage[], content: string | AnthropicContentBlock[]): void {
  const last = out[out.length - 1];
  if (last !== undefined && last.role === "user") {
    const existing: AnthropicContentBlock[] =
      typeof last.content === "string" ? [{ type: "text", text: last.content }] : [...last.content];
    const incoming: AnthropicContentBlock[] =
      typeof content === "string" ? [{ type: "text", text: content }] : content;
    last.content = [...existing, ...incoming];
    return;
  }
  out.push({ role: "user", content });
}

/**
 * 把与协议无关的消息转成 Anthropic Messages 的 `system` + `messages`：
 * - system 消息收集到单独的 `system` 字段，不留在 messages 里；
 * - assistant 文本 + toolCalls → text / tool_use blocks；content 为空且无 toolCalls 的
 *   assistant 消息整条跳过（Anthropic 不接受空 content）；
 * - role=tool → user 消息里的 tool_result block（连续多个工具结果合并进同一条 user 消息）。
 */
export function toAnthropicMessages(messages: readonly ChatMessage[]): AnthropicMessagesConversion {
  const systemParts: string[] = [];
  const out: AnthropicMessage[] = [];

  for (const message of messages) {
    switch (message.role) {
      case "system":
        if (message.content.length > 0) systemParts.push(message.content);
        break;
      case "user":
        appendUserContent(out, message.content);
        break;
      case "assistant": {
        const calls = message.toolCalls ?? [];
        if (calls.length === 0) {
          if (message.content.length > 0) out.push({ role: "assistant", content: message.content });
          break;
        }
        const blocks: AnthropicContentBlock[] = [];
        if (message.content.length > 0) blocks.push({ type: "text", text: message.content });
        for (const call of calls) {
          blocks.push({
            type: "tool_use",
            id: call.id,
            name: call.name,
            input: parseArgumentsObject(call.arguments),
          });
        }
        out.push({ role: "assistant", content: blocks });
        break;
      }
      case "tool":
        appendUserContent(out, [
          { type: "tool_result", tool_use_id: message.toolCallId, content: message.content },
        ]);
        break;
    }
  }

  const conversion: AnthropicMessagesConversion = { messages: out };
  if (systemParts.length > 0) conversion.system = systemParts.join("\n\n");
  return conversion;
}

export interface BuildAnthropicRequestOptions {
  maxTokens?: number;
}

/** Anthropic extended thinking 的最小/分档 budget（budget_tokens 必须 >= 1024 且 < max_tokens）。 */
export const ANTHROPIC_MIN_THINKING_BUDGET = 1024;
export const ANTHROPIC_THINKING_BUDGETS: Readonly<Record<Exclude<EffortLevel, "off">, number>> = {
  low: 1024,
  medium: 2048,
  high: 3072,
};

/**
 * 思考强度 → Anthropic `thinking.budget_tokens`：
 * - off/缺省 → undefined（不发 thinking 字段，默认请求体不变）；
 * - 预算不小于 1024 且必须小于 max_tokens；max_tokens 太小无法合法启用时返回 undefined（不发非法字段）。
 */
export function resolveAnthropicThinkingBudget(
  effort: EffortLevel | undefined,
  maxTokens: number,
): number | undefined {
  if (effort === undefined || effort === "off") return undefined;
  if (!Number.isFinite(maxTokens) || maxTokens <= ANTHROPIC_MIN_THINKING_BUDGET) return undefined;
  const wanted = ANTHROPIC_THINKING_BUDGETS[effort];
  const budget = Math.min(wanted, Math.floor(maxTokens) - 1);
  return budget >= ANTHROPIC_MIN_THINKING_BUDGET ? budget : undefined;
}

/** 组装 Anthropic Messages 请求体（不含任何硬编码提示词）。 */
export function buildAnthropicMessagesRequest(
  model: string,
  request: ChatRequest,
  options: BuildAnthropicRequestOptions = {},
): Record<string, unknown> {
  const converted = toAnthropicMessages(request.messages);
  const maxTokens = options.maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS;
  const payload: Record<string, unknown> = {
    model,
    max_tokens: maxTokens,
    stream: true,
    messages: converted.messages,
  };
  if (converted.system !== undefined) payload["system"] = converted.system;
  const thinkingBudget = resolveAnthropicThinkingBudget(request.effort, maxTokens);
  if (thinkingBudget !== undefined) {
    payload["thinking"] = { type: "enabled", budget_tokens: thinkingBudget };
  }
  const tools = request.tools ?? [];
  if (tools.length > 0) {
    payload["tools"] = tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.parameters,
    }));
  }
  return payload;
}

function describeAnthropicError(raw: unknown): string {
  if (isRecord(raw)) {
    const message = nonEmptyString(raw["message"]);
    const kind = nonEmptyString(raw["type"]) ?? nonEmptyString(raw["code"]);
    if (message !== undefined) {
      return kind === undefined ? message : `${message}（${kind}）`;
    }
    return excerpt(JSON.stringify(raw));
  }
  return typeof raw === "string" ? excerpt(raw) : excerpt(String(raw));
}

function contentBlockIndex(payload: Record<string, unknown>): number | undefined {
  const raw = payload["index"];
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : undefined;
}

function deltaKind(delta: Record<string, unknown>): string | undefined {
  const explicit = nonEmptyString(delta["type"]);
  if (explicit !== undefined) return explicit;
  if (typeof delta["text"] === "string") return "text_delta";
  if (typeof delta["thinking"] === "string") return "thinking_delta";
  if (typeof delta["partial_json"] === "string") return "input_json_delta";
  return undefined;
}

/**
 * 解析 Anthropic Messages 的 SSE 流，产出统一的 ProviderEvent。
 *
 * - `message_start` → 记录 usage.input_tokens（以及初始 output_tokens 兜底）
 * - `content_block_start` → text / thinking 初始文本；tool_use 发 tool_call_delta（id/name/index）
 * - `content_block_delta` → text_delta / thinking_delta / input_json_delta（→ argumentsDelta）
 * - `message_delta` → 记录 usage.output_tokens（累计最终值）与 stop_reason
 * - `message_stop` → 结束；`ping` 与未知事件忽略
 * - 流内 `error` → ProviderError(kind=stream)
 * - 结束前发 usage（如出现过）与 finish（stop_reason 映射；无则 null）
 */
export async function* parseAnthropicMessagesStream(
  source: SseSource,
  options: StreamChatOptions = {},
): AsyncGenerator<ProviderEvent, void, void> {
  const signal = options.signal;
  let sawChunk = false;
  let finishReason: string | null = null;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let sawUsage = false;

  for await (const sse of abortableSse(source, signal)) {
    throwIfAborted(signal);
    const data = sse.data.trim();
    if (data.length === 0) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      throw new ProviderError("stream", `无法解析模型流式响应：不是合法的 JSON：${excerpt(data)}`);
    }
    if (!isRecord(parsed)) {
      throw new ProviderError("stream", `无法解析模型流式响应：期望 JSON 对象，实际为 ${excerpt(data)}`);
    }

    const type = nonEmptyString(parsed["type"]) ?? sse.event;
    if (type === "error") {
      throw new ProviderError("stream", `模型接口在流内返回错误：${describeAnthropicError(parsed["error"] ?? parsed)}`);
    }

    sawChunk = true;

    switch (type) {
      case "message_start": {
        const startMessage = isRecord(parsed["message"]) ? parsed["message"] : undefined;
        const usage = isRecord(startMessage?.["usage"])
          ? startMessage["usage"]
          : isRecord(parsed["usage"])
            ? parsed["usage"]
            : undefined;
        if (usage !== undefined) {
          const inTokens = nonNegativeNumber(usage["input_tokens"]);
          const outTokens = nonNegativeNumber(usage["output_tokens"]);
          if (inTokens !== undefined) {
            inputTokens = inTokens;
            sawUsage = true;
          }
          if (outTokens !== undefined && outputTokens === undefined) {
            outputTokens = outTokens;
            sawUsage = true;
          }
        }
        break;
      }

      case "content_block_start": {
        const index = contentBlockIndex(parsed);
        const block = isRecord(parsed["content_block"]) ? parsed["content_block"] : undefined;
        if (index === undefined || block === undefined) break;
        const blockType = nonEmptyString(block["type"]);
        if (blockType === "tool_use") {
          const id = nonEmptyString(block["id"]);
          const name = nonEmptyString(block["name"]);
          if (id === undefined && name === undefined) break;
          const event: { type: "tool_call_delta"; index: number; id?: string; name?: string } = {
            type: "tool_call_delta",
            index,
          };
          if (id !== undefined) event.id = id;
          if (name !== undefined) event.name = name;
          yield event;
        } else if (blockType === "text") {
          const text = nonEmptyString(block["text"]);
          if (text !== undefined) yield { type: "text_delta", delta: text };
        } else if (blockType === "thinking") {
          const thinking = nonEmptyString(block["thinking"]);
          if (thinking !== undefined) yield { type: "reasoning_delta", delta: thinking };
        }
        break;
      }

      case "content_block_delta": {
        const delta = isRecord(parsed["delta"]) ? parsed["delta"] : undefined;
        if (delta === undefined) break;
        const kind = deltaKind(delta);
        if (kind === "text_delta") {
          const text = nonEmptyString(delta["text"]);
          if (text !== undefined) yield { type: "text_delta", delta: text };
        } else if (kind === "thinking_delta") {
          const thinking = nonEmptyString(delta["thinking"]);
          if (thinking !== undefined) yield { type: "reasoning_delta", delta: thinking };
        } else if (kind === "input_json_delta") {
          // 缺 index / index 非数字的增量无法归属到任何工具调用（与 content_block_start 缺 index
          // 丢弃对称），直接忽略；绝不回退到 block 0，否则参数会被拼进别的 tool_use。
          const index = contentBlockIndex(parsed);
          const partial = delta["partial_json"];
          if (index !== undefined && typeof partial === "string" && partial.length > 0) {
            yield {
              type: "tool_call_delta",
              index,
              argumentsDelta: partial,
            };
          }
        }
        break;
      }

      case "content_block_stop":
        break;

      case "message_delta": {
        const delta = isRecord(parsed["delta"]) ? parsed["delta"] : undefined;
        if (delta !== undefined) {
          const stopReason = delta["stop_reason"];
          if (typeof stopReason === "string" && stopReason.length > 0) finishReason = stopReason;
        }
        const usage = isRecord(parsed["usage"]) ? parsed["usage"] : undefined;
        if (usage !== undefined) {
          const inTokens = nonNegativeNumber(usage["input_tokens"]);
          const outTokens = nonNegativeNumber(usage["output_tokens"]);
          if (inTokens !== undefined) {
            inputTokens = inTokens;
            sawUsage = true;
          }
          if (outTokens !== undefined) {
            outputTokens = outTokens;
            sawUsage = true;
          }
        }
        break;
      }

      case "message_stop":
        break;

      case "ping":
      default:
        break;
    }

    if (type === "message_stop") break;
  }

  throwIfAborted(signal);
  if (!sawChunk) {
    throw new ProviderError("stream", "模型接口返回了空的流式响应（没有任何数据块）。");
  }

  if (sawUsage) {
    const input = inputTokens ?? 0;
    const output = outputTokens ?? 0;
    const usage: TokenUsage = { inputTokens: input, outputTokens: output, totalTokens: input + output };
    yield { type: "usage", usage };
  }
  yield { type: "finish", reason: mapAnthropicStopReason(finishReason) };
}

/**
 * 创建 Anthropic Messages provider：POST `{baseUrl}/v1/messages`，`stream: true`。
 *
 * 错误均为 ProviderError：
 * - 网络失败 → kind="network"
 * - 非 2xx → kind="http"，消息含状态码与响应摘要（已脱敏，不含 apiKey）
 * - 流内错误/坏数据 → kind="stream"
 * 取消（AbortSignal）统一以 AbortError 结束，不包装成 ProviderError。
 */
export function createAnthropicProvider(options: AnthropicProviderOptions): ChatProvider {
  const { model, baseUrl, apiKey } = options;
  const url = resolveAnthropicMessagesUrl(baseUrl);
  const anthropicVersion =
    options.anthropicVersion !== undefined && options.anthropicVersion.trim().length > 0
      ? options.anthropicVersion.trim()
      : DEFAULT_ANTHROPIC_VERSION;
  const fetchImpl: FetchLike = options.fetch ?? (globalThis.fetch as unknown as FetchLike);

  return {
    model,
    async *streamChat(request: ChatRequest, streamOptions: StreamChatOptions = {}): AsyncGenerator<ProviderEvent, void, void> {
      const signal = streamOptions.signal;
      throwIfAborted(signal);
      const body = JSON.stringify(
        buildAnthropicMessagesRequest(model, request, {
          ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
        }),
      );
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "text/event-stream",
        "x-api-key": apiKey,
        "anthropic-version": anthropicVersion,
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
        // 与 OpenAI provider 相同：响应体读取本身可被 signal 打断（服务端可能挂住 body）。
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
        yield* parseAnthropicMessagesStream(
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
