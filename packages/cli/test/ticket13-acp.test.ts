/**
 * ticket 13：`sonar acp` ACP agent 端验收（真实子进程 + 真 stdio JSON-RPC + 本地假 provider HTTP）。
 *
 * 自建测试 ACP 客户端（AcpClient）spawn `sonar acp`，逐行读 stdout 校验「只有合法 JSON-RPC/ACP 消息」，
 * 并断言全流程从不出现 `session/request_permission`（权限听声呐自己的）。
 *
 * 覆盖：
 * - initialize / session/new / session/options / available_commands_update（24 条 + 已实现/未实现标注）；
 * - session/prompt：流式思考/文本、tool_call → tool_call_update、stopReason、会话树与请求体；
 * - ask 权限自动拒绝且不向宿主请求权限；/permissions 切换回 full-access；
 * - session/cancel 中断流式与运行中的工具（含中断补偿/链合法）；同会话并发拒绝；多会话隔离；
 * - configOptions 与 session/set_config_option：model/effort 下一回合真生效、未知值中文 JSON-RPC 错误；
 * - slash 命令：本地处理、不落会话、不发给模型；未实现命令明确提示；
 * - session/load 历史回放与续聊、session/resume 不重放但恢复上下文；
 * - 项目 skill + 客户端 mcpServers 接入同一 runTurn；进程退出清理 MCP 子进程；
 * - 非法 JSON / 非法 JSON-RPC / 未知方法 / 未知会话：中文错误、进程不崩。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { projectSlug, type SessionRecord } from "@sonar/core";
import { SLASH_COMMANDS } from "@sonar/tui";
import {
  ACP_AGENT_INFO,
  ACP_ASK_DENIED_CONTENT,
  ACP_IMPLEMENTED_COMMANDS,
  ACP_PROTOCOL_VERSION,
  AcpRpcError,
  buildAvailableCommands,
  extractPromptText,
  parseAcpMcpServers,
  parseCliArgs,
  runCli,
  stopReasonFromFinish,
  toolTitleFor,
} from "@sonar/cli";
import {
  chatChunk,
  reasoningChunk,
  startFakeOpenAI,
  textChunk,
  toolCallChunk,
  type FakeFrame,
  type FakeOpenAI,
} from "./tui-pty-harness.ts";

const CLI_ENTRY = resolve(import.meta.dir, "../src/main.ts");
const BUN = process.execPath;
const STDIO_FIXTURE = resolve(import.meta.dir, "../../../tests/fixtures/mcp-stdio-server.mjs");
const TEST_API_KEY = "test-key-123";

let tempRoot: string;
let fakeHome: string;
let sonarHome: string;
let projectDir: string;
const clients: AcpClient[] = [];
const fakeServers: FakeOpenAI[] = [];

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-t13-acp-"));
  fakeHome = join(tempRoot, "home");
  sonarHome = join(fakeHome, ".sonar");
  projectDir = join(tempRoot, "project");
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(sonarHome, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, "README.md"), "README 测试内容\n", "utf8");
});

afterEach(async () => {
  while (clients.length > 0) {
    await clients.pop()?.close();
  }
  while (fakeServers.length > 0) fakeServers.pop()?.stop();
  if (tempRoot !== undefined) rmSync(tempRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 本地假 OpenAI 兼容端点（127.0.0.1）
// ---------------------------------------------------------------------------

function toolFrames(id: string, name: string, args: Record<string, unknown>): FakeFrame[] {
  return [
    { data: toolCallChunk(0, { id, name, arguments: JSON.stringify(args) }) },
    { data: chatChunk({}, "tool_calls") },
    { text: "[DONE]" },
  ];
}

function textFrames(parts: string[]): FakeFrame[] {
  return [...parts.map((part): FakeFrame => ({ data: textChunk(part) })), { data: chatChunk({}, "stop") }, { text: "[DONE]" }];
}

function lastUserText(body: Record<string, unknown>): string {
  const messages = Array.isArray(body["messages"]) ? (body["messages"] as Array<Record<string, unknown>>) : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message["role"] === "user" && typeof message["content"] === "string") return message["content"];
  }
  return "";
}

function requestMessages(body: Record<string, unknown>): Array<Record<string, unknown>> {
  return Array.isArray(body["messages"]) ? (body["messages"] as Array<Record<string, unknown>>) : [];
}

/** 当前回合（最后一次 user 消息之后）是否已有 tool 结果（用于脚本化多步回合）。 */
function hasToolSinceLastUser(body: Record<string, unknown>): boolean {
  const messages = requestMessages(body);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const role = messages[index]!["role"];
    if (role === "user") return false;
    if (role === "tool") return true;
  }
  return false;
}

function requestToolNames(body: Record<string, unknown>): string[] {
  const tools = Array.isArray(body["tools"]) ? (body["tools"] as Array<Record<string, unknown>>) : [];
  return tools.map((tool) => {
    const fn = tool["function"] as Record<string, unknown> | undefined;
    return String(fn?.["name"] ?? "");
  });
}

function startFake(script: (call: { index: number; body: Record<string, unknown> }) => FakeFrame[]): FakeOpenAI {
  const fake = startFakeOpenAI(script as never);
  fakeServers.push(fake);
  return fake;
}

function baseEnv(): Record<string, string> {
  return {
    PATH: process.env["PATH"] ?? "",
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    SONAR_HOME: sonarHome,
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
    SONAR_TEST_KEY: TEST_API_KEY,
  };
}

function writeConfig(baseUrl: string, extra: Record<string, unknown> = {}): void {
  writeFileSync(
    join(sonarHome, "config.json"),
    JSON.stringify(
      {
        model: "local-chat",
        providers: { local: { protocol: "openai", baseUrl, apiKeyEnv: "SONAR_TEST_KEY" } },
        models: {
          "local-chat": { provider: "local", contextWindow: 128000 },
          "alt-chat": { provider: "local", contextWindow: 64000 },
        },
        ...extra,
      },
      null,
      2,
    ),
    "utf8",
  );
}

function sessionRecords(sessionId: string, cwd: string = projectDir): SessionRecord[] {
  const file = join(sonarHome, "data", "sessions", projectSlug(cwd), `${sessionId}.jsonl`);
  expect(existsSync(file)).toBe(true);
  const text = readFileSync(file, "utf8");
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as SessionRecord);
}

// ---------------------------------------------------------------------------
// 测试用 ACP 客户端
// ---------------------------------------------------------------------------

type RpcMessage = Record<string, unknown>;

interface AcpSubprocess {
  readonly stdin: { write(data: string): unknown; end(): unknown; flush?(): unknown };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly exitCode: number | null;
  kill(signal?: number | string): void;
}

class AcpClient {
  readonly messages: RpcMessage[] = [];
  readonly rawLines: string[] = [];
  readonly protocolErrors: string[] = [];
  readonly pending = new Map<string, { resolve: (msg: RpcMessage) => void; reject: (error: Error) => void }>();
  stderrText = "";
  private nextId = 1;
  private buffer = "";
  private readonly decoder = new TextDecoder();
  private readonly proc: AcpSubprocess;
  private readonly reading: Promise<void>;
  private readonly stderrDone: Promise<void>;
  private closed = false;

  constructor(cwd: string = projectDir) {
    this.proc = Bun.spawn({
      cmd: [BUN, CLI_ENTRY, "acp"],
      cwd,
      env: baseEnv(),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    }) as unknown as AcpSubprocess;
    this.reading = this.pumpStdout();
    this.stderrDone = this.pumpStderr();
    clients.push(this);
  }

