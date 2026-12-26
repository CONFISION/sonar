// ticket 10 验收：slash 面板（过滤/↑↓/Enter/Tab/Esc/输入保持可见）、24 条命令发现、
// `/model` `/effort` `/tools` `/settings` `/help` `/hotkeys` `/retry` `/quit`
// （真 PTY + 本地假 OpenAI 端点 + @xterm/headless 屏幕断言）。
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, type Dirent } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  PTY_SUPPORTED,
  PtySession,
  chatChunk,
  startFakeOpenAI,
  textChunk,
  toolCallChunk,
  usageChunk,
  type CellColor,
  type FakeFrame,
  type FakeOpenAI,
  type FakeScript,
} from "./tui-pty-harness.ts";

const CLI_ENTRY = resolve(import.meta.dir, "../src/main.ts");
const STARTUP_TIMEOUT_MS = 12_000;
const STEP_TIMEOUT_MS = 8_000;

/** titanium selectedBg（深蓝 `#003046`）与 thinkingMedium（`#9ca3b0`）在 xterm cell 里的 truecolor 表示。 */
const SELECTED_BG: CellColor = { kind: "rgb", value: 0x003046, hex: "#003046" };
const THINKING_MEDIUM: CellColor = { kind: "rgb", value: 0x9ca3b0, hex: "#9ca3b0" };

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

interface Fixture {
  readonly session: PtySession;
  readonly fake: FakeOpenAI;
  readonly home: string;
  readonly sonarHome: string;
}

