/**
 * 内置 `write` 工具：创建或覆盖 UTF-8 文本文件。
 *
 * - 相对路径按当前工作目录解析，绝对路径原样使用；
 * - 自动创建缺失的父目录；
 * - 原子写（同目录临时文件 + rename）：失败不会留下半截内容；
 * - 参数非法 / 目标是目录 / 无权限等一律返回 ok=false，不抛异常。
 */
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { atomicWriteText, describeFsError, errorMessage, fail, splitLines } from "./fs-util.ts";
import type { ToolDefinition, ToolResult } from "./types.ts";

export const WRITE_TOOL_NAME = "write";

export const WRITE_TOOL_DESCRIPTION =
  "创建或覆盖本地文本文件（UTF-8 编码）。path 可为相对当前工作目录的路径或绝对路径；" +
  "会自动创建缺失的父目录，并采用临时文件 + rename 的原子写入。content 是要写入的完整文本（可为空字符串）。";

export const WRITE_TOOL_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    path: { type: "string", description: "要写入的文件路径（相对工作目录或绝对路径）" },
    content: { type: "string", description: "要写入的完整文本内容（UTF-8，可为空字符串）" },
  },
  required: ["path", "content"],
  additionalProperties: false,
};

/** 执行 write 工具（纯函数式：只写目标文件）。 */
export function executeWriteTool(input: Record<string, unknown>, cwd: string): ToolResult {
  const rawPath = input["path"];
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    return fail("参数 path 必须是非空字符串。");
  }
  const content = input["content"];
  if (typeof content !== "string") {
    return fail("参数 content 必须是字符串（可以为空字符串）。");
  }

  const target = resolve(cwd, rawPath);
  let existed = false;
  try {
    const stats = statSync(target);
    if (stats.isDirectory()) return fail(`这是一个目录，不是文件：${rawPath}`);
    if (!stats.isFile()) return fail(`不是普通文件：${rawPath}`);
    existed = true;
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOTDIR") return fail(`路径中有一段不是目录：${rawPath}`);
    if (code === "EACCES" || code === "EPERM") return fail(`没有权限写入：${rawPath}`);
    if (code !== "ENOENT") return fail(`无法访问路径：${rawPath}（${errorMessage(error)}）`);
  }

  try {
    atomicWriteText(target, content);
  } catch (error) {
    return fail(describeFsError(rawPath, "写入", error));
  }

  const lines = content.length === 0 ? 0 : splitLines(content).length;
  const bytes = Buffer.byteLength(content, "utf8");
  return {
    ok: true,
    content: `已写入文件：${rawPath}（${existed ? "覆盖" : "新建"}，${lines} 行，${bytes} 字节）`,
  };
}

export function createWriteTool(): ToolDefinition {
  return {
    name: WRITE_TOOL_NAME,
    description: WRITE_TOOL_DESCRIPTION,
    parameters: WRITE_TOOL_PARAMETERS,
    execute: (args, context) => executeWriteTool(args, context.cwd),
  };
}
