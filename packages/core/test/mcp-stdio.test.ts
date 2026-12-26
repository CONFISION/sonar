/**
 * ticket 12：真 stdio MCP 服务器客户端/管理测试（不是 mock 客户端）。
 *
 * 每个用例真实 spawn `tests/fixtures/mcp-stdio-server.mjs`（Bun 脚本，行分隔 JSON-RPC 2.0），
 * 覆盖：initialize → notifications/initialized → tools/list（含分页）→ tools/call、
 * JSON Schema/描述映射、工具名清洗防碰撞、单个 server 失败隔离（spawn 失败/坏 JSON/早退/超时）、
 * 进程退出后状态实时变 error、超时/取消发 notifications/cancelled、关闭时杀进程不泄漏。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ChatProvider, ChatRequest, ProviderEvent, StreamChatOptions } from "@sonar/ai";
import {
  buildMcpToolName,
  connectMcpServers,
  MCP_PROTOCOL_VERSION,
  runTurn,
  SessionStore,
  type AgentEvent,
  type McpManager,
  type McpServerConfig,
  type ToolDefinition,
} from "@sonar/core";

const BUN = process.execPath;
const STDIO_FIXTURE = resolve(import.meta.dir, "../../../tests/fixtures/mcp-stdio-server.mjs");

let tempRoot: string;
const managers: McpManager[] = [];

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-t12-stdio-"));
});

afterEach(async () => {
  while (managers.length > 0) {
    const manager = managers.pop();
    if (manager !== undefined) await manager.close();
  }
  rmSync(tempRoot, { recursive: true, force: true });
});

function stdioServer(mode: string, files: { trace?: string; pid?: string; env?: Record<string, string> } = {}): McpServerConfig {
  return {
    type: "stdio",
    command: BUN,
    args: [STDIO_FIXTURE, mode],
    cwd: tempRoot,
    env: {
      ...(files.trace !== undefined ? { MCP_TRACE_FILE: files.trace } : {}),
      ...(files.pid !== undefined ? { MCP_PID_FILE: files.pid } : {}),
      ...(files.env ?? {}),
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

async function waitFor(predicate: () => boolean, timeoutMs = 2000, description = "条件满足"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(20);
  }
  if (!predicate()) throw new Error(`等待超时：${description}`);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
}

async function expectPidDead(pidFile: string): Promise<void> {
  expect(existsSync(pidFile)).toBe(true);
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  expect(Number.isInteger(pid) && pid > 0).toBe(true);
  await waitFor(() => !isProcessAlive(pid), 3000, `MCP server pid ${pid} 退出`);
}

function toolNamed(manager: McpManager, name: string): ToolDefinition {
  const tool = manager.tools.find((candidate) => candidate.name === name);
  if (tool === undefined) {
    throw new Error(`未找到工具 ${name}；实际：${manager.tools.map((candidate) => candidate.name).join("、")}`);
  }
  return tool;
}

function traceMethods(trace: Array<Record<string, unknown>>): string[] {
  return trace.filter((entry) => typeof entry["method"] === "string").map((entry) => String(entry["method"]));
}

describe("stdio MCP：握手、工具发现与调用", () => {
  test("initialize → notifications/initialized → tools/list → tools/call 全链路；schema/描述映射与结果", async () => {
    const tracePath = join(tempRoot, "trace.jsonl");
    const pidPath = join(tempRoot, "server.pid");
    const manager = await connectMcpServers({ docs: stdioServer("normal", { trace: tracePath, pid: pidPath }) }, { cwd: tempRoot });
    managers.push(manager);

    const status = manager.statuses[0];
    expect(status).toMatchObject({ name: "docs", type: "stdio", status: "connected", toolCount: 6 });
    expect(status?.error).toBeUndefined();

    const names = manager.tools.map((tool) => tool.name);
    expect(names).toEqual([
      "mcp__docs__echo",
      "mcp__docs__add",
      "mcp__docs__fail",
      "mcp__docs__rpc-error",
      "mcp__docs__hang",
      "mcp__docs__noschema",
    ]);
    for (const name of names) {
      expect(name).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    }
    expect(manager.originOf("mcp__docs__echo")).toEqual({
      server: "docs",
      tool: "echo",
      definitionName: "mcp__docs__echo",
    });
    expect(manager.originOf("read")).toBeUndefined();

    const echo = toolNamed(manager, "mcp__docs__echo");
    expect(echo.description).toBe("回显给定文本");
    expect(echo.parameters).toEqual({
      type: "object",
      properties: { text: { type: "string", description: "要回显的文本" } },
      required: ["text"],
      additionalProperties: false,
    });
    const noschema = toolNamed(manager, "mcp__docs__noschema");
    expect(noschema.parameters).toEqual({ type: "object" });
    expect(noschema.description).toBe("未提供 inputSchema 的工具");

    const echoResult = await echo.execute({ text: "你好" }, { cwd: tempRoot });
    expect(echoResult).toEqual({ ok: true, content: "echo:你好" });

    const addResult = await toolNamed(manager, "mcp__docs__add").execute({ a: 2, b: 3 }, { cwd: tempRoot });
    expect(addResult).toEqual({ ok: true, content: "sum:5" });

    const failResult = await toolNamed(manager, "mcp__docs__fail").execute({}, { cwd: tempRoot });
    expect(failResult).toEqual({ ok: false, content: "故意失败：tool failed" });

    const rpcErrorResult = await toolNamed(manager, "mcp__docs__rpc-error").execute({}, { cwd: tempRoot });
    expect(rpcErrorResult.ok).toBe(false);
    expect(rpcErrorResult.content).toContain("JSON-RPC 错误");
    expect(rpcErrorResult.content).toContain("工具内部错误");
    expect(rpcErrorResult.content).toContain("-32000");
    // 工具级错误（isError / JSON-RPC error）不把 server 状态打成 error。
    expect(manager.statuses[0]?.status).toBe("connected");

    const noschemaResult = await toolNamed(manager, "mcp__docs__noschema").execute({}, { cwd: tempRoot });
    expect(noschemaResult).toEqual({ ok: true, content: "noschema-ok" });

    // 握手顺序：initialize → notifications/initialized → tools/list → tools/call×5。
    const trace = readTrace(tracePath);
    const methods = traceMethods(trace);
    expect(methods.slice(0, 3)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    const initMessage = trace.find((entry) => entry["method"] === "initialize");
    const initParams = initMessage?.["params"] as Record<string, unknown>;
    expect(initParams["protocolVersion"]).toBe(MCP_PROTOCOL_VERSION);
    expect(initParams["clientInfo"]).toEqual({ name: "sonar", version: "0.1.0" });
    expect(initParams["capabilities"]).toEqual({});
    const initializedMessage = trace.find((entry) => entry["method"] === "notifications/initialized");
    expect(initializedMessage).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(initializedMessage, "id")).toBe(false);

    const calls = trace.filter((entry) => entry["method"] === "tools/call");
    expect(calls.map((entry) => (entry["params"] as Record<string, unknown>)["name"])).toEqual([
      "echo",
      "add",
      "fail",
      "rpc-error",
      "noschema",
    ]);
    const echoCall = calls[0]!;
    expect((echoCall["params"] as Record<string, unknown>)["arguments"]).toEqual({ text: "你好" });

    await manager.close();
    await expectPidDead(pidPath);
    // close 幂等。
    await manager.close();
  });

  test("tools/list 支持 nextCursor 分页，汇总全部工具", async () => {
    const tracePath = join(tempRoot, "paged-trace.jsonl");
    const manager = await connectMcpServers(
      { docs: stdioServer("paged", { trace: tracePath }) },
      { cwd: tempRoot },
    );
    managers.push(manager);
    expect(manager.statuses[0]).toMatchObject({ status: "connected", toolCount: 2 });
    expect(manager.tools.map((tool) => tool.name)).toEqual(["mcp__docs__echo", "mcp__docs__add"]);
    const listRequests = readTrace(tracePath).filter((entry) => entry["method"] === "tools/list");
    expect(listRequests).toHaveLength(2);
    expect(listRequests[1]?.["params"]).toEqual({ cursor: "page-2" });
    const result = await toolNamed(manager, "mcp__docs__add").execute({ a: 4, b: 5 }, { cwd: tempRoot });
    expect(result).toEqual({ ok: true, content: "sum:9" });
  });
});

describe("stdio MCP：错误隔离与真实状态", () => {
  test("单个 server 失败（坏 JSON / 进程早退 / 命令不存在）不崩溃，其它 server 照常；状态为 error", async () => {
    const goodTrace = join(tempRoot, "good-trace.jsonl");
    const goodPid = join(tempRoot, "good.pid");
    const badJsonPid = join(tempRoot, "badjson.pid");
    const earlyPid = join(tempRoot, "early.pid");
    const secret = "SECRET-ENV-VALUE-SHOULD-NOT-LEAK";

    const manager = await connectMcpServers(
      {
        good: stdioServer("normal", { trace: goodTrace, pid: goodPid }),
        badjson: stdioServer("bad-json", { pid: badJsonPid }),
        early: stdioServer("early-exit", { pid: earlyPid, env: { MCP_SECRET: secret } }),
        missing: {
          type: "stdio",
          command: join(tempRoot, "no-such-mcp-binary"),
          args: [],
          env: { MCP_SECRET: secret },
        },
      },
      { cwd: tempRoot, connectTimeoutMs: 2000 },
    );
    managers.push(manager);

    const byName = new Map(manager.statuses.map((status) => [status.name, status]));
    expect(byName.get("good")).toMatchObject({ status: "connected", toolCount: 6 });
    expect(byName.get("good")?.error).toBeUndefined();

    expect(byName.get("badjson")?.status).toBe("error");
    expect(byName.get("badjson")?.toolCount).toBe(0);
    expect(byName.get("badjson")?.error).toContain("不是合法 JSON");

    expect(byName.get("early")?.status).toBe("error");
    expect(byName.get("early")?.error).toContain("MCP 服务器进程已退出");
    expect(byName.get("early")?.error).toContain("退出码 3");
    expect(byName.get("early")?.error).toContain("boom: fixture early exit requested");
    expect(byName.get("early")?.error).toContain("***"); // stderr 里的 env 敏感值被脱敏

    expect(byName.get("missing")?.status).toBe("error");
    expect(byName.get("missing")?.error).toContain("无法启动或运行 MCP 服务器 missing");

    // 敏感 env 值不出现在任何状态/错误摘要里。
    for (const status of manager.statuses) {
      expect(status.error ?? "").not.toContain(secret);
    }
    for (const status of manager.statuses) {
      expect(JSON.stringify(status)).not.toContain(secret);
    }

    // 只有 good 的工具进入工具表；badjson/early/missing 不产生工具。
    expect(manager.tools.every((tool) => tool.name.startsWith("mcp__good__"))).toBe(true);
    expect(manager.tools).toHaveLength(6);

    const goodResult = await toolNamed(manager, "mcp__good__echo").execute({ text: "ok" }, { cwd: tempRoot });
    expect(goodResult).toEqual({ ok: true, content: "echo:ok" });

    // 连接失败的 client 已被关闭（进程不泄漏）。
    await expectPidDead(badJsonPid);
    await expectPidDead(earlyPid);
    await manager.close();
    await expectPidDead(goodPid);
  });

  test("连接后进程早退：状态实时变为 error、工具调用返回 ok:false 中文，另一 server 不受影响", async () => {
    const flakyTrace = join(tempRoot, "flaky-trace.jsonl");
    const flakyPid = join(tempRoot, "flaky.pid");
    const stableTrace = join(tempRoot, "stable-trace.jsonl");
    const stablePid = join(tempRoot, "stable.pid");
    const manager = await connectMcpServers(
      {
        flaky: stdioServer("exit-after-list", { trace: flakyTrace, pid: flakyPid }),
        stable: stdioServer("normal", { trace: stableTrace, pid: stablePid }),
      },
      { cwd: tempRoot, connectTimeoutMs: 2000 },
    );
    managers.push(manager);

    // 刚连接完时 flaky 已经完成 tools/list，仍是 connected（退出在 300ms 后）。
    const initialFlaky = manager.statuses.find((status) => status.name === "flaky");
    expect(initialFlaky).toMatchObject({ status: "connected", toolCount: 6 });

    await waitFor(
      () => manager.statuses.find((status) => status.name === "flaky")?.status === "error",
      3000,
      "flaky 进程早退后状态变 error",
    );
    const flaky = manager.statuses.find((status) => status.name === "flaky");
    expect(flaky?.status).toBe("error");
    expect(flaky?.error).toContain("退出码 7");
    expect(flaky?.error).toContain("after-list-exit");
    expect(flaky?.toolCount).toBe(6);

    const flakyEcho = toolNamed(manager, "mcp__flaky__echo");
    const flakyResult = await flakyEcho.execute({ text: "x" }, { cwd: tempRoot });
    expect(flakyResult.ok).toBe(false);
    expect(flakyResult.content).toContain("退出码 7");

    const stableStatus = manager.statuses.find((status) => status.name === "stable");
    expect(stableStatus).toMatchObject({ status: "connected", toolCount: 6 });
    const stableResult = await toolNamed(manager, "mcp__stable__echo").execute({ text: "稳" }, { cwd: tempRoot });
    expect(stableResult).toEqual({ ok: true, content: "echo:稳" });

    await manager.close();
    await expectPidDead(stablePid);
  });

  test("hang-init 握手超时：connectTimeoutMs 生效 → status error 中文超时，进程被杀不泄漏", async () => {
    const pidPath = join(tempRoot, "hang-init.pid");
    const tracePath = join(tempRoot, "hang-init-trace.jsonl");
    const started = Date.now();
    const manager = await connectMcpServers(
      { slow: stdioServer("hang-init", { trace: tracePath, pid: pidPath }) },
      { cwd: tempRoot, connectTimeoutMs: 180 },
    );
    managers.push(manager);
    expect(Date.now() - started).toBeLessThan(3000);
    const status = manager.statuses[0];
    expect(status?.status).toBe("error");
    expect(status?.toolCount).toBe(0);
    expect(status?.error).toContain("超时");
    expect(status?.error).toContain("initialize");
    expect(status?.error).toContain("180ms");
    expect(manager.tools).toEqual([]);
    // 连接失败后进程已被关闭。
    await expectPidDead(pidPath);
    await manager.close();
  });
});

describe("stdio MCP：超时、取消与清理", () => {
  test("tools/call 超时与取消：返回 ok:false 中文、发 notifications/cancelled、server 仍可用、关闭后进程退出", async () => {
    const tracePath = join(tempRoot, "trace.jsonl");
    const pidPath = join(tempRoot, "server.pid");
    const manager = await connectMcpServers(
      { docs: stdioServer("normal", { trace: tracePath, pid: pidPath }) },
      { cwd: tempRoot, toolTimeoutMs: 150 },
    );
    managers.push(manager);
    const hangTool = toolNamed(manager, "mcp__docs__hang");

    // 超时：仍视为 server 连接正常（单次工具调用超时是工具级失败）。
    const timeoutResult = await hangTool.execute({}, { cwd: tempRoot });
    expect(timeoutResult.ok).toBe(false);
    expect(timeoutResult.content).toContain("超时");
    expect(timeoutResult.content).toContain("150ms");
    expect(manager.statuses[0]?.status).toBe("connected");
    await waitFor(
      () => readTrace(tracePath).some((entry) => entry["method"] === "notifications/cancelled"),
      2000,
      "超时后发出 notifications/cancelled",
    );

    // 取消（AbortSignal）：立刻返回 ok:false 中文中断结果，并尽力发 notifications/cancelled。
    const controller = new AbortController();
    const pending = hangTool.execute({}, { cwd: tempRoot, signal: controller.signal });
    await Bun.sleep(30);
    controller.abort();
    const cancelled = await pending;
    expect(cancelled.ok).toBe(false);
    expect(cancelled.content).toContain("中断");
    await waitFor(
      () => readTrace(tracePath).filter((entry) => entry["method"] === "notifications/cancelled").length >= 2,
      2000,
      "取消后再次发出 notifications/cancelled",
    );
    const cancellations = readTrace(tracePath).filter((entry) => entry["method"] === "notifications/cancelled");
    const requestIds = cancellations.map((entry) => (entry["params"] as Record<string, unknown>)["requestId"]);
    expect(new Set(requestIds).size).toBeGreaterThanOrEqual(2);
    for (const requestId of requestIds) expect(typeof requestId).toBe("number");

    // 取消后 server 仍活着，其它工具照常可调。
    expect(manager.statuses[0]?.status).toBe("connected");
    const echoResult = await toolNamed(manager, "mcp__docs__echo").execute({ text: "仍可用" }, { cwd: tempRoot });
    expect(echoResult).toEqual({ ok: true, content: "echo:仍可用" });

    await manager.close();
    await expectPidDead(pidPath);
  });
});

describe("stdio MCP：工具名清洗与防碰撞", () => {
  test("两个 server 清洗后同名 / 同 server 两个工具清洗后同名 → 各自唯一且调用路由正确", async () => {
    const traceA = join(tempRoot, "a-trace.jsonl");
    const traceB = join(tempRoot, "b-trace.jsonl");
    const manager = await connectMcpServers(
      {
        "my.srv": stdioServer("normal", { trace: traceA }),
        "my/srv": stdioServer("normal", { trace: traceB }),
        coll: stdioServer("collision"),
      },
      { cwd: tempRoot, connectTimeoutMs: 2000 },
    );
    managers.push(manager);

    const names = manager.tools.map((tool) => tool.name);
    for (const name of names) {
      expect(name).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
      expect(name.startsWith("mcp__")).toBe(true);
    }
    expect(new Set(names).size).toBe(names.length);

    // my.srv 与 my/srv 都清洗为 my_srv：第二个 server 的工具名追加后缀，不冲突。
    expect(names).toContain("mcp__my_srv__echo");
    expect(names).toContain("mcp__my_srv__echo_2");
    expect(manager.originOf("mcp__my_srv__echo")?.server).toBe("my.srv");
    expect(manager.originOf("mcp__my_srv__echo_2")?.server).toBe("my/srv");

    // 调用分别路由到正确的 server（通过各自的 trace 文件验证）。
    await toolNamed(manager, "mcp__my_srv__echo").execute({ text: "A" }, { cwd: tempRoot });
    await toolNamed(manager, "mcp__my_srv__echo_2").execute({ text: "B" }, { cwd: tempRoot });
    await waitFor(
      () => readTrace(traceA).some((entry) => entry["method"] === "tools/call") && readTrace(traceB).some((entry) => entry["method"] === "tools/call"),
      2000,
      "两个同名清洗工具的调用分别到达各自 server",
    );
    expect((readTrace(traceA).find((entry) => entry["method"] === "tools/call")?.["params"] as Record<string, unknown>)["arguments"]).toEqual({ text: "A" });
    expect((readTrace(traceB).find((entry) => entry["method"] === "tools/call")?.["params"] as Record<string, unknown>)["arguments"]).toEqual({ text: "B" });

    // 同一 server 内 dup.tool 与 dup/tool 都清洗成 dup_tool：第二个加后缀，且能区分。
    expect(names).toContain("mcp__coll__dup_tool");
    expect(names).toContain("mcp__coll__dup_tool_2");
    const dotResult = await toolNamed(manager, "mcp__coll__dup_tool").execute({}, { cwd: tempRoot });
    expect(dotResult).toEqual({ ok: true, content: "dot-tool" });
    const slashResult = await toolNamed(manager, "mcp__coll__dup_tool_2").execute({}, { cwd: tempRoot });
    expect(slashResult).toEqual({ ok: true, content: "slash-tool" });
  });

  test("buildMcpToolName：清洗非法字符并把超长名字截断到 64 字符以内", () => {
    expect(buildMcpToolName("docs", "search")).toBe("mcp__docs__search");
    expect(buildMcpToolName("my.srv", "a/b c")).toBe("mcp__my_srv__a_b_c");
    const longName = buildMcpToolName("s".repeat(80), "t".repeat(80));
    expect(longName.length).toBeLessThanOrEqual(64);
    expect(longName).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(longName.startsWith("mcp__")).toBe(true);
    // 足够长但不同的名字截断后不撞车（短哈希区分）。
    expect(buildMcpToolName("s".repeat(80), "t".repeat(80))).not.toBe(buildMcpToolName("s".repeat(80), `${"t".repeat(79)}x`));
  });
});

describe("stdio MCP：并发 id 匹配与 agent 取消补偿", () => {
  test("并发 tools/call 响应乱序到达仍按 JSON-RPC id 匹配到各自请求", async () => {
    const manager = await connectMcpServers(
      { docs: stdioServer("normal") },
      { cwd: tempRoot, toolTimeoutMs: 2000 },
    );
    managers.push(manager);
    const echo = toolNamed(manager, "mcp__docs__echo");
    // 第一个请求被 server 延迟 120ms，第二个立即响应：响应顺序与请求 id 相反。
    const slow = echo.execute({ text: "慢", delay: 120 }, { cwd: tempRoot });
    const fast = echo.execute({ text: "快" }, { cwd: tempRoot });
    const [slowResult, fastResult] = await Promise.all([slow, fast]);
    expect(slowResult).toEqual({ ok: true, content: "echo:慢" });
    expect(fastResult).toEqual({ ok: true, content: "echo:快" });
    await manager.close();
  });

  test("runTurn 调用 MCP 工具时取消：走同一中断补偿路径（aborted + ok:false/aborted:true）并通知 server", async () => {
    const tracePath = join(tempRoot, "abort-trace.jsonl");
    const pidPath = join(tempRoot, "abort.pid");
    const manager = await connectMcpServers(
      { docs: stdioServer("normal", { trace: tracePath, pid: pidPath }) },
      { cwd: tempRoot, toolTimeoutMs: 5000 },
    );
    managers.push(manager);

    const provider: ChatProvider = {
      model: "fake",
      async *streamChat(request: ChatRequest, options?: StreamChatOptions): AsyncIterable<ProviderEvent> {
        if (options?.signal?.aborted === true) return;
        const toolNames = (request.tools ?? []).map((tool) => tool.name);
        expect(toolNames).toContain("mcp__docs__hang");
        let callIndex = 0;
        for (const tool of request.messages) {
          if (tool.role === "assistant") callIndex += tool.toolCalls?.length ?? 0;
        }
        if (request.messages.some((message) => message.role === "tool")) {
          yield { type: "text_delta", delta: "不应该走到这里" };
          yield { type: "finish", reason: "stop" };
          return;
        }
        yield {
          type: "tool_call_delta",
          index: callIndex,
          id: "call_mcp_hang",
          name: "mcp__docs__hang",
          argumentsDelta: "{}",
        };
        yield { type: "finish", reason: "tool_calls" };
      },
    };

    const session = new SessionStore({ dataDir: join(tempRoot, "data"), cwd: tempRoot });
    const controller = new AbortController();
    const events: AgentEvent[] = [];
    for await (const event of runTurn(
      {
        provider,
        cwd: tempRoot,
        tools: manager.tools,
        session,
        signal: controller.signal,
      },
      "调用会卡住的 MCP 工具",
    )) {
      events.push(event);
      if (event.type === "tool_call") {
        // 工具正在执行（hang）：稍后取消整个回合。
        setTimeout(() => controller.abort(), 40);
      }
    }

    expect(events.some((event) => event.type === "aborted")).toBe(true);
    expect(events.some((event) => event.type === "tool_result" && event.aborted === true)).toBe(true);
    expect(events.some((event) => event.type === "done")).toBe(false);

    const branch = session.currentBranch();
    const toolRecord = branch.find((record) => record.role === "tool");
    expect(toolRecord).toMatchObject({ name: "mcp__docs__hang", ok: false, aborted: true });
    expect(toolRecord?.content ?? "").toContain("中断");

    // 取消通知发给真 MCP server；进程随后由 close 清理。
    await waitFor(
      () => readTrace(tracePath).some((entry) => entry["method"] === "notifications/cancelled"),
      2000,
      "取消后 server 收到 notifications/cancelled",
    );
    await manager.close();
    await expectPidDead(pidPath);
  });
});
