/**
 * 真实 PTY + `@xterm/headless` 终端模拟器测试脚手架（ticket 03 引入，ticket 04 扩展）。
 *
 * - `PtySession`：用 `pty-helper.py` 在真伪终端里 spawn 子进程，把子进程 stdout 喂给
 *   `@xterm/headless` 解析成屏幕；按键字节写回 PTY 从端。断言按「终端解析后的屏幕」
 *   与「终端缓冲区 cell 的颜色」进行，而不是比对原始 ANSI 字符串。
 * - `startFakeOpenAI`：本地假 OpenAI 兼容 SSE 端点（127.0.0.1 随机端口），
 *   配合临时 `SONAR_HOME` 让真 `sonar` 进程走完整 provider → agent → TUI 链路，
 *   不触碰任何生产代码分支。
 *
 * 仅在 POSIX 且 PATH 里有 python3 时可用；调用方用 `PTY_SUPPORTED` 做整组 skip 守卫。
 */
import { Terminal } from "@xterm/headless";
import { resolve } from "node:path";

export const PTY_COLS = 120;
export const PTY_ROWS = 40;
export const PYTHON3 = Bun.which("python3");
// pty-helper.py 用 POSIX `pty` 模块 + setsid/TIOCSCTTY/TIOCSWINSZ；Windows 上不可用。
export const PTY_SUPPORTED = process.platform !== "win32" && PYTHON3 !== null;
export const PTY_HELPER = resolve(import.meta.dir, "pty-helper.py");

interface SubprocessLike {
  readonly stdin: { write(data: string): unknown; end(): unknown };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly exitCode: number | null;
  kill(signal?: number | string): void;
}

/** 终端缓冲区里一个 cell 的背景色（默认底 / 调色板 / truecolor RGB 三态）。 */
export interface CellColor {
  readonly kind: "default" | "palette" | "rgb";
  /** 调色板索引（kind=palette）或 0xRRGGBB（kind=rgb）；default 时为 0。 */
  readonly value: number;
  /** kind=rgb 时的 `#rrggbb` 小写十六进制。 */
  readonly hex?: string;
}

export class PtySession {
  readonly term: Terminal;
  readonly proc: SubprocessLike;
  /** 终端尺寸（默认 PTY_COLS × PTY_ROWS；测试可按需指定窄/宽屏）。 */
  readonly cols: number;
  readonly rows: number;
  /** 子进程 stdout 的原始解码文本（按到达顺序拼接，用于断言「先…后…」的帧顺序）。 */
  #raw = "";
  #decoder = new TextDecoder();
  #writes: Promise<void> = Promise.resolve();
  #stderr = "";
  #closed = false;

