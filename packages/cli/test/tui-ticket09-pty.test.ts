// ticket 09 验收：TUI 状态行上下文用量（宽/窄屏不截断）、自动压缩提示、`/compact`、
// `/context`、`/usage`（真 PTY + 本地假 OpenAI 端点 + @xterm/headless 屏幕断言）。
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, type Dirent } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { COMPACTION_INSTRUCTION } from "@sonar/core";
import {
  PTY_SUPPORTED,
  PtySession,
  chatChunk,
  startFakeOpenAI,
  textChunk,
  usageChunk,
  type FakeFrame,
  type FakeOpenAI,
  type FakeScript,
} from "./tui-pty-harness.ts";

const CLI_ENTRY = resolve(import.meta.dir, "../src/main.ts");
const STARTUP_TIMEOUT_MS = 12_000;
const STEP_TIMEOUT_MS = 8_000;

let roots: string[] = [];
let sessions: PtySession[] = [];
let servers: FakeOpenAI[] = [];

afterEach(async () => {
  for (const session of sessions) await session.close();
  sessions = [];
  for (const server of servers) server.stop();
  servers = [];
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots = [];
});

const SUMMARY = [
  "## 目标",
  "验证 TUI 上下文压缩",
  "## 进展",
  "已经触发压缩",
  "## 决定",
  "保留摘要与最近消息",
  "## 下一步",
  "继续回答用户",
  "## 改动文件",
  "- packages/tui/src/app.ts",
].join("\n");

interface Fixture {
  readonly session: PtySession;
  readonly fake: FakeOpenAI;
  readonly home: string;
  readonly sonarHome: string;
}

interface FixtureOptions {
  readonly contextWindow?: number;
  readonly cols?: number;
  readonly rows?: number;
  /** 写入项目 `.sonar/SYSTEM.md`（工作目录 = home）。 */
  readonly projectSystem?: string;
}

function startFixture(script: FakeScript, options: FixtureOptions = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), "sonar-t09-pty-"));
  roots.push(root);
  const home = join(root, "home");
  const sonarHome = join(root, "sonar-home");
  mkdirSync(home, { recursive: true });
  mkdirSync(sonarHome, { recursive: true });
  if (options.projectSystem !== undefined) {
    mkdirSync(join(home, ".sonar"), { recursive: true });
    writeFileSync(join(home, ".sonar", "SYSTEM.md"), options.projectSystem, "utf8");
  }
  const fake = startFakeOpenAI(script);
  servers.push(fake);
  const model: Record<string, unknown> = { provider: "local" };
  if (options.contextWindow !== undefined) model["contextWindow"] = options.contextWindow;
  writeFileSync(
    join(sonarHome, "config.json"),
    JSON.stringify(
      {
        model: "local-chat",
        providers: { local: { protocol: "openai", baseUrl: fake.baseUrl, apiKeyEnv: "SONAR_TEST_KEY" } },
        models: { "local-chat": model },
      },
      null,
      2,
    ),
    "utf8",
  );
  const session = new PtySession(
    home,
    sonarHome,
    { DISPLAY: undefined, WAYLAND_DISPLAY: undefined },
    [process.execPath, CLI_ENTRY],
    {
      ...(options.cols !== undefined ? { cols: options.cols } : {}),
      ...(options.rows !== undefined ? { rows: options.rows } : {}),
    },
  );
  sessions.push(session);
  return { session, fake, home, sonarHome };
}

interface ScriptStep {
  readonly answer: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

function sequenceScript(steps: readonly ScriptStep[]): FakeScript {
  let index = 0;
  return () => {
    const step = steps[index] ?? { answer: "答复" };
    index += 1;
    const frames: FakeFrame[] = [{ data: textChunk(step.answer) }, { data: chatChunk({}, "stop") }];
    if (step.inputTokens !== undefined || step.outputTokens !== undefined) {
      frames.push({ data: usageChunk(step.inputTokens ?? 0, step.outputTokens ?? 0) });
    }
    frames.push({ text: "[DONE]" });
    return frames;
  };
}

async function waitReady(session: PtySession): Promise<string> {
  return session.waitForScreen(
    screen => screen.includes("◈ 声呐") && screen.includes("输入消息，回车发送…") && screen.includes("╭"),
    STARTUP_TIMEOUT_MS,
    "全屏中文界面就绪",
  );
}

async function submitLine(session: PtySession, text: string): Promise<void> {
  session.write(text);
  await session.waitForLine(line => line.includes(`❯ ${text}`), STEP_TIMEOUT_MS, `输入框回显「${text}」`);
  session.write("\r");
}

async function exitViaDoubleCtrlC(session: PtySession): Promise<void> {
  session.write("\x03");
  await session.waitForScreen(
    screen => screen.includes("再按一次 Ctrl+C 退出"),
    STEP_TIMEOUT_MS,
    "空闲态首次 Ctrl+C 只提示",
  );
  session.write("\x03");
  expect(await session.waitForExit(STEP_TIMEOUT_MS)).toBe(0);
}

async function waitForRequests(fake: FakeOpenAI, count: number): Promise<Record<string, unknown>[]> {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (fake.requests.length >= count) return fake.requests.slice(0, count);
    await Bun.sleep(40);
  }
  throw new Error(
    `等待假端点请求数达到 ${count} 超时（当前 ${fake.requests.length}）\n${sessions.at(-1)?.screenText() ?? ""}`,
  );
}

