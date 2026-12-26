/**
 * 内置 `grep` 工具：按正则表达式搜索文件内容。
 *
 * - 正则（JavaScript RegExp 语法）逐行匹配；非法正则直接 ok=false；
 * - `include` 为 glob 过滤（如 `*.{ts,go}`）：不含 `/` 时匹配文件名，含 `/` 时匹配相对 cwd 的显示路径；
 * - 始终跳过 `.git` 与二进制文件（前 8 KiB 含 NUL 字节）；包含隐藏文件；
 * - 结果按文件分组（`path:` 后跟缩进的 `行号: 内容`），总匹配条数上限 250，超出注明截断；
 * - 参数非法 / 路径不存在一律 ok=false，不抛异常。
 */
import { readFileSync, statSync } from "node:fs";
import { basename, relative, resolve } from "node:path";
import { errorMessage, fail, splitLines } from "./fs-util.ts";
import { globToRegExp, toPosixPath, walkFiles } from "./glob.ts";
import type { ToolDefinition, ToolResult } from "./types.ts";

export const GREP_TOOL_NAME = "grep";
export const GREP_MAX_MATCHES = 250;

export const GREP_TOOL_DESCRIPTION =
  "在本地文件中按正则表达式搜索内容（逐行匹配）。pattern 为 JavaScript 正则；" +
  "可选 include 为 glob 过滤（如 *.ts 或 *.go，不含 / 时匹配文件名、含 / 时匹配相对 cwd 的路径）；" +
  "可选 path 指定起始目录或单个文件（默认当前工作目录）。" +
  "始终跳过 .git 目录与二进制文件；结果按文件分组，最多返回 250 条匹配，超出会注明截断。";

export const GREP_TOOL_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    pattern: { type: "string", description: "要搜索的正则表达式（逐行匹配）" },
    include: { type: "string", description: "文件名/路径 glob 过滤（可选，如 *.{ts,go}）" },
    path: { type: "string", description: "起始目录或单个文件（可选，默认当前工作目录）" },
  },
  required: ["pattern"],
  additionalProperties: false,
};

interface Match {
  readonly file: string;
  readonly lineNumber: number;
  readonly line: string;
}

/** 执行 grep 工具。 */
export function executeGrepTool(input: Record<string, unknown>, cwd: string): ToolResult {
  const pattern = input["pattern"];
  if (typeof pattern !== "string" || pattern.trim().length === 0) {
    return fail("参数 pattern 必须是非空字符串。");
  }
  const rawInclude = input["include"];
  if (rawInclude !== undefined && (typeof rawInclude !== "string" || rawInclude.trim().length === 0)) {
    return fail("参数 include 必须是非空字符串。");
  }
  const rawPath = input["path"];
  if (rawPath !== undefined && (typeof rawPath !== "string" || rawPath.trim().length === 0)) {
    return fail("参数 path 必须是非空字符串。");
  }

  let regex: RegExp;
  try {
    regex = new RegExp(pattern);
  } catch (error) {
    return fail(`参数 pattern 不是合法的正则表达式：${errorMessage(error)}`);
  }

  const includeMatcher =
    rawInclude === undefined ? undefined : { regex: globToRegExp(rawInclude), byPath: rawInclude.includes("/") };

  const targetRaw = rawPath ?? ".";
  const targetAbs = resolve(cwd, targetRaw);
  let stats;
  try {
    stats = statSync(targetAbs);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOENT") return fail(`路径不存在：${targetRaw}`);
    if (code === "EACCES" || code === "EPERM") return fail(`没有权限访问：${targetRaw}`);
    return fail(`无法访问路径：${targetRaw}（${errorMessage(error)}）`);
  }

  const matches: Match[] = [];
  let truncated = false;

  const searchFile = (abs: string, display: string, includeTarget: string): boolean => {
    if (includeMatcher !== undefined && !includeMatcher.regex.test(includeTarget)) return true;
    let buffer: Buffer;
    try {
      buffer = readFileSync(abs);
    } catch {
      return true;
    }
    if (buffer.subarray(0, 8192).includes(0)) return true; // 二进制文件跳过。
    const text = buffer.toString("utf8");
    const lines = splitLines(text);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      if (!regex.test(line)) continue;
      if (matches.length >= GREP_MAX_MATCHES) {
        truncated = true;
        return false;
      }
      matches.push({ file: display, lineNumber: index + 1, line });
    }
    return true;
  };

  if (stats.isFile()) {
    const display = toPosixPath(relative(cwd, targetAbs)) || basename(targetAbs);
    // include 不含 `/` 时按文件名匹配，含 `/` 时按相对 cwd 的展示路径匹配（目录分支同口径）。
    const includeTarget = includeMatcher?.byPath === true ? display : basename(targetAbs);
    searchFile(targetAbs, display, includeTarget);
  } else if (stats.isDirectory()) {
    walkFiles(targetAbs, (file) => {
      const display = toPosixPath(relative(cwd, file.abs)) || file.name;
      const includeTarget = includeMatcher?.byPath === true ? display : file.name;
      return searchFile(file.abs, display, includeTarget);
    });
  } else {
    return fail(`既不是文件也不是目录：${targetRaw}`);
  }

  if (matches.length === 0) {
    return { ok: true, content: `没有找到匹配的内容：${pattern}` };
  }

  // 按文件分组输出（同一文件的多条匹配归到一组，保留首次出现的文件顺序）。
  const groups = new Map<string, Match[]>();
  for (const match of matches) {
    const group = groups.get(match.file);
    if (group === undefined) groups.set(match.file, [match]);
    else group.push(match);
  }
  const sections: string[] = [];
  for (const [file, group] of groups) {
    const rows = [`${file}:`, ...group.map((m) => `  ${m.lineNumber}: ${m.line}`)];
    sections.push(rows.join("\n"));
  }
  let content = sections.join("\n");
  if (truncated) {
    content += `\n\n[结果已截断：已达到 ${GREP_MAX_MATCHES} 条匹配上限]`;
  }
  return { ok: true, content };
}

export function createGrepTool(): ToolDefinition {
  return {
    name: GREP_TOOL_NAME,
    description: GREP_TOOL_DESCRIPTION,
    parameters: GREP_TOOL_PARAMETERS,
    execute: (args, context) => executeGrepTool(args, context.cwd),
  };
}
