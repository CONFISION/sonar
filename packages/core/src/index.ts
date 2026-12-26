/**
 * @sonar/core — agent 循环与引擎逻辑（不依赖 TUI，可被嵌入）。
 *
 * ticket 02 提供：回合循环（可注入 provider / 工具 / 会话）、树形 append-only 会话 JSONL
 * 存储、统一事件流类型；ticket 05 补齐 6 个内置工具（read / write / edit / bash / glob / grep）、
 * ask 模式权限审批回调与中断补偿语义。
 */
export const PACKAGE_NAME = "@sonar/core";

export * from "./types.ts";
export * from "./read.ts";
export * from "./write.ts";
export * from "./edit.ts";
export * from "./bash.ts";
export * from "./glob.ts";
export * from "./grep.ts";
export * from "./tools.ts";
export * from "./session.ts";
export * from "./prompt.ts";
export * from "./skills.ts";
export * from "./mcp.ts";
export * from "./context.ts";
export * from "./agent.ts";
