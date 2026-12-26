/**
 * 内置 `edit` 工具：精确字面量替换文件中的文本。
 *
 * - `old_string` / `new_string` 按字面量（不转义、不模糊匹配）替换，不做正则解释；
 * - 默认 `replace_all=false` 要求 `old_string` 在文件中唯一匹配；
 *   0 处匹配或多处匹配都报错且**不写入任何改动**；
 * - `replace_all=true` 时替换所有非重叠匹配；
 * - 原子写（临时文件 + rename）；文件不存在/是目录/是二进制/参数非法一律 ok=false，不抛异常。
 */
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { atomicWriteText, describeFsError, errorMessage, fail } from "./fs-util.ts";
import type { ToolDefinition, ToolResult } from "./types.ts";

export const EDIT_TOOL_NAME = "edit";

export const EDIT_TOOL_DESCRIPTION =
  "对本地文本文件做精确字面量替换。path 为文件路径（相对工作目录或绝对路径）；" +
  "old_string 为要替换的原文（必须与文件内容完全一致），new_string 为替换后的文本（可为空字符串）。" +
  "默认 replace_all=false，此时要求唯一匹配（old_string 在文件中恰好出现一次）：0 处或多处匹配都会报错且不写入；" +
  "replace_all=true 时替换所有匹配。写入为原子操作。";

export const EDIT_TOOL_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    path: { type: "string", description: "要编辑的文件路径（相对工作目录或绝对路径）" },
    old_string: { type: "string", description: "要替换的原文（精确字面量，默认要求唯一匹配）" },
    new_string: { type: "string", description: "替换后的新文本（可为空字符串）" },
    replace_all: { type: "boolean", description: "是否替换所有匹配（可选，默认 false）" },
  },
  required: ["path", "old_string", "new_string"],
  additionalProperties: false,
};

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let from = 0;
  while (true) {
    const index = text.indexOf(needle, from);
    if (index === -1) break;
    count += 1;
    from = index + needle.length;
  }
  return count;
}

/** 执行 edit 工具（纯函数式：只修改目标文件）。 */
export function executeEditTool(input: Record<string, unknown>, cwd: string): ToolResult {
  const rawPath = input["path"];
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    return fail("参数 path 必须是非空字符串。");
  }
  const oldString = input["old_string"];
  if (typeof oldString !== "string" || oldString.length === 0) {
    return fail("参数 old_string 必须是非空字符串。");
  }
  const newString = input["new_string"];
  if (typeof newString !== "string") {
    return fail("参数 new_string 必须是字符串（可以为空字符串）。");
  }
  const rawReplaceAll = input["replace_all"];
  if (rawReplaceAll !== undefined && typeof rawReplaceAll !== "boolean") {
    return fail(`参数 replace_all 必须是布尔值，实际为 ${JSON.stringify(rawReplaceAll)}。`);
  }
  const replaceAll = rawReplaceAll === true;

  const target = resolve(cwd, rawPath);

  let stats;
  try {
    stats = statSync(target);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOENT") return fail(`文件不存在：${rawPath}`);
    if (code === "EACCES" || code === "EPERM") return fail(`没有权限读取：${rawPath}`);
    if (code === "ENOTDIR") return fail(`路径中有一段不是目录：${rawPath}`);
    return fail(`无法访问路径：${rawPath}（${errorMessage(error)}）`);
  }
  if (stats.isDirectory()) return fail(`这是一个目录，不是文件：${rawPath}`);
  if (!stats.isFile()) return fail(`不是普通文件：${rawPath}`);

  let buffer: Buffer;
  try {
    buffer = readFileSync(target);
  } catch (error) {
    return fail(describeFsError(rawPath, "读取", error));
  }
  if (buffer.subarray(0, 8192).includes(0)) {
    return fail(`无法编辑：${rawPath} 看起来是二进制文件（包含 NUL 字节）。`);
  }
  const text = buffer.toString("utf8");

  const count = countOccurrences(text, oldString);
  if (count === 0) {
    return fail(`在文件中找不到要替换的文本（old_string）：${rawPath}；未写入任何改动。`);
  }
  if (count > 1 && !replaceAll) {
    return fail(
      `在文件中找到 ${count} 处匹配；replace_all 为 false 时要求唯一匹配，未写入任何改动：${rawPath}`,
    );
  }

  const updated = replaceAll
    ? text.split(oldString).join(newString)
    : `${text.slice(0, text.indexOf(oldString))}${newString}${text.slice(text.indexOf(oldString) + oldString.length)}`;

  try {
    atomicWriteText(target, updated);
  } catch (error) {
    return fail(describeFsError(rawPath, "编辑", error));
  }

  return { ok: true, content: `已编辑文件：${rawPath}（替换 ${count} 处）` };
}

export function createEditTool(): ToolDefinition {
  return {
    name: EDIT_TOOL_NAME,
    description: EDIT_TOOL_DESCRIPTION,
    parameters: EDIT_TOOL_PARAMETERS,
    execute: (args, context) => executeEditTool(args, context.cwd),
  };
}