  private async pumpStdout(): Promise<void> {
    const reader = this.proc.stdout.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        this.buffer += this.decoder.decode(value, { stream: true });
        let newline = this.buffer.indexOf("\n");
        while (newline >= 0) {
          const line = this.buffer.slice(0, newline);
          this.buffer = this.buffer.slice(newline + 1);
          this.consumeLine(line);
          newline = this.buffer.indexOf("\n");
        }
      }
      if (this.buffer.trim().length > 0) {
        this.consumeLine(this.buffer);
        this.buffer = "";
      }
    } catch (error) {
      this.protocolErrors.push(`stdout 读取失败：${String(error)}`);
    }
  }

  private consumeLine(rawLine: string): void {
    const line = rawLine.replace(/\r$/, "");
    if (line.trim().length === 0) {
      this.protocolErrors.push("stdout 出现空行（疑似日志污染）");
      return;
    }
    this.rawLines.push(line);
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.protocolErrors.push(`stdout 出现非 JSON 行：${line.slice(0, 160)}`);
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      this.protocolErrors.push("stdout 行不是 JSON 对象");
      return;
    }
    const message = parsed as RpcMessage;
    if (message["jsonrpc"] !== "2.0") {
      this.protocolErrors.push(`jsonrpc 字段不是 "2.0"：${line.slice(0, 160)}`);
    }
    if (typeof message["method"] === "string" && Object.prototype.hasOwnProperty.call(message, "id")) {
      this.protocolErrors.push(`agent 向客户端发出了请求（本实现绝不发）：${String(message["method"])}`);
    }
    this.messages.push(message);
    const id = message["id"];
    if (
      (typeof id === "string" || typeof id === "number") &&
      (Object.prototype.hasOwnProperty.call(message, "result") || Object.prototype.hasOwnProperty.call(message, "error"))
    ) {
      const waiter = this.pending.get(String(id));
      if (waiter !== undefined) {
        this.pending.delete(String(id));
        waiter.resolve(message);
      }
    }
  }

  private async pumpStderr(): Promise<void> {
    try {
      this.stderrText += await new Response(this.proc.stderr).text();
    } catch {
      // 进程退出时管道关闭。
    }
  }

  private async flushStdin(): Promise<void> {
    const sink = this.proc.stdin as unknown as { flush?: () => void | Promise<void> };
    await sink.flush?.();
  }

  async sendRaw(line: string): Promise<void> {
    this.proc.stdin.write(`${line}\n`);
    await this.flushStdin();
  }

  async send(message: RpcMessage): Promise<void> {
    await this.sendRaw(JSON.stringify(message));
  }

  requestWithId(id: string | number, method: string, params?: unknown): Promise<RpcMessage> {
    const promise = new Promise<RpcMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        reject(new Error(`等待 ${method} 响应超时（id=${String(id)}）\nstderr：${this.stderrText}`));
      }, 15000);
      timer.unref?.();
      this.pending.set(String(id), {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
    void this.send({
      jsonrpc: "2.0",
      id,
      method,
      ...(params === undefined ? {} : { params }),
    });
    return promise;
  }

  request(method: string, params?: unknown): Promise<RpcMessage> {
    const id = this.nextId;
    this.nextId += 1;
    return this.requestWithId(id, method, params);
  }

  /** 发送请求但不 await（用于取消测试）：同时返回响应 Promise 与 result 解包 Promise。 */
  beginRequest(method: string, params?: unknown): { id: number; response: Promise<RpcMessage>; result: Promise<RpcMessage> } {
    const id = this.nextId;
    this.nextId += 1;
    const response = this.requestWithId(id, method, params);
    return { id, response, result: unwrapResult(response, method) };
  }

  async requestResult(method: string, params?: unknown): Promise<RpcMessage> {
    const message = await this.request(method, params);
    return unwrapResult(Promise.resolve(message), method);
  }

  async expectError(method: string, params?: unknown): Promise<{ code: number; message: string; data?: unknown }> {
    const message = await this.request(method, params);
    const error = message["error"];
    if (typeof error !== "object" || error === null) {
      throw new Error(`${method} 期望错误响应，实际收到：${JSON.stringify(message)}`);
    }
    const record = error as Record<string, unknown>;
    return { code: Number(record["code"]), message: String(record["message"] ?? ""), data: record["data"] };
  }

  notify(method: string, params?: unknown): Promise<void> {
    return this.send({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
  }

  updates(sessionId: string): Array<Record<string, unknown>> {
    const result: Array<Record<string, unknown>> = [];
    for (const message of this.messages) {
      if (message["method"] !== "session/update") continue;
      const params = message["params"];
      if (typeof params !== "object" || params === null) continue;
      const record = params as Record<string, unknown>;
      if (record["sessionId"] !== sessionId) continue;
      const update = record["update"];
      if (typeof update === "object" && update !== null) result.push(update as Record<string, unknown>);
    }
    return result;
  }

  async waitForMessage(
    predicate: (message: RpcMessage) => boolean,
    timeoutMs = 5000,
    description = "消息",
  ): Promise<RpcMessage> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.messages.find(predicate);
      if (found !== undefined) return found;
      await Bun.sleep(20);
    }
    throw new Error(
      `等待${description}超时\n最近消息：${JSON.stringify(this.messages.slice(-12))}\nstderr：${this.stderrText}`,
    );
  }

  async waitForUpdate(
    sessionId: string,
    predicate: (update: Record<string, unknown>) => boolean,
    timeoutMs = 5000,
    description = "session/update",
  ): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.updates(sessionId).find(predicate);
      if (found !== undefined) return found;
      await Bun.sleep(20);
    }
    throw new Error(
      `等待${description}超时\n已收到 updates：${JSON.stringify(this.updates(sessionId))}\nstderr：${this.stderrText}`,
    );
  }

  async close(): Promise<number> {
    if (this.closed) return this.proc.exitCode ?? 0;
    this.closed = true;
    try {
      this.proc.stdin.end();
    } catch {
      // 已关闭。
    }
    const timeout = Bun.sleep(5000).then(() => "timeout" as const);
    const code = await Promise.race([this.proc.exited, timeout]);
    if (code === "timeout") {
      this.proc.kill("SIGKILL");
      await this.proc.exited;
    }
    await this.reading;
    await this.stderrDone;
    return typeof code === "number" ? code : (this.proc.exitCode ?? -1);
  }

  assertClean(): void {
    expect(this.protocolErrors).toEqual([]);
    expect(this.messages.some((message) => message["method"] === "session/request_permission")).toBe(false);
    expect(this.messages.some((message) => message["method"] === "session/request_permission")).toBe(false);
  }
}

function unwrapResult(response: Promise<RpcMessage>, method: string): Promise<RpcMessage> {
  return response.then((message) => {
    if (Object.prototype.hasOwnProperty.call(message, "error")) {
      throw new Error(`${method} 返回错误：${JSON.stringify(message["error"])}`);
    }
    const result = message["result"];
    if (typeof result !== "object" || result === null) {
      throw new Error(`${method} 的 result 不是对象：${JSON.stringify(message)}`);
    }
    return result as RpcMessage;
  });
}

// ---------------------------------------------------------------------------
// 会话辅助
// ---------------------------------------------------------------------------

async function initializeClient(client: AcpClient, id: string | number = 1): Promise<RpcMessage> {
  const message = await client.requestWithId(id, "initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: true, writeTextFile: false }, terminal: false },
    clientInfo: { name: "sonar-test-acp-client", title: "测试 ACP 客户端", version: "1.0.0" },
  });
  const result = await unwrapResult(Promise.resolve(message), "initialize");
  return result;
}

async function openSession(
  client: AcpClient,
  options: { cwd?: string; mcpServers?: unknown[]; configOptions?: unknown[] } = {},
): Promise<{ sessionId: string; configOptions: Array<Record<string, unknown>>; commands: Array<Record<string, unknown>> }> {
  const result = await client.requestResult("session/new", {
    cwd: options.cwd ?? projectDir,
    mcpServers: options.mcpServers ?? [],
    ...(options.configOptions !== undefined ? { configOptions: options.configOptions } : {}),
  });
  const sessionId = String(result["sessionId"]);
  expect(sessionId.length).toBeGreaterThan(0);
  const configOptions = Array.isArray(result["configOptions"])
    ? (result["configOptions"] as Array<Record<string, unknown>>)
    : [];
  const commandMessage = await client.waitForMessage(
    (message) => {
      if (message["method"] !== "session/update") return false;
      const params = message["params"] as Record<string, unknown> | undefined;
      if (params?.["sessionId"] !== sessionId) return false;
      const update = params["update"] as Record<string, unknown> | undefined;
      return update?.["sessionUpdate"] === "available_commands_update";
    },
    5000,
    "available_commands_update",
  );
  const update = ((commandMessage["params"] as Record<string, unknown>)["update"] ?? {}) as Record<string, unknown>;
  const commands = Array.isArray(update["availableCommands"])
    ? (update["availableCommands"] as Array<Record<string, unknown>>)
    : [];
  return { sessionId, configOptions, commands };
}

function promptText(text: string): unknown[] {
  return [{ type: "text", text }];
}

function updateTexts(
  updates: Array<Record<string, unknown>>,
  kind: "user_message_chunk" | "agent_message_chunk" | "agent_thought_chunk",
): string[] {
  return updates
    .filter((update) => update["sessionUpdate"] === kind)
    .map((update) => {
      const content = update["content"] as Record<string, unknown> | undefined;
      return typeof content?.["text"] === "string" ? content["text"] : "";
    });
}

function toolResultText(update: Record<string, unknown>): string {
  const content = update["content"];
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => {
      const record = item as Record<string, unknown>;
      if (record["type"] !== "content") return "";
      const inner = record["content"] as Record<string, unknown> | undefined;
      return typeof inner?.["text"] === "string" ? inner["text"] : "";
    })
    .join("\n");
}

async function waitForProcessGone(pid: number, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as { code?: string }).code === "ESRCH") return true;
    }
    await Bun.sleep(30);
  }
  return false;
}

