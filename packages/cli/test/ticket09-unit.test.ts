import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "@sonar/core";
import { buildSessionExportMarkdown, formatSessionTreeLines } from "../../tui/src/session-ui.ts";

let tempRoot: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-t09-unit-"));
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

const SUMMARY = [
  "## 目标",
  "验证树/导出可见压缩摘要",
  "## 进展",
  "已写回摘要记录",
  "## 决定",
  "保留旧历史",
  "## 下一步",
  "继续实现",
  "## 改动文件",
  "- packages/tui/src/session-ui.ts",
].join("\n");

function makeSession(): SessionStore {
  let counter = 0;
  return new SessionStore({
    dataDir: join(tempRoot, "data"),
    cwd: join(tempRoot, "project"),
    sessionId: "s-t09-ui",
    now: () => new Date("2026-12-25T10:00:00.000Z"),
    generateId: () => `node_${(counter += 1)}`,
  });
}

describe("压缩摘要记录在 /tree 与 /export 中可见（旧历史不丢）", () => {
  test("formatSessionTreeLines：旧消息节点仍在，压缩摘要节点标 [压缩摘要] 并显示摘要摘要", () => {
    const store = makeSession();
    const u1 = store.append({ role: "user", content: "第一问" });
    const a1 = store.append({ role: "assistant", content: "第一答" });
    const c1 = store.append({
      role: "injected",
      kind: "compaction",
      label: "压缩摘要",
      content: SUMMARY,
      keepFrom: u1.id,
      usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
    });
    const u2 = store.append({ role: "user", content: "第二问" });

    const lines = formatSessionTreeLines(store);
    const joined = lines.join("\n");
    expect(lines[0]).toContain("会话树");
    expect(joined).toContain(`${u1.id}  [用户] 第一问`);
    expect(joined).toContain(`${a1.id}  [助手] 第一答`);
    expect(joined).toContain(`${c1.id}  [压缩摘要]`);
    expect(joined).toContain("验证树/导出可见压缩摘要");
    expect(joined).toContain(`（保留自 ${u1.id}）`);
    expect(joined).toContain(`${u2.id}  [用户] 第二问`);
    // 旧历史节点仍在树里（append-only 不删）。
    expect(lines.filter((line) => line.includes(c1.id))).toHaveLength(1);
  });

  test("buildSessionExportMarkdown：导出当前分支含旧消息 + `## 压缩摘要` 完整正文；不改会话文件", () => {
    const store = makeSession();
    const u1 = store.append({ role: "user", content: "第一问" });
    store.append({ role: "assistant", content: "第一答" });
    store.append({
      role: "injected",
      kind: "compaction",
      label: "压缩摘要",
      content: SUMMARY,
      keepFrom: u1.id,
    });
    const before = readFileSync(store.file, "utf8");
    const markdown = buildSessionExportMarkdown(store, new Date("2026-12-25T10:00:00.000Z"));
    expect(markdown).toContain("## 用户");
    expect(markdown).toContain("第一问");
    expect(markdown).toContain("## 助手");
    expect(markdown).toContain("第一答");
    expect(markdown).toContain("## 压缩摘要");
    expect(markdown).toContain(`- 压缩保留边界（keepFrom）：${u1.id}`);
    expect(markdown).toContain("验证树/导出可见压缩摘要");
    expect(markdown).not.toContain("## 注入块 · 压缩摘要");
    expect(readFileSync(store.file, "utf8")).toBe(before);
  });
});
