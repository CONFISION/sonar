/** 工具注册与执行：解析模型给的参数、执行、把失败也变成结果（不抛异常）。 */
import type { ToolCall, ToolSpec } from "@sonar/ai";
import { createBashTool } from "./bash.ts";
import { createEditTool } from "./edit.ts";
import { createGlobTool } from "./glob.ts";
import { createGrepTool } from "./grep.ts";
import { createReadTool } from "./read.ts";
import { createWriteTool } from "./write.ts";
import type { ToolContext, ToolDefinition, ToolResult } from "./types.ts";

/** ticket 05 的 6 个内置工具：read / write / edit / bash / glob / grep。 */
export function createBuiltinTools(): ToolDefinition[] {
  return [
    createReadTool(),
    createWriteTool(),
    createEditTool(),
    createBashTool(),
    createGlobTool(),
    createGrepTool(),
  ];
}

/** 只取 schema 部分发给模型（不含执行函数，避免被序列化）。 */
export function toolSpecsOf(tools: readonly ToolDefinition[]): ToolSpec[] {
  return tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
}

export type ParsedToolArguments =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; error: string };

/** 解析模型给出的 JSON 参数：空字符串视为 {}；非对象/坏 JSON 返回错误。 */
export function parseToolArguments(raw: string): ParsedToolArguments {
  const text = raw.trim();
  if (text.length === 0) return { ok: true, value: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: "参数必须是 JSON 对象" };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

/** 执行一次工具调用：未知工具、坏参数、工具内部异常都转成 ok=false 的结果。 */
export async function executeToolCall(
  tools: ReadonlyMap<string, ToolDefinition>,
  call: ToolCall,
  context: ToolContext,
): Promise<ToolResult> {
  const tool = tools.get(call.name);
  if (tool === undefined) {
    const available = [...tools.keys()];
    const list = available.length > 0 ? available.join("、") : "（无）";
    return { ok: false, content: `未知工具：${call.name}。可用工具：${list}` };
  }

  const parsed = parseToolArguments(call.arguments);
  if (!parsed.ok) {
    return { ok: false, content: `工具参数不是合法的 JSON 对象：${parsed.error}` };
  }

  try {
    return await tool.execute(parsed.value, context);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, content: `工具执行出错：${detail}` };
  }
}
