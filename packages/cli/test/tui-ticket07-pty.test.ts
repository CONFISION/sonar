// ticket 07 验收：提示词三层（SYSTEM / AGENTS / persona）在真实 TUI 里的行为——
// `/system` 所见即所发、注入块可见/可展开、AGENTS 变更下回合追加新块、
// `/persona <名>` 对话开始注入一次、`/reload` 重载人设改动。
// 真 PTY + 本地假 OpenAI 端点 + `@xterm/headless` 屏幕断言。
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
  /** 工作目录 / HOME（项目级 .sonar/、工作区根 AGENTS.md 都在这里）。 */
  readonly home: string;
  /** 独立于 home 的 $SONAR_HOME（全局 SYSTEM.md / AGENTS.md 在这里，避免与项目路径重合）。 */
  readonly sonarHome: string;
}

/** 起一套隔离的运行环境：HOME ≠ SONAR_HOME，便于区分项目级与全局提示词。 */
function startFixture(script: FakeScript): Fixture {
  const root = mkdtempSync(join(tmpdir(), "sonar-t07-pty-"));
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

  const session = new PtySession(home, sonarHome, {}, [process.execPath, CLI_ENTRY]);
  sessions.push(session);
  return { session, fake, home, sonarHome };
}

function textScript(...answers: string[]): FakeScript {
  let index = 0;
  return () => {
    const answer = answers[index] ?? "答复";
    index += 1;
    return [{ data: textChunk(answer) }, { data: chatChunk({}, "stop") }, { text: "[DONE]" }];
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

/** 非运行态双击 Ctrl+C 退出（首次只提示，第二次退出码 0）。 */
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

/** 等待假端点收到第 `count` 个请求（回合真的走到 provider）。 */
async function waitForRequests(fake: FakeOpenAI, count: number): Promise<Record<string, unknown>[]> {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (fake.requests.length >= count) return fake.requests.slice(0, count);
    await Bun.sleep(40);
  }
  throw new Error(`等待假端点请求数达到 ${count} 超时（当前 ${fake.requests.length}）\n${sessions.at(-1)?.screenText() ?? ""}`);
}

interface SessionRecord {
  readonly id: string;
  readonly parentId: string | null;
  readonly role: string;
  readonly content: string;
  readonly kind?: string;
  readonly label?: string;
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

function readSessionRecords(sonarHome: string): SessionRecord[] {
  const files = sessionFiles(sonarHome);
  expect(files.length).toBeGreaterThan(0);
  const records: SessionRecord[] = [];
  for (const file of files) {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (line.trim().length === 0) continue;
      records.push(JSON.parse(line) as SessionRecord);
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
    current = readSessionRecords(sonarHome);
    if (predicate(current)) return current;
    await Bun.sleep(40);
  }
  throw new Error(`等待会话记录条件超时：${description}\n当前记录：${JSON.stringify(current)}`);
}

/** 请求体 messages → `{role, content}` 简表（便于断言上下文顺序）。 */
function messagePairs(body: Record<string, unknown>): Array<{ role: string; content: string }> {
  const messages = (body["messages"] as Array<Record<string, unknown>> | undefined) ?? [];
  return messages.map((message) => ({
    role: String(message["role"]),
    content: typeof message["content"] === "string" ? message["content"] : JSON.stringify(message["content"]),
  }));
}

describe.skipIf(!PTY_SUPPORTED)("ticket 07：TUI 提示词三层（真 PTY）", () => {
  test(
    "/system 所见即所发：项目覆盖全局 → 删项目回退全局 → 都无提示未配置且请求无 system",
    async () => {
      const { session, fake, home, sonarHome } = startFixture(textScript("答一", "答二", "答三"));
      const projectSystem = "项目 SYSTEM 原文：第一行\n第二行：声呐 𝄞 文本\n";
      const globalSystem = "全局 SYSTEM 原文：回退用\n";
      mkdirSync(join(home, ".sonar"), { recursive: true });
      writeFileSync(join(home, ".sonar", "SYSTEM.md"), projectSystem, "utf8");
      writeFileSync(join(sonarHome, "SYSTEM.md"), globalSystem, "utf8");

      await waitReady(session);

      // 1) 项目 SYSTEM 存在：/system 显示项目原文，不显示全局原文。
      await submitLine(session, "/system");
      const shownProject = await session.waitForScreen(
        screen => screen.includes("项目 SYSTEM 原文：第一行") && screen.includes("第二行：声呐 𝄞 文本"),
        STEP_TIMEOUT_MS,
        "/system 显示项目 SYSTEM 原文",
      );
      expect(shownProject).not.toContain("全局 SYSTEM 原文：回退用");
      // 显示块与 SYSTEM.md 原文逐行等值：首个内容行就是原文首行，无任何额外前缀/header 行。
      const projectLines = projectSystem.split("\n").filter((line) => line.length > 0);
      const shownLines = shownProject.split("\n");
      const taglineIndex = shownLines.findIndex((line) => line.includes("自主可控的 coding harness"));
      expect(taglineIndex).toBeGreaterThanOrEqual(0);
      const statusIndex = shownLines.findIndex(
        (line, index) => index > taglineIndex && line.includes("◈ 声呐") && line.includes("模型"),
      );
      expect(statusIndex).toBeGreaterThan(taglineIndex);
      const blockRows = shownLines
        .slice(taglineIndex + 1, statusIndex)
        .filter((line) => line.trim().length > 0);
      expect(blockRows).toEqual(projectLines);
      expect(shownProject).not.toContain("SYSTEM:");

      await submitLine(session, "第一问");
      await session.waitForScreen(screen => screen.includes("答一"), STEP_TIMEOUT_MS, "第一回合回复");
      await waitForRequests(fake, 1);
      const firstBody = fake.requests[0]!;
      expect(messagePairs(firstBody)).toEqual([
        { role: "system", content: projectSystem },
        { role: "user", content: "第一问" },
      ]);
      // 所见即所发：请求里的 system 与文件逐字节一致。
      expect(messagePairs(firstBody)[0]?.content).toBe(readFileSync(join(home, ".sonar", "SYSTEM.md"), "utf8"));

      // 2) 删掉项目 SYSTEM：/system 回退显示全局原文；下一回合请求 system 也回退全局原文。
      rmSync(join(home, ".sonar", "SYSTEM.md"));
      await submitLine(session, "/system");
      await session.waitForScreen(
        screen => screen.includes("全局 SYSTEM 原文：回退用"),
        STEP_TIMEOUT_MS,
        "/system 回退显示全局 SYSTEM 原文",
      );
      await submitLine(session, "第二问");
      await session.waitForScreen(screen => screen.includes("答二"), STEP_TIMEOUT_MS, "第二回合回复");
      await waitForRequests(fake, 2);
      // 上下文来源 = 会话已有记录 + 新用户输入；system 每回合按当前 SYSTEM.md 重新解析。
      expect(messagePairs(fake.requests[1]!)).toEqual([
        { role: "system", content: globalSystem },
        { role: "user", content: "第一问" },
        { role: "assistant", content: "答一" },
        { role: "user", content: "第二问" },
      ]);

      // 3) 项目与全局都没有 SYSTEM：/system 明确提示「未配置 SYSTEM」；请求体无 system 字段。
      rmSync(join(sonarHome, "SYSTEM.md"));
      await submitLine(session, "/system");
      await session.waitForScreen(
        screen => screen.includes("未配置 SYSTEM"),
        STEP_TIMEOUT_MS,
        "/system 提示未配置 SYSTEM",
      );
      await submitLine(session, "第三问");
      await session.waitForScreen(screen => screen.includes("答三"), STEP_TIMEOUT_MS, "第三回合回复");
      await waitForRequests(fake, 3);
      const thirdPairs = messagePairs(fake.requests[2]!);
      expect(thirdPairs.some((pair) => pair.role === "system")).toBe(false);
      expect(thirdPairs).toEqual([
        { role: "user", content: "第一问" },
        { role: "assistant", content: "答一" },
        { role: "user", content: "第二问" },
        { role: "assistant", content: "答二" },
        { role: "user", content: "第三问" },
      ]);

      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 6,
  );

  test(
    "AGENTS 自动注入：全局先→工作区根后、注入块可见可展开、不扫子目录、改动下回合追加新块且旧块保留",
    async () => {
      const { session, fake, home, sonarHome } = startFixture(textScript("第一答复", "第二答复"));
      const globalAgents = "全局约定：先看全局。\n";
      const workspaceV1 = "工作区约定 V1：改完跑测试。\n";
      writeFileSync(join(sonarHome, "AGENTS.md"), globalAgents, "utf8");
      writeFileSync(join(home, "AGENTS.md"), workspaceV1, "utf8");
      mkdirSync(join(home, ".sonar"), { recursive: true });
      writeFileSync(join(home, ".sonar", "AGENTS.md"), "不该读的 .sonar/AGENTS.md\n", "utf8");
      mkdirSync(join(home, "sub"), { recursive: true });
      writeFileSync(join(home, "sub", "AGENTS.md"), "不该读的子目录 AGENTS.md\n", "utf8");

      await waitReady(session);
      await submitLine(session, "第一问");
      const firstScreen = await session.waitForScreen(
        screen =>
          screen.includes("注入块 · AGENTS.md（全局）") &&
          screen.includes("注入块 · AGENTS.md（工作区）") &&
          screen.includes("第一答复"),
        STEP_TIMEOUT_MS,
        "两个 AGENTS 注入块可见 + 第一回合回复",
      );
      // 默认折叠：注入块正文不直接铺在屏幕上，但块本身可见（标签 + 行数 + 展开提示）。
      expect(firstScreen).toContain("Ctrl+O 展开");
      expect(firstScreen).not.toContain("全局约定：先看全局。");

      // 请求体：system（首次运行默认模板）之后是全局 AGENTS → 工作区 AGENTS → 用户消息（非 system）。
      await waitForRequests(fake, 1);
      const firstPairs = messagePairs(fake.requests[0]!);
      expect(firstPairs.slice(1)).toEqual([
        { role: "user", content: globalAgents },
        { role: "user", content: workspaceV1 },
        { role: "user", content: "第一问" },
      ]);
      expect(firstPairs[0]?.role).toBe("system");
      const firstSerialized = JSON.stringify(fake.requests[0]);
      expect(firstSerialized).not.toContain("不该读的");
      expect(firstSerialized).not.toContain("不该读的子目录");

      // Ctrl+O 展开：注入原文逐行可见（透明审计），目录/子目录诱饵始终不出现。
      session.write("\x0f");
      const expanded = await session.waitForScreen(
        screen =>
          screen.includes("全局约定：先看全局。") &&
          screen.includes("工作区约定 V1：改完跑测试。") &&
          screen.includes("Ctrl+O 折叠"),
        STEP_TIMEOUT_MS,
        "Ctrl+O 展开注入块原文",
      );
      expect(expanded).not.toContain("不该读的 .sonar/AGENTS.md");
      expect(expanded).not.toContain("不该读的子目录 AGENTS.md");

      // 收回折叠，改工作区 AGENTS，下一回合前自动追加新注入块（旧块保留）。
      session.write("\x0f");
      await session.waitForScreen(
        screen => screen.includes("Ctrl+O 展开") && !screen.includes("全局约定：先看全局。"),
        STEP_TIMEOUT_MS,
        "再次 Ctrl+O 折叠注入块",
      );
      const workspaceV2 = "工作区约定 V2：新增了 lint。\n";
      writeFileSync(join(home, "AGENTS.md"), workspaceV2, "utf8");
      await submitLine(session, "第二问");
      await session.waitForScreen(screen => screen.includes("第二答复"), STEP_TIMEOUT_MS, "第二回合回复");
      await waitForRequests(fake, 2);

      const secondPairs = messagePairs(fake.requests[1]!);
      expect(secondPairs.map((pair) => pair.content)).toEqual([
        secondPairs[0]!.content, // system（默认模板）
        globalAgents,
        workspaceV1,
        "第一问",
        "第一答复",
        workspaceV2,
        "第二问",
      ]);
      expect(secondPairs[0]?.role).toBe("system");

      // 会话树：注入块 append-only（旧 V1 保留，新 V2 追加），role=injected 不是 system。
      const records = await waitForSessionRecords(
        sonarHome,
        list => list.filter((record) => record.role === "assistant").length === 2,
        "两回合的会话记录",
      );
      expect(records.map((record) => record.role)).toEqual([
        "injected",
        "injected",
        "user",
        "assistant",
        "injected",
        "user",
        "assistant",
      ]);
      expect(records[0]).toMatchObject({ kind: "agents", label: "AGENTS.md（全局）", content: globalAgents });
      expect(records[1]).toMatchObject({ kind: "agents", label: "AGENTS.md（工作区）", content: workspaceV1 });
      expect(records[4]).toMatchObject({ kind: "agents", label: "AGENTS.md（工作区）", content: workspaceV2 });
      expect(records.every((record) => record.role !== "system")).toBe(true);

      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 8,
  );

  test(
    "/persona <名> 仅项目级、对话开始注入一次；/reload 重载人设改动生效（旧块保留）；非法/缺失名报中文错不崩",
    async () => {
      const { session, fake, home, sonarHome } = startFixture(textScript("第一答复", "第二答复"));
      const personaV1 = "人设 V1：你叫爱丽丝，说话简短。\n";
      const personaV2 = "人设 V2：你叫爱丽丝二世，说话活泼。\n";
      mkdirSync(join(home, ".sonar", "personas"), { recursive: true });
      writeFileSync(join(home, ".sonar", "personas", "alice.md"), personaV1, "utf8");
      // 全局同名 persona 不应生效（人设不设全局/默认）。
      mkdirSync(join(sonarHome, "personas"), { recursive: true });
      writeFileSync(join(sonarHome, "personas", "alice.md"), "全局人设不该加载\n", "utf8");

      await waitReady(session);

      // 未选人设时 /reload 只给提示、不崩。
      await submitLine(session, "/reload");
      await session.waitForScreen(screen => screen.includes("未选择人设"), STEP_TIMEOUT_MS, "/reload 未选择人设提示");

      // 非法名 / 不存在名：中文错误提示，不崩、不退出。
      await submitLine(session, "/persona ../evil");
      await session.waitForScreen(screen => screen.includes("非法的人设名称"), STEP_TIMEOUT_MS, "非法人设名中文报错");
      await submitLine(session, "/persona missing");
      await session.waitForScreen(screen => screen.includes("人设不存在"), STEP_TIMEOUT_MS, "人设不存在中文报错");
      expect(await session.screenText()).toContain("输入消息，回车发送…");

      // 选项目人设（无默认：必须显式选）。
      await submitLine(session, "/persona alice");
      await session.waitForScreen(screen => screen.includes("已选择人设：alice"), STEP_TIMEOUT_MS, "选定人设提示");

      await submitLine(session, "我是谁");
      await session.waitForScreen(
        screen => screen.includes("注入块 · 人设：alice") && screen.includes("第一答复"),
        STEP_TIMEOUT_MS,
        "对话开始注入一次人设块可见 + 第一回合回复",
      );
      await waitForRequests(fake, 1);
      const firstPairs = messagePairs(fake.requests[0]!);
      expect(firstPairs.slice(1)).toEqual([
        { role: "user", content: personaV1 },
        { role: "user", content: "我是谁" },
      ]);
      expect(JSON.stringify(fake.requests[0])).not.toContain("全局人设不该加载");
      await waitForSessionRecords(
        sonarHome,
        list => list.filter((record) => record.role === "assistant").length === 1,
        "第一回合会话记录",
      );
      const afterFirst = readSessionRecords(sonarHome);
      expect(afterFirst.map((record) => record.role)).toEqual(["injected", "user", "assistant"]);
      expect(afterFirst[0]).toMatchObject({ kind: "persona", label: "人设：alice", content: personaV1 });

      // 编辑人设后 /reload：追加新注入块（旧块保留），下一回合请求带最新人设。
      writeFileSync(join(home, ".sonar", "personas", "alice.md"), personaV2, "utf8");
      await submitLine(session, "/reload");
      const reloadedScreen = await session.waitForScreen(
        screen => screen.includes("已重载人设：alice") && screen.includes("注入块 · 人设：alice"),
        STEP_TIMEOUT_MS,
        "/reload 重载人设并展示新注入块",
      );
      expect(reloadedScreen).not.toContain(personaV2); // 默认折叠，Ctrl+O 展开可见

      // Ctrl+O 展开新注入块：看到 V2 原文。
      session.write("\x0f");
      await session.waitForScreen(
        screen => screen.includes("人设 V2：你叫爱丽丝二世，说话活泼。"),
        STEP_TIMEOUT_MS,
        "展开 /reload 注入块",
      );

      await submitLine(session, "再说一次");
      await session.waitForScreen(screen => screen.includes("第二答复"), STEP_TIMEOUT_MS, "第二回合回复");
      await waitForRequests(fake, 2);
      const secondPairs = messagePairs(fake.requests[1]!);
      const contents = secondPairs.map((pair) => pair.content);
      expect(contents).toContain(personaV1);
      expect(contents).toContain(personaV2);
      // 顺序：旧人设 V1 → 第一轮问答 → 新注入 V2 → 新问题（append-only，不重复注入）。
      expect(contents.indexOf(personaV1)).toBeLessThan(contents.indexOf("我是谁"));
      expect(contents.indexOf(personaV2)).toBeGreaterThan(contents.indexOf("第一答复"));
      expect(contents.indexOf(personaV2)).toBeLessThan(contents.indexOf("再说一次"));
      expect(contents.filter((content) => content === personaV1)).toHaveLength(1);
      expect(secondPairs.every((pair) => pair.role !== "system" || pair.content.length > 0)).toBe(true);
      expect(secondPairs.some((pair) => pair.role === "system" && pair.content.includes("人设"))).toBe(false);

      const finalRecords = await waitForSessionRecords(
        sonarHome,
        list => list.filter((record) => record.role === "assistant").length === 2,
        "第二回合会话记录",
      );
      const personaRecords = finalRecords.filter((record) => record.role === "injected" && record.kind === "persona");
      expect(personaRecords.map((record) => record.content)).toEqual([personaV1, personaV2]);

      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 10,
  );
});
