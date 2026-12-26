/**
 * 内置 `bash` 工具：在工作目录执行 shell 命令（sh -c）。
 *
 * - 工作目录：默认当前回合的工作目录（`ToolContext.cwd`），相对路径按它解析；
 * - 超时：默认 60s，可用 `timeout_ms` 调整；超时会终止**整棵进程树**并返回已有输出 + 超时提示；
 * - 取消：透传 `ToolContext.signal`（04 债 ③）；取消时同样终止进程树，返回 ok=false 的已有输出；
 * - 截断：输出最多 2000 行 / 50 KiB（先到为准），截断时在结果末尾注明；
 * - 非零退出码、超时、取消都是 ok=false（不抛异常），输出保持可供模型/界面阅读。
 *
 * 同一执行器也导出给 TUI 的 `!命令` 直跑卡片复用（`runBashCommand`）。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { applyByteLimit, errorMessage, fail, splitLines } from "./fs-util.ts";
import type { ToolDefinition, ToolResult } from "./types.ts";

export const BASH_TOOL_NAME = "bash";
export const BASH_DEFAULT_TIMEOUT_MS = 60_000;
export const BASH_MAX_LINES = 2000;
export const BASH_MAX_BYTES = 50 * 1024;

export const BASH_TOOL_DESCRIPTION =
  "在当前工作目录执行一条 shell 命令（sh -c）。可选 timeout_ms 指定超时毫秒数（默认 60000），" +
  "超时会终止整个进程树并返回已有输出与超时提示。输出最多保留 2000 行或 50 KiB（先到为准），" +
  "超出会被截断并在末尾注明；非零退出码以失败结果返回。";

export const BASH_TOOL_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    command: { type: "string", description: "要执行的 shell 命令" },
    timeout_ms: { type: "integer", description: "超时毫秒数（可选，默认 60000）" },
  },
  required: ["command"],
  additionalProperties: false,
};

export interface BashRunOptions {
  readonly cwd: string;
  /** 超时毫秒数；省略时用默认 60000。 */
  readonly timeoutMs?: number;
  /** 取消通道（回合被 Esc/Ctrl+C 中断时触发）。 */
  readonly signal?: AbortSignal;
}

export interface BashRunResult extends ToolResult {
  /** 进程正常退出时的退出码（被信号终止/启动失败时省略）。 */
  exitCode?: number;
  /** 是否因超时被终止。 */
  timedOut: boolean;
  /** 是否因取消被终止（调用方 signal 触发）。 */
  aborted: boolean;
}

const KEEP_BYTES = BASH_MAX_BYTES + 8 * 1024;

function isPosix(): boolean {
  return process.platform !== "win32";
}

/** 杀掉子进程及其整棵进程树（POSIX：子进程是进程组组长，向 -pid 发 SIGKILL）。 */
function killProcessTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (isPosix()) {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      // 进程组不存在（可能已退出）：退回单进程 kill。
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // 进程已退出。
  }
}

/** 拼接正文与末尾附注（空正文时附注单独成行）。 */
function joinNotes(body: string, notes: readonly string[]): string {
  if (notes.length === 0) return body;
  const tail = notes.join("\n");
  return body.length === 0 ? tail : `${body}\n\n${tail}`;
}

/**
 * 执行一条 shell 命令并返回结果（bash 工具与 TUI `!` 直跑共用）。
 * 不抛异常：启动失败、非零退出、超时、取消都变成 ok=false 结果。
 */
