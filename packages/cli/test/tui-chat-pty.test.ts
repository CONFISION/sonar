// ticket 04 验收：TUI 聊天接线（真 PTY 里 spawn `sonar` + 本地假 OpenAI 兼容 SSE 端点 +
// `@xterm/headless` 解析屏幕）。需 POSIX 且 PATH 有 python3，否则整组跳过。
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, type Dirent } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  PTY_SUPPORTED,
  PtySession,
  chatChunk,
  reasoningChunk,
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
const STEP_TIMEOUT_MS = 6_000;

/** 临时工作目录里的样例文件：5 行，用来验证 read 卡的行数/折叠/展开。 */
const SAMPLE_LINES = ["第一行 A", "第二行 B", "第三行 C", "第四行 D", "第五行 E"];
/** titanium 主题的 userMessageBg（`#0f1216`）在 xterm cell 里的 truecolor 表示。 */
const USER_MESSAGE_BG: CellColor = { kind: "rgb", value: 0x0f1216, hex: "#0f1216" };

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

interface ChatFixture {
  readonly session: PtySession;
  readonly fake: FakeOpenAI;
  readonly home: string;
  readonly sonarHome: string;
}

/** 起一套隔离的 sonar 运行环境：临时 HOME/SONAR_HOME + 假 SSE 端点 + 真 PTY 子进程。 */
function startChat(script: FakeScript): ChatFixture {
  const root = mkdtempSync(join(tmpdir(), "sonar-tui-chat-"));
  roots.push(root);
  const home = join(root, "home");
  const sonarHome = join(home, ".sonar");
  mkdirSync(sonarHome, { recursive: true });
  writeFileSync(join(home, "sample.txt"), `${SAMPLE_LINES.join("\n")}\n`, "utf8");

  const fake = startFakeOpenAI(script);
  servers.push(fake);
  writeFileSync(
    join(sonarHome, "config.json"),
    JSON.stringify(
      {
        model: "local-chat",
        providers: { local: { protocol: "openai", baseUrl: fake.baseUrl, apiKeyEnv: "SONAR_TEST_KEY" } },
        models: { "local-chat": { provider: "local", contextWindow: 128000 } },
      },
      null,
      2,
    ),
    "utf8",
  );

  const session = new PtySession(home, sonarHome, {}, [process.execPath, CLI_ENTRY]);
  sessions.push(session);
  return { session, fake, home, sonarHome };
}

async function waitReady(session: PtySession): Promise<string> {
  return session.waitForScreen(
    screen => screen.includes("◈ 声呐") && screen.includes("输入消息，回车发送…") && screen.includes("╭"),
    STARTUP_TIMEOUT_MS,
    "全屏中文界面就绪（品牌 + 输入框占位 + 边框）",
  );
}

/** 在输入框里打字（先等回显），再按回车提交。 */
async function submitPrompt(session: PtySession, text: string): Promise<void> {
  session.write(text);
  await session.waitForLine(line => line.includes(`❯ ${text}`), STEP_TIMEOUT_MS, `输入框回显「${text}」`);
  session.write("\r");
}

async function exitCleanly(session: PtySession): Promise<void> {
  // ticket 05 Ctrl+C 语义：非运行态需双击（首次只提示不退出）。
  session.write("\x03");
  await session.waitForScreen(
    screen => screen.includes("再按一次 Ctrl+C 退出"),
    STEP_TIMEOUT_MS,
    "首次 Ctrl+C 只提示（不退出）",
  );
  session.write("\x03");
  expect(await session.waitForExit(STEP_TIMEOUT_MS)).toBe(0);
}

// --- 会话文件（证明回合真的走完了引擎/会话存储，而不只是画了界面） ------------------

interface SessionRecord {
  readonly id: string;
  readonly parentId: string | null;
  readonly role: string;
  readonly content: string;
  readonly name?: string;
  readonly toolCallId?: string;
  readonly toolCalls?: readonly { readonly id: string; readonly name: string; readonly arguments: string }[];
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
  return found;
}