  constructor(
    home: string,
    sonarHome: string,
    extraEnv: Record<string, string | undefined> = {},
    command: readonly string[],
    options: { readonly cols?: number; readonly rows?: number } = {},
  ) {
    this.cols = options.cols ?? PTY_COLS;
    this.rows = options.rows ?? PTY_ROWS;
    this.term = new Terminal({ cols: this.cols, rows: this.rows, allowProposedApi: true, scrollback: 200 });
    const env = { ...process.env } as Record<string, string | undefined>;
    delete env.NO_COLOR;
    delete env.FORCE_COLOR;
    env.HOME = home;
    env.SONAR_HOME = sonarHome;
    env.TERM = "xterm-256color";
    env.COLORTERM = "truecolor";
    env.SONAR_SYMBOLS = "unicode";
    env.SONAR_TEST_KEY = "test-key-123";
    env.LANG = "C.UTF-8";
    env.PTY_COLS = String(this.cols);
    env.PTY_ROWS = String(this.rows);
    for (const [key, value] of Object.entries(extraEnv)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }

    this.proc = Bun.spawn({
      cmd: [PYTHON3 ?? "python3", PTY_HELPER, ...command],
      cwd: home,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    }) as unknown as SubprocessLike;

    // 终端模拟器对终端查询（DA1/DECRQM/CPR 等）的应答回写给 PTY，模拟真实终端。
    this.term.onData(data => {
      if (this.#closed) return;
      try {
        this.proc.stdin.write(data);
      } catch {
        // 进程已退出。
      }
    });

    void this.#pump();
    void this.#pumpStderr();
  }

  async #pump(): Promise<void> {
    const reader = this.proc.stdout.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = this.#decoder.decode(value, { stream: true });
        if (text === "") continue;
        this.#raw += text;
        this.#writes = this.#writes.then(
          () =>
            new Promise<void>(resolveWrite => {
              this.term.write(text, resolveWrite);
            }),
        );
      }
    } catch {
      // 进程结束时管道关闭。
    }
  }

  async #pumpStderr(): Promise<void> {
    const reader = this.proc.stderr.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        this.#stderr += decoder.decode(value, { stream: true });
      }
    } catch {
      // 忽略。
    }
  }

  /** 写入按键字节到 PTY 从端。 */
  write(data: string): void {
    try {
      this.proc.stdin.write(data);
    } catch {
      // 忽略已退出。
    }
  }

  async flush(): Promise<void> {
    await this.#writes;
  }

  /** 子进程 stdout 到目前为止的原始文本（帧顺序即到达顺序）。 */
  rawOutput(): string {
    return this.#raw;
  }

  screenLines(): string[] {
    const buffer = this.term.buffer.active;
    const lines: string[] = [];
    for (let row = 0; row < this.rows; row++) {
      lines.push(buffer.getLine(row)?.translateToString(true) ?? "");
    }
    return lines;
  }

  screenText(): string {
    return this.screenLines().join("\n");
  }

  /** 屏幕第 `row` 行第 `col` 列的 cell（越界返回 undefined）。 */
  cell(row: number, col: number) {
    return this.term.buffer.active.getLine(row)?.getCell(col);
  }

  /** 某行第 `col` 列 cell 的背景色分类（默认底 / 调色板 / truecolor）。 */
  backgroundAt(row: number, col: number): CellColor | undefined {
    const cell = this.cell(row, col);
    if (cell === undefined) return undefined;
    if (cell.isBgDefault()) return { kind: "default", value: 0 };
    if (cell.isBgRGB()) {
      const value = cell.getBgColor();
      return { kind: "rgb", value, hex: `#${value.toString(16).padStart(6, "0")}` };
    }
    return { kind: "palette", value: cell.getBgColor() };
  }

  /** 某行第 `col` 列 cell 的前景色分类（默认前景 / 调色板 / truecolor）。 */
  foregroundAt(row: number, col: number): CellColor | undefined {
    const cell = this.cell(row, col);
    if (cell === undefined) return undefined;
    if (cell.isFgDefault()) return { kind: "default", value: 0 };
    if (cell.isFgRGB()) {
      const value = cell.getFgColor();
      return { kind: "rgb", value, hex: `#${value.toString(16).padStart(6, "0")}` };
    }
    return { kind: "palette", value: cell.getFgColor() };
  }

  /** 某行里背景色等于 `color`（truecolor hex）的 cell 数。 */
  countBackground(row: number, color: CellColor): number {
    const buffer = this.term.buffer.active;
    const line = buffer.getLine(row);
    if (line === undefined) return 0;
    let count = 0;
    for (let col = 0; col < this.cols; col++) {
      const cell = line.getCell(col);
      if (cell === undefined) continue;
      if (color.kind === "rgb") {
        if (cell.isBgRGB() && cell.getBgColor() === color.value) count += 1;
      } else if (color.kind === "default") {
        if (cell.isBgDefault()) count += 1;
      } else if (cell.isBgPalette() && cell.getBgColor() === color.value) {
        count += 1;
      }
    }
    return count;
  }

  /**
   * 等待终端模拟器解析后的屏幕满足条件（按屏幕文本断言，不比对原始 ANSI 串）。
   */
  async waitFor(
    predicate: (screen: string, lines: readonly string[]) => boolean,
    timeoutMs: number,
    description: string,
  ): Promise<{ screen: string; lines: readonly string[] }> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await this.flush();
      const lines = this.screenLines();
      const screen = lines.join("\n");
      if (predicate(screen, lines)) return { screen, lines };
      await Bun.sleep(40);
    }
    await this.flush();
    const lines = this.screenLines();
    const screen = lines.join("\n");
    throw new Error(
      `等待屏幕条件超时：${description}\n--- 当前屏幕（${this.cols}x${this.rows}） ---\n${screen}\n--- stderr ---\n${this.#stderr}`,
    );
  }

  async waitForLine(
    predicate: (line: string, row: number) => boolean,
    timeoutMs: number,
    description: string,
  ): Promise<string> {
    const { lines } = await this.waitFor(
      (_screen, screenLines) => screenLines.some((line, row) => predicate(line, row)),
      timeoutMs,
      description,
    );
    for (let row = 0; row < lines.length; row++) {
      const line = lines[row]!;
      if (predicate(line, row)) return line;
    }
    return "";
  }

  /** 与 `waitForLine` 相同，但同时返回命中行的行号（便于断言「画面不跳」）。 */
  async waitForRow(
    predicate: (line: string, row: number) => boolean,
    timeoutMs: number,
    description: string,
  ): Promise<{ line: string; row: number }> {
    const { lines } = await this.waitFor(
      (_screen, screenLines) => screenLines.some((line, row) => predicate(line, row)),
      timeoutMs,
      description,
    );
    for (let row = 0; row < lines.length; row++) {
      const line = lines[row]!;
      if (predicate(line, row)) return { line, row };
    }
    throw new Error(`未找到匹配行：${description}`);
  }

  async waitForScreen(
    predicate: (screen: string, lines: readonly string[]) => boolean,
    timeoutMs: number,
    description: string,
  ): Promise<string> {
    const { screen } = await this.waitFor((text, lines) => predicate(text, lines), timeoutMs, description);
    return screen;
  }

  async waitForExit(timeoutMs: number): Promise<number> {
    const timeout = new Promise<never>((_, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`进程未在 ${timeoutMs}ms 内退出\n${this.screenText()}`)),
        timeoutMs,
      );
      timer.unref?.();
    });
    const code = await Promise.race([this.proc.exited, timeout]);
    await this.flush();
    return code;
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.proc.exitCode === null) {
      this.write("\x03");
      const exited = await Promise.race([this.proc.exited, Bun.sleep(500).then(() => null)]);
      if (exited === null && this.proc.exitCode === null) this.proc.kill("SIGTERM");
    }
  }
}

