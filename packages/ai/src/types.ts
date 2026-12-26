/**
 * 与协议无关的模型对话类型：@sonar/ai 对外只有这一套。
 * core / cli 只依赖这些类型，不接触任何具体协议的线上格式。
 */

/** 一次工具调用请求（模型给出，尚未执行）。 */
export interface ToolCall {
  id: string;
  name: string;
  /** 模型给出的 JSON 参数原文（不保证是合法 JSON，由执行层校验）。 */
  arguments: string;
}

/** 发给模型的对话消息（与 OpenAI / Anthropic 各自的线上格式解耦）。 */
export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; name?: string; content: string };

/** 工具定义（function schema），只描述不执行。 */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ChatRequest {
  messages: readonly ChatMessage[];
  /** 没有工具时省略，不向端点发空数组。 */
  tools?: readonly ToolSpec[];
  /**
   * 思考强度（ticket 10 `/effort` 透传）：core 只透传这一抽象档位、不分协议分叉；
   * 各 provider 自行映射（OpenAI → reasoning_effort；Anthropic → thinking budget）。
   * 缺省或 `off` 时不向端点发送任何额外字段（保持默认行为不变）。
   */
  effort?: EffortLevel;
}

/** 思考强度档位（off = 不启用 / 不发送额外字段）。 */
export const EFFORT_LEVELS = ["off", "low", "medium", "high"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

/** token 用量（协议里的 prompt/completion 在这里统一命名）。 */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

/**
 * provider 流式输出统一事件。
 *
 * - text_delta / reasoning_delta：文本与思考增量；
 * - tool_call_delta：按 index 归属的工具调用增量（id / name / 参数分片）；
 * - usage：用量（通常出现在流末尾）；
 * - finish：结束原因（未收到 finish_reason 时为 null）。
 */
export type ProviderEvent =
  | { type: "text_delta"; delta: string }
  | { type: "reasoning_delta"; delta: string }
  | { type: "tool_call_delta"; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { type: "usage"; usage: TokenUsage }
  | { type: "finish"; reason: string | null };

export interface StreamChatOptions {
  /** 取消本次流式请求（TUI 的 Esc 中断等）；不传则不取消。 */
  signal?: AbortSignal;
}

/** 模型 provider：core 只知道这个接口，测试可注入脚本化假实现。 */
export interface ChatProvider {
  /** 模型 id（写入请求体）。 */
  readonly model: string;
  streamChat(request: ChatRequest, options?: StreamChatOptions): AsyncIterable<ProviderEvent>;
}