// ---------------------------------------------------------------------------
// 单元：纯函数 / CLI 解析与帮助
// ---------------------------------------------------------------------------

describe("ACP 纯函数与 CLI 接入", () => {
  test("parseCliArgs：sonar acp 子命令与额外参数用法错误", () => {
    expect(parseCliArgs(["acp"])).toEqual({ ok: true, mode: "acp" });
    const extra = parseCliArgs(["acp", "--nope"]);
    expect(extra.ok).toBe(false);
    if (!extra.ok) {
      expect(extra.exitCode).toBe(2);
      expect(extra.message).toContain("不接受额外参数");
      expect(extra.message).toContain("sonar --help");
    }
  });

  test("--help 包含 acp 子命令与 Zed/Orca 配置说明（不读取配置）", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(["--help"], {
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
      env: { HOME: fakeHome, SONAR_HOME: sonarHome },
    });
    expect(code).toBe(0);
    expect(err.join("")).toBe("");
    const help = out.join("");
    expect(help).toContain("sonar acp");
    expect(help).toContain("Zed");
    expect(help).toContain("agent_servers");
    expect(help).not.toContain("子命令（规划中");
    expect(existsSync(sonarHome)).toBe(true); // beforeEach 已创建；帮助不额外写文件
  });

  test("buildAvailableCommands：24 条与 TUI 清单一致，已实现/未实现标注明确", () => {
    const commands = buildAvailableCommands();
    expect(commands.length).toBe(24);
    expect(commands.map((command) => command.name)).toEqual(SLASH_COMMANDS.map((def) => def.name));
    for (const command of commands) {
      const def = SLASH_COMMANDS.find((item) => item.name === command.name)!;
      expect(command.description).toContain(def.description);
      if (ACP_IMPLEMENTED_COMMANDS.has(command.name)) {
        expect(command.description).toContain("ACP 已实现");
        expect(command.description).not.toContain("未实现");
      } else {
        expect(command.description).toContain("ACP 未实现");
      }
    }
    expect(ACP_IMPLEMENTED_COMMANDS.size).toBe(14);
    expect(commands.find((command) => command.name === "model")?.input).toEqual({ hint: "模型 id" });
    expect(commands.find((command) => command.name === "effort")?.input).toEqual({ hint: "off / low / medium / high" });
  });

  test("extractPromptText：text 连接、resource_link 渲染、不支持类型/空提示中文错误", () => {
    expect(extractPromptText([{ type: "text", text: "第一段" }, { type: "text", text: "第二段" }])).toBe("第一段\n第二段");
    const link = extractPromptText([{ type: "resource_link", uri: "file:///a.ts", name: "a.ts", description: "源码" }]);
    expect(link).toContain("引用资源");
    expect(link).toContain("a.ts");
    expect(link).toContain("file:///a.ts");
    expect(() => extractPromptText([])).toThrow(/不能为空数组/);
    expect(() => extractPromptText([{ type: "text", text: "   " }])).toThrow(/不能为空/);
    expect(() => extractPromptText([{ type: "image", data: "x", mimeType: "image/png" }])).toThrow(
      /内容块类型不受支持/,
    );
    expect(() => extractPromptText("not-array")).toThrow(/必须是内容块数组/);
  });

  test("parseAcpMcpServers：stdio/http 映射、重名去冲突、SSE/非法项 -32602 中文错误", () => {
    const parsed = parseAcpMcpServers([
      { name: "docs", command: "/bin/node", args: ["server.js"], env: [{ name: "TZ", value: "UTC" }] },
      { type: "http", name: "web", url: "http://127.0.0.1:9000/mcp", headers: [{ name: "X-Test", value: "1" }] },
    ]);
    expect(parsed["docs"]).toEqual({
      type: "stdio",
      command: "/bin/node",
      args: ["server.js"],
      env: { TZ: "UTC" },
    });
    expect(parsed["web"]).toEqual({
      type: "http",
      url: "http://127.0.0.1:9000/mcp",
      headers: { "X-Test": "1" },
    });
    const duplicate = parseAcpMcpServers([
      { name: "same", command: "/bin/a", args: [], env: [] },
      { name: "same", command: "/bin/b", args: [], env: [] },
    ]);
    expect(Object.keys(duplicate).sort()).toEqual(["same", "same-acp"]);
    expect(() => parseAcpMcpServers([{ type: "sse", name: "sse", url: "http://x", headers: [] }])).toThrow(AcpRpcError);
    try {
      parseAcpMcpServers([{ type: "sse", name: "sse", url: "http://x", headers: [] }]);
    } catch (error) {
      expect((error as AcpRpcError).code).toBe(-32602);
      expect((error as AcpRpcError).message).toContain("SSE");
    }
    expect(() => parseAcpMcpServers("oops")).toThrow(/必须是数组/);
    expect(() => parseAcpMcpServers([{ name: "x" }])).toThrow(/command/);
  });

  test("toolTitleFor / stopReasonFromFinish 映射", () => {
    expect(toolTitleFor("read", JSON.stringify({ path: "README.md" }))).toBe("读取文件：README.md");
    expect(toolTitleFor("bash", JSON.stringify({ command: "ls -la" }))).toBe("运行命令：ls -la");
    expect(toolTitleFor("mcp__docs__echo", "not-json")).toContain("mcp__docs__echo");
    expect(stopReasonFromFinish("stop")).toBe("end_turn");
    expect(stopReasonFromFinish("tool_calls")).toBe("end_turn");
    expect(stopReasonFromFinish("length")).toBe("max_tokens");
    expect(stopReasonFromFinish("max_tokens")).toBe("max_tokens");
    expect(stopReasonFromFinish(null)).toBe("end_turn");
  });

  test("initialize 常量与协议版本", () => {
    expect(ACP_PROTOCOL_VERSION).toBe(1);
    expect(ACP_AGENT_INFO.name).toBe("sonar");
    expect(ACP_AGENT_INFO.version.length).toBeGreaterThan(0);
    expect(ACP_ASK_DENIED_CONTENT).toContain("ask");
  });
});

// ---------------------------------------------------------------------------
// 进程级：initialize / session/new / session/options / 错误与 stdout 洁净
// ---------------------------------------------------------------------------

