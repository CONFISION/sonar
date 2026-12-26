import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "@sonar/core";
import { copyTextToClipboard } from "../../tui/src/clipboard.ts";
import {
  buildSessionExportMarkdown,
  findLastAssistantReply,
  formatSessionTreeLines,
} from "../../tui/src/session-ui.ts";

let tempRoot: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-t08-unit-"));
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("/copy 剪贴板写入（可注入，逐级回退，不抛异常）", () => {
  test("优先平台剪贴板命令：存在且执行成功 → method=command", () => {
    const ran: Array<{ command: string; args: readonly string[]; input: string }> = [];
    const result = copyTextToClipboard("最后回复", {
      platform: "darwin",
      which: (command) => (command === "pbcopy" ? "/usr/bin/pbcopy" : null),
      runCommand: (command, args, input) => {
        ran.push({ command, args, input });
        return true;
      },
      writeOsc52: () => {
        throw new Error("不应走 OSC 52");
      },
    });
    expect(result).toEqual({ ok: true, method: "command" });
    expect(ran).toEqual([{ command: "pbcopy", args: [], input: "最后回复" }]);
  });

  test("命令不可用或执行失败回退 OSC 52：默认写出 ESC ] 52 ; c ; base64 BEL", () => {
    let written = "";
    const originalWrite = process.stdout.write.bind(process.stdout);
    // 捕获默认 OSC 52 写入（不真正污染输出）。
    process.stdout.write = ((chunk: string | Uint8Array) => {
      written += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write;
    try {
      const result = copyTextToClipboard("你好 reply", {
        platform: "linux",
        env: { DISPLAY: ":0" },
        which: (command) => (command === "xclip" ? "/usr/bin/xclip" : null),
        runCommand: () => false,
      });
      expect(result).toEqual({ ok: true, method: "osc52" });
      const encoded = Buffer.from("你好 reply", "utf8").toString("base64");
      expect(written).toBe(`\x1b]52;c;${encoded}\x07`);
    } finally {
      process.stdout.write = originalWrite;
    }
  });

  test("所有通道失败：返回 ok:false 与原因，不抛异常（不可用不崩）", () => {
    const result = copyTextToClipboard("文本", {
      platform: "linux",
      env: {},
      which: () => null,
      writeOsc52: () => {
        throw new Error("终端不支持 OSC 52");
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("终端不支持 OSC 52");
  });

  test("which 抛异常也兜底走 OSC 52；writeOsc52 返回 false 视为不可用", () => {
    const fallback = copyTextToClipboard("x", {
      platform: "linux",
      env: {},
      which: () => {
        throw new Error("which boom");
      },
      writeOsc52: (text) => {
        expect(text).toBe("x");
        return true;
      },
    });
    expect(fallback).toEqual({ ok: true, method: "osc52" });

    const unavailable = copyTextToClipboard("x", {
      platform: "linux",
      env: {},
      which: () => null,
      writeOsc52: () => false,
    });
    expect(unavailable.ok).toBe(false);
  });
});

describe("会话树展示 / 导出 / 最后回复（tui 纯辅助）", () => {
  interface BranchIds {
    root: string;
    injected: string;
    call: string;
    toolOk: string;
    answer: string;
    otherUser: string;
    otherAnswer: string;
  }

  function makeBranchingSession(): { store: SessionStore; ids: BranchIds } {
    let counter = 0;
    const store = new SessionStore({
      dataDir: join(tempRoot, "data"),
      cwd: join(tempRoot, "project"),
      sessionId: "s-ui",
      now: () => new Date("2026-12-23T10:00:00.000Z"),
      generateId: () => `node_${(counter += 1)}`,
    });
    const root = store.append({ role: "user", content: "根问题" });
    const injected = store.append({
      role: "injected",
      kind: "agents",
      label: "AGENTS.md（工作区）",
      content: "约定内容",
      parentId: root.id,
    });
    const call = store.append({
      role: "assistant",
      content: "先读一下",
      toolCalls: [{ id: "call_1", name: "read", arguments: '{"path":"a.txt"}' }],
      parentId: injected.id,
    });
    const toolOk = store.append({
      role: "tool",
      toolCallId: "call_1",
      name: "read",
      content: "文件正文",
      ok: true,
      parentId: call.id,
    });
    const answer = store.append({ role: "assistant", content: "第一分支答复", parentId: toolOk.id });
    // 另一分支（不应出现在当前分支导出里）
    const otherUser = store.append({ role: "user", content: "旧分支问题", parentId: toolOk.id });
    const otherAnswer = store.append({ role: "assistant", content: "旧分支答复", parentId: otherUser.id });
    return {
      store,
      ids: {
        root: root.id,
        injected: injected.id,
        call: call.id,
        toolOk: toolOk.id,
        answer: answer.id,
        otherUser: otherUser.id,
        otherAnswer: otherAnswer.id,
      },
    };
  }

  test("formatSessionTreeLines：列出所有节点 id/角色/摘要，标出当前节点与叶子", () => {
    const { store, ids } = makeBranchingSession();
    store.setCurrentNode(ids.answer);
    const lines = formatSessionTreeLines(store);
    const text = lines.join("\n");
    expect(lines[0]).toContain(ids.answer);
    expect(lines[0]).toContain("共 7 条记录");
    expect(lines[0]).toContain("2 个分支叶子");
    for (const id of Object.values(ids)) expect(text).toContain(id);
    expect(text).toContain("[用户]");
    expect(text).toContain("[助手]");
    expect(text).toContain("[工具]");
    expect(text).toContain("[注入块]");
    expect(text).toContain("根问题");
    expect(text).toContain("旧分支问题");
    expect(text).toContain("← 当前");
    expect(text).not.toContain("← 当前  （叶子）");
    // 另一个叶子被标记
    const otherLine = lines.find((line) => line.includes(ids.otherAnswer))!;
    expect(otherLine).toContain("（叶子）");
    const currentLine = lines.find((line) => line.includes(ids.answer) && line.includes("[助手]"))!;
    expect(currentLine).toContain("← 当前");
    // 空会话返回空数组
    const empty = new SessionStore({
      dataDir: join(tempRoot, "data"),
      cwd: join(tempRoot, "project"),
      sessionId: "s-empty",
    });
    expect(formatSessionTreeLines(empty)).toEqual([]);
  });

  test("buildSessionExportMarkdown：只导出当前分支，含 user/assistant/injected/tool 摘要与 ok 状态", () => {
    const { store, ids } = makeBranchingSession();
    store.setCurrentNode(ids.answer);
    store.setTitle("验收会话");
    const markdown = buildSessionExportMarkdown(store, new Date("2026-12-23T12:00:00.000Z"));
    expect(markdown).toContain("# 声呐会话导出：验收会话");
    expect(markdown).toContain("会话 ID：s-ui");
    expect(markdown).toContain("导出时间：2026-12-23T12:00:00.000Z");
    expect(markdown).toContain("## 用户");
    expect(markdown).toContain("根问题");
    expect(markdown).toContain("## 注入块 · AGENTS.md（工作区）");
    expect(markdown).toContain("约定内容");
    expect(markdown).toContain("## 助手");
    expect(markdown).toContain("第一分支答复");
    expect(markdown).toContain("工具调用：read(");
    expect(markdown).toContain("### 工具 · read · 成功");
    expect(markdown).toContain("文件正文");
    // 另一分支不在当前分支导出里
    expect(markdown).not.toContain("旧分支问题");
    expect(markdown).not.toContain("旧分支答复");
    // 分支链含所有当前分支节点 id
    expect(markdown).toContain(ids.root);
    expect(markdown).toContain(ids.answer);
  });

  test("buildSessionExportMarkdown：工具正文自带 ``` 时使用更长围栏，导出 Markdown 不围栏错位", () => {
    let counter = 0;
    const store = new SessionStore({
      dataDir: join(tempRoot, "data"),
      cwd: join(tempRoot, "project"),
      sessionId: "s-fence",
      generateId: () => `n_${(counter += 1)}`,
    });
    store.append({ role: "user", content: "看代码" });
    store.append({
      role: "assistant",
      content: "",
      toolCalls: [{ id: "c1", name: "read", arguments: '{"path":"a.md"}' }],
    });
    store.append({
      role: "tool",
      toolCallId: "c1",
      name: "read",
      content: "正文前\n```js\nconst x = 1;\n```\n正文后",
      ok: true,
    });
    store.append({ role: "assistant", content: "答" });
    const markdown = buildSessionExportMarkdown(store);
    expect(markdown).toContain("````");
    expect(markdown).toContain("```js");
    expect(markdown).toContain("正文前");
    expect(markdown).toContain("正文后");
    // 围栏成对且包住内容：四个反引号围栏出现两次
    expect(markdown.match(/^````$/gm)).toHaveLength(2);
  });

  test("findLastAssistantReply：取当前分支最后一条有内容的 assistant 原文；空/仅工具调用返回 undefined", () => {
    const { store, ids } = makeBranchingSession();
    store.setCurrentNode(ids.answer);
    expect(findLastAssistantReply(store)).toBe("第一分支答复");
    store.setCurrentNode(ids.otherAnswer);
    expect(findLastAssistantReply(store)).toBe("旧分支答复");
    store.setCurrentNode(ids.call);
    expect(findLastAssistantReply(store)).toBe("先读一下");
    const fresh = new SessionStore({
      dataDir: join(tempRoot, "data"),
      cwd: join(tempRoot, "project"),
      sessionId: "s-fresh",
    });
    expect(findLastAssistantReply(fresh)).toBeUndefined();
    fresh.append({ role: "user", content: "只有用户" });
    expect(findLastAssistantReply(fresh)).toBeUndefined();
  });
});
