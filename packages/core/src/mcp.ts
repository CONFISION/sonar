/**
 * MCP（Model Context Protocol）客户端与工具接入（ticket 12 / spec 故事 44）。
 *
 * v1 只接 tools（不做 resources / prompts）：
 * - 传输：stdio（子进程 + 行分隔 JSON-RPC 2.0）与 streamable HTTP（POST JSON-RPC，
 *   支持 JSON 与 SSE 响应、Mcp-Session-Id 回传）；
 * - 握手：initialize → notifications/initialized → tools/list（支持 nextCursor 分页）→ tools/call；
 * - 每个 server 独立连接与状态：单个 server 失败只标记该 server 为 error，不影响其它 server
 *   与内置工具；连接失败/坏 JSON/进程早退都不抛到上层（不使整个声呐崩溃）；
 * - 工具转为普通 ToolDefinition：名字 `mcp__<server>__<tool>`（字符清洗 + 防碰撞），
 *   复用 executeToolCall / approveTool / 事件流 / TUI 卡片 / 取消与中断补偿同一路径；
 * - 退出或关闭时杀掉 stdio 子进程（POSIX 杀整棵进程组），HTTP 会话发 DELETE 尽力清理；
 * - 错误文案均为中文，且绝不回显配置里的 headers / env 值（不打印敏感值）。
 *
 * 提示词零内嵌（ADR-0002）：这里不往模型请求里塞任何隐藏指令；工具名/描述/参数 schema
 * 都来自 server 的 tools/list（缺失描述时给出可在 `/tools` 看见的兜底说明）。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { abortError, isAbortError } from "@sonar/ai";
import type { ToolDefinition, ToolResult } from "./types.ts";

export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const MCP_CLIENT_NAME = "sonar";
export const MCP_CLIENT_VERSION = "0.1.0";
export const MCP_TOOL_PREFIX = "mcp__";
/** OpenAI 兼容工具名上限（字符集 ^[A-Za-z0-9_-]{1,64}$）。 */
export const MCP_MAX_TOOL_NAME_LENGTH = 64;

/** 配置里接受的 MCP 服务器 type 取值（http 三种别名为同一传输）。 */
export const MCP_SERVER_TYPES = ["stdio", "http", "streamable-http", "streamableHttp"] as const;
export type McpServerTypeInput = (typeof MCP_SERVER_TYPES)[number];
/** 对外展示/内部归一后的传输类型。 */
export type McpServerType = "stdio" | "http";

