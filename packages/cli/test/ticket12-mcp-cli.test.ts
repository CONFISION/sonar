/**
 * ticket 12：CLI 进程级验收（`sonar -p` / `--json`）——真 stdio + 真 HTTP（JSON & SSE）MCP 服务器。
 *
 * 假模型 provider 走本地 OpenAI 兼容端点（startFakeOpenAI），真实子进程运行 sonar：
 * - 三个 server 的工具都进入 ChatRequest.tools（名字 mcp__<server>__<tool>，description/schema 映射）；
 * - 模型依次调用 stdio echo、HTTP JSON add、HTTP SSE echo → 工具结果回填下一请求 → 最终答复；
 * - 单 server 错误隔离（坏 JSON/早退/命令不存在/HTTP 500）不影响好 server 工具与整体回合；
 * - 无 mcp 配置行为不变；ask 模式下 -p 自动拒绝 MCP 工具且不发送 tools/call；
 * - 退出后 stdio 子进程被杀（pid 不再存活）且 HTTP 会话 DELETE 已发出。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PRINT_MODE_ASK_DENIED_CONTENT } from "@sonar/cli";
import {
  chatChunk,
  startFakeOpenAI,
  textChunk,
  toolCallChunk,
  type FakeFrame,
  type FakeOpenAI,
  type FakeScript,
} from "./tui-pty-harness.ts";
import { startMcpHttpFixture, type HttpMcpFixture, type HttpMcpFixtureOptions } from "../../../tests/fixtures/mcp-http-server.ts";

const CLI_ENTRY = resolve(import.meta.dir, "../src/main.ts");
const BUN = process.execPath;
const STDIO_FIXTURE = resolve(import.meta.dir, "../../../tests/fixtures/mcp-stdio-server.mjs");
const TEST_API_KEY = "test-key-123";

let tempRoot: string;
let fakeHome: string;
let sonarHome: string;
let projectDir: string;
const fakeServers: FakeOpenAI[] = [];
const httpFixtures: HttpMcpFixture[] = [];

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-t12-cli-"));
  fakeHome = join(tempRoot, "home");
  sonarHome = join(fakeHome, ".sonar");
  projectDir = join(tempRoot, "project");
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(sonarHome, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
});

afterEach(() => {
  while (httpFixtures.length > 0) httpFixtures.pop()?.stop();
  while (fakeServers.length > 0) fakeServers.pop()?.stop();
  rmSync(tempRoot, { recursive: true, force: true });
});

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

interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function runSonar(args: string[], extraEnv: Record<string, string> = {}): Promise<CliResult> {
  const proc = Bun.spawn({
    cmd: [BUN, CLI_ENTRY, ...args],
    env: { ...baseEnv(), ...extraEnv },
    cwd: projectDir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

function startFake(script: FakeScript): FakeOpenAI {
  const fake = startFakeOpenAI(script);
  fakeServers.push(fake);
  return fake;
}

function startHttp(options: HttpMcpFixtureOptions = {}): HttpMcpFixture {
  const fixture = startMcpHttpFixture(options);
  httpFixtures.push(fixture);
  return fixture;
}

function writeConfig(baseUrl: string, extra: Record<string, unknown> = {}): void {
  writeFileSync(
    join(sonarHome, "config.json"),
    JSON.stringify(
      {
        model: "local-chat",
        providers: { local: { protocol: "openai", baseUrl, apiKeyEnv: "SONAR_TEST_KEY" } },
        models: { "local-chat": { provider: "local", contextWindow: 128000 } },
        ...extra,
      },
      null,
      2,
    ),
    "utf8",
  );
}

function stdioServerConfig(mode: string, files: { trace?: string; pid?: string } = {}): Record<string, unknown> {
  return {
    type: "stdio",
    command: BUN,
    args: [STDIO_FIXTURE, mode],
    env: {
      ...(files.trace !== undefined ? { MCP_TRACE_FILE: files.trace } : {}),
      ...(files.pid !== undefined ? { MCP_PID_FILE: files.pid } : {}),
    },
  };
}

function readTrace(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8").trim();
  if (text.length === 0) return [];
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function toolCallFrame(id: string, name: string, args: Record<string, unknown>): FakeFrame[] {
  return [
    { data: toolCallChunk(0, { id, name, arguments: JSON.stringify(args) }) },
    { data: chatChunk({}, "tool_calls") },
    { text: "[DONE]" },
  ];
}

function textFrame(text: string): FakeFrame[] {
  return [{ data: textChunk(text) }, { data: chatChunk({}, "stop") }, { text: "[DONE]" }];
}

type OpenAITool = { type: string; function: { name: string; description: string; parameters: unknown } };

function sentTools(body: Record<string, unknown>): OpenAITool[] {
  return (body["tools"] as OpenAITool[] | undefined) ?? [];
}

function toolNameSet(body: Record<string, unknown>): string[] {
  return sentTools(body).map((tool) => tool.function.name);
}

function toolMessages(body: Record<string, unknown>): Array<Record<string, unknown>> {
  const messages = (body["messages"] as Array<Record<string, unknown>> | undefined) ?? [];
  return messages.filter((message) => message["role"] === "tool");
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000, description = "条件"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(20);
  }
  if (!predicate()) throw new Error(`等待超时：${description}`);
}

async function expectPidDead(pidFile: string): Promise<void> {
  expect(existsSync(pidFile)).toBe(true);
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  expect(Number.isInteger(pid) && pid > 0).toBe(true);
  await waitFor(() => !isProcessAlive(pid), 3000, `MCP server pid ${pid} 已退出`);
}

describe("sonar -p：stdio + HTTP（JSON / SSE）MCP 全链路", () => {
  test("三个真 MCP server 的工具进入请求、被模型调用并回填结果；退出清理子进程与 HTTP 会话", async () => {
    const tracePath = join(tempRoot, "docs-trace.jsonl");
    const pidPath = join(tempRoot, "docs.pid");
    const jsonFixture = startHttp({
      mode: "json",
      requiredHeader: { name: "X-Client-Header", value: "cli-header-ok" },
    });
    const sseFixture = startHttp({ mode: "sse" });

    const script: FakeScript = ({ index }) => {
      if (index === 0) {
        return toolCallFrame("call_docs_echo", "mcp__docs__echo", { text: "你好" });
      }
      if (index === 1) {
        return toolCallFrame("call_json_add", "mcp__jsonweb__add", { a: 2, b: 3 });
      }
      if (index === 2) {
        return toolCallFrame("call_sse_echo", "mcp__sseweb__echo", { text: "丝" });
      }
      return textFrame("MCP 完成。");
    };
    const fake = startFake(script);
    writeConfig(fake.baseUrl, {
      mcp: {
        servers: {
          docs: stdioServerConfig("normal", { trace: tracePath, pid: pidPath }),
          jsonweb: {
            type: "http",
            url: jsonFixture.url,
            headers: { "X-Client-Header": "cli-header-ok", Authorization: "Bearer SECRET-CLI-HEADER" },
          },
          sseweb: { type: "streamable-http", url: sseFixture.url },
        },
      },
    });

    const result = await runSonar(["-p", "调用 MCP 工具"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("MCP 完成。\n");
    expect(fake.requests).toHaveLength(4);

    // 首请求的 tools：6 个内置 + 3 个 server × 6 个工具，MCP 工具名可读且带 server 前缀。
    const firstTools = toolNameSet(fake.requests[0]!);
    expect(firstTools.slice(0, 6)).toEqual(["read", "write", "edit", "bash", "glob", "grep"]);
    for (const name of [
      "mcp__docs__echo",
      "mcp__docs__add",
      "mcp__docs__fail",
      "mcp__docs__rpc-error",
      "mcp__docs__hang",
      "mcp__docs__noschema",
      "mcp__jsonweb__echo",
      "mcp__jsonweb__add",
      "mcp__sseweb__echo",
      "mcp__sseweb__add",
    ]) {
      expect(firstTools).toContain(name);
    }
    expect(firstTools).toHaveLength(6 + 18);

    // description 与 JSON Schema 映射：inputSchema 原样转发；缺失 inputSchema 用 { type: "object" }。
    const docsEcho = sentTools(fake.requests[0]!).find((tool) => tool.function.name === "mcp__docs__echo");
    expect(docsEcho?.function.description).toBe("回显给定文本");
    expect(docsEcho?.function.parameters).toEqual({
      type: "object",
      properties: { text: { type: "string", description: "要回显的文本" } },
      required: ["text"],
      additionalProperties: false,
    });
    const docsNoschema = sentTools(fake.requests[0]!).find((tool) => tool.function.name === "mcp__docs__noschema");
    expect(docsNoschema?.function.parameters).toEqual({ type: "object" });

    // 工具结果回填下一请求：stdio echo → HTTP JSON add → HTTP SSE echo 逐步进入上下文。
    const secondTools = toolMessages(fake.requests[1]!);
    expect(secondTools).toHaveLength(1);
    expect(secondTools[0]).toMatchObject({ tool_call_id: "call_docs_echo", content: "echo:你好" });

    const thirdTools = toolMessages(fake.requests[2]!);
    expect(thirdTools.map((message) => [message["tool_call_id"], message["content"]])).toEqual([
      ["call_docs_echo", "echo:你好"],
      ["call_json_add", "sum:5"],
    ]);

    const fourthTools = toolMessages(fake.requests[3]!);
    expect(fourthTools.map((message) => [message["tool_call_id"], message["content"]])).toEqual([
      ["call_docs_echo", "echo:你好"],
      ["call_json_add", "sum:5"],
      ["call_sse_echo", "echo:丝"],
    ]);

    // stdio：真实握手顺序与 tools/call 参数。
    const trace = readTrace(tracePath);
    const methods = trace.filter((entry) => typeof entry["method"] === "string").map((entry) => String(entry["method"]));
    expect(methods.slice(0, 3)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    const docsCall = trace.find((entry) => entry["method"] === "tools/call");
    expect((docsCall?.["params"] as Record<string, unknown>)["name"]).toBe("echo");
    expect((docsCall?.["params"] as Record<string, unknown>)["arguments"]).toEqual({ text: "你好" });

    // HTTP：JSON 与 SSE 两 server 都收到 initialize/initialized/tools/list/tools/call，且带 session 与自定义头。
    for (const fixture of [jsonFixture, sseFixture]) {
      const posts = fixture.requests.filter((request) => request.httpMethod === "POST");
      const names = posts.map((request) => ((request.body ?? {}) as Record<string, unknown>)["method"]);
      expect(names.slice(0, 3)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
      expect(names).toContain("tools/call");
      const afterInit = posts.filter((request) => ((request.body ?? {}) as Record<string, unknown>)["method"] !== "initialize");
      for (const request of afterInit) {
        expect(request.headers["mcp-session-id"]).toBe(fixture.sessionId);
      }
    }
    const jsonPosts = jsonFixture.requests.filter((request) => request.httpMethod === "POST");
    expect(jsonPosts.every((request) => request.headers["x-client-header"] === "cli-header-ok")).toBe(true);
    expect(jsonPosts.every((request) => request.headers["authorization"] === "Bearer SECRET-CLI-HEADER")).toBe(true);

    // 退出清理：stdio 子进程已被杀；两个 HTTP 会话都发了 DELETE（带 session id）。
    await expectPidDead(pidPath);
    for (const fixture of [jsonFixture, sseFixture]) {
      await waitFor(
        () => fixture.requests.some((request) => request.httpMethod === "DELETE" && request.headers["mcp-session-id"] === fixture.sessionId),
        2000,
        `HTTP fixture ${fixture.sessionId} 收到 DELETE 会话清理`,
      );
    }
  });

  test("--json：MCP 工具调用/结果事件进入 JSONL 事件流", async () => {
    const tracePath = join(tempRoot, "json-trace.jsonl");
    const pidPath = join(tempRoot, "json.pid");
    const script: FakeScript = ({ index }) => {
      if (index === 0) return toolCallFrame("call_echo", "mcp__docs__echo", { text: "事件流" });
      return textFrame("完成。");
    };
    const fake = startFake(script);
    writeConfig(fake.baseUrl, {
      mcp: { servers: { docs: stdioServerConfig("normal", { trace: tracePath, pid: pidPath }) } },
    });

    const result = await runSonar(["--json", "-p", "用 MCP 工具"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");

    // stdout 只有 JSON 行（不夹杂普通文本）。
    const lines = result.stdout.trim().split("\n");
    const events = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const line of lines) {
      expect(line.startsWith("{")).toBe(true);
    }
    const toolCallEvent = events.find((event) => event["type"] === "tool_call");
    expect(toolCallEvent).toMatchObject({ id: "call_echo", name: "mcp__docs__echo" });
    const toolResultEvent = events.find((event) => event["type"] === "tool_result");
    expect(toolResultEvent).toMatchObject({
      toolCallId: "call_echo",
      name: "mcp__docs__echo",
      ok: true,
      content: "echo:事件流",
    });
    expect(events.some((event) => event["type"] === "done")).toBe(true);
    await expectPidDead(pidPath);
  });
});

describe("sonar -p：错误隔离、ask 权限与无配置行为不变", () => {
  test("坏 server（坏 JSON/早退/命令不存在/HTTP 500）不崩溃，好 server 工具仍可用", async () => {
    const goodTrace = join(tempRoot, "good-trace.jsonl");
    const goodPid = join(tempRoot, "good.pid");
    const badHttp = startHttp({ behavior: "http-500", mode: "json" });

    const script: FakeScript = ({ index }) => {
      if (index === 0) return toolCallFrame("call_good", "mcp__good__echo", { text: "隔离成功" });
      return textFrame("仍然可用。");
    };
    const fake = startFake(script);
    writeConfig(fake.baseUrl, {
      mcp: {
        servers: {
          good: stdioServerConfig("normal", { trace: goodTrace, pid: goodPid }),
          early: stdioServerConfig("early-exit"),
          badjson: stdioServerConfig("bad-json"),
          missing: { type: "stdio", command: join(tempRoot, "no-such-mcp-binary"), args: [] },
          badhttp: { type: "http", url: badHttp.url, headers: { Authorization: "Bearer SECRET-BAD-HEADER" } },
        },
      },
    });

    const result = await runSonar(["-p", "用 good 的 MCP 工具"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("仍然可用。\n");
    expect(result.stderr + result.stdout).not.toContain("SECRET-BAD-HEADER");
    expect(fake.requests).toHaveLength(2);

    // 只有 good 的 MCP 工具进入请求（坏 server 没有工具）。
    const names = toolNameSet(fake.requests[0]!);
    expect(names).toContain("mcp__good__echo");
    expect(names.some((name) => name.startsWith("mcp__early__"))).toBe(false);
    expect(names.some((name) => name.startsWith("mcp__badjson__"))).toBe(false);
    expect(names.some((name) => name.startsWith("mcp__badhttp__"))).toBe(false);
    expect(names).toHaveLength(6 + 6);

    // good 工具结果回填；good 子进程退出清理。
    expect(toolMessages(fake.requests[1]!)).toEqual([
      expect.objectContaining({ tool_call_id: "call_good", content: "echo:隔离成功" }),
    ]);
    const trace = readTrace(goodTrace);
    expect(trace.some((entry) => entry["method"] === "tools/call")).toBe(true);
    await expectPidDead(goodPid);
  });

  test("ask 模式下 -p 自动拒绝 MCP 工具：不发送 tools/call，拒绝结果 ok:false 中文回填模型", async () => {
    const tracePath = join(tempRoot, "ask-trace.jsonl");
    const pidPath = join(tempRoot, "ask.pid");
    const script: FakeScript = ({ index }) => {
      if (index === 0) return toolCallFrame("call_denied", "mcp__docs__echo", { text: "不该执行" });
      return textFrame("已跳过。");
    };
    const fake = startFake(script);
    writeConfig(fake.baseUrl, {
      permissions: "ask",
      mcp: { servers: { docs: stdioServerConfig("normal", { trace: tracePath, pid: pidPath }) } },
    });

    const result = await runSonar(["-p", "尝试调用 MCP 工具"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("已跳过。\n");
    expect(fake.requests).toHaveLength(2);

    const tools = toolMessages(fake.requests[1]!);
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ tool_call_id: "call_denied", content: PRINT_MODE_ASK_DENIED_CONTENT });

    // 发现阶段（initialize/initialized/tools/list）照常，但没有任何 tools/call 到达 server。
    const methods = readTrace(tracePath)
      .filter((entry) => typeof entry["method"] === "string")
      .map((entry) => String(entry["method"]));
    expect(methods).toContain("initialize");
    expect(methods).toContain("tools/list");
    expect(methods).not.toContain("tools/call");
    await expectPidDead(pidPath);
  });

  test("无 mcp 配置：请求里只有 6 个内置工具，回合照常完成", async () => {
    const script: FakeScript = () => textFrame("没有 MCP 也正常。");
    const fake = startFake(script);
    writeConfig(fake.baseUrl);

    const result = await runSonar(["-p", "随便问问"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("没有 MCP 也正常。\n");
    expect(fake.requests).toHaveLength(1);
    expect(toolNameSet(fake.requests[0]!)).toEqual(["read", "write", "edit", "bash", "glob", "grep"]);
  });
});
