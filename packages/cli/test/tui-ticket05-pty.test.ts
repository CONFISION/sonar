// ticket 05 验收：`!命令` 直跑、权限两档（默认 full-access / `/permissions` 切 ask + y/N 确认）、
// Ctrl+C 语义与 Esc 中断工具执行卡片（真 PTY + 本地假 OpenAI 端点 + xterm 屏幕断言）。
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, type Dirent } from "node:fs";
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
const STEP_TIMEOUT_MS = 6_000;
/** titanium 主题的 bashMode（readoutGreen `#00ff88`）在 xterm cell 里的 truecolor 表示。 */
const BASH_MODE: CellColor = { kind: "rgb", value: 0x00ff88, hex: "#00ff88" };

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

function startFixture(script: FakeScript, extraConfig: Record<string, unknown> = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), "sonar-t05-pty-"));
  roots.push(root);
  const home = join(root, "home");
  const sonarHome = join(home, ".sonar");
  mkdirSync(sonarHome, { recursive: true });
  writeFileSync(join(home, "keep.txt"), "hello world\n", "utf8");
  writeFileSync(join(home, "input.ts"), "export const foo = 1;\nexport const bar = 2;\n", "utf8");

  const fake = startFakeOpenAI(script);
  servers.push(fake);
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

  const session = new PtySession(home, sonarHome, {}, [process.execPath, CLI_ENTRY]);
  sessions.push(session);
  return { session, fake, home, sonarHome };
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

/** 非运行态双击 Ctrl+C 退出（首次只提示，第二次退出码 0）。 */
async function exitViaDoubleCtrlC(session: PtySession): Promise<void> {
  session.write("\x03");
  await session.waitForScreen(
    screen => screen.includes("再按一次 Ctrl+C 退出"),
    STEP_TIMEOUT_MS,
    "空闲态首次 Ctrl+C 只提示（不退出）",
  );
  session.write("\x03");
  expect(await session.waitForExit(STEP_TIMEOUT_MS)).toBe(0);
}

// --- 会话文件读取（与会话链一致性断言） ------------------------------------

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
  throw new Error(`等待会话记录超时：${description}（当前 ${current.length} 条：${JSON.stringify(current.map(r => r.role))}）`);
}

function assertLinearChain(records: readonly SessionRecord[]): void {
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    expect(record.parentId).toBe(index === 0 ? null : records[index - 1]!.id);
  }
}

