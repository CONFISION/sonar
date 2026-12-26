// PTY 集成测试：需要在 POSIX 系统且 PATH 中有 python3（Windows 或缺少 python3 时整组跳过）。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PTY_SUPPORTED, PtySession } from "./tui-pty-harness.ts";

const CLI_ENTRY = resolve(import.meta.dir, "../src/main.ts");
const STARTUP_TIMEOUT_MS = 12_000;
const STEP_TIMEOUT_MS = 6_000;
// 骨架用例不关心模型回合：provider 故意指向本机「肯定没人在听」的端口（loopback 连接立刻被拒），
// 避免 8080 恰好被本机其它服务占用时把回车后的回合拖住、干扰「占位文案恢复」断言。
const REFUSED_ENDPOINT = "http://127.0.0.1:9/v1";

let tempRoot = "";
let home = "";
let sonarHome = "";
let sessions: PtySession[] = [];

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-tui-pty-"));
  home = join(tempRoot, "home");
  sonarHome = join(home, ".sonar");
  mkdirSync(sonarHome, { recursive: true });
  writeFileSync(
    join(sonarHome, "config.json"),
    JSON.stringify(
      {
        model: "local-chat",
        providers: { local: { protocol: "openai", baseUrl: REFUSED_ENDPOINT, apiKeyEnv: "SONAR_TEST_KEY" } },
        models: { "local-chat": { provider: "local", contextWindow: 128000 } },
      },
      null,
      2,
    ),
    "utf8",
  );
});

afterEach(async () => {
  for (const session of sessions) await session.close();
  sessions = [];
  rmSync(tempRoot, { recursive: true, force: true });
});

function startSonarInPty(extraEnv: Record<string, string | undefined> = {}): PtySession {
  const session = new PtySession(home, sonarHome, extraEnv, [process.execPath, CLI_ENTRY]);
  sessions.push(session);
  return session;
}

async function waitReady(session: PtySession): Promise<string> {
  return session.waitForScreen(
    screen => screen.includes("◈ 声呐") && screen.includes("输入消息，回车发送…") && screen.includes("╭"),
    STARTUP_TIMEOUT_MS,
    "全屏中文界面骨架启动（品牌 + 输入框占位 + 边框）",
  );
}

/** ticket 05 的 Ctrl+C 语义：非运行态首次只提示、不退出；双击（时间窗内）才以退出码 0 退出。 */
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