export function runBashCommand(command: string, options: BashRunOptions): Promise<BashRunResult> {
  const { cwd, signal } = options;
  const timeoutMs = options.timeoutMs ?? BASH_DEFAULT_TIMEOUT_MS;

  if (signal?.aborted === true) {
    return Promise.resolve({
      ok: false,
      content: "命令已中断（回合被取消）。",
      timedOut: false,
      aborted: true,
    });
  }

  return new Promise<BashRunResult>((resolve) => {
    const shell = isPosix() ? "/bin/sh" : (process.env.ComSpec ?? "cmd.exe");
    const shellArgs = isPosix() ? ["-c", command] : ["/d", "/s", "/c", command];

    let settled = false;
    let timedOut = false;
    let aborted = false;
    let spawnError: unknown;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let child: ChildProcess;

    const keptChunks: Buffer[] = [];
    let keptBytes = 0;
    let totalBytes = 0;
    let totalNewlines = 0;
    let lastByte = -1;

    const onData = (chunk: Buffer): void => {
      totalBytes += chunk.length;
      for (let index = 0; index < chunk.length; index += 1) {
        if (chunk[index] === 0x0a) totalNewlines += 1;
      }
      lastByte = chunk.length > 0 ? chunk[chunk.length - 1]! : lastByte;
      if (keptBytes >= KEEP_BYTES) return; // 已超出保留上限：继续消费管道但不累积。
      const slice = chunk.length > KEEP_BYTES - keptBytes ? chunk.subarray(0, KEEP_BYTES - keptBytes) : chunk;
      keptChunks.push(slice);
      keptBytes += slice.length;
    };

    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const finish = (exitCode: number | undefined, killedBySignal: string | null): void => {
      if (settled) return;
      settled = true;
      cleanup();

      const totalLines = totalBytes === 0 ? 0 : lastByte === 0x0a ? totalNewlines : totalNewlines + 1;
      // 按字节块累积后再统一解码，避免多字节 UTF-8 字符恰好跨 data 分块时被切坏。
      let lines = splitLines(Buffer.concat(keptChunks).toString("utf8"));
      let hitLineLimit = totalLines > BASH_MAX_LINES;
      if (lines.length > BASH_MAX_LINES) {
        lines = lines.slice(0, BASH_MAX_LINES);
        hitLineLimit = true;
      }
      const byteLimited = applyByteLimit(lines, BASH_MAX_BYTES);
      lines = byteLimited.lines;
      const hitByteLimit = byteLimited.truncated;

      const notes: string[] = [];
      const truncationReasons: string[] = [];
      if (hitLineLimit) truncationReasons.push(`行数超过 ${BASH_MAX_LINES} 行`);
      if (hitByteLimit) truncationReasons.push(`输出超过 ${Math.floor(BASH_MAX_BYTES / 1024)} KiB`);
      if (truncationReasons.length > 0) {
        notes.push(`[输出已截断：${truncationReasons.join("、")}]`);
      }

      if (spawnError !== undefined) {
        notes.push(`无法启动命令：${errorMessage(spawnError)}`);
      } else if (timedOut) {
        notes.push(`[命令超时：已超过 ${timeoutMs} ms，已终止进程树]`);
      } else if (aborted) {
        notes.push("[命令已中断（回合被取消），已终止进程树]");
      } else if (exitCode !== undefined && exitCode !== 0) {
        notes.push(`[退出码：${exitCode}]`);
      } else if (exitCode === undefined && killedBySignal !== null) {
        notes.push(`[进程被信号终止：${killedBySignal}]`);
      }

      const ok = spawnError === undefined && !timedOut && !aborted && exitCode === 0;
      const result: BashRunResult = {
        ok,
        content: joinNotes(lines.join("\n"), notes),
        timedOut,
        aborted,
      };
      if (exitCode !== undefined) result.exitCode = exitCode;
      resolve(result);
    };

    const onAbort = (): void => {
      if (settled || aborted || timedOut) return;
      aborted = true;
      killProcessTree(child);
    };

    try {
      child = spawn(shell, shellArgs, {
        cwd,
        detached: isPosix(),
        stdio: ["ignore", "pipe", "pipe"],
        env: process.env,
      });
    } catch (error) {
      resolve({
        ok: false,
        content: `无法启动命令：${errorMessage(error)}`,
        timedOut: false,
        aborted: false,
      });
      return;
    }

    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("error", (error) => {
      spawnError = error;
      finish(undefined, null);
    });
    child.on("close", (code, killedBy) => {
      finish(code ?? undefined, killedBy);
    });

    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted === true) {
      onAbort();
    } else {
      timer = setTimeout(() => {
        if (settled || aborted) return;
        timedOut = true;
        killProcessTree(child);
      }, Math.max(1, timeoutMs));
    }
  });
}

/** 执行 bash 工具（把 signal 透传给子进程，供回合取消时终止进程树）。 */
export function executeBashTool(
  input: Record<string, unknown>,
  cwd: string,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const command = input["command"];
  if (typeof command !== "string" || command.trim().length === 0) {
    return Promise.resolve(fail("参数 command 必须是非空字符串。"));
  }
  const rawTimeout = input["timeout_ms"];
  let timeoutMs: number | undefined;
  if (rawTimeout !== undefined) {
    if (typeof rawTimeout !== "number" || !Number.isInteger(rawTimeout) || rawTimeout < 1) {
      return Promise.resolve(fail(`参数 timeout_ms 必须为正整数（毫秒），实际为 ${JSON.stringify(rawTimeout)}。`));
    }
    timeoutMs = rawTimeout;
  }

  return runBashCommand(command, {
    cwd,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(signal !== undefined ? { signal } : {}),
  }).then(({ ok, content }) => ({ ok, content }));
}

export function createBashTool(): ToolDefinition {
  return {
    name: BASH_TOOL_NAME,
    description: BASH_TOOL_DESCRIPTION,
    parameters: BASH_TOOL_PARAMETERS,
    execute: (args, context) => executeBashTool(args, context.cwd, context.signal),
  };
}