function readRecords(file: string): SessionRecord[] {
  const records: SessionRecord[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim().length === 0) continue;
    try {
      records.push(JSON.parse(line) as SessionRecord);
    } catch {
      // 尾部可能正在写入：忽略不完整行。
    }
  }
  return records;
}

async function waitForSessionRecords(
  sonarHome: string,
  predicate: (records: readonly SessionRecord[]) => boolean,
  description: string,
): Promise<SessionRecord[]> {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  let current: SessionRecord[] = [];
  while (Date.now() < deadline) {
    const files = sessionFiles(sonarHome);
    current = files.length === 0 ? [] : readRecords(files[0]!);
    if (predicate(current)) return current;
    await Bun.sleep(40);
  }
  throw new Error(
    `等待会话记录超时：${description}（当前 ${current.length} 条：${JSON.stringify(current.map(r => r.role))}）`,
  );
}

describe.skipIf(!PTY_SUPPORTED)("sonar TUI 聊天接线（真 PTY + 假 OpenAI 端点）", () => {
  test(
    "① 输入消息 → 流式显示模型回复（增量到达，不是一次性）",
    async () => {
      const script: FakeScript = () => [
        { data: textChunk("第一段。") },
        { delay: 400 },
        { data: textChunk("第二段。") },
        { delay: 400 },
        { data: textChunk("第三段。") },
        { data: chatChunk({}, "stop") },
        { data: usageChunk(12, 34) },
        { text: "[DONE]" },
      ];
      const { session, fake } = startChat(script);
      await waitReady(session);

      await submitPrompt(session, "请分三段回答");
      const userRow = await session.waitForRow(
        line => line.includes("你：请分三段回答"),
        STEP_TIMEOUT_MS,
        "用户消息块上屏",
      );
      expect(userRow.row).toBeGreaterThanOrEqual(2);

      // 流式中间态：已有第一段，但第三段还没到 —— 说明是增量渲染而非一次性贴出整段。
      const partial = await session.waitForScreen(
        screen => screen.includes("第一段。") && !screen.includes("第三段。"),
        STEP_TIMEOUT_MS,
        "流式中间态（已有第一段，尚无第三段）",
      );
      expect(partial).toContain("第一段。");
      // 回合进行中：输入框显示 busy 占位（否则用户不知道还在跑）。
      expect(partial).toContain("模型回复中…（按 Esc 中断）");

      // 完整回复落在同一块里，回合结束后占位文案恢复。
      const final = await session.waitForScreen(
        screen => screen.includes("第一段。第二段。第三段。"),
        STEP_TIMEOUT_MS,
        "完整回复（三段接续）",
      );
      expect(final).toContain("你：请分三段回答");
      expect(final).toContain("输入消息，回车发送…");
      expect(final).not.toContain("模型回复中…（按 Esc 中断）");

      // 引擎侧证据：假端点收到 1 次请求，带用户消息与 model。
      expect(fake.requests.length).toBe(1);
      expect(fake.requests[0]?.["model"]).toBe("local-chat");
      expect(JSON.stringify(fake.requests[0]?.["messages"])).toContain("请分三段回答");

      await exitCleanly(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 3,
  );

  test(
    "② 思考块可折叠 / 展开（Ctrl+O）",
    async () => {
      const script: FakeScript = () => [
        { data: reasoningChunk("先想一想\n") },
        { data: reasoningChunk("再想想") },
        { data: textChunk("结论在此。") },
        { data: chatChunk({}, "stop") },
        { text: "[DONE]" },
      ];
      const { session } = startChat(script);
      await waitReady(session);

      await submitPrompt(session, "想一想");
      await session.waitForScreen(screen => screen.includes("结论在此。"), STEP_TIMEOUT_MS, "回合完成（回复上屏）");

      // 默认折叠：只显示一行摘要（标题 + 字数 + 展开提示），正文不占屏幕。
      const collapsed = await session.screenText();
      const collapsedHeader = collapsed.split("\n").find(line => line.includes("思考过程"));
      expect(collapsedHeader).toBeDefined();
      expect(collapsedHeader).toContain("▸");
      expect(collapsedHeader).toContain("8 字");
      expect(collapsedHeader).toContain("Ctrl+O 展开");
      expect(collapsed).not.toContain("先想一想");
      expect(collapsed).not.toContain("再想想");

      // Ctrl+O 展开：提示切到折叠，思考正文逐行显示。
      session.write("\x0f");
      const expandedScreen = await session.waitForScreen(
        screen => screen.includes("Ctrl+O 折叠") && screen.includes("先想一想") && screen.includes("再想想"),
        STEP_TIMEOUT_MS,
        "Ctrl+O 展开思考块",
      );
      const expandedHeader = expandedScreen.split("\n").find(line => line.includes("思考过程"));
      expect(expandedHeader).toContain("▾");
      expect(expandedHeader).toContain("8 字");
      expect(expandedScreen).toContain("结论在此。");

      // 再按 Ctrl+O 收回折叠。
      session.write("\x0f");
      const reCollapsed = await session.waitForScreen(
        screen =>
          screen.includes("Ctrl+O 展开") &&
          screen.includes("结论在此。") &&
          !screen.includes("先想一想") &&
          !screen.includes("再想想"),
        STEP_TIMEOUT_MS,
        "再次 Ctrl+O 折叠思考块",
      );
      expect(reCollapsed).toContain("▸");

      await exitCleanly(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 3,
  );

  test(
    "③a read 工具卡：先出现执行中，后变成功；输出默认折叠、Ctrl+O 展开；会话落盘一致",
    async () => {
      const script: FakeScript = ({ index }) => {
        if (index === 0) {
          return [
            { data: textChunk("先读一下文件。") },
            {
              data: toolCallChunk(0, {
                id: "call_read_1",
                name: "read",
                arguments: JSON.stringify({ path: "sample.txt" }),
              }),
            },
            { data: chatChunk({}, "tool_calls") },
            { text: "[DONE]" },
          ];
        }
        return [
          { data: textChunk("文件里共 5 行。") },
          { data: chatChunk({}, "stop") },
          { text: "[DONE]" },
        ];
      };
      const { session, fake, sonarHome } = startChat(script);
      await waitReady(session);

      await submitPrompt(session, "读一下 sample.txt");
      const doneScreen = await session.waitForScreen(
        screen => screen.includes("文件里共 5 行。") && screen.includes("读取 sample.txt"),
        STEP_TIMEOUT_MS,
        "read 工具卡完成 + 后续回复",
      );

      // 卡的标题行：成功后是「读取 sample.txt · 成功 · 5 行」。
      const headLine = doneScreen.split("\n").find(line => line.includes("读取 sample.txt"))!;
      expect(headLine).toContain("成功");
      expect(headLine).toContain("5 行");
      expect(headLine).toContain("✓");

      // 「执行中」先于「成功」到达终端（屏幕只保留最终帧，所以按原始输出流的帧顺序断言）。
      const raw = session.rawOutput();
      const runningIndex = raw.indexOf("执行中");
      const doneIndex = raw.indexOf("成功", runningIndex);
      expect(runningIndex).toBeGreaterThanOrEqual(0);
      expect(doneIndex).toBeGreaterThan(runningIndex);
      const runningFrame = raw.slice(Math.max(0, runningIndex - 400), runningIndex + 40);
      expect(runningFrame).toContain("读取");
      expect(runningFrame).toContain("sample.txt");

      // 输出折叠：只显示前 3 行 + 「剩余 N 行（Ctrl+O 展开）」，第 4/5 行不在屏幕上。
      expect(doneScreen).toContain("第一行 A");
      expect(doneScreen).toContain("第二行 B");
      expect(doneScreen).toContain("第三行 C");
      expect(doneScreen).toContain("… 剩余 2 行（Ctrl+O 展开）");
      expect(doneScreen).not.toContain("第四行 D");
      expect(doneScreen).not.toContain("第五行 E");

      // 成功卡的边框色取自主题 success（#00ff88）。
      const headRow = doneScreen.split("\n").indexOf(headLine);
      expect(session.foregroundAt(headRow, 0)).toEqual({ kind: "rgb", value: 0x00ff88, hex: "#00ff88" });

      // Ctrl+O 展开：全部 5 行可见，折叠提示消失。
      session.write("\x0f");
      const expanded = await session.waitForScreen(
        screen =>
          screen.includes("第四行 D") && screen.includes("第五行 E") && !screen.includes("剩余 2 行（Ctrl+O 展开）"),
        STEP_TIMEOUT_MS,
        "Ctrl+O 展开 read 卡输出",
      );
      expect(expanded).toContain("文件里共 5 行。");

      // 引擎/会话证据：user → assistant(tool_calls) → tool(read 结果) → assistant(最终回复) 线性链。
      const records = await waitForSessionRecords(
        sonarHome,
        list => list.length === 4,
        "read 回合的 4 条会话记录",
      );
      expect(records.map(r => r.role)).toEqual(["user", "assistant", "tool", "assistant"]);
      expect(records[0]).toMatchObject({ role: "user", content: "读一下 sample.txt", parentId: null });
      expect(records[1]?.toolCalls?.[0]).toMatchObject({ id: "call_read_1", name: "read" });
      expect(records[2]).toMatchObject({
        role: "tool",
        name: "read",
        toolCallId: "call_read_1",
        parentId: records[1]?.id,
      });
      expect(records[2]?.content.split("\n")).toEqual(SAMPLE_LINES);
      expect(records[3]).toMatchObject({
        role: "assistant",
        content: "文件里共 5 行。",
        parentId: records[2]?.id,
      });

      // 假端点收到两次请求：第二次已带上 tool 结果（工具调用回路真的闭合）。
      expect(fake.requests.length).toBe(2);
      const secondMessages = JSON.stringify(fake.requests[1]?.["messages"]);
      expect(secondMessages).toContain("call_read_1");
      expect(secondMessages).toContain("第一行 A");

      await exitCleanly(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 4,
  );

  test(
    "③b read 工具卡：失败态（参数指向不存在的文件）",
    async () => {
      const script: FakeScript = ({ index }) => {
        if (index === 0) {
          return [
            { data: textChunk("读一个不存在的文件。") },
            {
              data: toolCallChunk(0, {
                id: "call_read_missing",
                name: "read",
                arguments: JSON.stringify({ path: "nope.txt" }),
              }),
            },
            { data: chatChunk({}, "tool_calls") },
            { text: "[DONE]" },
          ];
        }
        return [
          { data: textChunk("文件不存在，没读到。") },
          { data: chatChunk({}, "stop") },
          { text: "[DONE]" },
        ];
      };
      const { session, sonarHome } = startChat(script);
      await waitReady(session);

      await submitPrompt(session, "读 nope.txt");
      const screen = await session.waitForScreen(
        text => text.includes("读取 nope.txt") && text.includes("失败") && text.includes("文件不存在：nope.txt"),
        STEP_TIMEOUT_MS,
        "read 工具卡失败态",
      );

      const headLine = screen.split("\n").find(line => line.includes("读取 nope.txt"))!;
      expect(headLine).toContain("✘");
      expect(headLine).toContain("失败");
      expect(headLine).not.toContain("成功");

      // 「执行中」先于「失败」。
      const raw = session.rawOutput();
      const runningIndex = raw.indexOf("执行中");
      const failureIndex = raw.indexOf("失败", runningIndex);
      expect(runningIndex).toBeGreaterThanOrEqual(0);
      expect(failureIndex).toBeGreaterThan(runningIndex);

      // 错误色：卡边框与失败正文都取主题 error（#ff5963）。
      const headRow = screen.split("\n").indexOf(headLine);
      expect(session.foregroundAt(headRow, 0)).toEqual({ kind: "rgb", value: 0xff5963, hex: "#ff5963" });
      const bodyRow = screen.split("\n").findIndex(line => line.includes("文件不存在：nope.txt"));
      expect(session.foregroundAt(bodyRow, 2)).toEqual({ kind: "rgb", value: 0xff5963, hex: "#ff5963" });

      // 会话里保留失败结果（ok=false 也落盘，可续写）。
      const records = await waitForSessionRecords(
        sonarHome,
        list => list.length === 4,
        "失败 read 回合的 4 条会话记录",
      );
      expect(records[2]).toMatchObject({ role: "tool", name: "read", toolCallId: "call_read_missing" });
      expect(records[2]?.content).toContain("文件不存在：nope.txt");

      await exitCleanly(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 3,
  );

  test(
    "④ 用户消息带背景色（从终端 cell 背景色断言），与模型输出可区分",
    async () => {
      const script: FakeScript = () => [
        { data: textChunk("这是模型的回答。") },
        { data: chatChunk({}, "stop") },
        { text: "[DONE]" },
      ];
      const { session } = startChat(script);
      await waitReady(session);

      await submitPrompt(session, "查一下背景色");
      await session.waitForScreen(screen => screen.includes("这是模型的回答。"), STEP_TIMEOUT_MS, "回合完成");
      await session.flush();

      const lines = session.screenLines();
      const userRow = lines.findIndex(line => line.includes("你：查一下背景色"));
      const assistantRow = lines.findIndex(line => line.includes("这是模型的回答。"));
      expect(userRow).toBeGreaterThanOrEqual(0);
      expect(assistantRow).toBeGreaterThanOrEqual(0);

      // 用户消息整行铺 userMessageBg（#0f1216）底色：用 xterm 解析后的 cell 背景色断言。
      expect(session.backgroundAt(userRow, 0)).toEqual(USER_MESSAGE_BG);
      expect(session.backgroundAt(userRow, 5)).toEqual(USER_MESSAGE_BG);
      expect(session.countBackground(userRow, USER_MESSAGE_BG)).toBeGreaterThanOrEqual(110);
      // 背景色不是终端默认底（确实画了色）。
      expect(session.countBackground(userRow, { kind: "default", value: 0 })).toBeLessThan(4);

      // 模型输出没有用户消息底色（与用户消息可区分），保持终端默认底。
      expect(session.backgroundAt(assistantRow, 0)).toEqual({ kind: "default", value: 0 });
      expect(session.backgroundAt(assistantRow, 3)).toEqual({ kind: "default", value: 0 });
      expect(session.countBackground(assistantRow, USER_MESSAGE_BG)).toBe(0);

      // 原始输出里确实发过 userMessageBg 的 truecolor 背景 SGR（15;18;22 = 0x0f1216）。
      expect(session.rawOutput()).toContain("48;2;15;18;22");

      await exitCleanly(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 2,
  );

  test(
    "⑤ 流式途中 Esc 中断当前回合，随后可继续下一轮；中断不污染会话链",
    async () => {
      const script: FakeScript = ({ index }) => {
        if (index === 0) {
          const frames: FakeFrame[] = [];
          for (let i = 0; i < 80; i += 1) {
            frames.push({ data: textChunk(`轮0-段${i}。`) }, { delay: 120 });
          }
          frames.push({ data: chatChunk({}, "stop") }, { text: "[DONE]" });
          return frames;
        }
        return [
          { data: textChunk("第二轮回答。") },
          { data: chatChunk({}, "stop") },
          { text: "[DONE]" },
        ];
      };
      const { session, fake, sonarHome } = startChat(script);
      await waitReady(session);

      await submitPrompt(session, "第一轮提问");
      await session.waitForScreen(
        screen => screen.includes("轮0-段1。") && screen.includes("模型回复中…（按 Esc 中断）"),
        STEP_TIMEOUT_MS,
        "第一轮流式进行中",
      );

      // Esc 中断（单独的 ESC 字节，输入层按 20ms 超时识别为 escape 键）。
      session.write("\x1b");
      const abortedScreen = await session.waitForScreen(
        screen => screen.includes("已中断当前回合。"),
        STEP_TIMEOUT_MS,
        "Esc 中断后的提示行",
      );
      // 中断后回到空闲：占位文案恢复、busy 提示消失。
      expect(abortedScreen).toContain("输入消息，回车发送…");
      expect(abortedScreen).not.toContain("模型回复中…（按 Esc 中断）");
      // 已经流出的部分保留在屏幕上。
      expect(abortedScreen).toContain("轮0-段0。");

      // 流真的停了：中断提示之后不再有新的增量片段上屏。
      const chunksAtAbort = Math.max(...[...abortedScreen.matchAll(/轮0-段(\d+)。/g)].map(match => Number(match[1])));
      await Bun.sleep(700);
      await session.flush();
      const laterScreen = session.screenText();
      const chunksLater = Math.max(...[...laterScreen.matchAll(/轮0-段(\d+)。/g)].map(match => Number(match[1])));
      expect(chunksLater).toBe(chunksAtAbort);
      expect(laterScreen).not.toContain("第二轮回答。");

      // 假端点侧也看到客户端中断了那条请求。
      const abortDeadline = Date.now() + STEP_TIMEOUT_MS;
      while (fake.abortedCount() === 0 && Date.now() < abortDeadline) await Bun.sleep(40);
      expect(fake.abortedCount()).toBe(1);

      // 中断后可以继续下一轮：输入框照常接收、引擎照常跑。
      await submitPrompt(session, "第二轮提问");
      const secondScreen = await session.waitForScreen(
        screen =>
          screen.includes("你：第二轮提问") &&
          screen.includes("第二轮回答。") &&
          screen.includes("输入消息，回车发送…"),
        STEP_TIMEOUT_MS,
        "中断后的第二轮完整回合",
      );
      // 上一轮的痕迹都还在（没有整屏重置）。
      expect(secondScreen).toContain("已中断当前回合。");
      expect(secondScreen).toContain("你：第一轮提问");

      // 会话链一致：中断的那轮不写半截 assistant，也不留下悬空 tool_call。
      const records = await waitForSessionRecords(
        sonarHome,
        list => list.length === 3,
        "中断 + 续跑后的 3 条会话记录",
      );
      expect(records.map(r => r.role)).toEqual(["user", "user", "assistant"]);
      expect(records[0]).toMatchObject({ role: "user", content: "第一轮提问", parentId: null });
      expect(records[1]).toMatchObject({ role: "user", content: "第二轮提问", parentId: records[0]?.id });
      expect(records[2]).toMatchObject({ role: "assistant", content: "第二轮回答。", parentId: records[1]?.id });

      await exitCleanly(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 5,
  );

  test(
    "⑥ 输入时画面不跳屏：`/` 浮层展开不移动输入框、Esc 关闭不丢字、普通输入与流式期间布局稳定",
    async () => {
      const script: FakeScript = () => [
        { data: textChunk("收到斜杠文本。") },
        { delay: 900 },
        { data: textChunk("回答结束。") },
        { data: chatChunk({}, "stop") },
        { text: "[DONE]" },
      ];
      const { session, fake } = startChat(script);
      await waitReady(session);

      /** 记录固定区域的锚点行号：品牌 / 状态行 / 输入框上下边框与输入行。 */
      const anchors = async () => {
        const lines = session.screenLines();
        return {
          brand: lines.findIndex(line => line.includes("◈ 声呐")),
          status: lines.findIndex(line => line.includes("local-chat") && line.includes("新会话")),
          composerTop: lines.findIndex(line => line.includes("╭") && line.includes("╮")),
          composerInput: lines.findIndex(line => line.includes("❯")),
          composerBottom: lines.findIndex(line => line.includes("╰") && line.includes("╯")),
          nonEmpty: lines.filter(line => line.trim().length > 0).length,
        };
      };
      const before = await anchors();
      expect(before.composerInput).toBeGreaterThan(before.composerTop);

      // 输入 `/`：ticket 10 打开 slash 面板（浮在状态行上方）；输入框行号不动、`/` 可见、不丢字。
      session.write("/");
      const paletteScreen = await session.waitForScreen(
        screen => screen.includes("❯ /") && screen.includes("↑↓ 选择 · Enter 执行 · Tab 补全 · Esc 关闭"),
        STEP_TIMEOUT_MS,
        "输入 `/` 打开 slash 面板",
      );
      const paletteLines = paletteScreen.split("\n");
      expect(paletteLines.findIndex(line => line.includes("❯ /"))).toBe(before.composerInput);
      expect(paletteLines.findIndex(line => line.includes("╭") && line.includes("╮"))).toBe(before.composerTop);
      expect(paletteLines.findIndex(line => line.includes("╰") && line.includes("╯"))).toBe(before.composerBottom);
      expect(paletteLines.findIndex(line => line.includes("◈ 声呐"))).toBe(before.brand);
      expect(paletteLines.findIndex(line => line.includes("local-chat") && line.includes("新会话"))).toBe(before.status);
      // 面板在状态行上方（不遮挡底部状态行/输入框）。
      expect(paletteLines.findIndex(line => line.includes("查看所有可用命令与说明"))).toBeLessThan(before.status);
      expect(paletteScreen).not.toContain("你：");

      // Esc 关闭面板：已输的 `/` 仍在输入框里（不丢字），布局恢复。
      session.write("\x1b");
      await session.waitForScreen(
        screen => screen.includes("❯ /") && !screen.includes("↑↓ 选择 · Enter 执行"),
        STEP_TIMEOUT_MS,
        "Esc 关闭 slash 面板且输入文字保留",
      );
      // Ctrl+U 清空输入，回到普通消息输入（验证不跳屏/不丢字）。
      session.write("\x15");
      await session.waitForScreen(
        screen => screen.includes("❯ ▏") && screen.includes("输入消息，回车发送…"),
        STEP_TIMEOUT_MS,
        "清空输入框回到占位文案",
      );
      session.write("普通消息");
      const typedScreen = await session.waitForScreen(screen => screen.includes("❯ 普通消息"), STEP_TIMEOUT_MS, "输入普通消息");
      const afterTyping = await anchors();
      expect(afterTyping).toEqual(before);
      // 文本只出现在输入行里，没有在 transcript 区多出任何东西。
      expect(typedScreen).not.toContain("你：");

      // 回车：普通消息发送并得到回复，回合跑起来。
      session.write("\r");
      const streaming = await session.waitForScreen(
        screen => screen.includes("你：普通消息") && screen.includes("收到斜杠文本。"),
        STEP_TIMEOUT_MS,
        "普通消息发送并得到回复",
      );
      const duringStream = await anchors();
      expect(duringStream.brand).toBe(before.brand);
      expect(duringStream.status).toBe(before.status);
      expect(duringStream.composerTop).toBe(before.composerTop);
      expect(duringStream.composerInput).toBe(before.composerInput);
      expect(duringStream.composerBottom).toBe(before.composerBottom);
      expect(duringStream.nonEmpty).toBeGreaterThan(before.nonEmpty); // 只是 transcript 多了消息块
      expect(streaming).toContain("模型回复中…（按 Esc 中断）");

      // 回复期间继续打字：输入框就地更新（此时流还没结束），布局不动、不跳到任何菜单区域。
      session.write("排队中");
      const busyTyping = await session.waitForScreen(
        screen => screen.includes("❯ 排队中") && screen.includes("收到斜杠文本。"),
        STEP_TIMEOUT_MS,
        "回复期间继续输入不跳屏",
      );
      expect(busyTyping).not.toContain("回答结束。"); // 流仍在进行中（第二段还没到）
      expect(busyTyping).toContain("你：普通消息");
      const afterBusyTyping = await anchors();
      expect(afterBusyTyping.brand).toBe(before.brand);
      expect(afterBusyTyping.status).toBe(before.status);
      expect(afterBusyTyping.composerTop).toBe(before.composerTop);
      expect(afterBusyTyping.composerInput).toBe(before.composerInput);
      expect(afterBusyTyping.composerBottom).toBe(before.composerBottom);

      // 回合收尾：完整回复上屏，输入框内容仍在（没被冲掉）。
      const finalScreen = await session.waitForScreen(
        screen => screen.includes("回答结束。") && screen.includes("❯ 排队中"),
        STEP_TIMEOUT_MS,
        "回合收尾",
      );
      expect(finalScreen).toContain("你：普通消息");
      expect(fake.requests.length).toBe(1);

      await exitCleanly(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 4,
  );

  test(
    "⑦ 不可信文本 sanitize：read 卡输出 / 思考正文 / 错误提示行不注入终端控制序列",
    async () => {
      // 读到的文件内容（raw output）、模型 reasoning、远端错误摘要都是本进程之外的不可信文本。
      const EVIL_FILE =
        "安全第一行\t制表符\n第二行 ESC:\x1b[2J续\n第三行 CR:\r覆盖后\nCRLF 行一\r\n转义尾巴 \x1b]0;hacked\x07 完";
      const script: FakeScript = ({ index }) => {
        if (index === 0) {
          return [
            { data: reasoningChunk("想一想\t甲\x1b[2J乙\n第二行思考") },
            { data: textChunk("先读 evil.txt。") },
            {
              data: toolCallChunk(0, {
                id: "call_evil",
                name: "read",
                arguments: JSON.stringify({ path: "evil.txt" }),
              }),
            },
            { data: chatChunk({}, "tool_calls") },
            { text: "[DONE]" },
          ];
        }
        if (index === 1) {
          return [
            { data: textChunk("完成。") },
            { data: chatChunk({}, "stop") },
            { text: "[DONE]" },
          ];
        }
        // 第二轮：流内错误（错误摘要带远端原文，同样是不可信文本）。
        return [
          { data: { error: { message: "坏\x1b[2J数据\t带表\r回车" } } },
          { text: "[DONE]" },
        ];
      };
      const { session, home } = startChat(script);
      writeFileSync(join(home, "evil.txt"), `${EVIL_FILE}\n`, "utf8");
      await waitReady(session);

      await submitPrompt(session, "读 evil.txt");
      const collapsed = await session.waitForScreen(
        screen => screen.includes("完成。") && screen.includes("读取 evil.txt"),
        STEP_TIMEOUT_MS,
        "含恶意文本的 read 回合完成",
      );

      // 屏幕没有被注入的控制序列破坏：品牌区仍在、全屏 alternate 仍在。
      expect(collapsed).toContain("◈ 声呐");
      expect(session.term.buffer.active.type).toBe("alternate");

      // 工具卡走 displayLines：tab 展开、CSI 序列整段剥掉、\r 进度覆盖只保留最后一段、CRLF 正常分行。
      const headLine = collapsed.split("\n").find(line => line.includes("读取 evil.txt"))!;
      expect(headLine).toContain("成功");
      expect(headLine).toContain("5 行");
      expect(collapsed).toContain("安全第一行   制表符");
      expect(collapsed).toContain("第二行 ESC:续");
      expect(collapsed).toContain("覆盖后");
      expect(collapsed).not.toContain("第三行 CR:");
      expect(collapsed).not.toContain("[2J");
      expect(collapsed).not.toContain("hacked");
      // 默认折叠：第 4/5 行（含被 OSC 序列污染的那一行）还没上屏。
      expect(collapsed).not.toContain("CRLF 行一");
      expect(collapsed).toContain("… 剩余 2 行（Ctrl+O 展开）");

      // Ctrl+O 展开：第 4/5 行上屏；OSC 标题序列整段剥掉，只剩字面文本；思考正文同样已清洗。
      session.write("\x0f");
      const expanded = await session.waitForScreen(
        screen => screen.includes("CRLF 行一") && screen.includes("转义尾巴") && screen.includes("第二行思考"),
        STEP_TIMEOUT_MS,
        "Ctrl+O 展开 read 卡与思考正文",
      );
      expect(expanded).toContain("转义尾巴  完");
      expect(expanded).toContain("想一想   甲乙");
      expect(expanded).not.toContain("hacked");
      expect(expanded).not.toContain("[2J");
      expect(expanded).toContain("◈ 声呐");

      // 第二轮：流内错误原文（含 ESC/tab/\r）作为错误提示行上屏时也被清洗（\r 被剥、tab 展开）。
      await submitPrompt(session, "再试一次");
      const errorScreen = await session.waitForScreen(
        screen => screen.includes("错误：模型接口在流内返回错误：坏数据"),
        STEP_TIMEOUT_MS,
        "错误提示行（清洗后）",
      );
      expect(errorScreen).toContain("错误：模型接口在流内返回错误：坏数据   带表回车");
      expect(errorScreen).not.toContain("[2J");
      expect(errorScreen).toContain("◈ 声呐");
      await session.waitForScreen(
        screen => screen.includes("输入消息，回车发送…"),
        STEP_TIMEOUT_MS,
        "错误提示后回到空闲（占位文案恢复）",
      );

      await exitCleanly(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 5,
  );
});