describe.skipIf(!PTY_SUPPORTED)("ticket 05：工具面 / 权限两档 / !直跑 / Ctrl+C 与 Esc 中断（真 PTY）", () => {
  test(
    "① 默认 full-access：6 个内置工具在同一个回合里被调用并回填（不弹确认）",
    async () => {
      const script: FakeScript = ({ index }) => {
        if (index === 0) {
          return [
            { data: textChunk("开始批量操作。") },
            { data: toolCallChunk(0, { id: "call_0", name: "read", arguments: JSON.stringify({ path: "keep.txt" }) }) },
            {
              data: toolCallChunk(1, {
                id: "call_1",
                name: "write",
                arguments: JSON.stringify({ path: "created/nested.txt", content: "新内容一行\n" }),
              }),
            },
            {
              data: toolCallChunk(2, {
                id: "call_2",
                name: "edit",
                arguments: JSON.stringify({ path: "keep.txt", old_string: "world", new_string: "声呐" }),
              }),
            },
            { data: toolCallChunk(3, { id: "call_3", name: "glob", arguments: JSON.stringify({ pattern: "**/*.txt" }) }) },
            {
              data: toolCallChunk(4, {
                id: "call_4",
                name: "grep",
                arguments: JSON.stringify({ pattern: "foo", include: "*.ts" }),
              }),
            },
            {
              data: toolCallChunk(5, {
                id: "call_5",
                name: "bash",
                arguments: JSON.stringify({ command: "echo bash-output" }),
              }),
            },
            { data: chatChunk({}, "tool_calls") },
            { text: "[DONE]" },
          ];
        }
        return [
          { data: textChunk("全部完成。") },
          { data: chatChunk({}, "stop") },
          { data: usageChunk(20, 10) },
          { text: "[DONE]" },
        ];
      };
      const { session, fake, home, sonarHome } = startFixture(script);
      await waitReady(session);

      // 默认 full-access：全程不出现确认卡片（[y/N]）。
      expect(session.screenText()).not.toContain("[y/N]");

      await submitLine(session, "六个工具都跑一遍");
      await session.waitForScreen(
        screen => screen.includes("全部完成。") && screen.includes("输入消息，回车发送…"),
        STEP_TIMEOUT_MS * 2,
        "六工具回合完成并回到空闲",
      );
      expect(session.rawOutput()).not.toContain("[y/N]");

      // 文件副作用真的发生：write 建嵌套目录、edit 精确替换。
      expect(readFileSync(join(home, "created/nested.txt"), "utf8")).toBe("新内容一行\n");
      expect(readFileSync(join(home, "keep.txt"), "utf8")).toBe("hello 声呐\n");

      // 会话链：user → assistant(toolCalls×6) → tool×6 → assistant。
      const records = await waitForSessionRecords(sonarHome, list => list.length === 9, "六工具回合的 9 条会话记录");
      expect(records.map(r => r.role)).toEqual([
        "user",
        "assistant",
        "tool",
        "tool",
        "tool",
        "tool",
        "tool",
        "tool",
        "assistant",
      ]);
      assertLinearChain(records);
      expect(records[1]?.toolCalls?.map(c => c.name)).toEqual(["read", "write", "edit", "glob", "grep", "bash"]);
      const tools = records.slice(2, 8);
      expect(tools[0]).toMatchObject({ name: "read", toolCallId: "call_0" });
      expect(tools[0]?.content).toContain("hello world");
      expect(tools[1]).toMatchObject({ name: "write", toolCallId: "call_1" });
      expect(tools[1]?.content).toContain("已写入文件：created/nested.txt");
      expect(tools[2]).toMatchObject({ name: "edit", toolCallId: "call_2" });
      expect(tools[2]?.content).toContain("已编辑文件：keep.txt（替换 1 处）");
      expect(tools[3]).toMatchObject({ name: "glob", toolCallId: "call_3" });
      expect(tools[3]?.content).toContain("keep.txt");
      expect(tools[3]?.content).toContain("created/nested.txt");
      expect(tools[4]).toMatchObject({ name: "grep", toolCallId: "call_4" });
      expect(tools[4]?.content).toContain("input.ts:\n  1: export const foo = 1;");
      expect(tools[5]).toMatchObject({ name: "bash", toolCallId: "call_5" });
      expect(tools[5]?.content).toContain("bash-output");

      // 模型第二次请求带上了 6 条工具结果（调用回路闭合）。
      expect(fake.requests).toHaveLength(2);
      const secondMessages = fake.requests[1]?.["messages"] as Array<Record<string, unknown>>;
      const toolMessages = secondMessages.filter(message => message["role"] === "tool");
      expect(toolMessages).toHaveLength(6);
      expect(toolMessages.map(message => message["tool_call_id"])).toEqual([
        "call_0",
        "call_1",
        "call_2",
        "call_3",
        "call_4",
        "call_5",
      ]);
      // 请求里发的工具 schema 是 6 个内置工具。
      const sentTools = (fake.requests[0]?.["tools"] as Array<{ function: { name: string } }>).map(
        tool => tool.function.name,
      );
      expect(sentTools).toEqual(["read", "write", "edit", "bash", "glob", "grep"]);

      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 4,
  );

  test(
    "② `/permissions` 切 ask：每个工具执行前弹 [y/N] 确认；y 允许执行、n 拒绝跳过；模型继续回合",
    async () => {
      const script: FakeScript = ({ index }) => {
        if (index === 0) {
          return [
            {
              data: toolCallChunk(0, {
                id: "call_allow",
                name: "write",
                arguments: JSON.stringify({ path: "ask-allow.txt", content: "A" }),
              }),
            },
            { data: chatChunk({}, "tool_calls") },
            { text: "[DONE]" },
          ];
        }
        if (index === 1) {
          return [
            {
              data: toolCallChunk(0, {
                id: "call_deny",
                name: "write",
                arguments: JSON.stringify({ path: "ask-deny.txt", content: "B" }),
              }),
            },
            { data: chatChunk({}, "tool_calls") },
            { text: "[DONE]" },
          ];
        }
        return [
          { data: textChunk("最终完成。") },
          { data: chatChunk({}, "stop") },
          { text: "[DONE]" },
        ];
      };
      const { session, fake, home, sonarHome } = startFixture(script);
      await waitReady(session);

      // `/permissions` 文本命令：切到 ask（不发给模型、不落会话）。
      await submitLine(session, "/permissions");
      const askNotice = await session.waitForScreen(
        screen => screen.includes("权限模式：ask（每个工具执行前需要确认）"),
        STEP_TIMEOUT_MS,
        "`/permissions` 切到 ask 的提示行",
      );
      expect(askNotice).not.toContain("你：/permissions");
      expect(fake.requests).toHaveLength(0);
      expect(sessionFiles(sonarHome)).toHaveLength(0);

      await submitLine(session, "写两个文件");
      // 第一个工具（write ask-allow.txt）执行前弹确认卡片。
      const firstPrompt = await session.waitForScreen(
        screen => screen.includes("[y/N]") && screen.includes("允许执行工具 write") && screen.includes("ask-allow.txt"),
        STEP_TIMEOUT_MS,
        "第一个工具的 [y/N] 确认卡片",
      );
      expect(firstPrompt).toContain("按 y 允许");
      expect(existsSync(join(home, "ask-allow.txt"))).toBe(false); // 确认前不执行

      // 按 y 允许：卡片变「已允许执行」，工具真正写入，随后出现第二个工具的确认卡片。
      session.write("y");
      await session.waitForScreen(
        screen =>
          screen.includes("已允许执行。") &&
          screen.includes("ask-deny.txt") &&
          screen.includes("按 y 允许"),
        STEP_TIMEOUT_MS,
        "y 后允许执行 + 第二个工具确认卡片",
      );
      expect(readFileSync(join(home, "ask-allow.txt"), "utf8")).toBe("A");

      // 按 n 拒绝：卡片变「已拒绝」，工具被跳过，模型继续出最终答复。
      session.write("n");
      const finalScreen = await session.waitForScreen(
        screen =>
          screen.includes("已拒绝：已跳过该工具。") &&
          screen.includes("最终完成。") &&
          screen.includes("输入消息，回车发送…"),
        STEP_TIMEOUT_MS,
        "n 拒绝后跳过工具并完成回合",
      );
      expect(finalScreen).toContain("已允许执行。"); // 第一张卡的历史仍在
      expect(existsSync(join(home, "ask-deny.txt"))).toBe(false);

      // 引擎证据：三次请求；被拒工具以 ok=false 拒绝结果送回模型，会话链合法。
      expect(fake.requests).toHaveLength(3);
      const thirdMessages = JSON.stringify(fake.requests[2]?.["messages"]);
      expect(thirdMessages).toContain("call_allow");
      expect(thirdMessages).toContain("call_deny");
      expect(thirdMessages).toContain("用户拒绝了工具执行");
      const records = await waitForSessionRecords(sonarHome, list => list.length === 6, "allow/deny 回合的 6 条会话记录");
      expect(records.map(r => r.role)).toEqual(["user", "assistant", "tool", "assistant", "tool", "assistant"]);
      assertLinearChain(records);
      expect(records[2]).toMatchObject({ name: "write", toolCallId: "call_allow" });
      expect(records[2]?.content).toContain("已写入文件：ask-allow.txt");
      expect(records[4]).toMatchObject({ name: "write", toolCallId: "call_deny" });
      expect(records[4]?.content).toContain("用户拒绝了工具执行");

      // `/permissions` 显式设置与非法参数。
      await submitLine(session, "/permissions full-access");
      await session.waitForScreen(
        screen => screen.includes("权限模式：full-access（直接执行工具，不弹确认）"),
        STEP_TIMEOUT_MS,
        "`/permissions full-access` 显式切回",
      );
      await submitLine(session, "/permissions ask");
      await session.waitForScreen(
        screen => screen.includes("权限模式：ask（每个工具执行前需要确认）"),
        STEP_TIMEOUT_MS,
        "`/permissions ask` 显式切换",
      );
      await submitLine(session, "/permissions bogus");
      const usageScreen = await session.waitForScreen(
        screen => screen.includes("未知的权限模式：bogus"),
        STEP_TIMEOUT_MS,
        "`/permissions` 非法参数提示",
      );
      expect(usageScreen).toContain("/permissions [ask|full-access]");
      // 这些命令都没有发给模型。
      expect(fake.requests).toHaveLength(3);

      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 6,
  );

  test(
    "③ `!命令` 直跑：不经模型（provider 0 请求、会话 0 记录），独立 exec-run 卡片（成功/失败/折叠+Ctrl+O）",
    async () => {
      const script: FakeScript = () => {
        throw new Error("!直跑不应调用 provider");
      };
      const { session, fake, sonarHome } = startFixture(script);
      await waitReady(session);

      // 输入 `!` 时 composer 边框切到 bashMode（#00ff88；TUI-REPLICA-SPEC §3.4/§0-8）。
      session.write("!");
      await session.waitForLine(line => line.includes("❯ !"), STEP_TIMEOUT_MS, "输入框回显 !");
      await session.flush();
      const linesWithBang = session.screenLines();
      const topBorderRow = linesWithBang.findIndex(line => line.includes("╭") && line.includes("╮"));
      expect(topBorderRow).toBeGreaterThanOrEqual(0);
      expect(session.foregroundAt(topBorderRow, 0)).toEqual(BASH_MODE);

      session.write("echo hello-direct");
      await session.waitForLine(line => line.includes("❯ !echo hello-direct"), STEP_TIMEOUT_MS, "输入框回显完整命令");
      session.write("\r");

      // 成功：独立 exec-run 卡片（$ 命令 + 输出 + 底 rule「完成」）。
      const echoScreen = await session.waitForScreen(
        screen =>
          screen.includes("$ echo hello-direct") &&
          screen.includes("hello-direct") &&
          screen.includes("完成") &&
          screen.includes("输入消息，回车发送…"),
        STEP_TIMEOUT_MS,
        "`!echo` 的 exec-run 卡片（成功）",
      );
      expect(echoScreen).not.toContain("你：!");
      // 顶 rule 用 bashMode（#00ff88）。
      const echoLines = echoScreen.split("\n");
      const commandRow = echoLines.findIndex(line => line.includes("$ echo hello-direct"));
      expect(session.foregroundAt(commandRow, 1)).toEqual(BASH_MODE);

      // 失败：非零退出码 → 底 rule 标注「失败（退出码 3）」。
      await submitLine(session, "!sh -c 'exit 3'");
      const failScreen = await session.waitForScreen(
        screen =>
          screen.includes("$ sh -c 'exit 3'") &&
          screen.includes("失败（退出码 3）") &&
          screen.includes("输入消息，回车发送…"),
        STEP_TIMEOUT_MS,
        "`!exit 3` 的 exec-run 卡片（失败 + 退出码）",
      );
      expect(failScreen).toContain("完成"); // 上一张成功卡仍在 transcript 里

      // 长输出折叠：尾部 20 行 + 圆括号折叠提示；Ctrl+O 展开看全部 25 行。
      await submitLine(session, `!awk 'BEGIN{for(i=1;i<=25;i++) printf "ROW-%02d\\n", i}'`);
      const collapsed = await session.waitForScreen(
        screen =>
          screen.includes("ROW-25") &&
          screen.includes("ROW-06") &&
          screen.includes("… 剩余 5 行 (Ctrl+O 展开)") &&
          screen.includes("输入消息，回车发送…"),
        STEP_TIMEOUT_MS,
        "长输出 exec-run 折叠（尾部 20 行 + 圆括号提示）",
      );
      expect(collapsed).not.toContain("ROW-01");
      expect(collapsed).not.toContain("ROW-05");

      session.write("\x0f");
      const expanded = await session.waitForScreen(
        screen =>
          screen.includes("ROW-01") &&
          screen.includes("ROW-25") &&
          !screen.includes("… 剩余 5 行 (Ctrl+O 展开)"),
        STEP_TIMEOUT_MS,
        "Ctrl+O 展开 exec-run 输出",
      );
      expect(expanded).toContain("ROW-01");

      // 超过 2000 行的长输出：exec-run 卡片内容按上限截断并在末尾注明。
      await submitLine(session, `!awk 'BEGIN{for(i=1;i<=2100;i++) print "T" i}'`);
      const bigOut = await session.waitForScreen(
        screen =>
          screen.includes("输出已截断：行数超过 2000 行") &&
          screen.includes("T2000") &&
          screen.includes("输入消息，回车发送…"),
        STEP_TIMEOUT_MS,
        "长输出 exec-run 卡片截断并注明",
      );
      expect(bigOut).not.toContain("T2001");
      expect(bigOut).not.toContain("T2100");

      // 全程没有 provider 请求、没有会话记录（!直跑不经模型）。
      expect(fake.requests).toHaveLength(0);
      expect(sessionFiles(sonarHome)).toHaveLength(0);

      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 5,
  );

  test(
    "④ 回合进行中首次 Ctrl+C 只中断当前回合（不退出）；空闲态双击 Ctrl+C 才退出",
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
      const { session, fake, sonarHome } = startFixture(script);
      await waitReady(session);

      await submitLine(session, "第一轮提问");
      await session.waitForScreen(
        screen => screen.includes("轮0-段1。") && screen.includes("模型回复中…（按 Esc 中断）"),
        STEP_TIMEOUT_MS,
        "第一轮流式进行中",
      );

      // 运行态 Ctrl+C：只中断当前回合，不退出进程。
      session.write("\x03");
      const abortedScreen = await session.waitForScreen(
        screen =>
          screen.includes("已中断当前回合。") &&
          screen.includes("输入消息，回车发送…") &&
          !screen.includes("模型回复中…（按 Esc 中断）"),
        STEP_TIMEOUT_MS,
        "Ctrl+C 中断当前回合并回到空闲",
      );
      expect(abortedScreen).toContain("轮0-段0。");
      expect(session.proc.exitCode).toBeNull();
      expect(session.term.buffer.active.type).toBe("alternate");
      await Bun.sleep(300);
      const afterAbort = session.screenText();
      // 只中断当前回合：没有把 Ctrl+C 当成退出、也没有多出用户消息。
      expect(afterAbort.match(/你：/g)?.length ?? 0).toBe(1);
      expect(afterAbort).not.toContain("你：第二轮提问");
      // 假端点侧看到客户端中断了该请求。
      const abortDeadline = Date.now() + STEP_TIMEOUT_MS;
      while (fake.abortedCount() === 0 && Date.now() < abortDeadline) await Bun.sleep(40);
      expect(fake.abortedCount()).toBe(1);

      // 中断后仍可继续下一轮（进程还活着、输入框可用）。
      await submitLine(session, "第二轮提问");
      const secondScreen = await session.waitForScreen(
        screen =>
          screen.includes("你：第二轮提问") &&
          screen.includes("第二轮回答。") &&
          screen.includes("输入消息，回车发送…"),
        STEP_TIMEOUT_MS,
        "Ctrl+C 中断后续跑的第二轮",
      );
      expect(secondScreen).toContain("已中断当前回合。");

      const records = await waitForSessionRecords(sonarHome, list => list.length === 3, "中断 + 续跑后的 3 条记录");
      expect(records.map(r => r.role)).toEqual(["user", "user", "assistant"]);
      assertLinearChain(records);

      // 空闲态双击 Ctrl+C 才退出（首次只提示）。
      session.write("\x03");
      await session.waitForScreen(
        screen => screen.includes("再按一次 Ctrl+C 退出"),
        STEP_TIMEOUT_MS,
        "空闲态首次 Ctrl+C 提示",
      );
      expect(session.proc.exitCode).toBeNull();
      session.write("\x03");
      expect(await session.waitForExit(STEP_TIMEOUT_MS)).toBe(0);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 5,
  );

  test(
    "⑤ 工具执行中按 Esc → 卡片变「已中断」，会话补 ok:false+aborted:true 补偿记录，链仍合法",
    async () => {
      const script: FakeScript = ({ index }) => {
        if (index === 0) {
          return [
            { data: textChunk("先跑一个慢命令。") },
            {
              data: toolCallChunk(0, {
                id: "call_slow",
                name: "bash",
                arguments: JSON.stringify({ command: "echo begin-slow; sleep 20" }),
              }),
            },
            { data: chatChunk({}, "tool_calls") },
            { text: "[DONE]" },
          ];
        }
        return [
          { data: textChunk("不应出现。") },
          { data: chatChunk({}, "stop") },
          { text: "[DONE]" },
        ];
      };
      const { session, fake, sonarHome } = startFixture(script);
      await waitReady(session);

      await submitLine(session, "跑慢命令");
      const running = await session.waitForScreen(
        screen => screen.includes("命令") && screen.includes("sleep 20") && screen.includes("执行中"),
        STEP_TIMEOUT_MS,
        "bash 工具卡出现且为执行中",
      );
      expect(running).not.toContain("已中断");

      // 工具执行中按 Esc：回合中断，卡片变「已中断」。
      const escAt = Date.now();
      session.write("\x1b");
      const abortedScreen = await session.waitForScreen(
        screen =>
          screen.includes("命令") &&
          screen.includes("已中断") &&
          screen.includes("已中断当前回合。") &&
          screen.includes("输入消息，回车发送…"),
        STEP_TIMEOUT_MS,
        "Esc 后工具卡变「已中断」+ 提示行 + 回到空闲",
      );
      expect(Date.now() - escAt).toBeLessThan(4000); // 没有等满 sleep 20s
      expect(abortedScreen).toContain("sleep 20");
      expect(abortedScreen).toContain("工具执行已中断（回合被取消）。");
      expect(session.proc.exitCode).toBeNull();

      // 会话链合法：assistant(tool_calls) 后面紧跟补偿记录 tool 消息（ok:false+aborted:true 的落盘）。
      const records = await waitForSessionRecords(sonarHome, list => list.length === 3, "被中断工具回合的 3 条记录");
      expect(records.map(r => r.role)).toEqual(["user", "assistant", "tool"]);
      assertLinearChain(records);
      expect(records[1]?.toolCalls?.[0]).toMatchObject({ id: "call_slow", name: "bash" });
      expect(records[2]).toMatchObject({
        role: "tool",
        name: "bash",
        toolCallId: "call_slow",
        content: "工具执行已中断（回合被取消）。",
      });
      // 回合在工具中断后就结束了：不再发第二次模型请求。
      expect(fake.requests).toHaveLength(1);
      await Bun.sleep(400);
      expect(session.screenText()).not.toContain("不应出现。");

      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 4,
  );

  test(
    "⑥ ask 模式审批等待中按 Esc：卡片变「已取消」，工具不执行，会话补「已中断」占位结果",
    async () => {
      const script: FakeScript = ({ index }) => {
        if (index === 0) {
          return [
            {
              data: toolCallChunk(0, {
                id: "call_never",
                name: "write",
                arguments: JSON.stringify({ path: "never-written.txt", content: "X" }),
              }),
            },
            { data: chatChunk({}, "tool_calls") },
            { text: "[DONE]" },
          ];
        }
        return [
          { data: textChunk("不应出现。") },
          { data: chatChunk({}, "stop") },
          { text: "[DONE]" },
        ];
      };
      const { session, fake, home, sonarHome } = startFixture(script, { permissions: "ask" });
      await waitReady(session);

      await submitLine(session, "写文件");
      await session.waitForScreen(
        screen => screen.includes("允许执行工具 write") && screen.includes("按 y 允许") && screen.includes("never-written.txt"),
        STEP_TIMEOUT_MS,
        "配置 permissions=ask 时直接弹确认卡片",
      );

      session.write("\x1b");
      const cancelled = await session.waitForScreen(
        screen =>
          screen.includes("已取消：当前回合已中断。") &&
          screen.includes("已中断当前回合。") &&
          screen.includes("输入消息，回车发送…"),
        STEP_TIMEOUT_MS,
        "审批中 Esc：卡片已取消 + 回合中断",
      );
      expect(cancelled).not.toContain("已允许执行。");
      expect(existsSync(join(home, "never-written.txt"))).toBe(false);
      expect(fake.requests).toHaveLength(1);

      const records = await waitForSessionRecords(sonarHome, list => list.length === 3, "审批中取消的 3 条记录");
      expect(records.map(r => r.role)).toEqual(["user", "assistant", "tool"]);
      assertLinearChain(records);
      expect(records[2]).toMatchObject({
        name: "write",
        toolCallId: "call_never",
        content: "工具执行已中断（回合被取消）。",
      });

      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 4,
  );
});