async function waitForStatusLine(session: PtySession, predicate: (line: string) => boolean, description: string) {
  return session.waitForLine(line => line.includes("◈ 声呐") && predicate(line), STEP_TIMEOUT_MS, description);
}

interface SessionRecord {
  readonly id: string;
  readonly parentId: string | null;
  readonly role: string;
  readonly content: string;
  readonly kind?: string;
  readonly label?: string;
  readonly keepFrom?: string;
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number; readonly totalTokens: number };
}

function sessionFiles(sonarHome: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, String(entry.name));
      if (entry.isDirectory()) walk(full);
      else if (String(entry.name).endsWith(".jsonl")) found.push(full);
    }
  };
  walk(join(sonarHome, "data", "sessions"));
  return found.sort();
}

function readSessionRecords(file: string): SessionRecord[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as SessionRecord);
}

function messageRoles(body: Record<string, unknown>): string[] {
  const messages = body["messages"];
  if (!Array.isArray(messages)) return [];
  return messages.map((message) => String((message as Record<string, unknown>)["role"]));
}

function messageContent(body: Record<string, unknown>, index: number): string {
  const messages = body["messages"];
  if (!Array.isArray(messages)) return "";
  const message = messages[index] as Record<string, unknown> | undefined;
  return String(message?.["content"] ?? "");
}