function startFixture(script: FakeScript, options: { readonly cols?: number; readonly rows?: number } = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), "sonar-t10-pty-"));
  roots.push(root);
  const home = join(root, "home");
  const sonarHome = join(root, "sonar-home");
  mkdirSync(home, { recursive: true });
  mkdirSync(sonarHome, { recursive: true });
  const fake = startFakeOpenAI(script);
  servers.push(fake);
  writeFileSync(
    join(sonarHome, "config.json"),
    JSON.stringify(
      {
        model: "local-chat",
        providers: {
          local: { protocol: "openai", baseUrl: fake.baseUrl, apiKeyEnv: "SONAR_TEST_KEY" },
          alt: { protocol: "openai", baseUrl: fake.baseUrl, apiKeyEnv: "SONAR_TEST_KEY" },
          nocred: { protocol: "openai", baseUrl: fake.baseUrl, apiKeyEnv: "SONAR_MISSING_KEY" },
        },
        models: {
          "local-chat": { provider: "local", contextWindow: 128000 },
          "alt-chat": { provider: "alt", contextWindow: 64000 },
          "nocred-chat": { provider: "nocred", contextWindow: 32000 },
        },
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
  readonly delayMs?: number;
}

function sequenceScript(steps: readonly ScriptStep[]): FakeScript {
  let index = 0;
  return () => {
    const step = steps[index] ?? { answer: "答复" };
    index += 1;
    const frames: FakeFrame[] = [];
    if (step.delayMs !== undefined) frames.push({ delay: step.delayMs });
    frames.push({ data: textChunk(step.answer) }, { data: chatChunk({}, "stop") });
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

/** 等待某行（选中行）出现 selectedBg 背景（xterm cell 颜色断言）。 */
async function waitForSelectedRow(
  session: PtySession,
  predicate: (line: string) => boolean,
  description: string,
): Promise<number> {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await session.flush();
    const lines = session.screenLines();
    const row = lines.findIndex(predicate);
    if (row >= 0 && session.countBackground(row, SELECTED_BG) > 0) return row;
    await Bun.sleep(40);
  }
  throw new Error(`等待选中行超时：${description}\n${session.screenText()}`);
}

function rowOfLine(lines: readonly string[], predicate: (line: string) => boolean): number {
  return lines.findIndex(predicate);
}

async function waitForScreenWith(
  session: PtySession,
  predicate: (screen: string, lines: readonly string[]) => boolean,
  description: string,
): Promise<string> {
  return session.waitForScreen(predicate, STEP_TIMEOUT_MS, description);
}

interface SessionRecord {
  readonly id: string;
  readonly parentId: string | null;
  readonly role: string;
  readonly content: string;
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

function readRecords(file: string): SessionRecord[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as SessionRecord);
}

async function waitForRecords(
  sonarHome: string,
  predicate: (records: readonly SessionRecord[]) => boolean,
  description: string,
): Promise<SessionRecord[]> {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  let current: SessionRecord[] = [];
  while (Date.now() < deadline) {
    const files = sessionFiles(sonarHome);
    current = files.length > 0 ? readRecords(files[0]!) : [];
    if (predicate(current)) return current;
    await Bun.sleep(40);
  }
  throw new Error(`等待会话记录超时：${description}\n${JSON.stringify(current)}`);
}

function messageContents(body: Record<string, unknown>): string[] {
  const messages = body["messages"];
  if (!Array.isArray(messages)) return [];
  return messages.map((message) => String((message as Record<string, unknown>)["content"] ?? ""));
}

async function waitForStatusLine(session: PtySession, predicate: (line: string) => boolean, description: string) {
  return session.waitForLine(line => line.includes("◈ 声呐") && predicate(line), STEP_TIMEOUT_MS, description);
}

describe.skipIf(!PTY_SUPPORTED)("ticket 10：slash 面板与命令（真 PTY）", () => {
  test(
    "① `/` 打开面板：过滤、↑↓ 选择与滚动、Esc 关闭、Tab 补全、Enter 执行；输入框与文字始终可见",
    async () => {
      const { session } = startFixture(sequenceScript([]));
      await waitReady(session);
      const beforeLines = session.screenLines();
      const composerInputRow = rowOfLine(beforeLines, (line) => line.includes("❯") && line.includes("输入消息"));
      const composerBottomRow = rowOfLine(beforeLines, (line) => line.includes("╰") && line.includes("╯"));
      const statusRow = rowOfLine(beforeLines, (line) => line.includes("◈ 声呐") && line.includes("local-chat"));
      expect(composerInputRow).toBeGreaterThan(0);

      // 输入 `/`：浮层打开（全部 24 条第一条 help + desc），输入框仍显示 `❯ /`，固定区域行号不变。
      session.write("/");
      await waitForScreenWith(
        session,
        (screen) => screen.includes("❯ /") && screen.includes("↑↓ 选择 · Enter 执行 · Tab 补全 · Esc 关闭") && screen.includes("查看所有可用命令与说明"),
        "输入 / 打开 slash 面板",
      );
      // 面板行样式：❯ + icon + label + desc；选中行有 selectedBg。
      const helpRow = await waitForSelectedRow(session, (line) => line.includes("help") && line.includes("查看所有可用命令与说明"), "默认选中 help");
      await session.flush();
      const openedLines = session.screenLines();
      expect(rowOfLine(openedLines, (line) => line.includes("❯ /"))).toBe(composerInputRow);
      expect(rowOfLine(openedLines, (line) => line.includes("╰") && line.includes("╯"))).toBe(composerBottomRow);
      expect(rowOfLine(openedLines, (line) => line.includes("◈ 声呐") && line.includes("local-chat"))).toBe(statusRow);
      expect(openedLines[helpRow]?.trimStart().startsWith("❯")).toBe(true);
      expect(openedLines.some((line) => line.includes("1/24"))).toBe(true);

      // ↓ 选择下一条（hotkeys）：selectedBg 挪到 hotkeys 行，help 行不再有选中底色。
      session.write("\x1b[B");
      const hotkeysRow = await waitForSelectedRow(session, (line) => line.includes("hotkeys") && line.includes("查看键盘快捷键"), "↓ 选中 hotkeys");
      await session.flush();
      const afterDown = session.screenLines();
      expect(session.countBackground(hotkeysRow, SELECTED_BG)).toBeGreaterThan(0);
      expect(session.countBackground(rowOfLine(afterDown, (line) => line.includes("查看所有可用命令与说明")), SELECTED_BG)).toBe(0);
      expect(afterDown.join("\n")).toContain("2/24");

      // 打字实时过滤：`/mod` → 只剩 model + 描述；输入文字 /mod 可见，旧行消失。
      session.write("mod");
      const filtered = await waitForScreenWith(
        session,
        (screen) =>
          screen.includes("❯ /mod") &&
          screen.includes("查看或切换当前模型") &&
          !screen.includes("查看所有可用命令与说明"),
        "输入 /mod 实时过滤",
      );
      expect(filtered).toContain("1/1");

      // Esc 关闭面板：输入文字 /mod 原样保留、面板消失。
      session.write("\x1b");
      await waitForScreenWith(
        session,
        (screen) => screen.includes("❯ /mod") && !screen.includes("↑↓ 选择 · Enter 执行"),
        "Esc 关闭面板且输入保持",
      );

      // 继续改字 → 面板重新打开；Enter 执行选中命令（/model 列表）。
      session.write("el");
      await waitForScreenWith(
        session,
        (screen) => screen.includes("❯ /model") && screen.includes("查看或切换当前模型") && screen.includes("↑↓ 选择"),
        "Esc 后继续打字重新打开面板",
      );
      session.write("\r");
      const modelList = await waitForScreenWith(
        session,
        (screen) => screen.includes("可用模型（共 3 个；当前：local-chat）") && screen.includes("▶ local-chat"),
        "Enter 执行选中命令 /model",
      );
      expect(modelList).toContain("alt-chat");
      expect(modelList).toContain("nocred-chat");
      expect(modelList).not.toContain("↑↓ 选择 · Enter 执行");
      expect(modelList).not.toContain("❯ /model");

      // Tab 补全：`/hot` → Tab → 输入框补成 `/hotkeys ` 且面板关闭。
      session.write("/hot");
      await waitForScreenWith(session, (screen) => screen.includes("❯ /hot") && screen.includes("查看键盘快捷键"), "输入 /hot 过滤");
      session.write("\t");
      await waitForScreenWith(
        session,
        (screen) => screen.includes("❯ /hotkeys ") && !screen.includes("↑↓ 选择 · Enter 执行"),
        "Tab 补全选中命令",
      );
      session.write("\r");
      await waitForScreenWith(session, (screen) => screen.includes("键盘快捷键：") && screen.includes("Ctrl+Q"), "补全后的 /hotkeys 可执行");

      // 滚动：输入 `/` 全列表，↑ 从第一条回绕到最后一条 quit；窗口滚到末尾（24/24）。
      session.write("/");
      await waitForScreenWith(session, (screen) => screen.includes("❯ /") && screen.includes("1/24"), "再次打开全列表");
      session.write("\x1b[A");
      const scrolled = await waitForScreenWith(session, (screen) => screen.includes("24/24") && screen.includes("quit"), "↑ 回绕选中最后一条并滚动");
      const quitRow = await waitForSelectedRow(session, (line) => line.includes("quit") && line.includes("退出声呐"), "quit 行选中");
      expect(scrolled.split("\n")[quitRow]?.trimStart().startsWith("❯")).toBe(true);
      session.write("\x1b");
      await waitForScreenWith(session, (screen) => screen.includes("❯ /") && !screen.includes("↑↓ 选择 · Enter 执行"), "关闭列表面板");
      // 清空输入（Ctrl+U）回到占位文案。
      session.write("\x15");
      await waitForScreenWith(session, (screen) => screen.includes("输入消息，回车发送…"), "清空输入框");

      // ticket 12 起 /mcp 已实现：面板行不再标「后续版本」，Enter 执行给无配置中文提示（不崩）。
      session.write("/mcp");
      const mcpPanel = await waitForScreenWith(
        session,
        (screen) => screen.includes("❯ /mcp") && screen.includes("查看与管理 MCP 服务器"),
        "面板中 /mcp 为已实现命令",
      );
      expect(mcpPanel).not.toContain("后续版本");
      session.write("\r");
      await waitForScreenWith(
        session,
        (screen) => screen.includes("尚未配置 MCP 服务器"),
        "执行 /mcp 给无配置中文提示",
      );
      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 2,
  );

  test(
    "② `/help` 列出全部 24 条；`/hotkeys` `/tools` `/settings` 与非法参数中文提示",
    async () => {
      const { session, fake, sonarHome } = startFixture(sequenceScript([]));
      await waitReady(session);

      // 选中项真的影响 Enter：`/` → ↓（hotkeys）→ Enter 执行 /hotkeys，而不是总取第 0 项 help。
      session.write("/");
      await waitForScreenWith(session, (screen) => screen.includes("❯ /") && screen.includes("1/24"), "打开全列表");
      session.write("\x1b[B");
      await waitForSelectedRow(session, (line) => line.includes("hotkeys") && line.includes("查看键盘快捷键"), "↓ 选中 hotkeys");
      session.write("\r");
      await waitForScreenWith(
        session,
        (screen) => screen.includes("键盘快捷键：") && screen.includes("Ctrl+Q"),
        "↓ 之后 Enter 执行选中的 /hotkeys（不是第 0 项 help）",
      );

      await submitLine(session, "/help");
      const helpScreen = await waitForScreenWith(
        session,
        (screen) => screen.includes("斜杠命令（共 24 条") && screen.includes("/help"),
        "/help 命令列表",
      );
      const names = [
        "help", "hotkeys", "model", "effort", "tools", "context", "usage", "compact",
        "new", "resume", "session", "fork", "tree", "rename", "export", "copy",
        "skills", "mcp", "settings", "system", "persona", "permissions", "retry", "quit",
      ];
      for (const name of names) expect(helpScreen).toContain(`/${name}`);
      expect(helpScreen).toContain("/skills");
      // ticket 12 起 24 条命令全部已实现，/help 不再出现「后续版本」标记。
      expect(helpScreen).not.toContain("（后续版本）");
      const helpLines = helpScreen.split("\n");
      expect(helpLines.find((line) => line.includes("/mcp"))).toContain("查看与管理 MCP 服务器");
      expect(helpLines.find((line) => line.includes("/mcp"))).not.toContain("（后续版本）");
      expect(helpLines.find((line) => line.includes("/skills"))).not.toContain("（后续版本）");

      await submitLine(session, "/hotkeys");
      const hotkeysScreen = await waitForScreenWith(
        session,
        (screen) => screen.includes("键盘快捷键：") && screen.includes("Ctrl+O") && screen.includes("Ctrl+Q"),
        "/hotkeys 快捷键",
      );
      expect(hotkeysScreen).toContain("Tab");
      expect(hotkeysScreen).toContain("↑ / ↓");

      await submitLine(session, "/tools");
      const toolsScreen = await waitForScreenWith(
        session,
        (screen) => screen.includes("可用工具（共 6 个）") && screen.includes("read（内置）"),
        "/tools 工具列表",
      );
      for (const tool of ["read", "write", "edit", "bash", "glob", "grep"]) {
        expect(toolsScreen).toContain(`${tool}（内置）`);
      }
      expect(toolsScreen).toContain("读取本地文本文件");

      await submitLine(session, "/settings");
      const settingsScreen = await waitForScreenWith(
        session,
        (screen) =>
          screen.includes("当前设置：") &&
          screen.includes("模型：local-chat") &&
          screen.includes("思考强度：off") &&
          screen.includes("权限模式：full-access") &&
          screen.includes("上下文窗口：128k（128000 token）"),
        "/settings 可见设置",
      );
      expect(settingsScreen).toContain(sonarHome);
      expect(settingsScreen).toContain(join(sonarHome, "config.json"));
      expect(settingsScreen).toContain("工作目录：");

      // 非法参数：中文用法提示，不崩、不请求模型。
      await submitLine(session, "/help 多余");
      await waitForScreenWith(session, (screen) => screen.includes("/help 不接受这些参数。"), "/help 非法参数提示");
      await submitLine(session, "/hotkeys 多余");
      await waitForScreenWith(session, (screen) => screen.includes("/hotkeys 不接受这些参数。"), "/hotkeys 非法参数提示");
      await submitLine(session, "/tools 多余");
      await waitForScreenWith(session, (screen) => screen.includes("/tools 不接受这些参数。"), "/tools 非法参数提示");
      await submitLine(session, "/settings 多余");
      await waitForScreenWith(session, (screen) => screen.includes("/settings 不接受这些参数。"), "/settings 非法参数提示");
      await submitLine(session, "/effort");
      await waitForScreenWith(session, (screen) => screen.includes("当前思考强度：off（可用档位：off / low / medium / high）"), "/effort 无参显示当前");
      await submitLine(session, "/effort turbo");
      await waitForScreenWith(session, (screen) => screen.includes("未知的思考强度：turbo。可用档位：off / low / medium / high。"), "/effort 非法档位中文提示");
      // 非法参数后仍是 off。
      await waitForStatusLine(session, (line) => line.includes("思考 off"), "非法 /effort 不改变当前档位");

      // 未知命令：中文提示，不发给模型（不静默吞掉）。
      await submitLine(session, "/nope");
      await waitForScreenWith(
        session,
        (screen) => screen.includes("未知命令：/nope。输入 /help 查看可用命令。"),
        "未知命令中文提示",
      );

      await Bun.sleep(120);
      expect(fake.requests).toHaveLength(0);
      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 2,
  );

  test(
    "③ `/model` 真切换模型（状态行 + 下一请求 model）；凭据/未知模型错误中文不崩；`/effort` 透传请求体",
    async () => {
      const { session, fake } = startFixture(
        sequenceScript([
          { answer: "一答", inputTokens: 120, outputTokens: 30 },
          { answer: "二答" },
          { answer: "三答" },
        ]),
      );
      await waitReady(session);
      await waitForStatusLine(session, (line) => line.includes("模型 local-chat") && line.includes("思考 off"), "初始状态行");

      // 默认档（off）：请求体不带 reasoning_effort。
      // 先设置 medium，状态行显示 + composer 边框切到 thinkingMedium 色。
      await submitLine(session, "/effort medium");
      await waitForScreenWith(session, (screen) => screen.includes("思考强度已设为：medium。"), "/effort medium 提示");
      const statusMedium = await waitForStatusLine(session, (line) => line.includes("思考 medium"), "状态行显示 effort");
      expect(statusMedium).toContain("local-chat");
      const borderRow = await session.waitForLine((line) => line.includes("╭") && line.includes("╮"), STEP_TIMEOUT_MS, "composer 上边框");
      const borderIndex = session.screenLines().findIndex((line) => line === borderRow);
      expect(session.foregroundAt(borderIndex, 0)).toEqual(THINKING_MEDIUM);

      await submitLine(session, "问一");
      await waitForScreenWith(session, (screen) => screen.includes("一答"), "第一回合答复");
      await waitForRequests(fake, 1);
      expect(fake.requests[0]?.["model"]).toBe("local-chat");
      expect(fake.requests[0]?.["reasoning_effort"]).toBe("medium");
      // usage 进状态行 cost 段。
      await waitForStatusLine(session, (line) => line.includes("用量 150"), "状态行累计用量（usage 事件接入）");

      // 回到 off：下一请求不再带 reasoning_effort。
      await submitLine(session, "/effort off");
      await waitForStatusLine(session, (line) => line.includes("思考 off"), "回到 off 状态行");
      await submitLine(session, "问二");
      await waitForScreenWith(session, (screen) => screen.includes("二答"), "第二回合答复");
      await waitForRequests(fake, 2);
      expect(fake.requests[1]?.["model"]).toBe("local-chat");
      expect("reasoning_effort" in (fake.requests[1] ?? {})).toBe(false);

      // `/model` 无参列出可用模型与当前。
      await submitLine(session, "/model");
      await waitForScreenWith(
        session,
        (screen) => screen.includes("可用模型（共 3 个；当前：local-chat）") && screen.includes("▶ local-chat"),
        "/model 列表与当前标记",
      );

      // 切换模型：状态行 + 下一请求 model 真变（alt-chat）。
      await submitLine(session, "/model alt-chat");
      await waitForScreenWith(session, (screen) => screen.includes("已切换模型：alt-chat。"), "/model 切换提示");
      await waitForStatusLine(session, (line) => line.includes("alt-chat") && !line.includes("local-chat"), "状态行切换为 alt-chat");
      await submitLine(session, "问三");
      await waitForScreenWith(session, (screen) => screen.includes("三答"), "第三回合答复");
      await waitForRequests(fake, 3);
      expect(fake.requests[2]?.["model"]).toBe("alt-chat");
      expect("reasoning_effort" in (fake.requests[2] ?? {})).toBe(false);

      // 未知模型：中文错误、当前模型保持 alt-chat。
      await submitLine(session, "/model no-such-model");
      await waitForScreenWith(
        session,
        (screen) => screen.includes("未知的模型：no-such-model。") && screen.includes("可用模型：local-chat、alt-chat、nocred-chat"),
        "/model 未知模型提示",
      );
      await waitForStatusLine(session, (line) => line.includes("alt-chat") && !line.includes("local-chat"), "未知模型后状态行不变");

      // 凭据错误（provider 方向 apiKeyEnv 未设置）：中文提示、不崩、不改当前模型。
      await submitLine(session, "/model nocred-chat");
      await waitForScreenWith(
        session,
        (screen) => screen.includes("切换模型失败：缺少凭据：") && screen.includes("SONAR_MISSING_KEY"),
        "/model 凭据错误中文提示",
      );
      await waitForStatusLine(session, (line) => line.includes("alt-chat") && !line.includes("nocred-chat"), "凭据错误后状态行不变");
      expect(fake.requests).toHaveLength(3);

      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 3,
  );

  test(
    "④ `/retry` 重试上一条用户请求：空会话提示、会话链合法、请求内容一致、可取消",
    async () => {
      const { session, fake, sonarHome } = startFixture(
        sequenceScript([
          { answer: "第一答复" },
          { answer: "重试答复" },
          { answer: "不会被看到的慢答复", delayMs: 1500 },
        ]),
      );
      await waitReady(session);

      await submitLine(session, "/retry");
      await waitForScreenWith(session, (screen) => screen.includes("当前会话还没有可重试的用户请求。"), "空会话 /retry 中文提示");
      expect(fake.requests).toHaveLength(0);

      await submitLine(session, "第一问");
      await waitForScreenWith(session, (screen) => screen.includes("第一答复"), "第一回合");
      await waitForRequests(fake, 1);

      await submitLine(session, "/retry");
      await waitForScreenWith(session, (screen) => screen.includes("重试答复"), "重试回合答复");
      await waitForRequests(fake, 2);
      const recordsAfterRetry = await waitForRecords(
        sonarHome,
        (records) => records.length === 4 && records.at(-1)?.content === "重试答复",
        "重试后 4 条会话记录",
      );
      expect(recordsAfterRetry.map((record) => record.role)).toEqual(["user", "assistant", "user", "assistant"]);
      expect(recordsAfterRetry.map((record) => record.content)).toEqual(["第一问", "第一答复", "第一问", "重试答复"]);
      // 会话链合法：每条 parentId 指向上一条。
      for (let index = 1; index < recordsAfterRetry.length; index += 1) {
        expect(recordsAfterRetry[index]!.parentId).toBe(recordsAfterRetry[index - 1]!.id);
      }
      // 重试请求与上条用户请求一致（最后一条 user 消息仍是「第一问」）。
      const retryContents = messageContents(fake.requests[1]!);
      expect(retryContents.at(-1)).toBe("第一问");
      expect(retryContents.filter((content) => content === "第一问")).toHaveLength(2);

      // 再次重试并取消：Esc 中断，不写半截 assistant，不崩，能继续退出。
      await submitLine(session, "/retry");
      await waitForRequests(fake, 3);
      session.write("\x1b");
      await waitForScreenWith(session, (screen) => screen.includes("已中断当前回合。"), "重试回合可被 Esc 取消");
      const recordsAfterAbort = await waitForRecords(
        sonarHome,
        (records) => records.map((record) => record.role).join(",") === "user,assistant,user,assistant,user",
        "取消后追加 user 记录、不写半截 assistant",
      );
      for (let index = 1; index < recordsAfterAbort.length; index += 1) {
        expect(recordsAfterAbort[index]!.parentId).toBe(recordsAfterAbort[index - 1]!.id);
      }
      const abortDeadline = Date.now() + STEP_TIMEOUT_MS;
      while (fake.abortedCount() === 0 && Date.now() < abortDeadline) await Bun.sleep(40);
      expect(fake.abortedCount()).toBeGreaterThanOrEqual(1);

      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 3,
  );

  test(
    "⑤ `/quit` 优雅退出（等同 Ctrl+Q）；带参数只提示不退出",
    async () => {
      const { session, fake } = startFixture(sequenceScript([]));
      await waitReady(session);

      await submitLine(session, "/quit 多余");
      await waitForScreenWith(session, (screen) => screen.includes("/quit 不接受这些参数。"), "/quit 非法参数提示不退出");
      await Bun.sleep(150);
      expect(session.proc.exitCode).toBeNull();

      await submitLine(session, "/quit");
      expect(await session.waitForExit(STEP_TIMEOUT_MS)).toBe(0);
      expect(fake.requests).toHaveLength(0);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS,
  );

  test(
    "⑥ 窄终端（40 列）面板仍可用：desc 不画、label/输入不丢字、Enter 仍执行",
    async () => {
      const { session } = startFixture(sequenceScript([]), { cols: 40, rows: 30 });
      await waitReady(session);
      session.write("/set");
      const narrowScreen = await waitForScreenWith(
        session,
        (screen) => screen.includes("❯ /set") && screen.includes("settings") && screen.includes("↑↓ 选择"),
        "窄屏 slash 面板打开/过滤",
      );
      // 宽 <= 40 不画 desc（SPEC §0-9）；行宽不超过 40 列、label 与输入文字可见。
      expect(narrowScreen).not.toContain("查看当前可见设置");
      for (const line of session.screenLines()) {
        expect([...line].length).toBeLessThanOrEqual(40);
      }
      session.write("\r");
      await waitForScreenWith(session, (screen) => screen.includes("当前设置：") && screen.includes("模型：local-chat"), "窄屏 Enter 执行 /settings");
      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS,
  );

  test(
    "⑦ composer 边框色（$ / ? 输入模式）与 ↑↓ 输入历史（普通消息往返）",
    async () => {
      const { session, fake } = startFixture(sequenceScript([{ answer: "历史答复" }]));
      await waitReady(session);
      const topBorder = async (): Promise<{ row: number; color: CellColor | undefined }> => {
        const line = await session.waitForLine((l) => l.includes("╭") && l.includes("╮"), STEP_TIMEOUT_MS, "composer 上边框");
        const row = session.screenLines().findIndex((l) => l === line);
        return { row, color: session.foregroundAt(row, 0) };
      };
      // 默认 borderAccent（#00b4ff）。
      expect((await topBorder()).color).toEqual({ kind: "rgb", value: 0x00b4ff, hex: "#00b4ff" });
      // `$` python 模式 → pythonMode（#f0c040）。
      session.write("$");
      await session.waitForLine((line) => line.includes("❯ $"), STEP_TIMEOUT_MS, "输入 $");
      const dollar = await topBorder();
      expect(dollar.color).toEqual({ kind: "rgb", value: 0xf0c040, hex: "#f0c040" });
      session.write("\x15");
      await session.waitForScreen((screen) => screen.includes("输入消息，回车发送…"), STEP_TIMEOUT_MS, "清空 $");
      // `?` / `/btw` btw 模式优先于 thinking 边框色：先设 medium（thinkingMedium #9ca3b0）再输入 `?` / `/btw`。
      await submitLine(session, "/effort medium");
      await waitForScreenWith(session, (screen) => screen.includes("思考强度已设为：medium。"), "设置 effort medium");
      expect((await topBorder()).color).toEqual({ kind: "rgb", value: 0x9ca3b0, hex: "#9ca3b0" });
      session.write("?");
      await session.waitForLine((line) => line.includes("❯ ?"), STEP_TIMEOUT_MS, "输入 ?");
      expect((await topBorder()).color).toEqual({ kind: "rgb", value: 0x00b4ff, hex: "#00b4ff" });
      session.write("\x15");
      await session.waitForScreen((screen) => screen.includes("输入消息，回车发送…"), STEP_TIMEOUT_MS, "清空 ?");
      session.write("/btw 说明");
      await session.waitForLine((line) => line.includes("❯ /btw 说明"), STEP_TIMEOUT_MS, "输入 /btw");
      expect((await topBorder()).color).toEqual({ kind: "rgb", value: 0x00b4ff, hex: "#00b4ff" });
      session.write("\x15");
      await session.waitForScreen((screen) => screen.includes("输入消息，回车发送…"), STEP_TIMEOUT_MS, "清空 /btw");

      // 普通消息提交后，↑ 召回、↓ 回到空草稿；历史召回不自动弹 slash 面板。
      await submitLine(session, "历史一");
      await waitForScreenWith(session, (screen) => screen.includes("历史答复"), "普通回合答复");
      await waitForRequests(fake, 1);
      session.write("\x1b[A");
      await waitForScreenWith(
        session,
        (screen) => screen.includes("❯ 历史一") && !screen.includes("↑↓ 选择 · Enter 执行"),
        "↑ 召回上一条输入",
      );
      session.write("\x1b[B");
      await waitForScreenWith(
        session,
        (screen) => screen.includes("❯ ▏") && screen.includes("输入消息，回车发送…") && !screen.includes("❯ 历史一"),
        "↓ 回到空草稿",
      );
      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS,
  );

  test(
    "⑧ 卡片 chrome：工具卡底色/Output 小标、Write/Edit 行号+diff 着色、折叠预览 6 行",
    async () => {
      const rootLines = ["第一行", "第二行", "第三行", "第四行", "第五行", "第六行", "第七行", "第八行"];
      const { session, home, fake } = startFixture(({ index }) => {
        if (index === 0) {
          return [
            { data: textChunk("先写文件。") },
            {
              data: toolCallChunk(0, {
                id: "call_write",
                name: "write",
                arguments: JSON.stringify({ path: "out.txt", content: rootLines.join("\n") }),
              }),
            },
            { data: chatChunk({}, "tool_calls") },
            { text: "[DONE]" },
          ];
        }
        if (index === 1) {
          return [
            { data: textChunk("再编辑。") },
            {
              data: toolCallChunk(0, {
                id: "call_edit",
                name: "edit",
                arguments: JSON.stringify({ path: "keep.txt", old_string: "第二行", new_string: "改后的行" }),
              }),
            },
            { data: chatChunk({}, "tool_calls") },
            { text: "[DONE]" },
          ];
        }
        return [
          { data: textChunk("写改完成。") },
          { data: chatChunk({}, "stop") },
          { text: "[DONE]" },
        ];
      });
      writeFileSync(join(home, "keep.txt"), "第一行\n第二行\n第三行\n", "utf8");
      await waitReady(session);
      await submitLine(session, "写并改");
      const screen = await waitForScreenWith(
        session,
        (text) => text.includes("写改完成。") && text.includes("写入 out.txt") && text.includes("编辑 keep.txt"),
        "write/edit 工具卡 + 最终回复",
      );
      const lines = screen.split("\n");
      // Write 折叠预览 6 行（带行号 + diff 加号）：1..6 可见，7/8 折叠并提示剩余 2 行。
      expect(screen).toContain("1 + 第一行");
      expect(screen).toContain("6 + 第六行");
      expect(screen).not.toContain("7 + 第七行");
      expect(screen).toContain("… 剩余 2 行（Ctrl+O 展开）");
      // Write 头显示成功 + 行数（按 diff 行数），并有 toolSuccessBg（#0f1216）卡片底色。
      const writeHeadRow = lines.findIndex((line) => line.includes("写入 out.txt"));
      expect(lines[writeHeadRow]).toContain("成功");
      expect(lines[writeHeadRow]).toContain("8 行");
      expect(session.countBackground(writeHeadRow, { kind: "rgb", value: 0x0f1216 })).toBeGreaterThan(40);
      // Edit 卡：删除行红色（toolDiffRemoved #ff5963）、新增行绿色（toolDiffAdded #00ff88）。
      const removedRow = lines.findIndex((line) => line.includes("1 - 第二行"));
      const addedRow = lines.findIndex((line) => line.includes("2 + 改后的行"));
      expect(removedRow).toBeGreaterThanOrEqual(0);
      expect(addedRow).toBeGreaterThanOrEqual(0);
      const removedMarkerCol = lines[removedRow]!.indexOf("- 第二行");
      const addedMarkerCol = lines[addedRow]!.indexOf("+ 改后的行");
      expect(session.foregroundAt(removedRow, removedMarkerCol)).toEqual({ kind: "rgb", value: 0xff5963, hex: "#ff5963" });
      expect(session.foregroundAt(addedRow, addedMarkerCol)).toEqual({ kind: "rgb", value: 0x00ff88, hex: "#00ff88" });

      // Ctrl+O 展开：Output 小标出现、全部 diff 行（含 7/8）可见、折叠提示消失。
      session.write("\x0f");
      const expanded = await waitForScreenWith(
        session,
        (text) => text.includes("Output") && text.includes("7 + 第七行") && text.includes("8 + 第八行") && !text.includes("… 剩余 2 行（Ctrl+O 展开）"),
        "Ctrl+O 展开 write 卡 diff + Output 小标",
      );
      expect(expanded).toContain("写改完成。");
      expect(fake.requests).toHaveLength(3);
      expect(readFileSync(join(home, "out.txt"), "utf8")).toBe(rootLines.join("\n"));
      expect(readFileSync(join(home, "keep.txt"), "utf8")).toBe("第一行\n改后的行\n第三行\n");
      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 2,
  );
});