describe.skipIf(!PTY_SUPPORTED)("sonar 全屏 TUI（真实 PTY + 终端模拟器解析屏幕）", () => {
  test(
    "启动显示中文界面骨架：品牌区 / 空白 transcript / 状态行 / 输入框",
    async () => {
      const session = startSonarInPty();
      const screen = await waitReady(session);

      // 品牌区（品牌 glyph 占位 + 中文名 + 说明）
      expect(screen).toContain("◈ 声呐");
      expect(screen).toContain("自主可控的 coding harness");

      // 状态行：titanium token 着色（由渲染后的屏幕文本验证字段；颜色由主题单测验证）
      const statusLine = await session.waitForLine(
        line => line.includes("声呐") && line.includes("模型") && line.includes("local-chat"),
        2000,
        "状态行（品牌/模型/路径/会话名）",
      );
      expect(statusLine).toContain("新会话");
      expect(statusLine).toContain("~");

      // 输入框：圆角边框 + 光标占位符 + 中文占位文案
      const composerTop = await session.waitForLine(line => line.includes("╭") && line.includes("╮"), 2000, "输入框上边框");
      expect(composerTop.startsWith("╭")).toBe(true);
      const composerText = await session.waitForLine(
        line => line.includes("│") && line.includes("❯") && line.includes("输入消息，回车发送…"),
        2000,
        "输入框内容行",
      );
      expect(composerText).toContain("│");
      expect(composerText).toContain("输入消息，回车发送…");
      expect(await session.waitForLine(line => line.includes("╰") && line.includes("╯"), 2000, "输入框下边框")).toContain(
        "╰",
      );

      // transcript 初始为空白（还没有任何用户回显）
      expect(screen).not.toContain("你：");

      // 全屏：TermBackend fullscreen 走 alternate screen。
      expect(session.term.buffer.active.type).toBe("alternate");

      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS,
  );

  test(
    "默认符号集（不设 SONAR_SYMBOLS）走 nerd 路径，中文骨架仍完整渲染",
    async () => {
      const session = startSonarInPty({ SONAR_SYMBOLS: undefined });
      const screen = await waitReady(session);
      expect(screen).toContain("◈ 声呐");
      expect(screen).toContain("自主可控的 coding harness");
      expect(screen).toContain("模型");
      expect(screen).toContain("local-chat");
      expect(screen).toContain("新会话");
      expect(screen).toContain("输入消息，回车发送…");
      // nerd preset 的状态行分隔符 / 光标 glyph（PUA 码位）确实被选用了。
      expect(screen).toContain("\ue0b1");
      expect(screen).toContain("\uf054");
      expect(session.term.buffer.active.type).toBe("alternate");

      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS,
  );

  test(
    "输入、←/→/Home/End 光标移动、回车回显到 transcript",
    async () => {
      const session = startSonarInPty();
      await waitReady(session);

      // 输入 abc
      session.write("abc");
      await session.waitForLine(line => line.includes("❯ abc"), STEP_TIMEOUT_MS, "输入 abc 后的输入框内容");

      // ← 光标左移一格，再输入 X => abXc
      session.write("\x1b[D");
      session.write("X");
      await session.waitForLine(line => line.includes("abXc"), STEP_TIMEOUT_MS, "← 后插入 X 得到 abXc");

      // → 光标右移一格到末尾，再输入 Y => abXcY
      session.write("\x1b[C");
      session.write("Y");
      await session.waitForLine(line => line.includes("abXcY"), STEP_TIMEOUT_MS, "→ 后插入 Y 得到 abXcY");

      // Home 跳到行首，再输入 1 => 1abXcY
      session.write("\x1b[H");
      session.write("1");
      await session.waitForLine(line => line.includes("1abXcY"), STEP_TIMEOUT_MS, "Home 后插入 1 得到 1abXcY");

      // End 跳到行尾，再输入 ! => 1abXcY!
      session.write("\x1b[F");
      session.write("!");
      await session.waitForLine(line => line.includes("1abXcY!"), STEP_TIMEOUT_MS, "End 后插入 ! 得到 1abXcY!");

      // 回车：回显到 transcript，输入框清空并重新显示占位文案
      session.write("\r");
      const echoLine = await session.waitForLine(line => line.includes("你：1abXcY!"), STEP_TIMEOUT_MS, "回车后 transcript 回显");
      expect(echoLine).toContain("你：1abXcY!");
      await session.waitForScreen(
        screen =>
          screen.includes("输入消息，回车发送…") &&
          !screen
            .split("\n")
            .some(line => line.includes("❯") && line.includes("1abXcY!")),
        STEP_TIMEOUT_MS,
        "回车后输入框清空并回到占位文案",
      );

      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 4,
  );

  test(
    "退出清理：Ctrl+C 退出码 0，离开 alternate screen 且不残留界面",
    async () => {
      const session = startSonarInPty();
      await waitReady(session);
      expect(session.term.buffer.active.type).toBe("alternate");

      // 首次 Ctrl+C：不退出（只提示）；进程仍在 alternate screen 里。
      session.write("\x03");
      await session.waitForScreen(
        screen => screen.includes("再按一次 Ctrl+C 退出"),
        STEP_TIMEOUT_MS,
        "首次 Ctrl+C 只显示再次确认提示",
      );
      expect(session.proc.exitCode).toBeNull();
      expect(session.term.buffer.active.type).toBe("alternate");
      // 双击（窗口内第二下）才退出，退出码 0。
      session.write("\x03");
      expect(await session.waitForExit(STEP_TIMEOUT_MS)).toBe(0);
      await session.flush();

      // 终端被恢复：退出 alternate screen，普通屏幕不残留 TUI 画面。
      expect(session.term.buffer.active.type).toBe("normal");
      expect(session.screenText().trim()).toBe("");
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS,
  );
});
