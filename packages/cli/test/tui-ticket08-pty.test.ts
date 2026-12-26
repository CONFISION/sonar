// ticket 08 验收：会话树操作（真 PTY + 本地假 OpenAI 端点 + @xterm/headless 屏幕断言）：
// /new /resume /session /fork /tree /rename /export /copy 与 `sonar --resume` 启动恢复。
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, type Dirent } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BRANCH_PENDING_TOOL_CONTENT } from "@sonar/core";
import {
  PTY_SUPPORTED,
  PtySession,
  chatChunk,
  startFakeOpenAI,
  textChunk,
  toolCallChunk,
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

function startFixture(script: FakeScript, extraArgs: readonly string[] = []): Fixture {
  const root = mkdtempSync(join(tmpdir(), "sonar-t08-pty-"));
  roots.push(root);
  const home = join(root, "home");
  const sonarHome = join(root, "sonar-home");
  mkdirSync(home, { recursive: true });
  mkdirSync(sonarHome, { recursive: true });
  // 确保 /copy 走 OSC 52（无平台图形剪贴板环境）。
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
  return { session: makePty(home, sonarHome, extraArgs), fake, home, sonarHome };
}

function makePty(home: string, sonarHome: string, extraArgs: readonly string[] = []): PtySession {
  const session = new PtySession(
    home,
    sonarHome,
    { DISPLAY: undefined, WAYLAND_DISPLAY: undefined },
    [process.execPath, CLI_ENTRY, ...extraArgs],
  );
  sessions.push(session);
  return session;
}

function textScript(...answers: string[]): FakeScript {
  let index = 0;
  return () => {
    const answer = answers[index] ?? "答复";
    index += 1;
    return [{ data: textChunk(answer) }, { data: chatChunk({}, "stop") }, { text: "[DONE]" }];
  };
}

function echoScript(): FakeScript {
  return ({ body }) => {
    const last = lastUserContent(body);
    return [{ data: textChunk(`答复:${last}`) }, { data: chatChunk({}, "stop") }, { text: "[DONE]" }];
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
  throw new Error(`等待假端点请求数达到 ${count} 超时（当前 ${fake.requests.length}）\n${sessions.at(-1)?.screenText() ?? ""}`);
}

interface SessionRecord {
  readonly id: string;
  readonly parentId: string | null;
  readonly role: string;
  readonly content: string;
  readonly ok?: boolean;
  readonly aborted?: boolean;
  readonly name?: string;
  readonly toolCallId?: string;
  readonly kind?: string;
  readonly label?: string;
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
  return found.sort();
}

function readRecords(file: string): SessionRecord[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as SessionRecord);
}

async function waitForSessionFiles(
  sonarHome: string,
  predicate: (files: readonly string[]) => boolean,
  description: string,
): Promise<string[]> {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  let current: string[] = [];
  while (Date.now() < deadline) {
    current = sessionFiles(sonarHome);
    if (predicate(current)) return current;
    await Bun.sleep(40);
  }
  throw new Error(`等待会话文件条件超时：${description}\n当前文件：${JSON.stringify(current)}`);
}

async function waitForRecords(
  file: string,
  predicate: (records: readonly SessionRecord[]) => boolean,
  description: string,
): Promise<SessionRecord[]> {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  let current: SessionRecord[] = [];
  while (Date.now() < deadline) {
    try {
      current = readRecords(file);
      if (predicate(current)) return current;
    } catch {
      // 文件还没落盘。
    }
    await Bun.sleep(40);
  }
  throw new Error(`等待会话记录条件超时：${description}\n当前记录：${JSON.stringify(current)}`);
}

function sessionIdOf(file: string): string {
  return (file.split("/").pop() ?? "").replace(/\.jsonl$/, "");
}

function lastUserContent(body: Record<string, unknown>): string {
  const messages = (body["messages"] as Array<Record<string, unknown>> | undefined) ?? [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message["role"] === "user" && typeof message["content"] === "string") return message["content"] as string;
  }
  return "";
}

interface SimplifiedMessage {
  readonly role: string;
  readonly content: string;
  readonly toolCallId?: string;
  readonly toolCalls?: unknown;
}