// ---------------------------------------------------------------------------
// 本地假 OpenAI 兼容 SSE 端点
// ---------------------------------------------------------------------------

/** SSE 脚本里的一帧：`data` 为 `data: {...}` 的 JSON 载荷，`text` 为原始 data 文本（如 `[DONE]`）。 */
export type FakeFrame =
  | { readonly data: Record<string, unknown> }
  | { readonly text: string }
  | { readonly delay: number };

export interface FakeCall {
  /** 本次运行中第几个 chat/completions 请求（从 0 开始）。 */
  readonly index: number;
  /** 解析后的请求体（model / messages / tools / stream / …）。 */
  readonly body: Record<string, unknown>;
  /** 客户端是否已中断该请求。 */
  readonly aborted: () => boolean;
}

export type FakeScript = (call: FakeCall) => AsyncIterable<FakeFrame> | Iterable<FakeFrame>;

export interface FakeOpenAI {
  /** 形如 `http://127.0.0.1:<port>/v1` 的 baseUrl，可直接写进 config.json。 */
  readonly baseUrl: string;
  /** 收到的请求体（按顺序）。 */
  readonly requests: Record<string, unknown>[];
  /** 客户端中断（Esc）过的请求数。 */
  readonly abortedCount: () => number;
  stop(): void;
}

