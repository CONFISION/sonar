/**
 * @sonar/ai — 模型协议与 provider 层。
 *
 * ticket 02 提供：与协议无关的消息/事件类型、最小 SSE 解析器、
 * OpenAI 兼容 chat completions 的流式客户端；
 * ticket 06 补齐：Anthropic Messages 流式客户端（共用同一 ChatProvider / ProviderEvent）。
 */
export const PACKAGE_NAME = "@sonar/ai";

export * from "./types.ts";
export * from "./errors.ts";
export * from "./abort.ts";
export * from "./sse.ts";
export * from "./openai.ts";
export * from "./anthropic.ts";
