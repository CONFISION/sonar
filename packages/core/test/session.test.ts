import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  generateSessionId,
  projectSlug,
  SessionError,
  sessionFilePath,
  SessionStore,
  type SessionRecord,
} from "@sonar/core";

let tempRoot: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-session-test-"));
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function readJsonl(file: string): SessionRecord[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as SessionRecord);
}

describe("项目 slug 与路径", () => {
  test("cwd 转 slug：只含小写字母数字连字符、确定性、不同路径不撞名", () => {
    const slug = projectSlug("/tmp/My Project/项目");
    expect(slug).toMatch(/^[a-z0-9-]+$/);
    expect(slug).toBe(projectSlug("/tmp/My Project/项目"));
    expect(projectSlug("/a/b")).not.toBe(projectSlug("/a-b"));
    expect(projectSlug("/")).toMatch(/^[a-z0-9-]+$/);
    expect(projectSlug(`/${"very-long-segment/".repeat(10)}`).length).toBeLessThan(80);
  });

  test("会话文件路径：<dataDir>/sessions/<slug>/<sessionId>.jsonl", () => {
    const file = sessionFilePath({ dataDir: join(tempRoot, "data"), cwd: "/work/proj", sessionId: "s-abc" });
    expect(file).toBe(
      join(tempRoot, "data", "sessions", projectSlug("/work/proj"), "s-abc.jsonl"),
    );
  });

  test("session id：唯一、可作为文件名、带 UTC 时间戳前缀", () => {
    const fixed = new Date("2026-12-23T09:34:56.000Z");
    const id = generateSessionId(fixed);
    expect(id).toMatch(/^s-20261223T093456Z-[0-9a-f]{6}$/);
    expect(generateSessionId()).not.toBe(generateSessionId());
  });
});