/** 请求体 messages → 非 system 消息简表（保留 toolCallId / toolCalls 便于断言工具链顺序）。 */
function nonSystemMessages(body: Record<string, unknown>): SimplifiedMessage[] {
  const messages = (body["messages"] as Array<Record<string, unknown>> | undefined) ?? [];
  return messages
    .filter((message) => message["role"] !== "system")
    .map((message) => ({
      role: String(message["role"]),
      content: typeof message["content"] === "string" ? (message["content"] as string) : JSON.stringify(message["content"]),
      ...(message["tool_call_id"] !== undefined ? { toolCallId: String(message["tool_call_id"]) } : {}),
      ...(message["toolCallId"] !== undefined ? { toolCallId: String(message["toolCallId"]) } : {}),
      ...(message["tool_calls"] !== undefined ? { toolCalls: message["tool_calls"] } : {}),
      ...(message["toolCalls"] !== undefined ? { toolCalls: message["toolCalls"] } : {}),
    }));
}

/** 去掉折行/边框字符后比对长路径（终端 120 列会把长路径折行显示）。 */
function compactScreen(screen: string): string {
  return screen.replace(/[\s┃│]+/g, "");
}

/** 从屏幕文本里取会话 ID（/session 输出里的 `会话 ID：s-...`）。 */
function extractSessionId(screen: string): string | undefined {
  const match = /会话 ID：(s-[A-Za-z0-9._-]+)/.exec(screen);
  return match?.[1];
}