describe.skipIf(!PTY_SUPPORTED)("ticket 09：TUI 上下文用量 / 自动压缩 / /compact / /context / /usage（真 PTY）", () => {
  test(
    "① 宽屏状态行显示上下文用量（真实 usage 优先）且完整不截断",
    async () => {
      const { session, fake } = startFixture(
        sequenceScript([{ answer: "答复", inputTokens: 12300, outputTokens: 700 }]),
        { contextWindow: 128000 },
      );
      await waitReady(session);
      const startupStatus = await waitForStatusLine(
        session,
        line => /上下文 [\d.]+k?\/128k \(\d+%\)/.test(line),
        "状态行启动即显示上下文用量/窗口/百分比",
      );
      expect(startupStatus).toContain("模型");
      expect(startupStatus).toContain("local-chat");
      expect(startupStatus).toContain("~");
      expect(startupStatus).toContain("新会话");

      await submitLine(session, "问");
      await session.waitForScreen(screen => screen.includes("答复"), STEP_TIMEOUT_MS, "回合答复上屏");
      await waitForRequests(fake, 1);
      // 真实 usage 12300 + 700 = 13000 → 13k / 128k → 10%。
      const statusLine = await waitForStatusLine(
        session,
        line => line.includes("上下文 13k/128k (10%)"),
        "状态行显示真实 usage 折算后的上下文用量",
      );
      expect(statusLine).toContain("上下文 13k/128k (10%)");
      expect(statusLine.trimEnd().endsWith("(10%)") || statusLine.includes("(10%)")).toBe(true);
      expect(statusLine).not.toContain("…");
      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS,
  );

  test(
    "② 窄终端（40 列）状态行仍完整显示上下文用量（降级去掉模型/路径，不截断用量）",
    async () => {
      const { session, fake } = startFixture(
        sequenceScript([{ answer: "答复", inputTokens: 12300, outputTokens: 700 }]),
        { contextWindow: 128000, cols: 40, rows: 30 },
      );
      await waitReady(session);
      const startupStatus = await waitForStatusLine(
        session,
        line => /上下文 [\d.]+k?\/128k \(\d+%\)/.test(line),
        "窄屏启动状态行也完整显示上下文用量",
      );
      expect(startupStatus).not.toContain("…");

      await submitLine(session, "hi");
      await session.waitForScreen(screen => screen.includes("答复"), STEP_TIMEOUT_MS, "窄屏回合答复上屏");
      await waitForRequests(fake, 1);
      const statusLine = await waitForStatusLine(
        session,
        line => line.includes("上下文 13k/128k (10%)"),
        "窄屏状态行完整显示 上下文 13k/128k (10%)",
      );
      // 完整片段（含右括号）在位，没有被省略号截断。
      expect(statusLine).toContain("上下文 13k/128k (10%)");
      expect(statusLine).not.toContain("…");
      // 状态行不溢出终端宽度（40 列）：屏幕每行最多 40 个字符（CJK 双宽由终端保证 pad）。
      for (const line of session.screenLines()) {
        expect([...line].length).toBeLessThanOrEqual(40);
      }
      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS,
  );

  test(
    "③ `/compact [补充指令]`：请求 user-role 五节结构、摘要卡片可展开、落盘 append-only、压缩后继续对话",
    async () => {
      const { session, fake, sonarHome } = startFixture(
        sequenceScript([
          { answer: "第一答复", inputTokens: 10, outputTokens: 3 },
          { answer: SUMMARY, inputTokens: 40, outputTokens: 10 },
          { answer: "第二答复", inputTokens: 20, outputTokens: 5 },
        ]),
        { contextWindow: 128000 },
      );
      await waitReady(session);
      await submitLine(session, "第一问");
      await session.waitForScreen(screen => screen.includes("第一答复"), STEP_TIMEOUT_MS, "第一回合答复");
      await waitForRequests(fake, 1);
      const beforeFile = sessionFiles(sonarHome)[0]!;
      const beforeRecords = readSessionRecords(beforeFile);

      await submitLine(session, "/compact 只保留要点");
      const compactedScreen = await session.waitForScreen(
        screen =>
          screen.includes("已压缩上下文") && screen.includes("压缩摘要") && screen.includes("补充指令：只保留要点"),
        STEP_TIMEOUT_MS,
        "手动压缩提示 + 摘要卡片",
      );
      expect(compactedScreen).toContain("已压缩上下文");
      expect(compactedScreen).toContain("压缩摘要");
      // 折叠时正文不显示；展开提示可见。
      expect(compactedScreen).not.toContain("验证 TUI 上下文压缩");
      await waitForRequests(fake, 2);

      // 压缩请求：单一 user 消息（无 system / tools），含五节要求与补充指令 + 被压缩对话。
      const summaryBody = fake.requests[1]!;
      expect(summaryBody["tools"]).toBeUndefined();
      expect(messageRoles(summaryBody)).toEqual(["user"]);
      const summaryPrompt = messageContent(summaryBody, 0);
      expect(summaryPrompt).toContain(COMPACTION_INSTRUCTION);
      for (const heading of ["## 目标", "## 进展", "## 决定", "## 下一步", "## 改动文件"]) {
        expect(summaryPrompt).toContain(heading);
      }
      expect(summaryPrompt).toContain("补充要求（来自用户）：只保留要点");
      expect(summaryPrompt).toContain("第一问");
      expect(summaryPrompt).toContain("第一答复");

      // 摘要记录落盘 append-only（旧行不变），kind=compaction + keepFrom + usage。
      const afterRecords = readSessionRecords(sessionFiles(sonarHome)[0]!);
      expect(afterRecords.length).toBe(beforeRecords.length + 1);
      expect(afterRecords.slice(0, beforeRecords.length)).toEqual(beforeRecords);
      const compaction = afterRecords.at(-1)!;
      expect(compaction).toMatchObject({
        role: "injected",
        kind: "compaction",
        label: "压缩摘要",
        content: SUMMARY,
        keepFrom: beforeRecords[0]!.id,
        usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
      });

      // Ctrl+O 展开摘要卡片：五节摘要正文可见；再按一次折叠。
      session.write("\x0f");
      await session.waitForScreen(
        screen => screen.includes("验证 TUI 上下文压缩") && screen.includes("Ctrl+O 折叠"),
        STEP_TIMEOUT_MS,
        "Ctrl+O 展开压缩摘要正文",
      );
      session.write("\x0f");
      await session.waitForScreen(
        screen => screen.includes("压缩摘要") && !screen.includes("验证 TUI 上下文压缩"),
        STEP_TIMEOUT_MS,
        "再次 Ctrl+O 折叠摘要卡片",
      );

      // `/context` 反映已压缩状态 + 摘要节点。
      await submitLine(session, "/context");
      const contextScreen = await session.waitForScreen(
        screen => screen.includes("是否已压缩：是") && screen.includes("当前摘要节点："),
        STEP_TIMEOUT_MS,
        "/context 显示已压缩",
      );
      expect(contextScreen).toContain("模型窗口：128k（128000 token）");

      // 压缩后继续对话：请求上下文 = system + 摘要 + 保留消息 + 新问题。
      await submitLine(session, "第二问");
      await session.waitForScreen(screen => screen.includes("第二答复"), STEP_TIMEOUT_MS, "压缩后第二回合答复");
      await waitForRequests(fake, 3);
      const nextBody = fake.requests[2]!;
      expect(messageRoles(nextBody)).toEqual(["system", "user", "user", "assistant", "user"]);
      expect(messageContent(nextBody, 0)).toBe(readFileSync(join(sonarHome, "SYSTEM.md"), "utf8"));
      expect(messageContent(nextBody, 1)).toBe(SUMMARY);
      expect(messageContent(nextBody, 2)).toBe("第一问");
      expect(messageContent(nextBody, 3)).toBe("第一答复");
      expect(messageContent(nextBody, 4)).toBe("第二问");
      expect(JSON.stringify(nextBody["messages"])).not.toContain(COMPACTION_INSTRUCTION);
      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 2,
  );

  test(
    "④ `/context` 明细（分段/总量/窗口/预留/阈值/是否已压缩）与 `/usage` 累计（真实 usage + 上次估算）",
    async () => {
      const { session, fake, sonarHome } = startFixture(
        sequenceScript([{ answer: "答复", inputTokens: 120, outputTokens: 30 }]),
        { contextWindow: 128000 },
      );
      await waitReady(session);
      await submitLine(session, "问");
      await session.waitForScreen(screen => screen.includes("答复"), STEP_TIMEOUT_MS, "回合答复");
      await waitForRequests(fake, 1);
      const recordsAfterTurn = readSessionRecords(sessionFiles(sonarHome)[0]!);

      await submitLine(session, "/context");
      const contextScreen = await session.waitForScreen(
        screen =>
          screen.includes("上下文状态") &&
          screen.includes("分段估算：") &&
          screen.includes("总量估算：") &&
          screen.includes("是否已压缩：否"),
        STEP_TIMEOUT_MS,
        "/context 明细上屏",
      );
      expect(contextScreen).toContain("当前占用：150 token（来源：真实 usage 回报）");
      expect(contextScreen).toContain("  system：");
      expect(contextScreen).toContain("  injected：");
      expect(contextScreen).toContain("  user：");
      expect(contextScreen).toContain("  assistant：");
      expect(contextScreen).toContain("  tool：");
      expect(contextScreen).toContain("模型窗口：128k（128000 token）");
      expect(contextScreen).toContain("输出预留：4096 token");
      expect(contextScreen).toContain("自动压缩阈值：124k（123904 token）");

      await submitLine(session, "/usage");
      const usageScreen = await session.waitForScreen(
        screen =>
          screen.includes("会话累计用量") &&
          screen.includes("输入：120 token") &&
          screen.includes("输出：30 token") &&
          screen.includes("总计：150 token") &&
          screen.includes("上次估算："),
        STEP_TIMEOUT_MS,
        "/usage 累计用量上屏",
      );
      expect(usageScreen).toContain("真实 usage 回报：1 次模型请求");

      // 命令不发给模型、不落会话。
      await Bun.sleep(150);
      expect(fake.requests).toHaveLength(1);
      expect(readSessionRecords(sessionFiles(sonarHome)[0]!).length).toBe(recordsAfterTurn.length);

      // 带多余参数：中文用法提示，不崩、不请求模型。
      await submitLine(session, "/context 多余");
      await session.waitForScreen(
        screen => screen.includes("用法：/context（查看当前上下文估算明细，不接受参数）。"),
        STEP_TIMEOUT_MS,
        "/context 参数错误中文提示",
      );
      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 2,
  );

  test(
    "⑤ 自动压缩：接近阈值在下一次请求前触发，提示行 + 摘要落盘，压缩后的回答正常上屏",
    async () => {
      const { session, fake, sonarHome } = startFixture(
        sequenceScript([
          { answer: SUMMARY, inputTokens: 50, outputTokens: 10 },
          { answer: "压缩后答复", inputTokens: 20, outputTokens: 5 },
        ]),
        { contextWindow: 4100, projectSystem: "SYS" },
      );
      await waitReady(session);
      await submitLine(session, "你好");
      const screen = await session.waitForScreen(
        s =>
          s.includes("已自动压缩上下文") &&
          s.includes("压缩后答复") &&
          s.includes("压缩摘要"),
        STEP_TIMEOUT_MS,
        "自动压缩提示 + 摘要卡片 + 压缩后回答",
      );
      expect(screen).toContain("已自动压缩上下文");
      await waitForRequests(fake, 2);

      // 请求 0 = 自动压缩摘要请求（唯一 user 消息、无 system/tools，五节 + 原文）。
      const summaryBody = fake.requests[0]!;
      expect(summaryBody["tools"]).toBeUndefined();
      expect(messageRoles(summaryBody)).toEqual(["user"]);
      const summaryPrompt = messageContent(summaryBody, 0);
      expect(summaryPrompt).toContain(COMPACTION_INSTRUCTION);
      for (const heading of ["## 目标", "## 进展", "## 决定", "## 下一步", "## 改动文件"]) {
        expect(summaryPrompt).toContain(heading);
      }
      expect(summaryPrompt).toContain("你好");
      // 请求 1 = 压缩后的正常请求：system 只来自 SYSTEM.md 原文 + 摘要 + 保留的用户消息。
      const normalBody = fake.requests[1]!;
      expect(messageRoles(normalBody)).toEqual(["system", "user", "user"]);
      expect(messageContent(normalBody, 0)).toBe("SYS");
      expect(messageContent(normalBody, 1)).toBe(SUMMARY);
      expect(messageContent(normalBody, 2)).toBe("你好");
      expect(JSON.stringify(normalBody["messages"])).not.toContain(COMPACTION_INSTRUCTION);

      // 会话：user → injected(compaction) → assistant；摘要记录带 keepFrom/usage。
      const records = readSessionRecords(sessionFiles(sonarHome)[0]!);
      expect(records.map((record) => record.role)).toEqual(["user", "injected", "assistant"]);
      expect(records[1]).toMatchObject({
        role: "injected",
        kind: "compaction",
        label: "压缩摘要",
        content: SUMMARY,
        keepFrom: records[0]!.id,
      });

      // 状态行用回答步骤的真实 usage（20 + 5 = 25）显示在 4.1k 窗口上。
      await waitForStatusLine(session, line => line.includes("上下文 25/4.1k (1%)"), "状态行更新为压缩后用量");
      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS,
  );

  test(
    "⑥ 未配置 contextWindow：状态行只显示估算用量（不造假总数/百分比），不启用自动压缩",
    async () => {
      const { session, fake } = startFixture(sequenceScript([{ answer: "答复" }]), {});
      await waitReady(session);
      const statusLine = await waitForStatusLine(
        session,
        line => /上下文 [\d.]+k?（估算）/.test(line),
        "未配置窗口时状态行显示估算用量",
      );
      expect(statusLine).toContain("（估算）");
      expect(statusLine).not.toContain("/128k");
      expect(statusLine).not.toMatch(/\(\d+%\)/);

      await submitLine(session, "问");
      await session.waitForScreen(screen => screen.includes("答复"), STEP_TIMEOUT_MS, "普通回答");
      await waitForRequests(fake, 1);
      const afterStatus = await waitForStatusLine(
        session,
        line => /上下文 [\d.]+k?（估算）/.test(line),
        "未配置窗口时回合后仍是估算（无总数）",
      );
      expect(afterStatus).not.toContain("/128k");
      expect(fake.requests).toHaveLength(1);

      // `/context` 明细同样不造假总数：模型窗口未配置、阈值未启用。
      await submitLine(session, "/context");
      const contextScreen = await session.waitForScreen(
        screen =>
          screen.includes("模型窗口：未配置") &&
          screen.includes("自动压缩阈值：未启用") &&
          screen.includes("是否已压缩：否"),
        STEP_TIMEOUT_MS,
        "未配置窗口时 /context 不显示假窗口/假阈值",
      );
      expect(contextScreen).toContain("输出预留：4096 token");
      expect(contextScreen).not.toContain("模型窗口：128k");
      await Bun.sleep(120);
      expect(fake.requests).toHaveLength(1);
      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS,
  );

  test(
    "⑦ 空会话 `/compact`：中文提示不崩、不请求模型",
    async () => {
      const { session, fake } = startFixture(sequenceScript([]), { contextWindow: 128000 });
      await waitReady(session);
      await submitLine(session, "/compact");
      await session.waitForScreen(
        screen => screen.includes("当前会话还没有可压缩的内容。"),
        STEP_TIMEOUT_MS,
        "空会话压缩中文提示",
      );
      await Bun.sleep(120);
      expect(fake.requests).toHaveLength(0);
      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS,
  );
});