export interface McpStdioServerConfig {
  type: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface McpHttpServerConfig {
  type: "http" | "streamable-http" | "streamableHttp";
  url: string;
  headers?: Record<string, string>;
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

/** 握手相关请求（initialize / initialized / tools/list）的合理超时。 */
export const MCP_DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
/** 普通请求（如 tools/list 后续调用）超时。 */
export const MCP_DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** tools/call 超时（工具本身可能较慢）。 */
export const MCP_DEFAULT_TOOL_TIMEOUT_MS = 120_000;
const STDERR_TAIL_BYTES = 8 * 1024;
const ERROR_SUMMARY_MAX_CHARS = 400;

export interface McpConnectOptions {
  /** stdio 服务器缺省 cwd（配置项 cwd 优先）；默认 process.cwd()。 */
  cwd?: string;
  /** stdio 环境变量基座（配置项 env 覆盖其上）；默认 process.env。 */
  env?: Readonly<Record<string, string | undefined>>;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  toolTimeoutMs?: number;
}

export type McpConnectionStatus = "connected" | "error";

/** `/mcp` 展示用的服务器状态快照（每次读取都反映真实连接状态，不是常量）。 */
export interface McpServerStatus {
  name: string;
  type: McpServerType;
  status: McpConnectionStatus;
  /** 从该 server 发现到的工具数量（连接失败时为 0）。 */
  toolCount: number;
  /** status=error 时的中文错误摘要（不含 headers/env 等敏感值）。 */
  error?: string;
}

/** 一个 MCP 工具定义的来源（`/tools` 展示来源、排查用）。 */
export interface McpToolOrigin {
  server: string;
  tool: string;
  definitionName: string;
}

/** 已接好的 MCP 服务器集合：工具与状态对 CLI/TUI 只读暴露，退出时 close()。 */
export interface McpManager {
  readonly tools: readonly ToolDefinition[];
  readonly statuses: readonly McpServerStatus[];
  originOf(definitionName: string): McpToolOrigin | undefined;
  close(): Promise<void>;
}

/** MCP 客户端错误（中文诊断）；server 名仅作内部定位，不包含 headers/env 值。 */
export class McpError extends Error {
  readonly server: string;

  constructor(server: string, message: string) {
    super(message);
    this.name = "McpError";
    this.server = server;
  }
}

/** JSON-RPC 层错误（server 明确返回的 error；工具级失败，不视为传输断开）。 */
class McpRpcError extends McpError {
  readonly code: number;

  constructor(server: string, code: number, message: string) {
    super(server, message);
    this.name = "McpRpcError";
    this.code = code;
  }
}

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 把多行文本压成单行并截断（诊断摘要用；不改变内部敏感值过滤策略——调用方不传 headers/env）。 */
function flattenText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncateFlat(text: string, max: number): string {
  const flat = flattenText(text);
  if (flat.length <= max) return flat;
  return `${flat.slice(0, Math.max(0, max - 1))}…`;
}

function errorSummary(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return truncateFlat(raw.length > 0 ? raw : "未知错误", ERROR_SUMMARY_MAX_CHARS);
}

/** 收集配置里不应回显到诊断中的敏感值（headers / env 值；过短的值不参与避免误伤普通文本）。 */
function collectSecretsFromValues(values: readonly string[]): readonly string[] {
  return values
    .filter((value) => typeof value === "string" && value.length >= 4)
    .sort((a, b) => b.length - a.length);
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  let output = text;
  for (const secret of secrets) {
    if (output.includes(secret)) output = output.split(secret).join("***");
  }
  return output;
}

function rpcErrorFrom(server: string, error: unknown, secrets: readonly string[] = []): McpRpcError {
  if (isPlainObject(error)) {
    const code = typeof error["code"] === "number" ? error["code"] : -32603;
    const rawMessage = error["message"];
    const message =
      typeof rawMessage === "string" && rawMessage.trim().length > 0 ? flattenText(rawMessage) : "未知错误";
    return new McpRpcError(
      server,
      code,
      `MCP 服务器 ${server} 返回 JSON-RPC 错误（代码 ${code}）：${truncateFlat(redactSecrets(message, secrets), 240)}`,
    );
  }
  return new McpRpcError(
    server,
    -32603,
    `MCP 服务器 ${server} 返回了格式错误的 JSON-RPC 错误：${truncateFlat(redactSecrets(JSON.stringify(error) ?? String(error), secrets), 160)}`,
  );
}

// ---------------------------------------------------------------------------
// 工具名清洗与防碰撞
// ---------------------------------------------------------------------------

function sanitizeNameSegment(segment: string): string {
  const cleaned = segment.replace(/[^A-Za-z0-9_-]/g, "_");
  return cleaned.length > 0 ? cleaned : "_";
}

function shortHash(text: string): string {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/** 构造模型可读的 MCP 工具名：`mcp__<server>__<tool>`（字符清洗；超长截断加短哈希）。 */
export function buildMcpToolName(serverName: string, toolName: string): string {
  const full = `${MCP_TOOL_PREFIX}${sanitizeNameSegment(serverName)}__${sanitizeNameSegment(toolName)}`;
  if (full.length <= MCP_MAX_TOOL_NAME_LENGTH) return full;
  const hash = shortHash(full);
  const room = MCP_MAX_TOOL_NAME_LENGTH - hash.length - 1;
  return `${full.slice(0, room)}_${hash}`;
}

function allocateUniqueToolName(serverName: string, toolName: string, used: Set<string>): string {
  const base = buildMcpToolName(serverName, toolName);
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    const tail = `_${suffix}`;
    const head = base.length + tail.length > MCP_MAX_TOOL_NAME_LENGTH
      ? base.slice(0, MCP_MAX_TOOL_NAME_LENGTH - tail.length)
      : base;
    candidate = `${head}${tail}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

// ---------------------------------------------------------------------------
// JSON-RPC 传输客户端接口
// ---------------------------------------------------------------------------

interface RpcClient {
  /** 传输/协议级致命错误（进程退出、坏 JSON、HTTP 失败等）；连接中为 undefined。 */
  readonly failure: McpError | undefined;
  request(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown>;
  notify(method: string, params: unknown, timeoutMs?: number): Promise<void>;
  setNegotiatedProtocolVersion(version: string): void;
  close(): Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

// ---------------------------------------------------------------------------
// stdio 传输：子进程 + 行分隔 JSON-RPC
// ---------------------------------------------------------------------------

interface PendingStdioRequest {
  readonly method: string;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer?: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

class StdioRpcClient implements RpcClient {
  private readonly serverName: string;
  private readonly child: ChildProcess;
  private readonly ready: Promise<void>;
  private readonly exitPromise: Promise<void>;
  private readonly secrets: readonly string[];
  private nextId = 1;
  private readonly pending = new Map<number, PendingStdioRequest>();
  private failureError: McpError | undefined;
  private disposed = false;
  private processClosed = false;
  private stdoutBuffer = "";
  private stderrTail = "";

  constructor(serverName: string, config: McpStdioServerConfig, options: McpConnectOptions) {
    this.serverName = serverName;
    this.secrets = collectSecretsFromValues(Object.values(config.env ?? {}));
    const baseEnv = options.env ?? process.env;
    const env: Record<string, string | undefined> = { ...baseEnv, ...(config.env ?? {}) };
    const args = [...(config.args ?? [])];
    const cwd = config.cwd ?? options.cwd ?? process.cwd();
    try {
      this.child = spawn(config.command, args, {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        // POSIX 下让子进程自成进程组，退出/关闭时可以向 -pid 发信号杀整棵树。
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (error) {
      throw new McpError(
        serverName,
        `无法启动 MCP 服务器 ${serverName}（命令：${config.command}）：${errorText(error)}`,
      );
    }

    this.exitPromise = new Promise<void>((resolve) => {
      this.child.once("close", () => {
        this.processClosed = true;
        resolve();
      });
    });

    // 首次请求前等 spawn/error 落地：命令不存在时能给出「无法启动...」的中文诊断，
    // 而不是只看到「输入管道不可写」这种次生错误。
    this.ready = new Promise<void>((resolve) => {
      const done = (): void => resolve();
      this.child.once("spawn", done);
      this.child.once("error", done);
      this.child.once("close", done);
    });

    this.child.on("error", (error) => {
      this.handleFatal(
        new McpError(
          serverName,
          `无法启动或运行 MCP 服务器 ${serverName}（命令：${config.command}）：${errorText(error)}`,
        ),
      );
    });

    this.child.on("close", (code, signal) => {
      if (this.disposed) return;
      const status =
        signal !== null && signal !== undefined ? `信号 ${signal}` : `退出码 ${code ?? "未知"}`;
      const stderr = this.stderrSummary();
      this.handleFatal(
        new McpError(
          serverName,
          `MCP 服务器进程已退出（${status}）${stderr !== undefined ? `；stderr：${stderr}` : ""}。`,
        ),
      );
    });

    const stdout = this.child.stdout;
    stdout?.on("data", (chunk: Buffer | string) => {
      this.onStdoutChunk(chunk);
    });
    stdout?.on("error", () => {
      // 进程关闭时管道错误属正常清理，不单独作为致命错误；进程退出事件会处理。
    });

    const stderr = this.child.stderr;
    stderr?.on("data", (chunk: Buffer | string) => {
      this.appendStderr(chunk);
    });
    stderr?.on("error", () => {
      // 同上：忽略清理阶段的管道错误。
    });

    const stdin = this.child.stdin;
    stdin?.on("error", (error) => {
      this.handleFatal(
        new McpError(serverName, `无法向 MCP 服务器 ${serverName} 写入请求：${errorText(error)}。`),
      );
    });
  }

  get failure(): McpError | undefined {
    return this.failureError;
  }

  setNegotiatedProtocolVersion(_version: string): void {
    // stdio 不需要回传协议版本头。
  }

  private appendStderr(chunk: Buffer | string): void {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    this.stderrTail = (this.stderrTail + text).slice(-STDERR_TAIL_BYTES);
  }

  private stderrSummary(): string | undefined {
    const flat = flattenText(this.stderrTail);
    return flat.length > 0 ? truncateFlat(redactSecrets(flat, this.secrets), 200) : undefined;
  }

  private handleFatal(error: McpError): void {
    if (this.disposed) return;
    if (this.failureError === undefined) this.failureError = error;
    const failure = this.failureError;
    for (const id of [...this.pending.keys()]) {
      const pending = this.settlePending(id);
      pending?.reject(failure);
    }
  }

  private settlePending(id: number): PendingStdioRequest | undefined {
    const pending = this.pending.get(id);
    if (pending === undefined) return undefined;
    this.pending.delete(id);
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    if (pending.signal !== undefined && pending.onAbort !== undefined) {
      pending.signal.removeEventListener("abort", pending.onAbort);
    }
    return pending;
  }

  private onStdoutChunk(chunk: Buffer | string): void {
    if (this.disposed || this.failureError !== undefined) return;
    this.stdoutBuffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    while (true) {
      const newlineIndex = this.stdoutBuffer.indexOf("\n");
      if (newlineIndex < 0) break;
      const rawLine = this.stdoutBuffer.slice(0, newlineIndex);
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.trim().length === 0) continue;
      this.handleLine(line);
      if (this.failureError !== undefined) return;
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.handleFatal(
        new McpError(
          this.serverName,
          `MCP 服务器 ${this.serverName} 返回了不是合法 JSON 的响应：${truncateFlat(redactSecrets(line, this.secrets), 120)}`,
        ),
      );
      return;
    }
    if (!isPlainObject(parsed)) {
      this.handleFatal(
        new McpError(this.serverName, `MCP 服务器 ${this.serverName} 返回的响应不是 JSON 对象。`),
      );
      return;
    }

    const method = parsed["method"];
    const id = parsed["id"];
    const hasMethod = typeof method === "string";
    const hasId = typeof id === "number" || typeof id === "string";

    if (hasMethod && hasId) {
      // server 主动发来的请求：v1 只接 tools，不支持客户端方法，按 JSON-RPC 回 method not found。
      try {
        this.writeMessage({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `客户端不支持该方法：${method}` },
        });
      } catch {
        // 写回失败由 stdin error/进程退出路径处理。
      }
      return;
    }
    if (hasMethod) {
      // server 通知（如 notifications/message）：忽略，不打断进行中的请求。
      return;
    }
    if (!hasId) {
      this.handleFatal(
        new McpError(this.serverName, `MCP 服务器 ${this.serverName} 返回了缺少 id 与 method 的消息。`),
      );
      return;
    }

    if (typeof id !== "number") return; // 本客户端只发数字 id；非数字响应忽略。
    const pending = this.pending.get(id);
    if (pending === undefined) return; // 超时/取消后的迟到响应：忽略。
    this.settlePending(id);

    const error = parsed["error"];
    if (error !== undefined && error !== null) {
      pending.reject(rpcErrorFrom(this.serverName, error, this.secrets));
      return;
    }
    if (!("result" in parsed)) {
      pending.reject(
        new McpError(this.serverName, `MCP 服务器 ${this.serverName} 的响应缺少 result 或 error 字段。`),
      );
      return;
    }
    pending.resolve(parsed["result"]);
  }

  private writeMessage(message: Record<string, unknown>): void {
    if (this.disposed) {
      throw new McpError(this.serverName, `MCP 服务器 ${this.serverName} 连接已关闭。`);
    }
    const stdin = this.child.stdin;
    if (stdin === null || stdin.destroyed || !stdin.writable) {
      throw (
        this.failureError ??
        new McpError(this.serverName, `MCP 服务器 ${this.serverName} 的输入管道不可写（进程可能已退出）。`)
      );
    }
    try {
      stdin.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      throw new McpError(
        this.serverName,
        `无法向 MCP 服务器 ${this.serverName} 写入消息：${errorText(error)}`,
      );
    }
  }

  private sendCancellation(id: number, method: string): void {
    if (this.disposed || this.failureError !== undefined) return;
    try {
      this.writeMessage({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: id, reason: `客户端取消了请求 ${method}` },
      });
    } catch {
      // 取消通知是尽力而为，失败不影响取消本身。
    }
  }

  async request(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    await this.ready;
    if (this.failureError !== undefined) return Promise.reject(this.failureError);
    if (this.disposed) {
      return Promise.reject(new McpError(this.serverName, `MCP 服务器 ${this.serverName} 连接已关闭。`));
    }
    if (signal?.aborted) return Promise.reject(abortError(signal));

    const id = this.nextId;
    this.nextId += 1;
    const message: Record<string, unknown> = { jsonrpc: "2.0", id, method };
    if (params !== undefined) message["params"] = params;

    return new Promise<unknown>((resolve, reject) => {
      const pending: PendingStdioRequest = { method, resolve, reject };
      const timer = setTimeout(() => {
        this.settlePending(id);
        this.sendCancellation(id, method);
        reject(
          new McpError(
            this.serverName,
            `MCP 请求超时（${method}，${timeoutMs}ms）：服务器 ${this.serverName} 未响应。`,
          ),
        );
      }, timeoutMs);
      pending.timer = timer;
      if (signal !== undefined) {
        const onAbort = (): void => {
          this.settlePending(id);
          this.sendCancellation(id, method);
          reject(abortError(signal));
        };
        pending.signal = signal;
        pending.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.pending.set(id, pending);
      try {
        this.writeMessage(message);
      } catch (error) {
        this.settlePending(id);
        reject(error);
      }
    });
  }

  async notify(method: string, params: unknown, _timeoutMs?: number): Promise<void> {
    if (this.failureError !== undefined) throw this.failureError;
    if (this.disposed) {
      throw new McpError(this.serverName, `MCP 服务器 ${this.serverName} 连接已关闭。`);
    }
    const message: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) message["params"] = params;
    this.writeMessage(message);
  }

  private signalProcess(signal: NodeJS.Signals): void {
    if (this.processClosed) return;
    const pid = this.child.pid;
    if (pid === undefined) return;
    if (process.platform !== "win32") {
      try {
        process.kill(-pid, signal);
        return;
      } catch {
        // 进程组不存在（可能已退出）：退回单进程 kill。
      }
    }
    try {
      this.child.kill(signal);
    } catch {
      // 已退出。
    }
  }

  async close(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const closedError = new McpError(this.serverName, `MCP 服务器 ${this.serverName} 连接已关闭。`);
    for (const id of [...this.pending.keys()]) {
      const pending = this.settlePending(id);
      pending?.reject(closedError);
    }
    try {
      const stdin = this.child.stdin;
      if (stdin !== null && !stdin.destroyed) stdin.end();
    } catch {
      // 管道已关闭。
    }
    this.signalProcess("SIGTERM");
    await Promise.race([this.exitPromise, sleep(250)]);
    if (!this.processClosed) {
      this.signalProcess("SIGKILL");
      await Promise.race([this.exitPromise, sleep(500)]);
    }
  }
}

// ---------------------------------------------------------------------------
// streamable HTTP 传输：POST JSON-RPC（JSON 或 SSE 响应、Mcp-Session-Id 回传）
// ---------------------------------------------------------------------------

class HttpRpcClient implements RpcClient {
  private readonly serverName: string;
  private readonly config: McpHttpServerConfig;
  private readonly requestTimeoutMs: number;
  private readonly secrets: readonly string[];
  private nextId = 1;
  private sessionId: string | undefined;
  private protocolVersion: string | undefined;
  private failureError: McpError | undefined;
  private disposed = false;

  constructor(serverName: string, config: McpHttpServerConfig, options: McpConnectOptions) {
    this.serverName = serverName;
    this.config = config;
    this.requestTimeoutMs = options.requestTimeoutMs ?? MCP_DEFAULT_REQUEST_TIMEOUT_MS;
    this.secrets = collectSecretsFromValues(Object.values(config.headers ?? {}));
  }

  get failure(): McpError | undefined {
    return this.failureError;
  }

  setNegotiatedProtocolVersion(version: string): void {
    this.protocolVersion = version;
  }

  private fail(error: McpError): McpError {
    if (this.failureError === undefined) this.failureError = error;
    return this.failureError;
  }

  private buildHeaders(sessionId: string | undefined, withJsonBody: boolean): Headers {
    // 自定义 headers（如 Authorization）只用于请求，不进日志/错误消息。
    const headers = new Headers(this.config.headers ?? {});
    if (withJsonBody) headers.set("Content-Type", "application/json");
    headers.set("Accept", "application/json, text/event-stream");
    if (sessionId !== undefined) headers.set("Mcp-Session-Id", sessionId);
    if (this.protocolVersion !== undefined) headers.set("MCP-Protocol-Version", this.protocolVersion);
    return headers;
  }

  private captureSession(response: Response): void {
    const sid = response.headers.get("mcp-session-id");
    if (sid !== null && sid.trim().length > 0) this.sessionId = sid.trim();
  }

  private cancelNotification(requestId: number, reason: string): void {
    if (this.disposed) return;
    void this.notify("notifications/cancelled", { requestId, reason }, 1000).catch(() => {
      // 取消通知尽力而为。
    });
  }

  async request(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (this.failureError !== undefined) return Promise.reject(this.failureError);
    if (this.disposed) {
      return Promise.reject(new McpError(this.serverName, `MCP 服务器 ${this.serverName} 连接已关闭。`));
    }
    if (signal?.aborted) return Promise.reject(abortError(signal));

    const id = this.nextId;
    this.nextId += 1;
    const message: Record<string, unknown> = { jsonrpc: "2.0", id, method };
    if (params !== undefined) message["params"] = params;

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onAbort = (): void => {
      controller.abort();
    };
    if (signal !== undefined) signal.addEventListener("abort", onAbort, { once: true });

    try {
      const response = await fetch(this.config.url, {
        method: "POST",
        headers: this.buildHeaders(this.sessionId, true),
        body: JSON.stringify(message),
        signal: controller.signal,
      });
      this.captureSession(response);

      if (!response.ok) {
        const bodyText = await this.readBodyText(response, controller.signal).catch(() => "");
        const detail = truncateFlat(redactSecrets(bodyText, this.secrets), 200);
        throw this.fail(
          new McpError(
            this.serverName,
            `MCP HTTP 服务器 ${this.serverName} 返回 HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}（请求 ${method}）${detail.length > 0 ? `：${detail}` : ""}。`,
          ),
        );
      }

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.includes("text/event-stream")) {
        return await this.readSseResponse(response, id, method);
      }
      return await this.readJsonResponse(response, id, method);
    } catch (error) {
      if (error instanceof McpRpcError) throw error;
      if (signal?.aborted) {
        this.cancelNotification(id, "回合被取消");
        throw abortError(signal);
      }
      if (timedOut) {
        this.cancelNotification(id, "请求超时");
        throw new McpError(
          this.serverName,
          `MCP HTTP 请求超时（${method}，${timeoutMs}ms）：服务器 ${this.serverName} 未响应。`,
        );
      }
      if (error instanceof McpError) throw error;
      throw this.fail(
        new McpError(
          this.serverName,
          `MCP HTTP 请求失败（${method}）：${truncateFlat(redactSecrets(errorText(error), this.secrets), 200)}。`,
        ),
      );
    } finally {
      clearTimeout(timer);
      if (signal !== undefined) signal.removeEventListener("abort", onAbort);
    }
  }

  private async readBodyText(response: Response, signal: AbortSignal): Promise<string> {
    if (signal.aborted) return "";
    try {
      return await response.text();
    } catch {
      return "";
    }
  }

  private acceptIncoming(message: unknown, expectedId: number, method: string): { done: true; result: unknown } | { done: false } {
    if (Array.isArray(message)) {
      for (const item of message) {
        const outcome = this.acceptIncoming(item, expectedId, method);
        if (outcome.done) return outcome;
      }
      return { done: false };
    }
    if (!isPlainObject(message)) {
      throw this.fail(
        new McpError(this.serverName, `MCP 服务器 ${this.serverName} 返回的 JSON-RPC 响应不是 JSON 对象。`),
      );
    }
    const incomingMethod = message["method"];
    const hasMethod = typeof incomingMethod === "string";
    const incomingId = message["id"];
    const hasId = incomingId !== undefined && incomingId !== null;

    if (hasMethod) {
      // server 通知（如 notifications/progress）忽略；server 主动请求 v1 不接，忽略。
      return { done: false };
    }
    if (!hasId) {
      throw this.fail(
        new McpError(this.serverName, `MCP 服务器 ${this.serverName} 返回了缺少 id 与 method 的消息。`),
      );
    }
    if (incomingId !== expectedId) {
      throw this.fail(
        new McpError(
          this.serverName,
          `MCP 服务器 ${this.serverName} 返回了不匹配的响应 id（期望 ${expectedId}，实际 ${String(incomingId)}；请求 ${method}）。`,
        ),
      );
    }
    const error = message["error"];
    if (error !== undefined && error !== null) {
      throw rpcErrorFrom(this.serverName, error, this.secrets);
    }
    if (!("result" in message)) {
      throw this.fail(
        new McpError(this.serverName, `MCP 服务器 ${this.serverName} 的响应缺少 result 或 error 字段。`),
      );
    }
    return { done: true, result: message["result"] };
  }

  private async readJsonResponse(response: Response, expectedId: number, method: string): Promise<unknown> {
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw this.fail(
        new McpError(
          this.serverName,
          `MCP 服务器 ${this.serverName} 返回了不是合法 JSON 的响应：${truncateFlat(redactSecrets(text, this.secrets), 120)}`,
        ),
      );
    }
    const outcome = this.acceptIncoming(parsed, expectedId, method);
    if (!outcome.done) {
      throw this.fail(
        new McpError(
          this.serverName,
          `MCP 服务器 ${this.serverName} 的响应中没有与请求 id=${expectedId} 匹配的 JSON-RPC 结果（${method}）。`,
        ),
      );
    }
    return outcome.result;
  }

  private async readSseResponse(response: Response, expectedId: number, method: string): Promise<unknown> {
    const reader = response.body?.getReader();
    if (reader === undefined) {
      throw this.fail(
        new McpError(this.serverName, `MCP 服务器 ${this.serverName} 的 SSE 响应没有响应体（${method}）。`),
      );
    }
    const decoder = new TextDecoder();
    let buffer = "";
    let dataLines: string[] = [];

    const dispatchEvent = (): { done: true; result: unknown } | { done: false } => {
      if (dataLines.length === 0) return { done: false };
      const data = dataLines.join("\n");
      dataLines = [];
      const trimmed = data.trim();
      if (trimmed.length === 0) return { done: false };
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        throw this.fail(
          new McpError(
            this.serverName,
            `MCP 服务器 ${this.serverName} 返回了不是合法 JSON 的 SSE 事件：${truncateFlat(redactSecrets(trimmed, this.secrets), 120)}`,
          ),
        );
      }
      return this.acceptIncoming(parsed, expectedId, method);
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        while (true) {
          const newlineIndex = buffer.indexOf("\n");
          if (newlineIndex < 0) break;
          const rawLine = buffer.slice(0, newlineIndex);
          buffer = buffer.slice(newlineIndex + 1);
          const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
          if (line.length === 0) {
            const outcome = dispatchEvent();
            if (outcome.done) {
              void reader.cancel().catch(() => {});
              return outcome.result;
            }
            continue;
          }
          if (line.startsWith(":")) continue; // SSE 注释/心跳
          const colonIndex = line.indexOf(":");
          const field = colonIndex < 0 ? line : line.slice(0, colonIndex);
          let fieldValue = colonIndex < 0 ? "" : line.slice(colonIndex + 1);
          if (fieldValue.startsWith(" ")) fieldValue = fieldValue.slice(1);
          if (field === "data") dataLines.push(fieldValue);
          // event / id / retry 字段不影响 JSON-RPC 匹配。
        }
      }
      // 流结束但没有以空行收尾的最后一个事件也处理掉。
      const trailing = dispatchEvent();
      if (trailing.done) return trailing.result;
    } catch (error) {
      if (error instanceof McpRpcError || error instanceof McpError) throw error;
      throw error;
    } finally {
      void reader.cancel().catch(() => {});
    }
    throw this.fail(
      new McpError(
        this.serverName,
        `MCP 服务器 ${this.serverName} 的 SSE 响应结束但未收到请求 id=${expectedId} 的结果（${method}）。`,
      ),
    );
  }

  async notify(method: string, params: unknown, timeoutMs?: number): Promise<void> {
    if (this.failureError !== undefined) throw this.failureError;
    if (this.disposed) {
      throw new McpError(this.serverName, `MCP 服务器 ${this.serverName} 连接已关闭。`);
    }
    const effectiveTimeout = timeoutMs ?? this.requestTimeoutMs;
    const message: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) message["params"] = params;

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, effectiveTimeout);
    try {
      const response = await fetch(this.config.url, {
        method: "POST",
        headers: this.buildHeaders(this.sessionId, true),
        body: JSON.stringify(message),
        signal: controller.signal,
      });
      this.captureSession(response);
      if (response.status === 200 || response.status === 202 || response.status === 204) {
        void response.body?.cancel().catch(() => {});
        return;
      }
      if (!response.ok) {
        const bodyText = await response.text().catch(() => "");
        const detail = truncateFlat(redactSecrets(bodyText, this.secrets), 200);
        throw this.fail(
          new McpError(
            this.serverName,
            `MCP HTTP 通知失败（${method}）：服务器 ${this.serverName} 返回 HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}${detail.length > 0 ? `：${detail}` : ""}。`,
          ),
        );
      }
      void response.body?.cancel().catch(() => {});
    } catch (error) {
      if (error instanceof McpError) throw error;
      if (timedOut) {
        throw new McpError(
          this.serverName,
          `MCP HTTP 通知超时（${method}，${effectiveTimeout}ms）：服务器 ${this.serverName} 未响应。`,
        );
      }
      throw this.fail(
        new McpError(
          this.serverName,
          `MCP HTTP 通知失败（${method}）：${truncateFlat(redactSecrets(errorText(error), this.secrets), 200)}。`,
        ),
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const sid = this.sessionId;
    this.sessionId = undefined;
    if (sid === undefined) return;
    // streamable HTTP 会话终止：尽力发 DELETE（服务器不支持/已关闭时静默忽略）。
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1000);
    try {
      const headers = this.buildHeaders(sid, false);
      const response = await fetch(this.config.url, { method: "DELETE", headers, signal: controller.signal });
      void response.body?.cancel().catch(() => {});
    } catch {
      // 清理失败不抛：会话可能已失效或服务器不可达。
    } finally {
      clearTimeout(timer);
    }
  }
}

// ---------------------------------------------------------------------------
// 握手、tools/list 与 tools/call 结果映射
// ---------------------------------------------------------------------------

interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

function createRpcClient(serverName: string, config: McpServerConfig, options: McpConnectOptions): RpcClient {
  if (config.type === "stdio") return new StdioRpcClient(serverName, config, options);
  return new HttpRpcClient(serverName, config, options);
}

async function handshake(serverName: string, client: RpcClient, timeoutMs: number): Promise<void> {
  const result = await client.request(
    "initialize",
    {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: MCP_CLIENT_NAME, version: MCP_CLIENT_VERSION },
    },
    timeoutMs,
  );
  if (!isPlainObject(result)) {
    throw new McpError(serverName, `MCP 服务器 ${serverName} 的 initialize 响应格式有误：期望 JSON 对象。`);
  }
  const protocolVersion = result["protocolVersion"];
  if (typeof protocolVersion === "string" && protocolVersion.trim().length > 0) {
    client.setNegotiatedProtocolVersion(protocolVersion.trim());
  }
  await client.notify("notifications/initialized", undefined, timeoutMs);
}

async function listServerTools(
  serverName: string,
  client: RpcClient,
  timeoutMs: number,
): Promise<McpToolDescriptor[]> {
  const descriptors: McpToolDescriptor[] = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  for (let page = 0; page < 100; page += 1) {
    const params = cursor === undefined ? {} : { cursor };
    const result = await client.request("tools/list", params, timeoutMs);
    if (!isPlainObject(result) || !Array.isArray(result["tools"])) {
      throw new McpError(
        serverName,
        `MCP 服务器 ${serverName} 的 tools/list 响应格式有误：期望包含 tools 数组的 JSON 对象。`,
      );
    }
    for (const rawTool of result["tools"]) {
      if (!isPlainObject(rawTool) || typeof rawTool["name"] !== "string" || rawTool["name"].trim().length === 0) {
        throw new McpError(serverName, `MCP 服务器 ${serverName} 的 tools/list 返回了无效工具条目（缺少非空 name）。`);
      }
      const description = typeof rawTool["description"] === "string" ? rawTool["description"] : undefined;
      descriptors.push({
        name: rawTool["name"].trim(),
        ...(description !== undefined ? { description } : {}),
        inputSchema: rawTool["inputSchema"],
      });
    }
    const nextCursor = result["nextCursor"];
    if (typeof nextCursor === "string" && nextCursor.length > 0) {
      if (seenCursors.has(nextCursor)) {
        throw new McpError(
          serverName,
          `MCP 服务器 ${serverName} 的 tools/list 分页游标重复（${truncateFlat(nextCursor, 60)}），已中止分页。`,
        );
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
      continue;
    }
    break;
  }
  return descriptors;
}

function formatMcpToolResult(serverName: string, toolName: string, result: unknown): ToolResult {
  if (!isPlainObject(result)) {
    return {
      ok: false,
      content: `MCP 工具返回了无法解析的结果（服务器 ${serverName}，工具 ${toolName}）：期望 JSON 对象。`,
    };
  }
  const isError = result["isError"] === true;
  const parts: string[] = [];
  const rawContent = result["content"];
  if (Array.isArray(rawContent)) {
    for (const block of rawContent) {
      if (!isPlainObject(block)) continue;
      const type = block["type"];
      if (type === "text") {
        if (typeof block["text"] === "string") parts.push(block["text"]);
        continue;
      }
      if (type === "image") {
        const mime = typeof block["mimeType"] === "string" && block["mimeType"].length > 0 ? `：${block["mimeType"]}` : "";
        parts.push(`[图片内容${mime}，已省略]`);
        continue;
      }
      if (type === "audio") {
        const mime = typeof block["mimeType"] === "string" && block["mimeType"].length > 0 ? `：${block["mimeType"]}` : "";
        parts.push(`[音频内容${mime}，已省略]`);
        continue;
      }
      if (type === "resource") {
        const resource = block["resource"];
        if (isPlainObject(resource)) {
          const resourceText = resource["text"];
          if (typeof resourceText === "string") {
            parts.push(resourceText);
            continue;
          }
          const uri = resource["uri"];
          parts.push(typeof uri === "string" && uri.length > 0 ? `[资源：${uri}]` : "[资源内容]");
        } else {
          parts.push("[资源内容]");
        }
        continue;
      }
      if (type === "resource_link") {
        const uri = block["uri"];
        parts.push(typeof uri === "string" && uri.length > 0 ? `[资源链接：${uri}]` : "[资源链接]");
        continue;
      }
      parts.push(`[${typeof type === "string" && type.length > 0 ? type : "未知"} 内容]`);
    }
  }
  let content = parts.join("\n");
  if (content.length === 0) {
    const structured = result["structuredContent"];
    if (structured !== undefined) {
      try {
        content = JSON.stringify(structured);
      } catch {
        content = "";
      }
    }
  }
  if (content.length === 0) {
    content = isError
      ? `MCP 工具返回错误（服务器 ${serverName}，工具 ${toolName}），没有文本输出。`
      : "（MCP 工具没有返回文本内容）";
  }
  return { ok: !isError, content };
}

async function callTool(
  client: RpcClient,
  serverName: string,
  toolName: string,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<ToolResult> {
  try {
    const result = await client.request("tools/call", { name: toolName, arguments: args }, timeoutMs, signal);
    return formatMcpToolResult(serverName, toolName, result);
  } catch (error) {
    if (isAbortError(error) || signal?.aborted === true) {
      return { ok: false, content: `MCP 工具调用已中断（服务器 ${serverName}，工具 ${toolName}）。` };
    }
    if (error instanceof McpRpcError) {
      return {
        ok: false,
        content: `MCP 工具调用失败（服务器 ${serverName}，工具 ${toolName}）：${error.message}`,
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      content: message.length > 0 ? message : `MCP 工具调用失败（服务器 ${serverName}，工具 ${toolName}）。`,
    };
  }
}

// ---------------------------------------------------------------------------
// 服务器集合管理
// ---------------------------------------------------------------------------

interface ServerEntry {
  readonly name: string;
  readonly type: McpServerType;
  client?: RpcClient;
  connectError?: string;
  toolCount: number;
}

class McpManagerImpl implements McpManager {
  readonly tools: readonly ToolDefinition[];
  private readonly entries: readonly ServerEntry[];
  private readonly origins: ReadonlyMap<string, McpToolOrigin>;

  constructor(entries: readonly ServerEntry[], tools: readonly ToolDefinition[], origins: ReadonlyMap<string, McpToolOrigin>) {
    this.entries = entries;
    this.tools = tools;
    this.origins = origins;
  }

  get statuses(): readonly McpServerStatus[] {
    return this.entries.map((entry): McpServerStatus => {
      if (entry.client !== undefined) {
        const failure = entry.client.failure;
        if (failure === undefined) {
          return { name: entry.name, type: entry.type, status: "connected", toolCount: entry.toolCount };
        }
        return {
          name: entry.name,
          type: entry.type,
          status: "error",
          toolCount: entry.toolCount,
          error: errorSummary(failure),
        };
      }
      return {
        name: entry.name,
        type: entry.type,
        status: "error",
        toolCount: entry.toolCount,
        error: entry.connectError ?? `MCP 服务器 ${entry.name} 连接失败。`,
      };
    });
  }

  originOf(definitionName: string): McpToolOrigin | undefined {
    return this.origins.get(definitionName);
  }

  async close(): Promise<void> {
    await Promise.all(
      this.entries.map(async (entry) => {
        if (entry.client === undefined) return;
        try {
          await entry.client.close();
        } catch {
          // 关闭尽力而为，不向调用方抛错。
        }
      }),
    );
  }
}

function normalizedType(config: McpServerConfig): McpServerType {
  return config.type === "stdio" ? "stdio" : "http";
}

/**
 * 按配置连接全部 MCP 服务器并发现工具。
 *
 * - 每个 server 独立连接；失败只记录该 server 的 error 状态，不 throw、不影响其它 server；
 * - 工具名 `mcp__<server>__<tool>`，清洗非法字符并解决碰撞；
 * - 没有配置服务器时返回一个空 manager（statuses/tools 均为空）。
 */
export async function connectMcpServers(
  servers: Readonly<Record<string, McpServerConfig>>,
  options: McpConnectOptions = {},
): Promise<McpManager> {
  const names = Object.keys(servers);
  const connectTimeoutMs = options.connectTimeoutMs ?? MCP_DEFAULT_CONNECT_TIMEOUT_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? MCP_DEFAULT_REQUEST_TIMEOUT_MS;
  const toolTimeoutMs = options.toolTimeoutMs ?? MCP_DEFAULT_TOOL_TIMEOUT_MS;

  interface ConnectOutcome {
    readonly name: string;
    readonly type: McpServerType;
    readonly client?: RpcClient;
    readonly descriptors: readonly McpToolDescriptor[];
    readonly connectError?: string;
  }

  const outcomes = await Promise.all(
    names.map(async (name): Promise<ConnectOutcome> => {
      const config = servers[name]!;
      const type = normalizedType(config);
      let client: RpcClient | undefined;
      try {
        client = createRpcClient(name, config, options);
        await handshake(name, client, connectTimeoutMs);
        const descriptors = await listServerTools(name, client, requestTimeoutMs);
        return { name, type, client, descriptors };
      } catch (error) {
        if (client !== undefined) {
          try {
            await client.close();
          } catch {
            // 失败清理忽略错误。
          }
        }
        return {
          name,
          type,
          descriptors: [],
          connectError: errorSummary(error),
        };
      }
    }),
  );

  const entries: ServerEntry[] = [];
  const toolDefinitions: ToolDefinition[] = [];
  const origins = new Map<string, McpToolOrigin>();
  const usedNames = new Set<string>();

  for (const outcome of outcomes) {
    if (outcome.client === undefined) {
      entries.push({
        name: outcome.name,
        type: outcome.type,
        toolCount: 0,
        connectError: outcome.connectError ?? `MCP 服务器 ${outcome.name} 连接失败。`,
      });
      continue;
    }
    const client = outcome.client;
    const serverName = outcome.name;
    entries.push({
      name: serverName,
      type: outcome.type,
      client,
      toolCount: outcome.descriptors.length,
    });

    for (const descriptor of outcome.descriptors) {
      const definitionName = allocateUniqueToolName(serverName, descriptor.name, usedNames);
      const baseDescription =
        typeof descriptor.description === "string" ? flattenText(descriptor.description) : "";
      const description =
        baseDescription.length > 0
          ? baseDescription
          : `MCP 服务器 ${serverName} 提供的工具 ${descriptor.name}。`;
      const parameters: Record<string, unknown> = isPlainObject(descriptor.inputSchema)
        ? descriptor.inputSchema
        : { type: "object" };
      toolDefinitions.push({
        name: definitionName,
        description,
        parameters,
        execute: async (args, context) => {
          if (client.failure !== undefined) {
            return { ok: false, content: errorSummary(client.failure) };
          }
          return callTool(client, serverName, descriptor.name, args, toolTimeoutMs, context.signal);
        },
      });
      origins.set(definitionName, { server: serverName, tool: descriptor.name, definitionName });
    }
  }

  return new McpManagerImpl(entries, toolDefinitions, origins);
}
