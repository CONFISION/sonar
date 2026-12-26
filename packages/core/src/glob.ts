/**
 * 内置 `glob` 工具：按 glob 模式查找文件。
 *
 * - 模式支持 `*`（不跨 `/`）、`?`（单个非 `/` 字符）、`**`（跨目录递归）与 `{a,b}` 选择；
 * - 包含隐藏文件（点开头），始终跳过 `.git`（目录或 worktree 的 `.git` 文件）；
 * - 结果按修改时间倒序（同 mtime 按路径升序），上限 100 条，超出时在末尾注明；
 * - 参数非法 / 目录不存在一律返回 ok=false，不抛异常。
 */
import { readdirSync, statSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { errorMessage, fail } from "./fs-util.ts";
import type { ToolDefinition, ToolResult } from "./types.ts";

export const GLOB_TOOL_NAME = "glob";
export const GLOB_MAX_RESULTS = 100;

export const GLOB_TOOL_DESCRIPTION =
  "按 glob 模式查找文件。pattern 支持 *、?、**（递归）与 {a,b}，相对起始目录匹配（如 **/*.ts）；" +
  "结果包含隐藏文件但始终跳过 .git 目录，按修改时间倒序排列，最多返回 100 条。" +
  "可选 path 指定起始目录（相对当前工作目录或绝对路径，默认当前工作目录）。";

export const GLOB_TOOL_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    pattern: { type: "string", description: "glob 模式，如 **/*.ts 或 src/*.{js,ts}" },
    path: { type: "string", description: "起始目录（可选，默认当前工作目录）" },
  },
  required: ["pattern"],
  additionalProperties: false,
};

function escapeLiteral(ch: string): string {
  return ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

/** 找到与 `open` 位置 `{` 配对的 `}`（支持嵌套）；未闭合返回 -1。 */
function findClosingBrace(pattern: string, open: number): number {
  let depth = 0;
  for (let index = open; index < pattern.length; index += 1) {
    const ch = pattern[index];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function compileBrace(inner: string): string {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of inner) {
    if (ch === "{") depth += 1;
    if (ch === "}") depth -= 1;
    if (ch === "," && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return `(?:${parts.map((part) => compileGlob(part)).join("|")})`;
}

function compileGlob(pattern: string): string {
  let out = "";
  let index = 0;
  while (index < pattern.length) {
    const ch = pattern[index]!;
    if (ch === "*") {
      if (pattern[index + 1] === "*") {
        if (pattern[index + 2] === "/") {
          out += "(?:.*/)?";
          index += 3;
          continue;
        }
        out += ".*";
        index += 2;
        continue;
      }
      out += "[^/]*";
      index += 1;
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      index += 1;
      continue;
    }
    if (ch === "{") {
      const close = findClosingBrace(pattern, index);
      if (close > index) {
        out += compileBrace(pattern.slice(index + 1, close));
        index = close + 1;
        continue;
      }
    }
    out += escapeLiteral(ch);
    index += 1;
  }
  return out;
}

/** 把 glob 模式编译成锚定的正则（供 glob 与 grep 的 include 共用）。 */
export function globToRegExp(pattern: string): RegExp {
  return new RegExp(`^${compileGlob(pattern)}$`);
}

export interface WalkedFile {
  readonly abs: string;
  /** 相对起始目录的路径（`/` 分隔）。 */
  readonly relToBase: string;
  readonly name: string;
}

/**
 * 递归遍历目录下的普通文件（跳过 `.git`；包含隐藏文件，按名称排序保证确定性）。
 * 访问者返回 false 时提前停止；无法读取的子目录跳过。
 */
export function walkFiles(baseAbs: string, visit: (file: WalkedFile) => boolean | void): void {
  let stopped = false;

  const walk = (dirAbs: string, relPrefix: string): void => {
    if (stopped) return;
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (stopped) return;
      if (entry.name === ".git") continue;
      const abs = join(dirAbs, entry.name);
      const rel = relPrefix === "" ? entry.name : `${relPrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(abs, rel);
        continue;
      }
      if (entry.isFile()) {
        if (visit({ abs, relToBase: rel, name: entry.name }) === false) {
          stopped = true;
          return;
        }
        continue;
      }
      if (entry.isSymbolicLink()) {
        // 符号链接按目标类型处理：只纳入指向普通文件的链接（不递归链接目录，防环）。
        try {
          if (statSync(abs).isFile() && visit({ abs, relToBase: rel, name: entry.name }) === false) {
            stopped = true;
            return;
          }
        } catch {
          // 悬空链接：跳过。
        }
      }
    }
  };

  walk(baseAbs, "");
}

export function toPosixPath(path: string): string {
  return sep === "/" ? path : path.split(sep).join("/");
}

/** 执行 glob 工具。 */
export function executeGlobTool(input: Record<string, unknown>, cwd: string): ToolResult {
  const pattern = input["pattern"];
  if (typeof pattern !== "string" || pattern.trim().length === 0) {
    return fail("参数 pattern 必须是非空字符串。");
  }
  const rawPath = input["path"];
  if (rawPath !== undefined && (typeof rawPath !== "string" || rawPath.trim().length === 0)) {
    return fail("参数 path 必须是非空字符串。");
  }
  const baseRaw = rawPath ?? ".";
  const baseAbs = resolve(cwd, baseRaw);

  let stats;
  try {
    stats = statSync(baseAbs);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOENT") return fail(`起始目录不存在：${baseRaw}`);
    if (code === "EACCES" || code === "EPERM") return fail(`没有权限访问目录：${baseRaw}`);
    return fail(`无法访问目录：${baseRaw}（${errorMessage(error)}）`);
  }
  if (!stats.isDirectory()) return fail(`这不是一个目录：${baseRaw}`);

  const matcher = globToRegExp(pattern);
  const matches: { path: string; mtimeMs: number }[] = [];
  walkFiles(baseAbs, (file) => {
    if (!matcher.test(file.relToBase)) return;
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(file.abs).mtimeMs;
    } catch {
      return;
    }
    const display = toPosixPath(relative(cwd, file.abs));
    matches.push({ path: display.length > 0 ? display : basename(file.abs), mtimeMs });
  });

  if (matches.length === 0) {
    return { ok: true, content: `没有找到匹配的文件：${pattern}` };
  }
  matches.sort((a, b) => (b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const total = matches.length;
  const shown = matches.slice(0, GLOB_MAX_RESULTS).map((item) => item.path);
  let content = shown.join("\n");
  if (total > GLOB_MAX_RESULTS) {
    content += `\n\n[结果已截断：共 ${total} 个匹配，仅显示按修改时间倒序的前 ${GLOB_MAX_RESULTS} 条]`;
  }
  return { ok: true, content };
}

export function createGlobTool(): ToolDefinition {
  return {
    name: GLOB_TOOL_NAME,
    description: GLOB_TOOL_DESCRIPTION,
    parameters: GLOB_TOOL_PARAMETERS,
    execute: (args, context) => executeGlobTool(args, context.cwd),
  };
}
