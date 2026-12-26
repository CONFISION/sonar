// ticket 11 验收：`/skills` 列表（项目 + 全局 + 诊断）/ 按需查看全文 / 无技能中文提示 /
// 坏文件不崩 / slash 面板中 `/skills` 已实现可直接执行（真 PTY + @xterm/headless 屏幕断言）。
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  PTY_SUPPORTED,
  PtySession,
  chatChunk,
  startFakeOpenAI,
  textChunk,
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

interface Fixture {
  readonly session: PtySession;
  readonly fake: FakeOpenAI;
  readonly home: string;
  readonly sonarHome: string;
}

function startFixture(script: FakeScript = sequenceScript([])): Fixture {
  const root = mkdtempSync(join(tmpdir(), "sonar-t11-pty-"));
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
        providers: { local: { protocol: "openai", baseUrl: fake.baseUrl, apiKeyEnv: "SONAR_TEST_KEY" } },
        models: { "local-chat": { provider: "local", contextWindow: 128000 } },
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
    const frames: FakeFrame[] = [
      { data: textChunk(answer) },
      { data: chatChunk({}, "stop") },
      { text: "[DONE]" },
    ];
    return frames;
  };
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
  await session.waitForScreen(
    (screen) => screen.includes("再按一次 Ctrl+C 退出"),
    STEP_TIMEOUT_MS,
    "空闲态首次 Ctrl+C 只提示",
  );
  session.write("\x03");
  expect(await session.waitForExit(STEP_TIMEOUT_MS)).toBe(0);
}

const PDF_BODY_MARKER = "PDF_PTY_BODY_MARKER_5b21";
const REVIEW_BODY_MARKER = "REVIEW_PTY_BODY_MARKER_4e77";

/** 写入项目技能（cwd=home → `<home>/.sonar/skills/<name>/SKILL.md`）。 */
function writeProjectSkill(home: string, name: string, content: string): string {
  const dir = join(home, ".sonar", "skills", name);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "SKILL.md");
  writeFileSync(path, content, "utf8");
  return path;
}

function writeGlobalSkill(sonarHome: string, name: string, content: string): string {
  const dir = join(sonarHome, "skills", name);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "SKILL.md");
  writeFileSync(path, content, "utf8");
  return path;
}

