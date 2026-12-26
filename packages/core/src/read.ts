/**
 * 内置 `read` 工具：按行读取文本文件，支持 offset / limit 切片与截断。
 *
 * 截断上限：2000 行 或 50 KiB（先到为准），截断时在结果末尾注明；
 * 文件不存在、是目录、二进制、参数非法等一律返回 ok=false 的结果而不是抛异常。
 *
 * ticket 05：行拆分/字节截断/错误结果等辅助与 write/edit/bash/glob/grep 共用 `fs-util.ts`（去重，行为不变）。
 */
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { applyByteLimit, errorMessage, fail, splitLines } from "./fs-util.ts";
import type { ToolDefinition, ToolResult } from "./types.ts";

export const READ_TOOL_NAME = "read";
export const READ_MAX_LINES = 2000;
export const READ_MAX_BYTES = 50 * 1024;

export const READ_TOOL_DESCRIPTION =
  "读取本地文本文件并按行返回内容。path 可为相对当前工作目录的路径或绝对路径；" +
  "可选 offset 指定起始行号（从 1 开始，默认 1），可选 limit 指定最多读取的行数。" +
  "单次输出最多 2000 行或 50 KiB（先到为准），超出会被截断并在结果末尾注明。";

export const READ_TOOL_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    path: { type: "string", description: "要读取的文件路径（相对工作目录或绝对路径）" },
    offset: { type: "integer", description: "起始行号，从 1 开始（可选，默认 1）" },
    limit: { type: "integer", description: "最多读取的行数（可选）" },
  },
  required: ["path"],
  additionalProperties: false,
};

type ParsedInteger = { ok: true; value: number | undefined } | { ok: false; error: string };

function parsePositiveInteger(value: unknown, field: string): ParsedInteger {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    return { ok: false, error: `参数 ${field} 必须为正整数，实际为 ${JSON.stringify(value)}。` };
  }
  return { ok: true, value };
}

/** 执行 read 工具（纯函数式：只读文件，不修改任何东西）。 */
export function executeReadTool(input: Record<string, unknown>, cwd: string): ToolResult {
  const rawPath = input["path"];
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    return fail("参数 path 必须是非空字符串。");
  }

  const offsetParsed = parsePositiveInteger(input["offset"], "offset");
  if (!offsetParsed.ok) return fail(offsetParsed.error);
  const limitParsed = parsePositiveInteger(input["limit"], "limit");
  if (!limitParsed.ok) return fail(limitParsed.error);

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
    const code = (error as { code?: string }).code;
    if (code === "EACCES" || code === "EPERM") return fail(`没有权限读取：${rawPath}`);
    return fail(`无法读取文件：${rawPath}（${errorMessage(error)}）`);
  }

  // 前 8 KiB 出现 NUL 字节视为二进制文件。
  if (buffer.subarray(0, 8192).includes(0)) {
    return fail(`无法读取：${rawPath} 看起来是二进制文件（包含 NUL 字节）。`);
  }

  let text = buffer.toString("utf8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (text.length === 0) {
    // 空文件按 0 行处理：默认 offset=1 返回空内容；显式 offset>1 视为越界（与非空文件一致）。
    const emptyOffset = offsetParsed.value ?? 1;
    if (emptyOffset > 1) return fail(`起始行号 ${emptyOffset} 超出文件总行数（0）。`);
    return { ok: true, content: "" };
  }

  const allLines = splitLines(text);
  const totalLines = allLines.length;
  const offset = offsetParsed.value ?? 1;
  const startIndex = offset - 1;
  if (startIndex >= totalLines) {
    return fail(`起始行号 ${offset} 超出文件总行数（${totalLines}）。`);
  }

  const limit = limitParsed.value;
  const requestedEnd = limit === undefined ? totalLines : Math.min(totalLines, startIndex + limit);
  const selected = allLines.slice(startIndex, requestedEnd);

  let kept = selected;
  let hitLineLimit = false;
  if (kept.length > READ_MAX_LINES) {
    kept = kept.slice(0, READ_MAX_LINES);
    hitLineLimit = true;
  }

  const byteLimited = applyByteLimit(kept, READ_MAX_BYTES);
  const hitByteLimit = byteLimited.truncated;
  kept = byteLimited.lines;

  let content = kept.join("\n");
  if (hitLineLimit || hitByteLimit) {
    const reasons: string[] = [];
    if (hitLineLimit) reasons.push(`行数超过 ${READ_MAX_LINES} 行`);
    if (hitByteLimit) reasons.push(`输出超过 ${Math.floor(READ_MAX_BYTES / 1024)} KiB`);
    const firstShown = startIndex + 1;
    const lastShown = startIndex + kept.length;
    content =
      `${content}\n\n[输出已截断：${reasons.join("、")}；` +
      `已显示第 ${firstShown}–${lastShown} 行（文件共 ${totalLines} 行）]`;
  }
  return { ok: true, content };
}

export function createReadTool(): ToolDefinition {
  return {
    name: READ_TOOL_NAME,
    description: READ_TOOL_DESCRIPTION,
    parameters: READ_TOOL_PARAMETERS,
    execute: (args, context) => executeReadTool(args, context.cwd),
  };
}