describe.skipIf(!PTY_SUPPORTED)("ticket 08：TUI 会话树命令（真 PTY）", () => {
  test(
    "/session /rename /export /copy + 非法参数中文提示不崩",
    async () => {
      const { session, sonarHome } = startFixture(textScript("答复一"));
      await waitReady(session);

      // 空会话的 /copy、/rename 无参、/session：中文提示不崩
      await submitLine(session, "/copy");
      await session.waitForScreen(
        screen => screen.includes("当前会话还没有可复制的助手回复"),
        STEP_TIMEOUT_MS,
        "空会话 /copy 中文提示",
      );
      await submitLine(session, "/rename");
      await session.waitForScreen(screen => screen.includes("用法：/rename"), STEP_TIMEOUT_MS, "空标题 /rename 用法提示");
      await submitLine(session, "/resume s-not-exist");
      await session.waitForScreen(
        screen => screen.includes("未找到会话") && screen.includes("s-not-exist"),
        STEP_TIMEOUT_MS,
        "/resume 不存在 id 中文报错",
      );
      await submitLine(session, "/tree ghost");
      await session.waitForScreen(
        screen => screen.includes("未找到节点") && screen.includes("ghost"),
        STEP_TIMEOUT_MS,
        "/tree 不存在节点中文报错",
      );
      await submitLine(session, "/fork ghost");
      await session.waitForScreen(
        screen => screen.includes("未找到节点") && screen.includes("ghost"),
        STEP_TIMEOUT_MS,
        "/fork 不存在节点中文报错",
      );
      await submitLine(session, "/session");
      const initialInfo = await session.waitForScreen(
        screen => screen.includes("会话 ID：") && screen.includes("文件路径：") && screen.includes("消息数：0"),
        STEP_TIMEOUT_MS,
        "空会话 /session 信息",
      );
      const sessionId = extractSessionId(initialInfo);
      expect(sessionId).toBeDefined();
      expect(initialInfo).toContain("标题：（未命名）");
      expect(initialInfo).toContain("当前节点：（空）");
      expect(initialInfo).toContain("输入消息，回车发送…");

      // 一轮对话
      await submitLine(session, "第一问");
      await session.waitForScreen(screen => screen.includes("答复一"), STEP_TIMEOUT_MS, "第一回合回复");
      const files = sessionFiles(sonarHome);
      expect(files).toHaveLength(1);
      const file = files[0]!;
      expect(sessionIdOf(file)).toBe(sessionId!);
      const records = readRecords(file);
      expect(records.map((record) => record.role)).toEqual(["user", "assistant"]);

      // /session：消息数/当前节点/路径正确
      await submitLine(session, "/session");
      const infoAfter = await session.waitForScreen(
        screen =>
          screen.includes(`会话 ID：${sessionId}`) &&
          compactScreen(screen).includes(compactScreen(file)) &&
          screen.includes("消息数：2（当前分支 2 条）") &&
          screen.includes(`当前节点：${records[1]!.id}`),
        STEP_TIMEOUT_MS,
        "对话后 /session 信息含路径/消息数/当前节点",
      );
      expect(infoAfter).toContain("分支叶子：1 个");

      // /rename：写独立元数据，状态行与 /session 显示标题；消息文件逐字节不变
      const beforeRenameBytes = readFileSync(file);
      await submitLine(session, "/rename 验收会话");
      await session.waitForScreen(
        screen => screen.includes("会话已重命名：验收会话"),
        STEP_TIMEOUT_MS,
        "/rename 成功提示",
      );
      const renamedScreen = await session.waitForScreen(
        screen =>
          screen.split("\n").some(line => line.includes("local-chat") && line.includes("验收会话")),
        STEP_TIMEOUT_MS,
        "状态行显示会话标题",
      );
      expect(renamedScreen).toContain("验收会话");
      // 消息文件一个字节都没动；元数据文件独立
      expect(readFileSync(file).equals(beforeRenameBytes)).toBe(true);
      expect(readRecords(file).map((record) => record.role)).toEqual(["user", "assistant"]);
      await submitLine(session, "/session");
      await session.waitForScreen(
        screen => screen.includes("标题：验收会话") && screen.includes(`会话 ID：${sessionId}`),
        STEP_TIMEOUT_MS,
        "/session 显示重命名后的标题",
      );

      // /export 指定路径：文件内容含 user/assistant 记录
      const exportPath = join(sonarHome, "..", "exports-out", "my-export.md");
      await submitLine(session, `/export ${exportPath}`);
      await session.waitForScreen(
        screen => screen.includes("已导出当前分支（2 条消息）"),
        STEP_TIMEOUT_MS,
        "/export 指定路径成功提示",
      );
      expect(existsSync(exportPath)).toBe(true);
      const exported = readFileSync(exportPath, "utf8");
      expect(exported).toContain("# 声呐会话导出：验收会话");
      expect(exported).toContain(`会话 ID：${sessionId}`);
      expect(exported).toContain("## 用户");
      expect(exported).toContain("第一问");
      expect(exported).toContain("## 助手");
      expect(exported).toContain("答复一");
      // 导出文件不含 system prompt 原文/隐藏提示词
      expect(exported).not.toContain("SYSTEM");
      expect(exported).not.toContain("system");

      // /export 无参数：默认写到数据目录 exports/ 下
      await submitLine(session, "/export");
      await session.waitForScreen(
        screen =>
          (screen.match(/已导出当前分支/g)?.length ?? 0) >= 2 && compactScreen(screen).includes("data/exports"),
        STEP_TIMEOUT_MS,
        "/export 默认路径成功提示",
      );
      const exportsDir = join(sonarHome, "data", "exports");
      const walkFiles = (dir: string): string[] => {
        const found: string[] = [];
        const walk = (current: string): void => {
          let entries: Dirent[];
          try {
            entries = readdirSync(current, { withFileTypes: true });
          } catch {
            return;
          }
          for (const entry of entries) {
            const full = join(current, entry.name);
            if (entry.isDirectory()) walk(full);
            else found.push(full);
          }
        };
        walk(dir);
        return found;
      };
      const defaultExportFiles = walkFiles(exportsDir);
      expect(defaultExportFiles).toHaveLength(1);
      expect(readFileSync(defaultExportFiles[0]!, "utf8")).toContain("答复一");

      // /copy：OSC 52 输出被 PTY 原始流捕获（内容 base64 等于最后一条助手回复）
      const rawBefore = session.rawOutput().length;
      await submitLine(session, "/copy");
      await session.waitForScreen(
        screen => screen.includes("已复制最后一条助手回复到剪贴板"),
        STEP_TIMEOUT_MS,
        "/copy 成功提示",
      );
      if (process.platform !== "darwin") {
        const delta = session.rawOutput().slice(rawBefore);
        const encoded = Buffer.from("答复一", "utf8").toString("base64");
        expect(delta).toContain(`\x1b]52;c;${encoded}\x07`);
      }
      // 不崩，仍可继续输入
      expect(await session.screenText()).toContain("输入消息，回车发送…");
      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 15,
  );

  test(
    "/fork 开新分支 + /tree 展示并跳转任意节点：parentId/上下文只含所选分支、旧分支保留、append-only",
    async () => {
      const { session, fake, sonarHome } = startFixture(echoScript());
      await waitReady(session);

      await submitLine(session, "第一问");
      await session.waitForScreen(screen => screen.includes("答复:第一问"), STEP_TIMEOUT_MS, "第一回合");
      await submitLine(session, "第二问");
      await session.waitForScreen(screen => screen.includes("答复:第二问"), STEP_TIMEOUT_MS, "第二回合");
      await waitForRequests(fake, 2);
      const file = sessionFiles(sonarHome)[0]!;
      const records = await waitForRecords(
        file,
        list => list.length === 4 && list[3]?.role === "assistant",
        "两回合 4 条记录",
      );
      const [q1, a1, q2, a2] = records as [SessionRecord, SessionRecord, SessionRecord, SessionRecord];
      expect([q1.role, a1.role, q2.role, a2.role]).toEqual(["user", "assistant", "user", "assistant"]);

      // /tree 无参：展示整棵树（节点 id / 角色 / 当前节点标记）
      await submitLine(session, "/tree");
      const treeScreen = await session.waitForScreen(
        screen =>
          screen.includes("会话树") &&
          screen.includes(q1.id) &&
          screen.includes(a1.id) &&
          screen.includes(q2.id) &&
          screen.includes(a2.id) &&
          screen.includes("← 当前") &&
          screen.includes("[用户]") &&
          screen.includes("[助手]"),
        STEP_TIMEOUT_MS,
        "/tree 展示树与当前节点",
      );
      const currentLine = treeScreen.split("\n").find(line => line.includes(a2.id) && line.includes("[助手]"));
      expect(currentLine).toBeDefined();
      expect(currentLine!).toContain("← 当前");

      // /fork <a1.id>：从第一轮答复处开新分支；transcript 重建为 root→a1
      const prefixBeforeFork = readFileSync(file);
      await submitLine(session, `/fork ${a1.id}`);
      const forkedScreen = await session.waitForScreen(
        screen =>
          screen.includes(`已在节点 ${a1.id} 开启新分支`) &&
          screen.includes("你：第一问") &&
          screen.includes("答复:第一问"),
        STEP_TIMEOUT_MS,
        "/fork 提示与新分支 transcript",
      );
      expect(forkedScreen).not.toContain("你：第二问");
      expect(readFileSync(file).equals(prefixBeforeFork)).toBe(true);

      await submitLine(session, "分支问");
      await session.waitForScreen(screen => screen.includes("答复:分支问"), STEP_TIMEOUT_MS, "分支回合回复");
      await waitForRequests(fake, 3);
      // 请求上下文只含 fork 节点分支 + 新问题（无第二问/答复:第二问）
      const branchRequest = nonSystemMessages(fake.requests[2]!);
      expect(branchRequest).toEqual([
        { role: "user", content: "第一问" },
        { role: "assistant", content: "答复:第一问" },
        { role: "user", content: "分支问" },
      ]);
      const branchRecords = readRecords(file);
      expect(branchRecords).toHaveLength(6);
      const branchUser = branchRecords[4]!;
      const branchAssistant = branchRecords[5]!;
      expect(branchUser).toMatchObject({ role: "user", content: "分支问", parentId: a1.id });
      expect(branchAssistant).toMatchObject({ role: "assistant", content: "答复:分支问", parentId: branchUser.id });
      // 旧行逐字节不变（append-only），旧分支仍在文件里
      expect(readFileSync(file).subarray(0, prefixBeforeFork.length).equals(prefixBeforeFork)).toBe(true);
      expect(readRecords(file).slice(0, 4).map((record) => record.content)).toEqual([
        "第一问",
        "答复:第一问",
        "第二问",
        "答复:第二问",
      ]);

      // /tree <a2.id>：跳到旧分支第二问的答复节点；transcript 重建为 root→a2，不再含分支问
      await submitLine(session, `/tree ${a2.id}`);
      const jumpedScreen = await session.waitForScreen(
        screen =>
          screen.includes(`已跳转到节点：${a2.id}`) &&
          screen.includes("你：第一问") &&
          screen.includes("你：第二问") &&
          screen.includes("答复:第二问"),
        STEP_TIMEOUT_MS,
        "/tree 跳转并重建旧分支 transcript",
      );
      expect(jumpedScreen).not.toContain("你：分支问");
      expect(jumpedScreen).not.toContain("答复:分支问");

      await submitLine(session, "回到旧枝");
      await session.waitForScreen(screen => screen.includes("答复:回到旧枝"), STEP_TIMEOUT_MS, "旧分支续聊回复");
      await waitForRequests(fake, 4);
      const oldBranchRequest = nonSystemMessages(fake.requests[3]!);
      expect(oldBranchRequest).toEqual([
        { role: "user", content: "第一问" },
        { role: "assistant", content: "答复:第一问" },
        { role: "user", content: "第二问" },
        { role: "assistant", content: "答复:第二问" },
        { role: "user", content: "回到旧枝" },
      ]);
      expect(JSON.stringify(fake.requests[3]!)).not.toContain("分支问");
      const oldBranchRecords = readRecords(file);
      expect(oldBranchRecords).toHaveLength(8);
      const oldUser = oldBranchRecords[6]!;
      const oldAssistant = oldBranchRecords[7]!;
      expect(oldUser).toMatchObject({ content: "回到旧枝", parentId: a2.id });
      expect(oldAssistant).toMatchObject({ content: "答复:回到旧枝", parentId: oldUser.id });
      // 三个叶子分支都在文件里（旧分支 + 分支问 + 回到旧枝）
      expect(oldBranchRecords.filter((record) => record.role === "assistant").map((record) => record.content)).toEqual([
        "答复:第一问",
        "答复:第二问",
        "答复:分支问",
        "答复:回到旧枝",
      ]);

      // /fork 缺省当前节点（叶子）：后续消息 parentId 指向当前叶子
      await submitLine(session, "/fork");
      await session.waitForScreen(
        screen => screen.includes(`已在节点 ${oldAssistant.id} 开启新分支`),
        STEP_TIMEOUT_MS,
        "/fork 缺省当前叶子提示",
      );
      await submitLine(session, "默认分叉问");
      await session.waitForScreen(screen => screen.includes("答复:默认分叉问"), STEP_TIMEOUT_MS, "默认分叉回复");
      await waitForRequests(fake, 5);
      const defaultForkRecords = readRecords(file);
      expect(defaultForkRecords[8]).toMatchObject({ content: "默认分叉问", parentId: oldAssistant.id });
      expect(defaultForkRecords[9]).toMatchObject({ role: "assistant", content: "答复:默认分叉问" });
      expect(nonSystemMessages(fake.requests[4]!).at(-1)).toEqual({ role: "user", content: "默认分叉问" });

      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 15,
  );

  test(
    "/new 新会话 + /resume 列表/恢复：注入块与工具 ok 卡重建、请求上下文按分支还原、旧文件保留",
    async () => {
      const script: FakeScript = ({ index, body }) => {
        if (index === 0) {
          return [
            { data: textChunk("先读两个文件。") },
            {
              data: toolCallChunk(0, { id: "call_ok", name: "read", arguments: JSON.stringify({ path: "sample.txt" }) }),
            },
            {
              data: toolCallChunk(1, {
                id: "call_bad",
                name: "read",
                arguments: JSON.stringify({ path: "missing.txt" }),
              }),
            },
            { data: chatChunk({}, "tool_calls") },
            { text: "[DONE]" },
          ];
        }
        if (index === 1) {
          return [{ data: textChunk("第一轮答复") }, { data: chatChunk({}, "stop") }, { text: "[DONE]" }];
        }
        const last = lastUserContent(body);
        return [{ data: textChunk(`答复:${last}`) }, { data: chatChunk({}, "stop") }, { text: "[DONE]" }];
      };
      const { session, fake, home, sonarHome } = startFixture(script);
      writeFileSync(join(home, "sample.txt"), "样例文件内容\n", "utf8");
      const agentsContent = "工作区约定：改完跑测试。\n";
      writeFileSync(join(home, "AGENTS.md"), agentsContent, "utf8");
      await waitReady(session);

      await submitLine(session, "第一轮提问");
      await session.waitForScreen(
        screen => screen.includes("第一轮答复") && screen.includes("成功") && screen.includes("失败"),
        STEP_TIMEOUT_MS,
        "工具回合：成功/失败工具卡 + 最终答复",
      );
      await waitForRequests(fake, 2);
      const oldFile = (await waitForSessionFiles(sonarHome, files => files.length === 1, "第一会话文件"))[0]!;
      const oldId = sessionIdOf(oldFile);
      const oldRecords = await waitForRecords(
        oldFile,
        list => list.length === 6 && list[5]?.content === "第一轮答复",
        "第一会话 6 条记录",
      );
      expect(oldRecords.map((record) => record.role)).toEqual([
        "injected",
        "user",
        "assistant",
        "tool",
        "tool",
        "assistant",
      ]);
      expect(oldRecords[0]).toMatchObject({ kind: "agents", content: agentsContent });
      expect(oldRecords[3]).toMatchObject({ toolCallId: "call_ok", name: "read", ok: true });
      expect(oldRecords[4]).toMatchObject({ toolCallId: "call_bad", name: "read", ok: false });
      const oldBytes = readFileSync(oldFile);

      // /new：新 session id/新文件，旧文件保留未动，transcript 清空
      await submitLine(session, "/new");
      const newScreen = await session.waitForScreen(
        screen => screen.includes("已开启新会话：s-") && screen.includes("旧会话文件保留"),
        STEP_TIMEOUT_MS,
        "/new 提示新会话与旧文件保留",
      );
      expect(newScreen).not.toContain("你：第一轮提问");
      expect(newScreen).not.toContain("第一轮答复");
      expect(readFileSync(oldFile).equals(oldBytes)).toBe(true);

      await submitLine(session, "新会话提问");
      await session.waitForScreen(screen => screen.includes("答复:新会话提问"), STEP_TIMEOUT_MS, "新会话回复");
      await waitForRequests(fake, 3);
      const filesAfterNew = await waitForSessionFiles(
        sonarHome,
        files => files.length === 2,
        "两个会话文件（旧文件保留 + 新文件）",
      );
      const newFile = filesAfterNew.find((file) => file !== oldFile)!;
      const newId = sessionIdOf(newFile);
      expect(newId).not.toBe(oldId);
      expect(readFileSync(oldFile).equals(oldBytes)).toBe(true);
      const newRecords = readRecords(newFile);
      expect(newRecords.map((record) => record.role)).toEqual(["injected", "user", "assistant"]);
      expect(newRecords[1]).toMatchObject({ content: "新会话提问", parentId: newRecords[0]!.id });

      // /resume 无参数：列出两个会话（含 ID、消息数）
      await submitLine(session, "/resume");
      await session.waitForScreen(
        screen =>
          screen.includes("可恢复的会话") &&
          screen.includes(oldId) &&
          screen.includes(newId) &&
          screen.includes("使用 /resume <会话 ID> 恢复并接着聊"),
        STEP_TIMEOUT_MS,
        "/resume 列出当前项目会话",
      );

      // /resume <旧 id>：按旧分支重建 transcript（注入块 + 工具卡成功/失败都恢复）
      await submitLine(session, `/resume ${oldId}`);
      const restoredScreen = await session.waitForScreen(
        screen =>
          screen.includes(`已恢复会话：${oldId}（6 条消息）`) &&
          screen.includes("你：第一轮提问") &&
          screen.includes("第一轮答复") &&
          screen.includes("注入块 · AGENTS.md（工作区）") &&
          screen.includes("成功") &&
          screen.includes("失败"),
        STEP_TIMEOUT_MS,
        "/resume 恢复旧会话并重建 transcript（注入块/工具 ok 状态）",
      );
      expect(restoredScreen).not.toContain("你：新会话提问");
      expect(restoredScreen).not.toContain("答复:新会话提问");

      // 继续聊：请求上下文按旧分支 root→当前节点 还原（注入块→user→assistant(toolCalls)→tool→tool→assistant→新 user）
      await submitLine(session, "恢复后追问");
      await session.waitForScreen(screen => screen.includes("答复:恢复后追问"), STEP_TIMEOUT_MS, "恢复后回复");
      await waitForRequests(fake, 4);
      const resumedRequest = nonSystemMessages(fake.requests[3]!);
      expect(resumedRequest.map((message) => message.role)).toEqual([
        "user", // 注入块（作为普通上下文 user 消息）
        "user",
        "assistant",
        "tool",
        "tool",
        "assistant",
        "user",
      ]);
      expect(resumedRequest[0]).toEqual({ role: "user", content: agentsContent });
      expect(resumedRequest[1]).toEqual({ role: "user", content: "第一轮提问" });
      expect(resumedRequest[2]).toMatchObject({ role: "assistant", content: "先读两个文件。" });
      expect(resumedRequest[3]).toMatchObject({ role: "tool", toolCallId: "call_ok" });
      expect(resumedRequest[3]?.content).toContain("样例文件内容");
      expect(resumedRequest[4]).toMatchObject({ role: "tool", toolCallId: "call_bad" });
      expect(resumedRequest[4]?.content).toContain("missing.txt");
      expect(resumedRequest[5]).toEqual({ role: "assistant", content: "第一轮答复" });
      expect(resumedRequest[6]).toEqual({ role: "user", content: "恢复后追问" });
      // 没有重复注入旧 AGENTS 块、没有新会话内容
      expect(resumedRequest.filter((message) => message.content === agentsContent)).toHaveLength(1);
      expect(JSON.stringify(fake.requests[3]!)).not.toContain("新会话提问");

      // 追加到旧文件同一分支（parentId 指向当前叶子），旧前缀逐字节不变；新会话文件不变
      const finalOldRecords = readRecords(oldFile);
      expect(finalOldRecords).toHaveLength(8);
      const resumedUser = finalOldRecords[6]!;
      const resumedAssistant = finalOldRecords[7]!;
      expect(resumedUser).toMatchObject({ content: "恢复后追问", parentId: oldRecords[5]!.id });
      expect(resumedAssistant).toMatchObject({ content: "答复:恢复后追问", parentId: resumedUser.id });
      expect(readFileSync(oldFile).subarray(0, oldBytes.length).equals(oldBytes)).toBe(true);
      expect(sessionFiles(sonarHome)).toHaveLength(2);
      expect(readRecords(newFile).map((record) => record.role)).toEqual(["injected", "user", "assistant"]);

      // /tree 跳到多工具批次的第一个 tool 节点：跳转本身不改文件；续聊时只补缺失的兄弟 tool 占位，
      // 占位工具卡在 TUI 可见（失败 + 未执行文案），文件/请求链合法，旧分支完整保留。
      const prefixBeforeJump = readFileSync(oldFile);
      const firstTool = oldRecords[3]!;
      await submitLine(session, `/tree ${firstTool.id}`);
      await session.waitForScreen(
        screen =>
          screen.includes(`已跳转到节点：${firstTool.id}`) &&
          screen.includes("你：第一轮提问") &&
          screen.includes("先读两个文件。"),
        STEP_TIMEOUT_MS,
        "/tree 跳到批次首个 tool 节点并重建 transcript",
      );
      expect(readFileSync(oldFile).equals(prefixBeforeJump)).toBe(true);

      await submitLine(session, "占位追问");
      const placeholderScreen = await session.waitForScreen(
        screen =>
          screen.includes("答复:占位追问") &&
          screen.includes(BRANCH_PENDING_TOOL_CONTENT) &&
          screen.includes("失败"),
        STEP_TIMEOUT_MS,
        "tool 批次非末尾续聊：占位工具卡可见 + 回复",
      );
      expect(placeholderScreen).not.toContain("你：新会话提问");
      expect(placeholderScreen).not.toContain("答复:恢复后追问");
      await waitForRequests(fake, 5);
      const toolBatchRequest = nonSystemMessages(fake.requests[4]!);
      expect(toolBatchRequest.map((message) => message.role)).toEqual([
        "user", // 注入块
        "user",
        "assistant",
        "tool",
        "tool",
        "user",
      ]);
      expect(toolBatchRequest[3]).toMatchObject({ role: "tool", toolCallId: "call_ok" });
      expect(toolBatchRequest[3]?.content).toContain("样例文件内容");
      expect(toolBatchRequest[4]).toMatchObject({
        role: "tool",
        toolCallId: "call_bad",
        content: BRANCH_PENDING_TOOL_CONTENT,
      });
      expect(toolBatchRequest[5]).toEqual({ role: "user", content: "占位追问" });
      const afterPlaceholderRecords = readRecords(oldFile);
      expect(afterPlaceholderRecords).toHaveLength(11);
      const placeholderRecord = afterPlaceholderRecords[8]!;
      expect(placeholderRecord).toMatchObject({
        role: "tool",
        toolCallId: "call_bad",
        name: "read",
        content: BRANCH_PENDING_TOOL_CONTENT,
        ok: false,
        parentId: firstTool.id,
      });
      expect(afterPlaceholderRecords[9]).toMatchObject({
        role: "user",
        content: "占位追问",
        parentId: placeholderRecord.id,
      });
      expect(afterPlaceholderRecords[10]).toMatchObject({
        role: "assistant",
        content: "答复:占位追问",
        parentId: afterPlaceholderRecords[9]!.id,
      });
      // 旧前缀逐字节不变；原批次的 call_bad ok=true 记录与后续答复仍在文件里
      expect(readFileSync(oldFile).subarray(0, prefixBeforeJump.length).equals(prefixBeforeJump)).toBe(true);
      expect(afterPlaceholderRecords[4]).toMatchObject({ toolCallId: "call_bad", ok: false });
      expect(afterPlaceholderRecords[4]?.content).toContain("missing.txt");
      expect(afterPlaceholderRecords[5]).toMatchObject({ role: "assistant", content: "第一轮答复" });

      await exitViaDoubleCtrlC(session);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 20,
  );

  test(
    "sonar --resume <id> 启动 TUI：旧 transcript 重建（含标题），继续聊接到旧分支同一文件",
    async () => {
      const { session: first, fake, home, sonarHome } = startFixture(echoScript());
      await waitReady(first);
      await submitLine(first, "启动前问题");
      await first.waitForScreen(screen => screen.includes("答复:启动前问题"), STEP_TIMEOUT_MS, "首会话回复");
      const file = (await waitForSessionFiles(sonarHome, files => files.length === 1, "首会话文件"))[0]!;
      const sessionId = sessionIdOf(file);
      await submitLine(first, "/rename 标题甲");
      await first.waitForScreen(screen => screen.includes("会话已重命名：标题甲"), STEP_TIMEOUT_MS, "/rename 标题");
      const beforeRecords = await waitForRecords(
        file,
        list => list.length === 2 && list[1]?.role === "assistant",
        "首会话 2 条记录",
      );
      const beforeBytes = readFileSync(file);
      await exitViaDoubleCtrlC(first);

      // 用 --resume <id> 重新启动 TUI（同一 HOME/SONAR_HOME/假端点）
      const resumed = makePty(home, sonarHome, ["--resume", sessionId]);
      await waitReady(resumed);
      const restored = await resumed.waitForScreen(
        screen =>
          screen.includes(`已恢复会话：${sessionId}（2 条消息）`) &&
          screen.includes("你：启动前问题") &&
          screen.includes("答复:启动前问题") &&
          screen.split("\n").some(line => line.includes("local-chat") && line.includes("标题甲")),
        STARTUP_TIMEOUT_MS,
        "TUI --resume 启动重建旧 transcript 与标题",
      );
      expect(restored).toContain("标题甲");
      // 旧前缀不变；继续聊追加到同一文件同一分支
      await submitLine(resumed, "启动后续问");
      await resumed.waitForScreen(screen => screen.includes("答复:启动后续问"), STEP_TIMEOUT_MS, "续聊回复");
      await waitForRequests(fake, 2);
      const secondRequest = nonSystemMessages(fake.requests[1]!);
      expect(secondRequest).toEqual([
        { role: "user", content: "启动前问题" },
        { role: "assistant", content: "答复:启动前问题" },
        { role: "user", content: "启动后续问" },
      ]);
      const afterRecords = readRecords(file);
      expect(afterRecords).toHaveLength(4);
      expect(afterRecords[2]).toMatchObject({ content: "启动后续问", parentId: beforeRecords[1]!.id });
      expect(afterRecords[3]).toMatchObject({ content: "答复:启动后续问", parentId: afterRecords[2]!.id });
      expect(readFileSync(file).subarray(0, beforeBytes.length).equals(beforeBytes)).toBe(true);
      expect(sessionFiles(sonarHome)).toHaveLength(1);

      await exitViaDoubleCtrlC(resumed);
    },
    STARTUP_TIMEOUT_MS + STEP_TIMEOUT_MS * 12,
  );
});
