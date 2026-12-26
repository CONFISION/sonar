/**
 * ticket 12 TUI 验收（真 PTY + @xterm/headless 屏幕断言 + 真 MCP server）：
 * - 全屏 TUI 启动时发现真 stdio MCP server 工具，模型调用后显示为工具卡（工具名/结果）；
 * - `/mcp` 列出真实连接状态（connected + error）、工具数量与错误摘要；无配置给中文提示；
 * - `/tools` 包含 MCP 工具及来源；`/help` 与 slash 面板中 /mcp 为已实现（无「后续版本」）；
 * - ask 模式下 MCP 工具同样弹 [y/N] 确认卡：y 允许执行、n 拒绝且不发送 tools/call；
 * - 退出时 stdio 子进程被清理（pid 不再存活）。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  PTY_SUPPORTED,
  PtySession,
  chatChunk,
  startFakeOpenAI,
  textChunk,
  toolCallChunk,
  type FakeFrame,
  type FakeOpenAI,
  type FakeScript,
} from "./tui-pty-harness.ts";

const CLI_ENTRY = resolve(import.meta.dir, "../src/main.ts");
const BUN = process.execPath;
const STDIO_FIXTURE = resolve(import.meta.dir, "../../../tests/fixtures/mcp-stdio-server.mjs");
const STARTUP_TIMEOUT_MS = 12_000;
const STEP_TIMEOUT_MS = 8_000;

let roots: string[] = [];
let sessions: PtySession[] = [];
let fakeServers: FakeOpenAI[] = [];

afterEach(async () => {
  for (const session of sessions) await session.close();
  sessions = [];
  for (const fake of fakeServers) fake.stop();
  fakeServers = [];
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots = [];
});

interface Fixture {
  readonly session: PtySession;
  readonly fake: FakeOpenAI;
  readonly home: string;
  readonly sonarHome: string;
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

function startFixture(script: FakeScript, extraConfig: Record<string, unknown> = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), "sonar-t12-pty-"));
  roots.push(root);
  const home = join(root, "home");
  const sonarHome = join(root, "sonar-home");
  mkdirSync(home, { recursive: true });
  mkdirSync(sonarHome, { recursive: true });
  const fake = startFakeOpenAI(script);
  fakeServers.push(fake);
  writeFileSync(
    join(sonarHome, "config.json"),
    JSON.stringify(
      {
        model: "local-chat",
        providers: { local: { protocol: "openai", baseUrl: fake.baseUrl, apiKeyEnv: "SONAR_TEST_KEY" } },
        models: { "local-chat": { provider: "local", contextWindow: 128000 } },
        ...extraConfig,
      },
      null,
      2,
    ),
    "utf8",
  );
  const session = new PtySession(
    home,
    sonarHome,
    { SONAR_MISSING_KEY: undefined, DISPLAY: undefined, WAYLAND_DISPLAY: undefined },
    [process.execPath, CLI_ENTRY],
  );
  sessions.push(session);
  return { session, fake, home, sonarHome };
}

function sequenceScript(answers: readonly string[]): FakeScript {
  let index = 0;
  return () => {
    const answer = answers[index] ?? "答复";
    index += 1;
    const frames: FakeFrame[] = [{ data: textChunk(answer) }, { data: chatChunk({}, "stop") }, { text: "[DONE]" }];
    return frames;
  };
}

function toolFrame(id: string, name: string, args: Record<string, unknown>): FakeFrame[] {
  return [
    { data: toolCallChunk(0, { id, name, arguments: JSON.stringify(args) }) },
    { data: chatChunk({}, "tool_calls") },
    { text: "[DONE]" },
  ];
}

async function waitReady(session: PtySession): Promise<string> {
  return session.waitForScreen(
    (screen) => screen.includes("◈ 声呐") && screen.includes("输入消息，回车发送…") && screen.includes("╭"),
    STARTUP_TIMEOUT_MS,
    "全屏中文界面就绪",
  );
}

async function submitLine(session: PtySession, text: string): Promise<void> {
  session.write(text);
  await session.waitForLine((line) => line.includes(`❯ ${text}`), STEP_TIMEOUT_MS, `输入框回显「${text}」`);
  session.write("\r");
}

async function waitForScreenWith(
  session: PtySession,
  predicate: (screen: string, lines: readonly string[]) => boolean,
  description: string,
): Promise<string> {
  return session.waitForScreen(predicate, STEP_TIMEOUT_MS, description);
}

async function exitViaDoubleCtrlC(session: PtySession): Promise<void> {
  session.write("\x03");
  await session.waitForScreen((screen) => screen.includes("再按一次 Ctrl+C 退出"), STEP_TIMEOUT_MS, "空闲态首次 Ctrl+C 提示");
  session.write("\x03");
  expect(await session.waitForExit(STEP_TIMEOUT_MS)).toBe(0);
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

function traceToolNames(path: string): string[] {
  return readTrace(path)
    .filter((entry) => entry["method"] === "tools/call")
    .map((entry) => String((entry["params"] as Record<string, unknown>)["name"]));
}

function traceCallArgs(path: string): Array<Record<string, unknown>> {
  return readTrace(path)
    .filter((entry) => entry["method"] === "tools/call")
    .map((entry) => ((entry["params"] as Record<string, unknown>)["arguments"] ?? {}) as Record<string, unknown>);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
}

async function waitFor(predicate: () => boolean, timeoutMs: number, description: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(25);
  }
  if (!predicate()) throw new Error(`等待超时：${description}`);
}

async function expectPidDead(pidFile: string): Promise<void> {
  expect(existsSync(pidFile)).toBe(true);
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  expect(Number.isInteger(pid) && pid > 0).toBe(true);
  await waitFor(() => !isProcessAlive(pid), 3000, `MCP server pid ${pid} 已退出`);
}

describe.skipIf(!PTY_SUPPORTED)("TUI MCP（真 PTY）", () => {
  test(
    "①② 真 stdio MCP 工具卡片显示工具名/结果；/mcp 显示 connected 状态；/tools 含 MCP 来源；/help 与面板已实现；退出清理进程",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "sonar-t12-pty-markers-"));
      roots.push(root);
      const tracePath = join(root, "trace.jsonl");
      const pidPath = join(root, "docs.pid");
      const script: FakeScript = ({ index }) => {
        if (index === 0) return toolFrame("call_card", "mcp__docs__echo", { text: "卡片回显" });
        return [{ data: textChunk("工具卡完成。") }, { data: chatChunk({}, "stop") }, { text: "[DONE]" }];
      };
      const { session } = startFixture(script, {
        mcp: { servers: { docs: stdioServerConfig("normal", { trace: tracePath, pid: pidPath }) } },
      });
      await waitReady(session);

      await submitLine(session, "调用 MCP 工具");
      const cardScreen = await waitForScreenWith(
        session,
        (screen) =>
          screen.includes("工具卡完成。") &&
          screen.includes("mcp__docs__echo") &&
          screen.includes("echo:卡片回显") &&
          screen.includes("成功"),
        "MCP 工具卡显示工具名与回填结果",
      );
      expect(cardScreen).toContain("mcp__docs__echo");

      await submitLine(session, "/mcp");
      const mcpScreen = await waitForScreenWith(
        session,
        (screen) =>
          screen.includes("MCP 服务器（共 1 个：已连接 1 个、错误 0 个）") &&
          screen.includes("docs（stdio）：状态 connected（已连接），工具 6 个"),
        "/mcp 显示 connected 状态与工具数",
      );
      expect(mcpScreen).not.toContain("后续版本");

      await submitLine(session, "/tools");
      const toolsScreen = await waitForScreenWith(
        session,
        (screen) => screen.includes("可用工具（共 12 个）") && screen.includes("mcp__docs__echo（MCP：docs）：回显给定文本"),
        "/tools 列表含 MCP 工具及来源",
      );
      expect(toolsScreen).toContain("read（内置）");
      expect(toolsScreen).toContain("mcp__docs__add（MCP：docs）：计算两数之和");

      await submitLine(session, "/settings");
      await waitForScreenWith(
        session,
        (screen) => screen.includes("MCP 服务器：1 个（已连接 1、错误 0）"),
        "/settings 显示 MCP 概况",
      );

      await submitLine(session, "/help");
      const helpScreen = await waitForScreenWith(
        session,
        (screen) => screen.includes("斜杠命令（共 24 条") && screen.includes("/mcp"),
        "/help 含 /mcp",
      );
      expect(helpScreen).not.toContain("（后续版本）");
      const mcpLine = helpScreen.split("\n").find((line) => line.includes("/mcp"));
      expect(mcpLine).toContain("查看与管理 MCP 服务器");
      expect(mcpLine).not.toContain("（后续版本）");

      // slash 面板：输入 /mcp 只剩这一条，不显示「后续版本」。
      session.write("/mcp");
      const paletteScreen = await waitForScreenWith(
        session,
        (screen) => screen.includes("❯ /mcp") && screen.includes("1/1") && screen.includes("查看与管理 MCP 服务器"),
        "/mcp 面板行",
      );
      expect(paletteScreen).not.toContain("后续版本");
      session.write("\x1b");
      await waitForScreenWith(session, (screen) => !screen.includes("↑↓ 选择 · Enter 执行"), "关闭 slash 面板");
      session.write("\x15");
      await waitForScreenWith(session, (screen) => screen.includes("输入消息，回车发送…"), "清空输入框");

      await exitViaDoubleCtrlC(session);
      await expectPidDead(pidPath);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 8,
  );

  test(
    "② `/mcp` 同时显示 connected 与 error（含错误摘要），坏 server 不影响好 server；无配置给中文提示",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "sonar-t12-pty-isolation-"));
      roots.push(root);
      const goodTrace = join(root, "good-trace.jsonl");
      const goodPid = join(root, "good.pid");
      const badPid = join(root, "bad.pid");
      const { session } = startFixture(sequenceScript([]), {
        mcp: {
          servers: {
            good: stdioServerConfig("normal", { trace: goodTrace, pid: goodPid }),
            bad: stdioServerConfig("early-exit", { pid: badPid }),
          },
        },
      });
      await waitReady(session);

      await submitLine(session, "/mcp");
      const screen = await waitForScreenWith(
        session,
        (s) =>
          s.includes("MCP 服务器（共 2 个：已连接 1 个、错误 1 个）") &&
          s.includes("good（stdio）：状态 connected（已连接），工具 6 个") &&
          s.includes("bad（stdio）：状态 error（错误），工具 0 个") &&
          s.includes("错误摘要：MCP 服务器进程已退出"),
        "/mcp 同时列出 connected 与 error 状态",
      );
      expect(screen).toContain("退出码 3");

      await submitLine(session, "/settings");
      await waitForScreenWith(
        session,
        (s) => s.includes("MCP 服务器：2 个（已连接 1、错误 1）"),
        "/settings MCP 概况含错误计数",
      );

      await exitViaDoubleCtrlC(session);
      await expectPidDead(goodPid);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 4,
  );

  test(
    "② `/mcp` 无配置：中文提示如何配置 mcp.servers，不崩溃",
    async () => {
      const { session } = startFixture(sequenceScript([]));
      await waitReady(session);
      await submitLine(session, "/mcp");
      const screen = await waitForScreenWith(
        session,
        (s) => s.includes("尚未配置 MCP 服务器") && s.includes("mcp.servers"),
        "/mcp 无配置中文提示",
      );
      expect(screen).toContain("stdio");
      expect(screen).toContain("streamable");
      expect(screen).toContain("HTTP（type");
      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 2,
  );

  test(
    "③ ask 模式：MCP 工具执行前弹 [y/N]；y 允许（真调 server）、n 拒绝（不发 tools/call），拒绝结果回填模型",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "sonar-t12-pty-ask-"));
      roots.push(root);
      const tracePath = join(root, "trace.jsonl");
      const pidPath = join(root, "docs.pid");
      const script: FakeScript = ({ index }) => {
        if (index === 0) return toolFrame("call_allow", "mcp__docs__echo", { text: "允许" });
        if (index === 1) return toolFrame("call_deny", "mcp__docs__echo", { text: "拒绝" });
        return [{ data: textChunk("审批完成。") }, { data: chatChunk({}, "stop") }, { text: "[DONE]" }];
      };
      const { session, fake } = startFixture(script, {
        permissions: "ask",
        mcp: { servers: { docs: stdioServerConfig("normal", { trace: tracePath, pid: pidPath }) } },
      });
      await waitReady(session);

      await submitLine(session, "用 MCP 工具试试");
      const firstPrompt = await waitForScreenWith(
        session,
        (s) => s.includes("[y/N]") && s.includes("允许执行工具 mcp__docs__echo") && s.includes("按 y 允许"),
        "MCP 工具的 [y/N] 确认卡片",
      );
      expect(firstPrompt).toContain("允许");
      // 确认前不执行：server 尚未收到任何 tools/call。
      expect(traceToolNames(tracePath)).toEqual([]);

      session.write("y");
      await waitForScreenWith(
        session,
        (s) =>
          s.includes("已允许执行。") &&
          s.includes("echo:允许") &&
          s.includes("按 y 允许") &&
          s.includes("拒绝"),
        "y 允许执行后第二张确认卡片出现，第一张显示成功结果",
      );
      await waitFor(
        () => traceToolNames(tracePath).includes("echo"),
        2000,
        "y 后 server 收到 tools/call",
      );
      expect(traceCallArgs(tracePath)).toEqual([{ text: "允许" }]);

      session.write("n");
      const finalScreen = await waitForScreenWith(
        session,
        (s) =>
          s.includes("已拒绝：已跳过该工具。") &&
          s.includes("审批完成。") &&
          s.includes("输入消息，回车发送…"),
        "n 拒绝后工具跳过并完成回合",
      );
      expect(finalScreen).toContain("echo:允许");
      expect(finalScreen).not.toContain("echo:拒绝");

      // 只有允许的那一次到达 server；被拒的没有 tools/call。
      expect(traceToolNames(tracePath)).toEqual(["echo"]);
      expect(traceCallArgs(tracePath)).toEqual([{ text: "允许" }]);

      // 引擎证据：3 次请求；被拒工具以 ok=false 中文拒绝结果回填下一请求。
      expect(fake.requests).toHaveLength(3);
      const thirdText = JSON.stringify(fake.requests[2]?.["messages"]);
      expect(thirdText).toContain("call_allow");
      expect(thirdText).toContain("echo:允许");
      expect(thirdText).toContain("call_deny");
      expect(thirdText).toContain("用户拒绝了工具执行");

      await exitViaDoubleCtrlC(session);
      await expectPidDead(pidPath);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 8,
  );
});