describe("SessionStore（append-only JSONL + parentId 链）", () => {
  test("逐条追加：首条 parentId=null，之后线性链接；字段完整落盘", () => {
    let counter = 0;
    const store = new SessionStore({
      dataDir: join(tempRoot, "data"),
      cwd: join(tempRoot, "project"),
      sessionId: "s-fixed-id",
      now: () => new Date("2026-12-23T09:00:00.000Z"),
      generateId: () => `msg-${(counter += 1)}`,
    });
    expect(store.file).toBe(
      sessionFilePath({ dataDir: join(tempRoot, "data"), cwd: join(tempRoot, "project"), sessionId: "s-fixed-id" }),
    );

    const user = store.append({ role: "user", content: "你好" });
    const assistant = store.append({
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call_1", name: "read", arguments: '{"path":"README.md"}' }],
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      finishReason: "tool_calls",
    });
    const tool = store.append({ role: "tool", toolCallId: "call_1", name: "read", content: "文件内容" });

    expect(user.id).toBe("msg-1");
    expect(user.parentId).toBeNull();
    expect(assistant.parentId).toBe("msg-1");
    expect(tool.parentId).toBe("msg-2");
    expect(store.lastId()).toBe("msg-3");
    expect(store.list().map((record) => record.id)).toEqual(["msg-1", "msg-2", "msg-3"]);

    const records = readJsonl(store.file);
    expect(records).toHaveLength(3);
    expect(records[0]).toEqual({
      type: "message",
      id: "msg-1",
      parentId: null,
      role: "user",
      content: "你好",
      timestamp: "2026-12-23T09:00:00.000Z",
    });
    expect(records[1]).toMatchObject({
      type: "message",
      id: "msg-2",
      parentId: "msg-1",
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call_1", name: "read", arguments: '{"path":"README.md"}' }],
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      finishReason: "tool_calls",
    });
    expect(records[2]).toEqual({
      type: "message",
      id: "msg-3",
      parentId: "msg-2",
      role: "tool",
      content: "文件内容",
      timestamp: "2026-12-23T09:00:00.000Z",
      toolCallId: "call_1",
      name: "read",
    });
  });

  test("续写已有会话：读入旧记录，parentId 接在链尾且不覆写旧行", () => {
    const dataDir = join(tempRoot, "data");
    const cwd = join(tempRoot, "project");
    let counter = 0;
    const first = new SessionStore({
      dataDir,
      cwd,
      sessionId: "s-resume",
      generateId: () => `a-${(counter += 1)}`,
    });
    first.append({ role: "user", content: "第一句" });
    first.append({ role: "assistant", content: "第一答" });

    const second = new SessionStore({ dataDir, cwd, sessionId: "s-resume", generateId: () => "b-1" });
    expect(second.list()).toHaveLength(2);
    expect(second.lastId()).toBe("a-2");
    const next = second.append({ role: "user", content: "第二句" });
    expect(next.parentId).toBe("a-2");

    const records = readJsonl(second.file);
    expect(records.map((record) => record.id)).toEqual(["a-1", "a-2", "b-1"]);
    expect(records[2]).toMatchObject({ parentId: "a-2", content: "第二句" });
  });

  test("空文件可追加，目录自动创建", () => {
    const store = new SessionStore({ dataDir: join(tempRoot, "deep", "data"), cwd: join(tempRoot, "p") });
    expect(existsSync(store.file)).toBe(false);
    store.append({ role: "user", content: "hi" });
    expect(existsSync(store.file)).toBe(true);
    expect(readJsonl(store.file)).toHaveLength(1);
  });

  test("已有会话文件损坏（坏 JSON / 缺字段）→ SessionError 中文报错", () => {
    const dataDir = join(tempRoot, "data");
    const cwd = join(tempRoot, "project");
    const file = sessionFilePath({ dataDir, cwd, sessionId: "s-broken" });
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "{not json\n", "utf8");
    expect(() => new SessionStore({ dataDir, cwd, sessionId: "s-broken" })).toThrow(SessionError);

    writeFileSync(file, `${JSON.stringify({ type: "message", id: "x" })}\n`, "utf8");
    expect(() => new SessionStore({ dataDir, cwd, sessionId: "s-broken" })).toThrow(/缺少必要字段/);
  });

  test("role 白名单：旧/手工 role:system 记录读入报中文 SessionError（重放不会产出 null）；injected 可读", () => {
    const dataDir = join(tempRoot, "data");
    const cwd = join(tempRoot, "project");
    const legacyFile = sessionFilePath({ dataDir, cwd, sessionId: "s-legacy-system" });
    mkdirSync(join(legacyFile, ".."), { recursive: true });
    writeFileSync(
      legacyFile,
      `${JSON.stringify({
        type: "message",
        id: "m-old",
        parentId: null,
        role: "system",
        content: "旧版隐藏 system 记录",
        timestamp: "2026-12-23T09:00:00.000Z",
      })}\n`,
      "utf8",
    );
    let caught: unknown;
    try {
      new SessionStore({ dataDir, cwd, sessionId: "s-legacy-system" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SessionError);
    const message = (caught as Error).message;
    expect(message).toContain("角色无效");
    expect(message).toContain('"system"');
    expect(message).toContain("user / assistant / tool / injected");
    expect(message).toContain("第 1 行");

    // 注入块角色 injected 可正常写入并回读（kind/label/content 保留）。
    const injectedFile = sessionFilePath({ dataDir, cwd, sessionId: "s-injected-role" });
    const store = new SessionStore({ dataDir, cwd, sessionId: "s-injected-role" });
    store.append({ role: "injected", kind: "agents", label: "AGENTS.md（工作区）", content: "约定\n" });
    const reloaded = new SessionStore({ dataDir, cwd, sessionId: "s-injected-role" });
    expect(reloaded.list()).toHaveLength(1);
    expect(reloaded.list()[0]).toMatchObject({
      role: "injected",
      kind: "agents",
      label: "AGENTS.md（工作区）",
      content: "约定\n",
      parentId: null,
    });
    expect(existsSync(injectedFile)).toBe(true);
  });
});
