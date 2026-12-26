/**
 * ticket 12：真 HTTP（streamable HTTP）MCP 服务器客户端/管理测试。
 *
 * 用 Bun.serve 在 127.0.0.1 随机端口起真服务器（tests/fixtures/mcp-http-server.ts），
 * 不用 mock 客户端；分别覆盖 JSON 与 SSE 两种响应、Mcp-Session-Id 回传、自定义 headers、
 * initialize/initialized/tools/list/tools/call、JSON-RPC error、HTTP 500 / 坏 JSON / 超时、
 * 连接后服务器关闭的状态 error 与单 server 隔离、关闭时 DELETE 会话清理。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  connectMcpServers,
  MCP_PROTOCOL_VERSION,
  type McpManager,
  type ToolDefinition,
} from "@sonar/core";
import { startMcpHttpFixture, type HttpMcpFixture, type HttpMcpFixtureOptions } from "../../../tests/fixtures/mcp-http-server.ts";

let tempRoot: string;
const managers: McpManager[] = [];
const fixtures: HttpMcpFixture[] = [];

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-t12-http-"));
});

afterEach(async () => {
  while (managers.length > 0) {
    const manager = managers.pop();
    if (manager !== undefined) await manager.close();
  }
  while (fixtures.length > 0) fixtures.pop()?.stop();
  rmSync(tempRoot, { recursive: true, force: true });
});

function startFixture(options: HttpMcpFixtureOptions = {}): HttpMcpFixture {
  const fixture = startMcpHttpFixture(options);
  fixtures.push(fixture);
  return fixture;
}

function toolNamed(manager: McpManager, name: string): ToolDefinition {
  const tool = manager.tools.find((candidate) => candidate.name === name);
  if (tool === undefined) {
    throw new Error(`未找到工具 ${name}；实际：${manager.tools.map((candidate) => candidate.name).join("、")}`);
  }
  return tool;
}

function bodyOf(entry: { body?: unknown }): Record<string, unknown> {
  return (entry.body ?? {}) as Record<string, unknown>;
}

describe("HTTP MCP：JSON 与 SSE 两种响应全链路", () => {
  for (const mode of ["json", "sse"] as const) {
    test(`mode=${mode}：session 回传 + 自定义 headers + 工具发现/调用/错误映射 + DELETE 清理`, async () => {
      const requiredHeaderName = "X-Sonar-Mcp-Test";
      const requiredHeaderValue = "header-ok-123";
      const fixture = startFixture({
        mode,
        requiredHeader: { name: requiredHeaderName, value: requiredHeaderValue },
      });
      const manager = await connectMcpServers(
        {
          web: {
            type: mode === "json" ? "http" : "streamableHttp",
            url: fixture.url,
            headers: {
              [requiredHeaderName]: requiredHeaderValue,
              Authorization: "Bearer SECRET-AUTHORIZATION-VALUE",
            },
          },
        },
        { cwd: tempRoot, connectTimeoutMs: 2000 },
      );
      managers.push(manager);

      const status = manager.statuses[0];
      expect(status).toMatchObject({ name: "web", type: "http", status: "connected", toolCount: 6 });
      expect(status?.error).toBeUndefined();

      const names = manager.tools.map((tool) => tool.name);
      expect(names).toEqual([
        "mcp__web__echo",
        "mcp__web__add",
        "mcp__web__fail",
        "mcp__web__rpc-error",
        "mcp__web__hang",
        "mcp__web__noschema",
      ]);
      expect(manager.originOf("mcp__web__echo")).toEqual({
        server: "web",
        tool: "echo",
        definitionName: "mcp__web__echo",
      });
      const echo = toolNamed(manager, "mcp__web__echo");
      expect(echo.description).toBe("回显给定文本");
      expect(echo.parameters).toEqual({
        type: "object",
        properties: { text: { type: "string", description: "要回显的文本" } },
        required: ["text"],
      });
      expect(toolNamed(manager, "mcp__web__noschema").parameters).toEqual({ type: "object" });

      const echoResult = await echo.execute({ text: "你好" }, { cwd: tempRoot });
      expect(echoResult).toEqual({ ok: true, content: "echo:你好" });
      const addResult = await toolNamed(manager, "mcp__web__add").execute({ a: 2, b: 3 }, { cwd: tempRoot });
      expect(addResult).toEqual({ ok: true, content: "sum:5" });
      const failResult = await toolNamed(manager, "mcp__web__fail").execute({}, { cwd: tempRoot });
      expect(failResult).toEqual({ ok: false, content: "故意失败：tool failed" });
      const rpcErrorResult = await toolNamed(manager, "mcp__web__rpc-error").execute({}, { cwd: tempRoot });
      expect(rpcErrorResult.ok).toBe(false);
      expect(rpcErrorResult.content).toContain("JSON-RPC 错误");
      expect(rpcErrorResult.content).toContain("工具内部错误");
      expect(manager.statuses[0]?.status).toBe("connected");
      const noschemaResult = await toolNamed(manager, "mcp__web__noschema").execute({}, { cwd: tempRoot });
      expect(noschemaResult).toEqual({ ok: true, content: "noschema-ok" });

      // 记录到的 POST 顺序：initialize → notifications/initialized → tools/list → tools/call×5。
      const posts = fixture.requests.filter((request) => request.httpMethod === "POST");
      const methods = posts.map((request) => bodyOf(request)["method"]);
      expect(methods.slice(0, 3)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
      const calls = posts.filter((request) => bodyOf(request)["method"] === "tools/call");
      expect(calls.map((request) => (bodyOf(request)["params"] as Record<string, unknown>)["name"])).toEqual([
        "echo",
        "add",
        "fail",
        "rpc-error",
        "noschema",
      ]);

      // initialize 参数：protocolVersion / capabilities / clientInfo。
      const initialize = posts.find((request) => bodyOf(request)["method"] === "initialize");
      const initParams = bodyOf(initialize!)["params"] as Record<string, unknown>;
      expect(initParams["protocolVersion"]).toBe(MCP_PROTOCOL_VERSION);
      expect(initParams["clientInfo"]).toEqual({ name: "sonar", version: "0.1.0" });
      expect(initParams["capabilities"]).toEqual({});

      // 协议头：Accept 同时含 JSON 与 SSE；后续请求回传 Mcp-Session-Id 与协商后的协议版本头。
      for (const request of posts) {
        const accept = request.headers["accept"] ?? "";
        expect(accept).toContain("application/json");
        expect(accept).toContain("text/event-stream");
        expect(request.headers["content-type"] ?? "").toContain("application/json");
        expect(request.headers["x-sonar-mcp-test"]).toBe(requiredHeaderValue);
        expect(request.headers["authorization"]).toBe("Bearer SECRET-AUTHORIZATION-VALUE");
      }
      const afterInit = posts.filter((request) => bodyOf(request)["method"] !== "initialize");
      expect(afterInit.length).toBeGreaterThan(0);
      for (const request of afterInit) {
        expect(request.headers["mcp-session-id"]).toBe(fixture.sessionId);
        expect(request.headers["mcp-protocol-version"]).toBe(MCP_PROTOCOL_VERSION);
      }

      // 关闭：HTTP 会话发 DELETE 带 session id；不抛错、幂等。
      await manager.close();
      await manager.close();
      const deletes = fixture.requests.filter((request) => request.httpMethod === "DELETE");
      expect(deletes).toHaveLength(1);
      expect(deletes[0]?.headers["mcp-session-id"]).toBe(fixture.sessionId);
    });
  }
});

describe("HTTP MCP：错误与隔离", () => {
  test("HTTP 500 / SSE 坏 JSON / JSON 坏响应 / 握手超时 → status error 中文摘要，不泄漏 headers，tools 为空", async () => {
    const secret = "Bearer SECRET-HEADER-DO-NOT-LEAK";

    const http500 = startFixture({ behavior: "http-500", mode: "json" });
    const manager500 = await connectMcpServers(
      { broken: { type: "http", url: http500.url, headers: { Authorization: secret } } },
      { cwd: tempRoot, connectTimeoutMs: 2000 },
    );
    managers.push(manager500);
    const status500 = manager500.statuses[0];
    expect(status500?.status).toBe("error");
    expect(status500?.toolCount).toBe(0);
    expect(status500?.error).toContain("HTTP 500");
    expect(status500?.error).toContain("mock server exploded");
    expect(status500?.error).toContain("***"); // 响应体回显的 Authorization 被脱敏
    expect(status500?.error ?? "").not.toContain(secret);
    expect(JSON.stringify(manager500.statuses)).not.toContain(secret);
    expect(manager500.tools).toEqual([]);
    await manager500.close();

    const sseBadJson = startFixture({ behavior: "sse-bad-json", mode: "sse" });
    const managerSse = await connectMcpServers(
      { broken: { type: "http", url: sseBadJson.url } },
      { cwd: tempRoot, connectTimeoutMs: 2000 },
    );
    managers.push(managerSse);
    const statusSse = managerSse.statuses[0];
    expect(statusSse?.status).toBe("error");
    expect(statusSse?.error).toContain("不是合法 JSON");
    expect(managerSse.tools).toEqual([]);
    await managerSse.close();

    const jsonBad = startFixture({ behavior: "json-bad", mode: "json" });
    const managerJson = await connectMcpServers(
      { broken: { type: "http", url: jsonBad.url } },
      { cwd: tempRoot, connectTimeoutMs: 2000 },
    );
    managers.push(managerJson);
    const statusJson = managerJson.statuses[0];
    expect(statusJson?.status).toBe("error");
    expect(statusJson?.error).toContain("不是合法 JSON");
    expect(managerJson.tools).toEqual([]);
    await managerJson.close();

    const hangInit = startFixture({ behavior: "hang-init", mode: "json" });
    const started = Date.now();
    const managerHang = await connectMcpServers(
      { slow: { type: "http", url: hangInit.url } },
      { cwd: tempRoot, connectTimeoutMs: 150 },
    );
    managers.push(managerHang);
    expect(Date.now() - started).toBeLessThan(3000);
    const statusHang = managerHang.statuses[0];
    expect(statusHang?.status).toBe("error");
    expect(statusHang?.error).toContain("超时");
    expect(statusHang?.error).toContain("initialize");
    expect(statusHang?.error).toContain("150ms");
    expect(managerHang.tools).toEqual([]);
    await managerHang.close();

    const wrongId = startFixture({ behavior: "wrong-id", mode: "json" });
    const managerWrongId = await connectMcpServers(
      { broken: { type: "http", url: wrongId.url } },
      { cwd: tempRoot, connectTimeoutMs: 2000 },
    );
    managers.push(managerWrongId);
    const statusWrongId = managerWrongId.statuses[0];
    expect(statusWrongId?.status).toBe("error");
    expect(statusWrongId?.error).toContain("不匹配的响应 id");
    expect(statusWrongId?.error).toContain("期望 1");
    expect(managerWrongId.tools).toEqual([]);
    await managerWrongId.close();
  });

  test("连接后服务器关闭：工具调用 ok:false 中文、状态实时 error；另一 server 不受影响", async () => {
    const flakyFixture = startFixture({ mode: "json" });
    const goodFixture = startFixture({ mode: "sse" });
    const manager = await connectMcpServers(
      {
        flaky: { type: "http", url: flakyFixture.url },
        good: { type: "streamable-http", url: goodFixture.url },
      },
      { cwd: tempRoot, connectTimeoutMs: 2000 },
    );
    managers.push(manager);

    expect(manager.statuses.map((status) => [status.name, status.status])).toEqual([
      ["flaky", "connected"],
      ["good", "connected"],
    ]);
    const goodBefore = await toolNamed(manager, "mcp__good__echo").execute({ text: "可用" }, { cwd: tempRoot });
    expect(goodBefore).toEqual({ ok: true, content: "echo:可用" });

    // 关掉 flaky 的 HTTP 服务器：下一次请求网络失败 → 工具返回 ok:false 中文，状态变 error。
    flakyFixture.stop();
    const flakyResult = await toolNamed(manager, "mcp__flaky__echo").execute({ text: "x" }, { cwd: tempRoot });
    expect(flakyResult.ok).toBe(false);
    expect(flakyResult.content).toContain("MCP HTTP 请求失败");
    const flakyStatus = manager.statuses.find((status) => status.name === "flaky");
    expect(flakyStatus?.status).toBe("error");
    expect(flakyStatus?.error).toContain("MCP HTTP 请求失败");
    expect(flakyStatus?.toolCount).toBe(6);

    // 另一个 server 仍 connected、可调用。
    const goodStatus = manager.statuses.find((status) => status.name === "good");
    expect(goodStatus).toMatchObject({ status: "connected", toolCount: 6 });
    const goodAfter = await toolNamed(manager, "mcp__good__add").execute({ a: 1, b: 2 }, { cwd: tempRoot });
    expect(goodAfter).toEqual({ ok: true, content: "sum:3" });

    await manager.close();
  });

  test("工具调用超时（hang）返回 ok:false 中文超时，不把连接打成 error；取消返回中文中断", async () => {
    const fixture = startFixture({ mode: "json" });
    const manager = await connectMcpServers(
      { web: { type: "http", url: fixture.url } },
      { cwd: tempRoot, connectTimeoutMs: 2000, toolTimeoutMs: 150 },
    );
    managers.push(manager);
    const hangTool = toolNamed(manager, "mcp__web__hang");
    const timeoutResult = await hangTool.execute({}, { cwd: tempRoot });
    expect(timeoutResult.ok).toBe(false);
    expect(timeoutResult.content).toContain("超时");
    expect(timeoutResult.content).toContain("150ms");
    expect(manager.statuses[0]?.status).toBe("connected");

    const controller = new AbortController();
    const pending = hangTool.execute({}, { cwd: tempRoot, signal: controller.signal });
    await Bun.sleep(30);
    controller.abort();
    const cancelled = await pending;
    expect(cancelled.ok).toBe(false);
    expect(cancelled.content).toContain("中断");

    const echoResult = await toolNamed(manager, "mcp__web__echo").execute({ text: "仍可用" }, { cwd: tempRoot });
    expect(echoResult).toEqual({ ok: true, content: "echo:仍可用" });

    // 取消/超时通知应尽力发给服务器（两条 notifications/cancelled）。
    const notificationCalls = fixture.requests
      .filter((request) => bodyOf(request)["method"] === "notifications/cancelled")
      .map((request) => bodyOf(request)["params"] as Record<string, unknown>);
    expect(notificationCalls.length).toBeGreaterThanOrEqual(2);
    for (const params of notificationCalls) expect(typeof params["requestId"]).toBe("number");

    await manager.close();
  });
});