describe("sonar acp：initialize / session/new / 协议错误不崩 / stdout 洁净", () => {
  test("初始化前后错误处理、能力声明、configOptions、24 条 available commands", async () => {
    const fake = startFake(() => textFrames(["x"]));
    writeConfig(fake.baseUrl);
    const client = new AcpClient();

    // 初始化前：请求被 -32600 拒绝（中文），通知被忽略不崩。
    const preInit = await client.expectError("session/new", { cwd: projectDir, mcpServers: [] });
    expect(preInit.code).toBe(-32600);
    expect(preInit.message).toContain("尚未初始化");
    await client.notify("session/cancel", { sessionId: "whatever" });
    const slashBeforeInit = await client.expectError("session/prompt", { sessionId: "x", prompt: promptText("hi") });
    expect(slashBeforeInit.code).toBe(-32600);

    // 非法 JSON 行：-32700 解析错误（id:null），进程保持存活。
    await client.sendRaw("{not json");
    const parseError = await client.waitForMessage(
      (message) => (message["error"] as Record<string, unknown> | undefined)?.["code"] === -32700,
    );
    expect(parseError["id"]).toBeNull();
    expect(String((parseError["error"] as Record<string, unknown>)["message"])).toContain("解析错误");

    // 批量消息与 id:null 方法调用：-32600。
    await client.sendRaw("[]");
    await client.waitForMessage((message) => {
      const error = message["error"] as Record<string, unknown> | undefined;
      return error?.["code"] === -32600 && String(error["message"]).includes("批量");
    });
    await client.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: null, method: "initialize", params: { protocolVersion: 1 } }));
    await client.waitForMessage((message) => {
      const error = message["error"] as Record<string, unknown> | undefined;
      return error?.["code"] === -32600 && String(error["message"]).includes("id");
    });

    // 正常 initialize（字符串 id 原样回显）。
    const initRaw = await client.requestWithId("init-1", "initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "probe", version: "1.0" },
    });
    expect(initRaw["id"]).toBe("init-1");
    const init = initRaw["result"] as Record<string, unknown>;
    expect(init["protocolVersion"]).toBe(1);
    const caps = init["agentCapabilities"] as Record<string, unknown>;
    expect(caps["loadSession"]).toBe(true);
    expect(caps["promptCapabilities"]).toEqual({ image: false, audio: false, embeddedContext: false });
    expect(caps["mcpCapabilities"]).toEqual({ http: true, sse: false });
    expect((caps["sessionCapabilities"] as Record<string, unknown>)["resume"]).toEqual({});
    expect((caps["sessionCapabilities"] as Record<string, unknown>)["options"]).toEqual({});
    expect(init["agentInfo"]).toEqual({ ...ACP_AGENT_INFO });
    expect(init["authMethods"]).toEqual([]);

    // 未知方法 -32601（中文）不崩。
    const unknownMethod = await client.expectError("foo/bar", {});
    expect(unknownMethod.code).toBe(-32601);
    expect(unknownMethod.message).toContain("未知方法：foo/bar");

    // 非法 params -32602（中文、含字段名）。
    const missingCwd = await client.expectError("session/new", { mcpServers: [] });
    expect(missingCwd.code).toBe(-32602);
    expect(missingCwd.message).toContain("cwd");
    const relativeCwd = await client.expectError("session/new", { cwd: "relative/path", mcpServers: [] });
    expect(relativeCwd.code).toBe(-32602);
    expect(relativeCwd.message).toContain("绝对路径");
    const badMcp = await client.expectError("session/new", { cwd: projectDir, mcpServers: "nope" });
    expect(badMcp.code).toBe(-32602);
    expect(badMcp.message).toContain("mcpServers");

    // session/options：无 session 时返回默认 configOptions；未知 sessionId → -32002 中文。
    const optionsResult = await client.requestResult("session/options", { cwd: projectDir });
    const optionIds = (optionsResult["configOptions"] as Array<Record<string, unknown>>).map((item) => item["id"]);
    expect(optionIds).toEqual(["model", "effort"]);
    const optionsMissing = await client.expectError("session/options", { cwd: projectDir, sessionId: "ghost-session" });
    expect(optionsMissing.code).toBe(-32002);
    expect(optionsMissing.data).toEqual({ sessionId: "ghost-session" });

    // session/new：返回 sessionId + configOptions；随后发 available_commands_update（24 条）。
    const opened = await openSession(client);
    expect(opened.configOptions.map((item) => item["id"])).toEqual(["model", "effort"]);
    const modelOption = opened.configOptions.find((item) => item["id"] === "model")!;
    expect(modelOption["category"]).toBe("model");
    expect(modelOption["type"]).toBe("select");
    expect(modelOption["currentValue"]).toBe("local-chat");
    expect((modelOption["options"] as Array<Record<string, unknown>>).map((item) => item["value"])).toEqual([
      "local-chat",
      "alt-chat",
    ]);
    const effortOption = opened.configOptions.find((item) => item["id"] === "effort")!;
    expect(effortOption["category"]).toBe("thought_level");
    expect(effortOption["currentValue"]).toBe("off");
    expect((effortOption["options"] as Array<Record<string, unknown>>).map((item) => item["value"])).toEqual([
      "off",
      "low",
      "medium",
      "high",
    ]);
    expect(opened.commands.length).toBe(24);
    expect(opened.commands.map((item) => item["name"])).toEqual(SLASH_COMMANDS.map((def) => def.name));
    for (const command of opened.commands) {
      expect(typeof command["description"]).toBe("string");
    }
    // session/options 带已有 sessionId 也返回 configOptions（不创建/不修改会话）。
    const optionsExisting = await client.requestResult("session/options", { cwd: projectDir, sessionId: opened.sessionId });
    expect((optionsExisting["configOptions"] as Array<Record<string, unknown>>).length).toBe(2);

    client.assertClean();
    expect(await client.close()).toBe(0);
    client.assertClean();
  });

  test("未知会话 / 非法请求：中文 JSON-RPC 错误，进程不崩，之后仍能正常回合", async () => {
    const fake = startFake(() => textFrames(["仍然可用"]));
    writeConfig(fake.baseUrl);
    const client = new AcpClient();
    await initializeClient(client);

    const unknownPrompt = await client.expectError("session/prompt", {
      sessionId: "no-such-session",
      prompt: promptText("hi"),
    });
    expect(unknownPrompt.code).toBe(-32002);
    expect(unknownPrompt.message).toContain("未找到会话");
    expect(unknownPrompt.data).toEqual({ sessionId: "no-such-session" });

    const unknownConfig = await client.expectError("session/set_config_option", {
      sessionId: "no-such-session",
      configId: "model",
      value: "alt-chat",
    });
    expect(unknownConfig.code).toBe(-32002);

    const unknownLoad = await client.expectError("session/load", {
      sessionId: "no-such-session",
      cwd: projectDir,
      mcpServers: [],
    });
    expect(unknownLoad.code).toBe(-32002);
    expect(unknownLoad.data).toEqual({ sessionId: "no-such-session" });

    const unknownResume = await client.expectError("session/resume", {
      sessionId: "no-such-session",
      cwd: projectDir,
      mcpServers: [],
    });
    expect(unknownResume.code).toBe(-32002);

    // 非 JSON-RPC 对象（非对象 / 缺 method / 错 jsonrpc）都回 -32600 中文错误，进程不崩。
    await client.sendRaw("123");
    await client.waitForMessage((message) => {
      const error = message["error"] as Record<string, unknown> | undefined;
      return error?.["code"] === -32600 && String(error["message"]).includes("JSON 对象");
    });
    await client.sendRaw(JSON.stringify({ jsonrpc: "1.0", id: 99, method: "initialize", params: {} }));
    await client.waitForMessage((message) => {
      const error = message["error"] as Record<string, unknown> | undefined;
      return error?.["code"] === -32600 && message["id"] === 99;
    });

    // 非法 prompt 内容块 -32602。
    const { sessionId } = await openSession(client);
    const badPrompt = await client.expectError("session/prompt", {
      sessionId,
      prompt: [{ type: "image", data: "abc", mimeType: "image/png" }],
    });
    expect(badPrompt.code).toBe(-32602);
    expect(badPrompt.message).toContain("内容块类型不受支持");
    const emptyPrompt = await client.expectError("session/prompt", { sessionId, prompt: [] });
    expect(emptyPrompt.code).toBe(-32602);

    // 进程仍可正常跑一轮。
    const result = await client.requestResult("session/prompt", { sessionId, prompt: promptText("你好") });
    expect(result["stopReason"]).toBe("end_turn");
    expect(updateTexts(client.updates(sessionId), "agent_message_chunk")).toContain("仍然可用");

    client.assertClean();
    expect(await client.close()).toBe(0);
  });

  test("启动期配置缺失：中文报错到 stderr、stdout 不输出任何脏数据、退出码 1", async () => {
    // 不创建 config.json：acp 启动即中文报错退出 1（仍按首次运行写入默认 SYSTEM.md）。
    const proc = Bun.spawn({
      cmd: [BUN, CLI_ENTRY, "acp"],
      cwd: projectDir,
      env: baseEnv(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("未找到配置文件");
    expect(existsSync(join(sonarHome, "SYSTEM.md"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 进程级：带工具调用的完整回合（流式思考/文本/工具）
// ---------------------------------------------------------------------------

describe("sonar acp：session/prompt 带工具调用的一轮对话", () => {
  test("思考→tool_call(read)→tool_call_update(completed)→文本答复→stopReason；会话树与请求体可核", async () => {
    const fake = startFake((call) => {
      if (call.index === 0) {
        return [
          { data: reasoningChunk("先读一下 README。") },
          ...toolFrames("call_read_1", "read", { path: "README.md" }),
        ];
      }
      return textFrames(["README 内容：", "测试项目说明。"]);
    });
    writeConfig(fake.baseUrl);
    const client = new AcpClient();
    await initializeClient(client);
    const { sessionId } = await openSession(client);

    const result = await client.requestResult("session/prompt", {
      sessionId,
      prompt: promptText("读一下 README"),
    });
    expect(result["stopReason"]).toBe("end_turn");

    const updates = client.updates(sessionId);
    // 1) 思考流 → agent_thought_chunk
    const thoughtText = updateTexts(updates, "agent_thought_chunk").join("");
    expect(thoughtText).toContain("先读一下 README。");
    // 2) 文本流 → agent_message_chunk（最终答复由多个分片拼接）
    const answerChunks = updateTexts(updates, "agent_message_chunk");
    expect(answerChunks.length).toBeGreaterThanOrEqual(2);
    expect(answerChunks.join("")).toBe("README 内容：测试项目说明。");

    // 3) tool_call：toolCallId/title/name/kind/status/rawInput
    const toolCall = updates.find((update) => update["sessionUpdate"] === "tool_call");
    expect(toolCall).toBeDefined();
    expect(toolCall!["toolCallId"]).toBe("call_read_1");
    expect(toolCall!["name"]).toBe("read");
    expect(toolCall!["kind"]).toBe("read");
    expect(toolCall!["title"]).toContain("README.md");
    expect(toolCall!["status"]).toBe("in_progress");
    expect(toolCall!["rawInput"]).toEqual({ path: "README.md" });

    // 4) tool_call_update：同 toolCallId、completed、content 为 content 块
    const toolUpdate = updates.find(
      (update) => update["sessionUpdate"] === "tool_call_update" && update["toolCallId"] === "call_read_1",
    );
    expect(toolUpdate).toBeDefined();
    expect(toolUpdate!["status"]).toBe("completed");
    const toolContent = toolUpdate!["content"] as Array<Record<string, unknown>>;
    expect(toolContent[0]!["type"]).toBe("content");
    expect((toolContent[0]!["content"] as Record<string, unknown>)["type"]).toBe("text");
    expect(toolResultText(toolUpdate!)).toContain("README 测试内容");

    // 5) 会话树（append-only JSONL）：user → assistant(toolCalls) → tool(ok) → assistant
    const records = sessionRecords(sessionId);
    expect(records.map((record) => record.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(records[0]!.content).toBe("读一下 README");
    expect(records[1]!.toolCalls?.[0]).toEqual({
      id: "call_read_1",
      name: "read",
      arguments: JSON.stringify({ path: "README.md" }),
    });
    expect(records[2]!.toolCallId).toBe("call_read_1");
    expect(records[2]!.name).toBe("read");
    expect(records[2]!.ok).toBe(true);
    expect(records[2]!.content).toContain("README 测试内容");
    expect(records[3]!.content).toBe("README 内容：测试项目说明。");

    // 6) provider 请求体：模型 / 6 内置工具 / system 只来自 SYSTEM.md（无隐藏 prompt）/ 历史工具结果
    expect(fake.requests.length).toBe(2);
    const firstBody = fake.requests[0] as Record<string, unknown>;
    const secondBody = fake.requests[1] as Record<string, unknown>;
    expect(firstBody["model"]).toBe("local-chat");
    expect(requestToolNames(firstBody).sort()).toEqual(["bash", "edit", "glob", "grep", "read", "write"]);
    const systemMessages = requestMessages(firstBody).filter((message) => message["role"] === "system");
    expect(systemMessages.length).toBe(1);
    expect(systemMessages[0]!["content"]).toBe(readFileSync(join(sonarHome, "SYSTEM.md"), "utf8"));
    const secondToolMessages = requestMessages(secondBody).filter((message) => message["role"] === "tool");
    expect(secondToolMessages.length).toBe(1);
    expect(secondToolMessages[0]!["tool_call_id"]).toBe("call_read_1");
    expect(String(secondToolMessages[0]!["content"])).toContain("README 测试内容");

    client.assertClean();
    expect(await client.close()).toBe(0);
    client.assertClean();
  });
});

// ---------------------------------------------------------------------------
// 进程级：ask 权限听自己的（绝不发 session/request_permission）
// ---------------------------------------------------------------------------

describe("sonar acp：权限听声呐自己的（ask 自动拒绝，不向宿主请求权限）", () => {
  test("ask 下工具自动拒绝并回填模型继续；/permissions full-access 后工具正常执行", async () => {
    const fake = startFake((call) => {
      const text = lastUserText(call.body);
      if (text.includes("危险")) {
        if (hasToolSinceLastUser(call.body)) return textFrames(["工具被拒绝，已继续。"]);
        return toolFrames("call_bash_danger", "bash", { command: "touch ask-denied.txt" });
      }
      if (text.includes("现在执行")) {
        if (hasToolSinceLastUser(call.body)) return textFrames(["执行完成。"]);
        return toolFrames("call_bash_allowed", "bash", { command: "touch ask-allowed.txt" });
      }
      return textFrames(["默认回复"]);
    });
    writeConfig(fake.baseUrl, { permissions: "ask" });
    const client = new AcpClient();
    await initializeClient(client);
    const { sessionId } = await openSession(client);

    const first = await client.requestResult("session/prompt", { sessionId, prompt: promptText("执行危险命令") });
    expect(first["stopReason"]).toBe("end_turn");

    const updates = client.updates(sessionId);
    const toolCall = updates.find((update) => update["sessionUpdate"] === "tool_call");
    expect(toolCall!["toolCallId"]).toBe("call_bash_danger");
    expect(toolCall!["kind"]).toBe("execute");
    const deniedUpdate = updates.find(
      (update) => update["sessionUpdate"] === "tool_call_update" && update["toolCallId"] === "call_bash_danger",
    );
    expect(deniedUpdate!["status"]).toBe("failed");
    const deniedContent = toolResultText(deniedUpdate!);
    expect(deniedContent).toContain("ask");
    expect(deniedContent).toContain("跳过该工具");
    expect(deniedContent).toBe(ACP_ASK_DENIED_CONTENT);
    expect(updateTexts(updates, "agent_message_chunk").join("")).toBe("工具被拒绝，已继续。");
    // 绝不发 session/request_permission；ask 下工具未执行（文件不存在）。
    expect(client.messages.some((message) => message["method"] === "session/request_permission")).toBe(false);
    expect(existsSync(join(projectDir, "ask-denied.txt"))).toBe(false);
    // 拒绝结果真的回填给了模型（第二次模型请求包含 tool 消息）
    expect(fake.requests.length).toBe(2);
    const toolMessages = requestMessages(fake.requests[1] as Record<string, unknown>).filter(
      (message) => message["role"] === "tool",
    );
    expect(toolMessages.length).toBe(1);
    expect(String(toolMessages[0]!["content"])).toContain("ask");
    // 会话树里的拒绝记录：ok=false、非 aborted，链合法。
    const records = sessionRecords(sessionId);
    expect(records.map((record) => record.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    const deniedRecord = records[2]!;
    expect(deniedRecord.ok).toBe(false);
    expect(deniedRecord.aborted).toBeUndefined();
    expect(deniedRecord.content).toBe(ACP_ASK_DENIED_CONTENT);

    // /permissions full-access：slash 本地命令，不发给模型、不落会话。
    const before = fake.requests.length;
    const switched = await client.requestResult("session/prompt", {
      sessionId,
      prompt: promptText("/permissions full-access"),
    });
    expect(switched["stopReason"]).toBe("end_turn");
    expect(updateTexts(client.updates(sessionId), "agent_message_chunk").join("")).toContain("full-access");
    expect(fake.requests.length).toBe(before);
    expect(sessionRecords(sessionId).length).toBe(4);

    // 再跑「现在执行」：ask 已关闭，bash 真的执行创建文件，tool_call_update completed。
    const second = await client.requestResult("session/prompt", { sessionId, prompt: promptText("现在执行") });
    expect(second["stopReason"]).toBe("end_turn");
    expect(existsSync(join(projectDir, "ask-allowed.txt"))).toBe(true);
    const allowedUpdate = client
      .updates(sessionId)
      .find((update) => update["sessionUpdate"] === "tool_call_update" && update["toolCallId"] === "call_bash_allowed");
    expect(allowedUpdate!["status"]).toBe("completed");
    expect(fake.requests.length).toBe(4);

    client.assertClean();
    expect(await client.close()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 进程级：session/cancel
// ---------------------------------------------------------------------------

describe("sonar acp：session/cancel 中断回合与并发/多会话隔离", () => {
  test("流式输出中取消 → stopReason cancelled、同会话并发被拒绝、会话链可继续", async () => {
    const fake = startFake((call) => {
      const text = lastUserText(call.body);
      if (text.includes("慢流")) {
        return [
          { data: textChunk("开头输出") },
          { delay: 1200 },
          { data: textChunk("不应该出现的后半段") },
          { data: chatChunk({}, "stop") },
          { text: "[DONE]" },
        ];
      }
      return textFrames(["恢复答复。"]);
    });
    writeConfig(fake.baseUrl);
    const client = new AcpClient();
    await initializeClient(client);
    const { sessionId } = await openSession(client);

    const turn = client.beginRequest("session/prompt", { sessionId, prompt: promptText("慢流") });
    await client.waitForUpdate(
      sessionId,
      (update) => update["sessionUpdate"] === "agent_message_chunk" && String((update["content"] as Record<string, unknown>)["text"]).includes("开头输出"),
      5000,
      "第一条流式文本",
    );

    // 同会话并发 prompt：明确中文错误，不抢跑。
    const concurrent = await client.expectError("session/prompt", { sessionId, prompt: promptText("抢跑") });
    expect(concurrent.code).toBe(-32003);
    expect(concurrent.message).toContain("已有回合正在运行");

    await client.notify("session/cancel", { sessionId });
    const cancelled = await Promise.race([
      turn.result,
      Bun.sleep(4000).then(() => {
        throw new Error(`取消未在 4s 内返回\nstderr：${client.stderrText}`);
      }),
    ]);
    expect(cancelled["stopReason"]).toBe("cancelled");

    // 不应该把半截 assistant 写入会话；记录只有 user，且文件链可继续。
    expect(sessionRecords(sessionId).map((record) => record.role)).toEqual(["user"]);
    expect(updateTexts(client.updates(sessionId), "agent_message_chunk").join("")).not.toContain("不应该出现");

    // 取消后同一会话仍可继续（上下文保留）。
    const resumed = await client.requestResult("session/prompt", { sessionId, prompt: promptText("恢复") });
    expect(resumed["stopReason"]).toBe("end_turn");
    expect(updateTexts(client.updates(sessionId), "agent_message_chunk").join("")).toContain("恢复答复。");
    expect(sessionRecords(sessionId).map((record) => record.role)).toEqual(["user", "user", "assistant"]);
    const lastBody = fake.requests.at(-1) as Record<string, unknown>;
    const userContents = requestMessages(lastBody)
      .filter((message) => message["role"] === "user")
      .map((message) => String(message["content"]));
    expect(userContents).toContain("慢流");
    expect(userContents).toContain("恢复");

    client.assertClean();
    expect(await client.close()).toBe(0);
  });

  test("工具运行中取消 → 中断补偿 ok=false/aborted、stopReason cancelled；另一会话不受影响", async () => {
    const fake = startFake((call) => {
      const text = lastUserText(call.body);
      if (text.includes("慢工具")) return toolFrames("call_sleep", "bash", { command: "sleep 20" });
      if (text.includes("快速")) return textFrames(["快速答复。"]);
      return textFrames(["默认答复。"]);
    });
    writeConfig(fake.baseUrl);
    const client = new AcpClient();
    await initializeClient(client);
    const { sessionId: slowSession } = await openSession(client);

    const slowTurn = client.beginRequest("session/prompt", { sessionId: slowSession, prompt: promptText("慢工具") });
    await client.waitForUpdate(
      slowSession,
      (update) => update["sessionUpdate"] === "tool_call" && update["toolCallId"] === "call_sleep",
      5000,
      "慢工具的 tool_call",
    );

    // 多会话隔离：另一个会话在慢工具运行期间可以正常完成回合。
    const { sessionId: fastSession } = await openSession(client);
    const fast = await client.requestResult("session/prompt", { sessionId: fastSession, prompt: promptText("快速") });
    expect(fast["stopReason"]).toBe("end_turn");
    expect(updateTexts(client.updates(fastSession), "agent_message_chunk").join("")).toBe("快速答复。");

    // 取消慢会话：bash sleep 被中断（不等待 20s）。
    const startedAt = Date.now();
    await client.notify("session/cancel", { sessionId: slowSession });
    const cancelled = await Promise.race([
      slowTurn.result,
      Bun.sleep(5000).then(() => {
        throw new Error(`工具取消未在 5s 内返回\nstderr：${client.stderrText}`);
      }),
    ]);
    expect(cancelled["stopReason"]).toBe("cancelled");
    expect(Date.now() - startedAt).toBeLessThan(4000);

    const slowUpdates = client.updates(slowSession);
    const failedUpdate = slowUpdates.find(
      (update) => update["sessionUpdate"] === "tool_call_update" && update["toolCallId"] === "call_sleep",
    );
    expect(failedUpdate).toBeDefined();
    expect(failedUpdate!["status"]).toBe("failed");
    expect(toolResultText(failedUpdate!)).toContain("中断");

    // 中断补偿：会话树里 tool 记录 ok=false、aborted=true，链可续写。
    const records = sessionRecords(slowSession);
    expect(records.map((record) => record.role)).toEqual(["user", "assistant", "tool"]);
    expect(records[1]!.toolCalls?.[0]!.id).toBe("call_sleep");
    expect(records[2]!.toolCallId).toBe("call_sleep");
    expect(records[2]!.ok).toBe(false);
    expect(records[2]!.aborted).toBe(true);

    // 取消后同一会话可继续；快会话未受干扰。
    const followUp = await client.requestResult("session/prompt", { sessionId: slowSession, prompt: promptText("后续") });
    expect(followUp["stopReason"]).toBe("end_turn");
    const finalRecords = sessionRecords(slowSession);
    expect(finalRecords.map((record) => record.role)).toEqual(["user", "assistant", "tool", "user", "assistant"]);
    expect(updateTexts(client.updates(fastSession), "agent_message_chunk").join("")).toBe("快速答复。");

    client.assertClean();
    expect(await client.close()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 进程级：configOptions / set_config_option / slash 命令
// ---------------------------------------------------------------------------

describe("sonar acp：model/effort 选项与 slash 命令", () => {
  test("set_config_option 下一回合真实生效（model/reasoning_effort）；未知值中文错误；slash 本地处理", async () => {
    const fake = startFake(() => textFrames(["收到。"]));
    writeConfig(fake.baseUrl);
    const client = new AcpClient();
    await initializeClient(client);
    const { sessionId } = await openSession(client);

    const setModel = await client.requestResult("session/set_config_option", {
      sessionId,
      configId: "model",
      value: "alt-chat",
    });
    const modelOptions = setModel["configOptions"] as Array<Record<string, unknown>>;
    expect(modelOptions.find((item) => item["id"] === "model")!["currentValue"]).toBe("alt-chat");
    const configUpdate = await client.waitForUpdate(
      sessionId,
      (update) => update["sessionUpdate"] === "config_option_update",
      5000,
      "config_option_update(model)",
    );
    const updatedModel = (configUpdate["configOptions"] as Array<Record<string, unknown>>).find(
      (item) => item["id"] === "model",
    )!;
    expect(updatedModel["currentValue"]).toBe("alt-chat");

    const setEffort = await client.requestResult("session/set_config_option", {
      sessionId,
      configId: "effort",
      value: "high",
    });
    expect(
      (setEffort["configOptions"] as Array<Record<string, unknown>>).find((item) => item["id"] === "effort")![
        "currentValue"
      ],
    ).toBe("high");

    const first = await client.requestResult("session/prompt", { sessionId, prompt: promptText("第一条") });
    expect(first["stopReason"]).toBe("end_turn");
    expect(fake.requests.length).toBe(1);
    const firstBody = fake.requests[0] as Record<string, unknown>;
    expect(firstBody["model"]).toBe("alt-chat");
    expect(firstBody["reasoning_effort"]).toBe("high");

    // 切回模型 + effort=off：下一请求体 model 变回、不发 reasoning_effort。
    await client.requestResult("session/set_config_option", { sessionId, configId: "model", value: "local-chat" });
    await client.requestResult("session/set_config_option", { sessionId, configId: "effort", value: "off" });
    const second = await client.requestResult("session/prompt", { sessionId, prompt: promptText("第二条") });
    expect(second["stopReason"]).toBe("end_turn");
    expect(fake.requests.length).toBe(2);
    const secondBody = fake.requests[1] as Record<string, unknown>;
    expect(secondBody["model"]).toBe("local-chat");
    expect(Object.prototype.hasOwnProperty.call(secondBody, "reasoning_effort")).toBe(false);

    // 未知值 / 未知配置项 / 未知会话：中文 JSON-RPC 错误，不崩不改状态。
    const badModel = await client.expectError("session/set_config_option", {
      sessionId,
      configId: "model",
      value: "ghost-model",
    });
    expect(badModel.code).toBe(-32602);
    expect(badModel.message).toContain("未知的模型");
    expect(badModel.message).toContain("local-chat");
    const badEffort = await client.expectError("session/set_config_option", {
      sessionId,
      configId: "effort",
      value: "extreme",
    });
    expect(badEffort.code).toBe(-32602);
    expect(badEffort.message).toContain("未知的思考强度");
    const badConfigId = await client.expectError("session/set_config_option", {
      sessionId,
      configId: "temperature",
      value: "0.5",
    });
    expect(badConfigId.code).toBe(-32602);
    expect(badConfigId.message).toContain("未知的配置项");
    const badType = await client.expectError("session/set_config_option", {
      sessionId,
      configId: "model",
      type: "boolean",
      value: true,
    });
    expect(badType.code).toBe(-32602);
    const unknownSession = await client.expectError("session/set_config_option", {
      sessionId: "missing",
      configId: "model",
      value: "local-chat",
    });
    expect(unknownSession.code).toBe(-32002);
    expect(unknownSession.data).toEqual({ sessionId: "missing" });

    // 错误之后状态不变：再发一次请求仍是 local-chat / 无 reasoning_effort。
    const third = await client.requestResult("session/prompt", { sessionId, prompt: promptText("第三条") });
    expect(third["stopReason"]).toBe("end_turn");
    expect((fake.requests[2] as Record<string, unknown>)["model"]).toBe("local-chat");
    expect(Object.prototype.hasOwnProperty.call(fake.requests[2] as Record<string, unknown>, "reasoning_effort")).toBe(
      false,
    );

    // slash 命令：本地处理，不调用 provider、不写会话记录。
    const requestsBeforeSlash = fake.requests.length;
    const recordsBeforeSlash = sessionRecords(sessionId).length;

    const modelList = await client.requestResult("session/prompt", { sessionId, prompt: promptText("/model") });
    expect(modelList["stopReason"]).toBe("end_turn");
    const modelListText = updateTexts(client.updates(sessionId), "agent_message_chunk").join("");
    expect(modelListText).toContain("当前模型：local-chat");
    expect(modelListText).toContain("alt-chat");

    const modelSwitch = await client.requestResult("session/prompt", { sessionId, prompt: promptText("/model alt-chat") });
    expect(modelSwitch["stopReason"]).toBe("end_turn");
    expect(updateTexts(client.updates(sessionId), "agent_message_chunk").join("")).toContain("模型已切换为：alt-chat");

    const effortSwitch = await client.requestResult("session/prompt", { sessionId, prompt: promptText("/effort LOW") });
    expect(effortSwitch["stopReason"]).toBe("end_turn");
    expect(updateTexts(client.updates(sessionId), "agent_message_chunk").join("")).toContain("思考强度已设为：low");

    const badModelSlash = await client.requestResult("session/prompt", { sessionId, prompt: promptText("/model ghost") });
    expect(badModelSlash["stopReason"]).toBe("end_turn");
    expect(updateTexts(client.updates(sessionId), "agent_message_chunk").join("")).toContain("未知的模型");

    const toolsReply = await client.requestResult("session/prompt", { sessionId, prompt: promptText("/tools") });
    expect(toolsReply["stopReason"]).toBe("end_turn");
    const toolsText = updateTexts(client.updates(sessionId), "agent_message_chunk").join("");
    for (const name of ["read", "write", "edit", "bash", "glob", "grep"]) expect(toolsText).toContain(name);

    const sessionReply = await client.requestResult("session/prompt", { sessionId, prompt: promptText("/session") });
    expect(sessionReply["stopReason"]).toBe("end_turn");
    expect(updateTexts(client.updates(sessionId), "agent_message_chunk").join("")).toContain(sessionId);

    const helpReply = await client.requestResult("session/prompt", { sessionId, prompt: promptText("/help") });
    expect(helpReply["stopReason"]).toBe("end_turn");
    const helpText = updateTexts(client.updates(sessionId), "agent_message_chunk").join("");
    expect(helpText).toContain("共 24 条");
    expect(helpText).toContain("/model");

    const unimplemented = await client.requestResult("session/prompt", { sessionId, prompt: promptText("/hotkeys") });
    expect(unimplemented["stopReason"]).toBe("end_turn");
    const unimplText = updateTexts(client.updates(sessionId), "agent_message_chunk").join("");
    expect(unimplText).toContain("/hotkeys");
    expect(unimplText).toContain("后续版本");
    expect(unimplText).toContain("尚未实现");

    const unknownSlash = await client.requestResult("session/prompt", { sessionId, prompt: promptText("/nope x") });
    expect(unknownSlash["stopReason"]).toBe("end_turn");
    expect(updateTexts(client.updates(sessionId), "agent_message_chunk").join("")).toContain("未知命令：/nope");

    // 所有 slash 都未触发模型请求、也未写入会话树。
    expect(fake.requests.length).toBe(requestsBeforeSlash);
    expect(sessionRecords(sessionId).length).toBe(recordsBeforeSlash);

    // /model + /effort 的设置对下一回合真实生效（alt-chat + low）。
    const fourth = await client.requestResult("session/prompt", { sessionId, prompt: promptText("第四条") });
    expect(fourth["stopReason"]).toBe("end_turn");
    const fourthBody = fake.requests.at(-1) as Record<string, unknown>;
    expect(fourthBody["model"]).toBe("alt-chat");
    expect(fourthBody["reasoning_effort"]).toBe("low");

    client.assertClean();
    expect(await client.close()).toBe(0);
  });

  test("session/new 初始 configOptions 应用（未知值按规范忽略、非法 schema -32602）", async () => {
    const fake = startFake(() => textFrames(["ok"]));
    writeConfig(fake.baseUrl);
    const client = new AcpClient();
    await initializeClient(client);

    // 合法初始值：model → alt-chat，effort → medium；未知 configId / 未知值被忽略。
    const opened = await openSession(client, {
      configOptions: [
        { configId: "model", value: "alt-chat" },
        { configId: "effort", value: "medium" },
        { configId: "unknown", value: "whatever" },
      ],
    });
    expect(opened.configOptions.find((item) => item["id"] === "model")!["currentValue"]).toBe("alt-chat");
    expect(opened.configOptions.find((item) => item["id"] === "effort")!["currentValue"]).toBe("medium");
    const result = await client.requestResult("session/prompt", { sessionId: opened.sessionId, prompt: promptText("你好") });
    expect(result["stopReason"]).toBe("end_turn");
    const body = fake.requests.at(-1) as Record<string, unknown>;
    expect(body["model"]).toBe("alt-chat");
    expect(body["reasoning_effort"]).toBe("medium");

    // 非法 schema：重复 configId → -32602 中文；value 类型错 → -32602。
    const duplicate = await client.expectError("session/new", {
      cwd: projectDir,
      mcpServers: [],
      configOptions: [
        { configId: "model", value: "alt-chat" },
        { configId: "model", value: "local-chat" },
      ],
    });
    expect(duplicate.code).toBe(-32602);
    expect(duplicate.message).toContain("重复");
    const badValueType = await client.expectError("session/new", {
      cwd: projectDir,
      mcpServers: [],
      configOptions: [{ configId: "model", value: 123 }],
    });
    expect(badValueType.code).toBe(-32602);

    client.assertClean();
    expect(await client.close()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 进程级：session/load 与 session/resume
// ---------------------------------------------------------------------------

describe("sonar acp：session/load 与 session/resume 恢复旧会话", () => {
  test("load 回放整段历史（用户/助手/工具）并续聊；resume 不重放但恢复上下文", async () => {
    const fake = startFake((call) => {
      const text = lastUserText(call.body);
      if (text.includes("第一轮")) {
        if (!hasToolSinceLastUser(call.body)) return toolFrames("call_load_read", "read", { path: "README.md" });
        return textFrames(["第一轮答复。"]);
      }
      if (text.includes("第二轮")) return textFrames(["加载后续答复。"]);
      return textFrames(["恢复后续答复。"]);
    });
    writeConfig(fake.baseUrl);

    // 第一段进程：建会话 + 一轮带工具对话。
    const first = new AcpClient();
    await initializeClient(first);
    const { sessionId } = await openSession(first);
    const turn = await first.requestResult("session/prompt", { sessionId, prompt: promptText("第一轮") });
    expect(turn["stopReason"]).toBe("end_turn");
    expect(sessionRecords(sessionId).map((record) => record.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(await first.close()).toBe(0);
    first.assertClean();

    // 第二段进程：session/load → 响应前回放历史 → 续聊。
    const second = new AcpClient();
    await initializeClient(second);
    const loadRaw = await second.requestWithId("load-1", "session/load", {
      sessionId,
      cwd: projectDir,
      mcpServers: [],
    });
    expect("error" in loadRaw).toBe(false);
    const loadResult = loadRaw["result"] as RpcMessage;
    expect(Array.isArray(loadResult["configOptions"])).toBe(true);
    const replayUpdates = second.updates(sessionId);
    expect(updateTexts(replayUpdates, "user_message_chunk")).toContain("第一轮");
    expect(updateTexts(replayUpdates, "agent_message_chunk")).toContain("第一轮答复。");
    const replayedToolCall = replayUpdates.find((update) => update["sessionUpdate"] === "tool_call");
    expect(replayedToolCall!["toolCallId"]).toBe("call_load_read");
    expect(replayedToolCall!["name"]).toBe("read");
    expect(replayedToolCall!["kind"]).toBe("read");
    const replayedToolUpdate = replayUpdates.find(
      (update) => update["sessionUpdate"] === "tool_call_update" && update["toolCallId"] === "call_load_read",
    );
    expect(replayedToolUpdate!["status"]).toBe("completed");
    expect(toolResultText(replayedToolUpdate!)).toContain("README 测试内容");
    // 回放通知（user/assistant/tool）必须全部在 session/load 响应之前到达；
    // available_commands_update 是响应之后的会话状态通知，不算历史回放。
    const replayKinds = new Set(["user_message_chunk", "agent_message_chunk", "tool_call", "tool_call_update"]);
    const lastReplayIndex = second.messages.reduce((max, message, index) => {
      if (message["method"] !== "session/update") return max;
      const params = message["params"] as Record<string, unknown> | undefined;
      const update = params?.["update"] as Record<string, unknown> | undefined;
      return replayKinds.has(String(update?.["sessionUpdate"])) ? index : max;
    }, -1);
    const responseIndex = second.messages.findIndex(
      (message) => message["id"] === "load-1" && Object.prototype.hasOwnProperty.call(message, "result"),
    );
    expect(responseIndex).toBeGreaterThan(lastReplayIndex);
    expect(lastReplayIndex).toBeGreaterThan(-1);

    // 续聊：模型请求体里带上一轮完整历史（user/assistant toolCalls/tool/assistant）。
    const continueTurn = await second.requestResult("session/prompt", { sessionId, prompt: promptText("第二轮") });
    expect(continueTurn["stopReason"]).toBe("end_turn");
    expect(updateTexts(second.updates(sessionId), "agent_message_chunk")).toContain("加载后续答复。");
    const continueBody = fake.requests.at(-1) as Record<string, unknown>;
    const continueMessages = requestMessages(continueBody);
    expect(continueMessages.some((message) => message["role"] === "user" && message["content"] === "第一轮")).toBe(true);
    expect(continueMessages.some((message) => message["role"] === "tool" && String(message["content"]).includes("README 测试内容"))).toBe(true);
    expect(continueMessages.some((message) => message["role"] === "assistant" && message["content"] === "第一轮答复。")).toBe(true);
    expect(continueMessages.some((message) => message["role"] === "user" && message["content"] === "第二轮")).toBe(true);
    expect(await second.close()).toBe(0);
    second.assertClean();

    // 第三段进程：session/resume → 不重放历史，但续聊仍有上下文。
    const third = new AcpClient();
    await initializeClient(third);
    const resumeTurn = third.beginRequest("session/resume", { sessionId, cwd: projectDir, mcpServers: [] });
    const resumeResult = await resumeTurn.result;
    expect(Array.isArray(resumeResult["configOptions"])).toBe(true);
    const resumeResponseIndex = third.messages.findIndex(
      (message) => message["id"] === resumeTurn.id && Object.prototype.hasOwnProperty.call(message, "result"),
    );
    const preResponseUpdates = third.messages.slice(0, resumeResponseIndex).filter((message) => message["method"] === "session/update");
    for (const message of preResponseUpdates) {
      const update = ((message["params"] as Record<string, unknown>)["update"] ?? {}) as Record<string, unknown>;
      expect(["user_message_chunk", "agent_message_chunk", "tool_call", "tool_call_update"]).not.toContain(
        update["sessionUpdate"],
      );
    }
    const thirdTurn = await third.requestResult("session/prompt", { sessionId, prompt: promptText("第三轮") });
    expect(thirdTurn["stopReason"]).toBe("end_turn");
    expect(updateTexts(third.updates(sessionId), "agent_message_chunk")).toContain("恢复后续答复。");
    const thirdBody = fake.requests.at(-1) as Record<string, unknown>;
    const thirdMessages = requestMessages(thirdBody);
    expect(thirdMessages.some((message) => message["role"] === "user" && message["content"] === "第一轮")).toBe(true);
    expect(thirdMessages.some((message) => message["role"] === "assistant" && message["content"] === "加载后续答复。")).toBe(true);
    expect(thirdMessages.some((message) => message["role"] === "user" && message["content"] === "第三轮")).toBe(true);
    expect(await third.close()).toBe(0);
    third.assertClean();
  });
});

// ---------------------------------------------------------------------------
// 进程级：skill + MCP 工具接入；退出清理 MCP 子进程
// ---------------------------------------------------------------------------

describe("sonar acp：项目 skill 与客户端 mcpServers 接入同一 runTurn", () => {
  test("模型调用 skill 与 mcp__docs__echo；/skills /mcp /tools 反映真实状态；退出杀 MCP 子进程", async () => {
    // 项目技能：.sonar/skills/demo/SKILL.md
    const skillDir = join(projectDir, ".sonar", "skills", "demo");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: demo\ndescription: 演示技能\ndescription_extra: unused\n---\n\n这是 SKILL 正文。\n",
      "utf8",
    );
    const pidFile = join(tempRoot, "mcp.pid");
    const fake = startFake((call) => {
      const messages = requestMessages(call.body);
      const toolMessages = messages.filter((message) => message["role"] === "tool");
      if (toolMessages.length === 0) return toolFrames("call_skill", "skill", { name: "demo" });
      if (toolMessages.length === 1) return toolFrames("call_mcp", "mcp__docs__echo", { text: "来自 ACP" });
      return textFrames(["技能与 MCP 都完成。"]);
    });
    writeConfig(fake.baseUrl);

    const client = new AcpClient();
    await initializeClient(client);
    const { sessionId } = await openSession(client, {
      mcpServers: [
        {
          name: "docs",
          command: BUN,
          args: [STDIO_FIXTURE, "normal"],
          env: [{ name: "MCP_PID_FILE", value: pidFile }],
        },
      ],
    });

    const result = await client.requestResult("session/prompt", {
      sessionId,
      prompt: promptText("用技能和 MCP 工具"),
    });
    expect(result["stopReason"]).toBe("end_turn");
    expect(existsSync(pidFile)).toBe(true);

    const updates = client.updates(sessionId);
    const skillCall = updates.find(
      (update) => update["sessionUpdate"] === "tool_call" && update["toolCallId"] === "call_skill",
    );
    expect(skillCall!["name"]).toBe("skill");
    expect(skillCall!["kind"]).toBe("read");
    expect(String(skillCall!["title"])).toContain("加载技能：demo");
    const skillResult = updates.find(
      (update) => update["sessionUpdate"] === "tool_call_update" && update["toolCallId"] === "call_skill",
    );
    expect(skillResult!["status"]).toBe("completed");
    expect(toolResultText(skillResult!)).toContain("这是 SKILL 正文。");

    const mcpCall = updates.find(
      (update) => update["sessionUpdate"] === "tool_call" && update["toolCallId"] === "call_mcp",
    );
    expect(mcpCall!["name"]).toBe("mcp__docs__echo");
    expect(mcpCall!["kind"]).toBe("other");
    const mcpResult = updates.find(
      (update) => update["sessionUpdate"] === "tool_call_update" && update["toolCallId"] === "call_mcp",
    );
    expect(mcpResult!["status"]).toBe("completed");
    expect(toolResultText(mcpResult!)).toContain("echo:来自 ACP");
    expect(updateTexts(updates, "agent_message_chunk").join("")).toBe("技能与 MCP 都完成。");

    // 请求体工具清单：6 内置 + skill + mcp__docs__echo；第一请求只含技能目录（名称+描述），不含全文。
    const firstBody = fake.requests[0] as Record<string, unknown>;
    expect(requestToolNames(firstBody).sort()).toEqual(
      [
        "bash",
        "edit",
        "glob",
        "grep",
        "read",
        "skill",
        "write",
        "mcp__docs__add",
        "mcp__docs__echo",
        "mcp__docs__fail",
        "mcp__docs__hang",
        "mcp__docs__noschema",
        "mcp__docs__rpc-error",
      ].sort(),
    );
    const firstMessages = requestMessages(firstBody);
    expect(firstMessages.some((message) => String(message["content"]).includes("这是 SKILL 正文。"))).toBe(false);
    const skillCatalogMessage = firstMessages.find(
      (message) => message["role"] === "user" && String(message["content"]).includes("demo"),
    );
    expect(skillCatalogMessage).toBeDefined();
    const secondMessages = requestMessages(fake.requests[1] as Record<string, unknown>);
    expect(secondMessages.some((message) => message["role"] === "tool" && String(message["content"]).includes("这是 SKILL 正文。"))).toBe(true);

    // slash：/mcp、/skills、/tools 反映真实连接/发现状态，且不调用模型。
    const requestsBefore = fake.requests.length;
    const mcpReply = await client.requestResult("session/prompt", { sessionId, prompt: promptText("/mcp") });
    expect(mcpReply["stopReason"]).toBe("end_turn");
    expect(updateTexts(client.updates(sessionId), "agent_message_chunk").join("")).toMatch(/docs[\s\S]*已连接/);
    const skillsReply = await client.requestResult("session/prompt", { sessionId, prompt: promptText("/skills") });
    expect(skillsReply["stopReason"]).toBe("end_turn");
    expect(updateTexts(client.updates(sessionId), "agent_message_chunk").join("")).toContain("demo");
    const toolsReply = await client.requestResult("session/prompt", { sessionId, prompt: promptText("/tools") });
    expect(toolsReply["stopReason"]).toBe("end_turn");
    const toolsText = updateTexts(client.updates(sessionId), "agent_message_chunk").join("");
    expect(toolsText).toContain("mcp__docs__echo");
    expect(toolsText).toContain("skill");
    expect(fake.requests.length).toBe(requestsBefore);

    // 退出清理：关闭 stdin 后进程退出，MCP stdio 子进程被终止。
    expect(await client.close()).toBe(0);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    expect(await waitForProcessGone(pid)).toBe(true);
    client.assertClean();
  });
});