/** 组装一个 OpenAI 流式 chunk（choices[0].delta）。 */
export function chatChunk(delta: Record<string, unknown>, finishReason?: string): Record<string, unknown> {
  return {
    id: "chatcmpl-fake",
    object: "chat.completion.chunk",
    created: 1,
    model: "local-chat",
    choices: [{ index: 0, delta, finish_reason: finishReason ?? null }],
  };
}

/** 文本增量 chunk。 */
export function textChunk(content: string): Record<string, unknown> {
  return chatChunk({ content });
}

/** 思考增量 chunk（OpenAI 兼容端点用 reasoning_content 透传 reasoning）。 */
export function reasoningChunk(reasoning: string): Record<string, unknown> {
  return chatChunk({ reasoning_content: reasoning });
}

/** 工具调用增量 chunk：首个分片带 id/name，之后可只带 arguments 分片。 */
export function toolCallChunk(
  index: number,
  call: { readonly id?: string; readonly name?: string; readonly arguments?: string },
): Record<string, unknown> {
  const fn: Record<string, unknown> = {};
  if (call.name !== undefined) fn["name"] = call.name;
  if (call.arguments !== undefined) fn["arguments"] = call.arguments;
  const entry: Record<string, unknown> = { index, type: "function", function: fn };
  if (call.id !== undefined) entry["id"] = call.id;
  return chatChunk({ tool_calls: [entry] });
}

/** usage 块（choices 为空数组）。 */
export function usageChunk(inputTokens: number, outputTokens: number): Record<string, unknown> {
  return {
    id: "chatcmpl-fake",
    object: "chat.completion.chunk",
    created: 1,
    model: "local-chat",
    choices: [],
    usage: {
      prompt_tokens: inputTokens,
      completion_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens,
    },
  };
}

/**
 * 启动本地假 OpenAI 兼容端点（127.0.0.1 随机端口）。
 *
 * `script` 按请求序号决定这一轮流式响应；每个请求都在独立的流里逐帧写出，
 * `{ delay: ms }` 用于制造可被 Esc 打断的慢速流。客户端中断时停止写帧。
 */
export function startFakeOpenAI(script: FakeScript): FakeOpenAI {
  const requests: Record<string, unknown>[] = [];
  let aborted = 0;
  let callIndex = 0;

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    // SSE 是长连接：单帧间隔远小于默认 idleTimeout，调大避免慢流被服务端先掐断。
    idleTimeout: 60,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
        return new Response("not found", { status: 404 });
      }
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return new Response("bad json", { status: 400 });
      }
      requests.push(body);
      const index = callIndex;
      callIndex += 1;
      const encoder = new TextEncoder();
      const frames = script({ index, body, aborted: () => request.signal.aborted });

      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          let open = true;
          const write = (text: string): boolean => {
            if (!open || request.signal.aborted) return false;
            try {
              controller.enqueue(encoder.encode(text));
              return true;
            } catch {
              open = false;
              return false;
            }
          };
          try {
            for await (const frame of frames) {
              if (!open || request.signal.aborted) break;
              if ("delay" in frame) {
                await Bun.sleep(frame.delay);
                continue;
              }
              const payload = "text" in frame ? frame.text : JSON.stringify(frame.data);
              if (!write(`data: ${payload}\n\n`)) break;
            }
          } catch {
            // 客户端中断或脚本异常：结束这条流即可。
          }
          if (open) {
            try {
              controller.close();
            } catch {
              // 已被取消。
            }
          }
        },
        cancel() {
          aborted += 1;
        },
      });

      return new Response(stream, {
        headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
      });
    },
  });

  const port = server.port ?? 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    abortedCount: () => aborted,
    stop() {
      void server.stop(true);
    },
  };
}
