/**
 * 剪贴板写入（ticket 08 `/copy`）：
 * 优先平台剪贴板命令（pbcopy / clip / wl-copy / xclip / xsel），
 * 不可用时回退 OSC 52（`ESC ] 52 ; c ; <base64> BEL`）；
 * 全部可注入（platform / which / runCommand / writeOsc52）便于单测；
 * 任何失败都返回中文可展示的结果对象，绝不抛异常把 TUI 打崩。
 */
import { spawnSync } from "node:child_process";
import { SONAR_ZH_COPY } from "./copy.zh.ts";

export type ClipboardMethod = "command" | "osc52";

export type ClipboardResult =
  | { readonly ok: true; readonly method: ClipboardMethod }
  | { readonly ok: false; readonly error: string };

export interface ClipboardOptions {
  readonly platform?: NodeJS.Platform | string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** 查命令是否存在（默认 Bun.which）。 */
  readonly which?: (command: string) => string | null;
  /** 用平台命令写入剪贴板（默认 spawnSync 带 stdin input）。 */
  readonly runCommand?: (command: string, args: readonly string[], input: string) => boolean;
  /** 写入 OSC 52 序列（默认写 process.stdout）；返回 false 或抛异常视为不可用。 */
  readonly writeOsc52?: (text: string) => boolean | void;
}

function defaultRunCommand(command: string, args: readonly string[], input: string): boolean {
  try {
    const result = spawnSync(command, [...args], {
      input,
      timeout: 1500,
      stdio: ["pipe", "ignore", "ignore"],
    });
    return result.status === 0 && result.error === undefined;
  } catch {
    return false;
  }
}

function defaultWriteOsc52(text: string): boolean {
  const encoded = Buffer.from(text, "utf8").toString("base64");
  process.stdout.write(`\x1b]52;c;${encoded}\x07`);
  return true;
}

function platformCommands(options: ClipboardOptions): ReadonlyArray<{ command: string; args: readonly string[] }> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (platform === "darwin") return [{ command: "pbcopy", args: [] }];
  if (platform === "win32") return [{ command: "clip", args: [] }];
  const candidates: Array<{ command: string; args: readonly string[] }> = [];
  if ((env["WAYLAND_DISPLAY"] ?? "").length > 0) {
    candidates.push({ command: "wl-copy", args: [] });
  }
  if ((env["DISPLAY"] ?? "").length > 0) {
    candidates.push({ command: "xclip", args: ["-selection", "clipboard"] });
    candidates.push({ command: "xsel", args: ["--clipboard", "--input"] });
  }
  // termux / 其他类 Unix 兜底命令（存在才用）。
  candidates.push({ command: "termux-clipboard-set", args: [] });
  return candidates;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 写文本到系统剪贴板；失败返回 `{ ok:false, error }`，绝不抛出。 */
export function copyTextToClipboard(text: string, options: ClipboardOptions = {}): ClipboardResult {
  const which = options.which ?? ((command: string) => Bun.which(command));
  const runCommand = options.runCommand ?? defaultRunCommand;
  let commandTried = false;
  let lastError = "";
  try {
    for (const candidate of platformCommands(options)) {
      let found: string | null;
      try {
        found = which(candidate.command);
      } catch {
        found = null;
      }
      if (found === null) continue;
      commandTried = true;
      try {
        if (runCommand(candidate.command, candidate.args, text)) {
          return { ok: true, method: "command" };
        }
      } catch (error) {
        lastError = errorMessage(error);
      }
    }
  } catch (error) {
    lastError = errorMessage(error);
  }
  try {
    const writeOsc52 = options.writeOsc52 ?? defaultWriteOsc52;
    const result = writeOsc52(text);
    if (result !== false) return { ok: true, method: "osc52" };
    lastError = lastError.length > 0 ? lastError : SONAR_ZH_COPY.sessionCopy.clipboardOsc52Unavailable;
  } catch (error) {
    lastError = errorMessage(error);
  }
  const reason =
    lastError.length > 0
      ? lastError
      : commandTried
        ? SONAR_ZH_COPY.sessionCopy.clipboardCommandFailed
        : SONAR_ZH_COPY.sessionCopy.clipboardNoChannel;
  return { ok: false, error: reason };
}
