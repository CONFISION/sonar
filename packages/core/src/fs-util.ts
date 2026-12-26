/**
 * 工具层共用的小工具：错误文案、行拆分、字节预算截断与原子写。
 *
 * 所有文件写入（write / edit）都走 `atomicWriteText`：同目录临时文件 + rename，
 * 要么完整落盘要么完全不动原文件；失败时清理临时文件。
 */
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ToolResult } from "./types.ts";

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function fail(message: string): ToolResult {
  return { ok: false, content: message };
}

/** 按 LF/CRLF 切行；文本以换行结尾时不把末尾空元素算作真实行。 */
export function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "" && (text.endsWith("\n") || text.endsWith("\r"))) {
    lines.pop();
  }
  return lines;
}

/** 按 UTF-8 字节预算截断一段文本，保证不切坏多字节字符。 */
export function truncateUtf8(text: string, maxBytes: number): string {
  let used = 0;
  let out = "";
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8");
    if (used + size > maxBytes) break;
    out += char;
    used += size;
  }
  return out;
}

/** 在字节上限内保留尽可能多的行；单行本身超限时按字节截断该行。 */
export function applyByteLimit(
  lines: readonly string[],
  maxBytes: number,
): { lines: string[]; truncated: boolean } {
  const out: string[] = [];
  let bytes = 0;
  let truncated = false;
  for (const line of lines) {
    const lineBytes = Buffer.byteLength(line, "utf8");
    const separator = out.length > 0 ? 1 : 0;
    if (bytes + separator + lineBytes <= maxBytes) {
      out.push(line);
      bytes += separator + lineBytes;
      continue;
    }
    truncated = true;
    if (out.length === 0) {
      const clipped = truncateUtf8(line, maxBytes);
      if (clipped.length > 0) out.push(clipped);
    }
    break;
  }
  return { lines: out, truncated };
}

/** 把文件系统错误码翻成中文提示（不泄露内部路径细节以外的信息）。 */
export function describeFsError(rawPath: string, action: "读取" | "写入" | "编辑", error: unknown): string {
  const code = (error as { code?: string }).code;
  if (code === "ENOENT") return `文件不存在：${rawPath}`;
  if (code === "EACCES" || code === "EPERM") return `没有权限${action}：${rawPath}`;
  if (code === "ENOTDIR") return `路径中有一段不是目录：${rawPath}`;
  if (code === "EISDIR") return `这是一个目录，不是文件：${rawPath}`;
  return `无法${action}文件：${rawPath}（${errorMessage(error)}）`;
}

let tempCounter = 0;

/**
 * 原子写入 UTF-8 文本：自动创建缺失父目录，先写同目录临时文件再 rename 覆盖目标。
 * 任一步失败会清理临时文件并抛出原始错误（由调用方翻成 ok=false 结果）。
 */
export function atomicWriteText(target: string, content: string): void {
  const directory = dirname(target);
  mkdirSync(directory, { recursive: true });
  tempCounter += 1;
  const tempPath = `${target}.sonar-tmp-${process.pid}-${Date.now()}-${tempCounter}`;
  try {
    writeFileSync(tempPath, content, { encoding: "utf8" });
    renameSync(tempPath, target);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // 临时文件可能尚未创建或已被 rename：忽略清理失败。
    }
    throw error;
  }
}