describe("TUI `/skills`（PTY 真实终端）", () => {
  test(
    "面板 /skills 已实现（非后续版本）→ Enter 列出项目+全局技能与坏文件诊断；`/skills <名>` 看全文；未知名中文报错",
    async () => {
      const { session, home, sonarHome } = startFixture();
      const pdfPath = writeProjectSkill(
        home,
        "pdf",
        `---\nname: pdf\ndescription: 整理 PDF 文档\n---\n\n# PDF 正文\n\n${PDF_BODY_MARKER}\n`,
      );
      writeGlobalSkill(
        sonarHome,
        "review",
        `---\nname: review\ndescription: 代码审查清单\n---\n\n# 审查正文\n\n${REVIEW_BODY_MARKER}\n`,
      );
      // 坏文件：坏 frontmatter + 缺 SKILL.md 的目录，扫描不应崩溃。
      writeProjectSkill(home, "broken", "没有 frontmatter 的坏文件\n");
      mkdirSync(join(home, ".sonar", "skills", "no-file"), { recursive: true });

      await waitReady(session);

      // slash 面板：输入 /skills 只剩这一条，不显示「后续版本」；Enter 直接执行。
      session.write("/skills");
      const paletteScreen = await waitForScreenWith(
        session,
        (screen) => screen.includes("❯ /skills") && screen.includes("查看与管理技能") && screen.includes("1/1"),
        "/skills 面板行",
      );
      expect(paletteScreen).not.toContain("后续版本");
      session.write("\r");
      const listScreen = await waitForScreenWith(
        session,
        (screen) =>
          screen.includes("已发现技能（共 2 个：项目 1 个、全局 1 个）") &&
          screen.includes("pdf（项目）：整理 PDF 文档") &&
          screen.includes("review（全局）：代码审查清单"),
        "/skills 列表",
      );
      // 坏文件诊断以中文提示展示（不崩、不静默吞掉）。
      expect(listScreen).toContain("技能诊断（共 2 条");
      expect(listScreen).toContain("frontmatter 无效");
      expect(listScreen).toContain("缺少 SKILL.md");

      // `/skills <名称>`：显示来源/路径与 SKILL.md 全文。
      await submitLine(session, "/skills pdf");
      const detailScreen = await waitForScreenWith(
        session,
        (screen) =>
          screen.includes("技能：pdf（项目）") &&
          screen.includes(`路径：${pdfPath}`) &&
          screen.includes(PDF_BODY_MARKER),
        "/skills pdf 全文",
      );
      expect(detailScreen).toContain("整理 PDF 文档");

      // 有技能时 `/tools` 一并列出引擎额外注册的内置 `skill` 工具。
      await submitLine(session, "/tools");
      await waitForScreenWith(
        session,
        (screen) => screen.includes("可用工具（共 7 个）") && screen.includes("skill（内置）"),
        "/tools 列出 skill 工具",
      );

      // 未知技能：中文错误，不崩溃。
      await submitLine(session, "/skills ghost");
      await waitForScreenWith(session, (screen) => screen.includes("未找到技能：ghost"), "/skills 未知名");

      // 坏名称（路径穿越）同样中文报错、不读外部文件。
      await submitLine(session, "/skills ../../etc/passwd");
      await waitForScreenWith(
        session,
        (screen) => screen.includes("非法的技能名"),
        "/skills 路径穿越名",
      );

      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 3,
  );

  test(
    "无技能：`/skills` 中文提示给出放置路径，不报错不崩；随后仍能正常对话（不注入技能目录）",
    async () => {
      const { session, fake } = startFixture(sequenceScript(["好的，我在。"]));
      await waitReady(session);

      await submitLine(session, "/skills");
      const emptyScreen = await waitForScreenWith(
        session,
        (screen) => screen.includes("尚未发现技能") && screen.includes(".sonar/skills"),
        "/skills 无技能提示",
      );
      expect(emptyScreen).toContain("SKILL.md");
      expect(emptyScreen).not.toContain("技能诊断");

      // 后续正常回合：无技能时不注入目录也不报错。
      await submitLine(session, "你好");
      await waitForScreenWith(session, (screen) => screen.includes("好的，我在。"), "普通回合回复");
      expect(fake.requests).toHaveLength(1);
      const body = fake.requests[0] as { messages?: Array<{ role: string; content: string }>; tools?: unknown[] };
      const messages = body.messages ?? [];
      expect(messages.some((message) => message.content.includes("可用技能目录"))).toBe(false);
      expect(messages.some((message) => message.content.includes("SKILL.md"))).toBe(false);
      const toolNames = ((body.tools ?? []) as Array<{ function: { name: string } }>).map((tool) => tool.function.name);
      expect(toolNames).toEqual(["read", "write", "edit", "bash", "glob", "grep"]);

      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 3,
  );

  test(
    "对话回合：技能目录以注入块可见（名称+描述，无全文），请求带 skill 工具；全文不在首请求",
    async () => {
      const { session, fake, home } = startFixture(sequenceScript(["看过目录了。"]));
      writeProjectSkill(
        home,
        "pdf",
        `---\nname: pdf\ndescription: 整理 PDF 文档\n---\n\n# PDF 正文\n\n${PDF_BODY_MARKER}\n`,
      );
      await waitReady(session);

      await submitLine(session, "帮我看看有哪些技能");
      const screen = await waitForScreenWith(
        session,
        (s) => s.includes("看过目录了。") && s.includes("注入块 · 技能目录"),
        "注入块可见（技能目录）",
      );
      // 目录块折叠成摘要行（只有名称+描述，不含正文全文）；Ctrl+O 可展开审计。
      expect(screen).not.toContain(PDF_BODY_MARKER);
      expect(fake.requests).toHaveLength(1);
      const body = fake.requests[0] as {
        messages?: Array<{ role: string; content: string }>;
        tools?: Array<{ function: { name: string } }>;
      };
      const messages = body.messages ?? [];
      const catalog = messages.find((message) => message.content.includes("可用技能目录"));
      expect(catalog).toBeDefined();
      expect(catalog?.content).toContain("pdf");
      expect(catalog?.content).toContain("整理 PDF 文档");
      expect(catalog?.content).not.toContain(PDF_BODY_MARKER);
      // 普通请求消息里不含全文（system 也不是技能）。
      expect(messages.map((message) => message.content).join("\n")).not.toContain(PDF_BODY_MARKER);
      const systemMessages = messages.filter((message) => message.role === "system");
      expect(systemMessages.some((message) => message.content.includes("pdf"))).toBe(false);
      const toolNames = (body.tools ?? []).map((tool) => tool.function.name);
      expect(toolNames).toEqual(["read", "write", "edit", "bash", "glob", "grep", "skill"]);

      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 3,
  );
});
