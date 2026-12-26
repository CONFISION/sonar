import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  executeBashTool,
  BASH_DEFAULT_TIMEOUT_MS,
  BASH_MAX_BYTES,
  BASH_MAX_LINES,
  BASH_TOOL_NAME,
  createBashTool,
  createBuiltinTools,
  runBashCommand,
} from "@sonar/core";

let workdir: string;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "sonar-bash-test-"));
});

afterEach(() => {
  rmSync(workdir, { recursive: true, force: true });
});

describe("bash 工具 schema", () => {
  test("工具名为 bash，必填 command，可选 timeout_ms", () => {
    const tool = createBashTool();
    expect(tool.name).toBe(BASH_TOOL_NAME);
    expect(tool.name).toBe("bash");
    expect(tool.parameters["required"]).toEqual(["command"]);
    const properties = tool.parameters["properties"] as Record<string, unknown>;
    expect(Object.keys(properties)).toEqual(["command", "timeout_ms"]);
    expect(tool.description).toContain("2000");
    expect(tool.description).toContain("60");
    expect(createBuiltinTools().map((item) => item.name)).toContain("bash");
  });

  test("默认超时常量为 60s，截断上限 2000 行 / 50 KiB", () => {
    expect(BASH_DEFAULT_TIMEOUT_MS).toBe(60_000);
    expect(BASH_MAX_LINES).toBe(2000);
    expect(BASH_MAX_BYTES).toBe(50 * 1024);
  });
});

describe("bash 工具：执行", () => {
  test("在 cwd 下执行，合并 stdout 与 stderr", async () => {
    const result = await executeBashTool({ command: "pwd; echo 输出; echo 错误 >&2" }, workdir);
    expect(result.ok).toBe(true);
    expect(result.content).toContain(realpathSync(workdir));
    expect(result.content).toContain("输出");
    expect(result.content).toContain("错误");
  });

  test("非零退出码：ok=false 且注明退出码与已有输出", async () => {
    const result = await executeBashTool({ command: "echo 半截输出; exit 3" }, workdir);
    expect(result.ok).toBe(false);
    expect(result.content).toContain("半截输出");
    expect(result.content).toContain("[退出码：3]");
  });

  test("参数非法：空 command 或非法 timeout_ms → ok=false 中文错误", async () => {
    expect(await executeBashTool({ command: "" }, workdir)).toEqual({
      ok: false,
      content: "参数 command 必须是非空字符串。",
    });
    expect(await executeBashTool({ command: "echo hi", timeout_ms: 0 }, workdir).then((r) => r.ok)).toBe(false);
    expect(await executeBashTool({ command: "echo hi", timeout_ms: "60000" }, workdir).then((r) => r.ok)).toBe(
      false,
    );
  });
});

describe("bash 工具：输出截断", () => {
  test("行数超过 2000 行：只保留前 2000 行并在末尾注明截断", async () => {
    const result = await executeBashTool(
      { command: `awk 'BEGIN{for(i=1;i<=2100;i++) print "L" i}'` },
      workdir,
    );
    expect(result.ok).toBe(true);
    const [body, note] = [
      result.content.slice(0, result.content.indexOf("\n\n[输出已截断")),
      result.content.slice(result.content.indexOf("[输出已截断")),
    ];
    expect(note).toContain("行数超过 2000 行");
    const lines = body.split("\n");
    expect(lines.length).toBe(2000);
    expect(lines[0]).toBe("L1");
    expect(lines[1999]).toBe("L2000");
    expect(result.content).not.toContain("L2001");
  });

  test("字节超过 50 KiB（行数未超限）：按字节截断并注明", async () => {
    const result = await executeBashTool(
      { command: `awk 'BEGIN{s="";for(j=0;j<60;j++) s=s "A"; for(i=1;i<=1200;i++) print s}'` },
      workdir,
    );
    expect(result.ok).toBe(true);
    expect(result.content).toContain("[输出已截断：输出超过 50 KiB]");
    expect(result.content).not.toContain("行数超过 2000 行");
    const noteLength = result.content.length - result.content.indexOf("\n\n[输出已截断");
    const bodyBytes = Buffer.byteLength(result.content) - Buffer.byteLength(result.content.slice(result.content.indexOf("\n\n[输出已截断")));
    expect(bodyBytes).toBeLessThanOrEqual(BASH_MAX_BYTES);
    expect(noteLength).toBeGreaterThan(0);
    // 1200 行被字节上限截到不足 1200 行。
    const bodyLines = result.content.slice(0, result.content.indexOf("\n\n[输出已截断")).split("\n");
    expect(bodyLines.length).toBeLessThan(1200);
    expect(bodyLines.length).toBeGreaterThan(100);
  });
});

describe("bash 工具：超时与取消", () => {
  test("超时：终止整棵进程树（后台子进程不再产生副作用），返回已有输出 + 超时提示", async () => {
    const started = Date.now();
    const result = await executeBashTool(
      { command: "echo before-timeout; (sleep 1; echo leaked > leaked.txt) & wait", timeout_ms: 200 },
      workdir,
    );
    expect(Date.now() - started).toBeLessThan(3000);
    expect(result.ok).toBe(false);
    expect(result.content).toContain("before-timeout");
    expect(result.content).toContain("[命令超时：已超过 200 ms，已终止进程树]");
    // 等待原本 1s 后会写文件的子进程时间窗：进程树被杀后不应出现 leaked.txt。
    await Bun.sleep(1200);
    expect(existsSync(join(workdir, "leaked.txt"))).toBe(false);
  });

  test("取消（signal）：立刻终止子进程树并返回 ok=false 的已有输出", async () => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = runBashCommand("echo before-abort; (sleep 1; echo leaked > aborted.txt) & wait", {
      cwd: workdir,
      signal: controller.signal,
    });
    await Bun.sleep(200);
    controller.abort();
    const result = await pending;
    expect(Date.now() - started).toBeLessThan(3000);
    expect(result.ok).toBe(false);
    expect(result.aborted).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.content).toContain("before-abort");
    expect(result.content).toContain("[命令已中断（回合被取消），已终止进程树]");
    await Bun.sleep(1200);
    expect(existsSync(join(workdir, "aborted.txt"))).toBe(false);
  });

  test("signal 已取消时直接返回，不启动命令", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runBashCommand("echo never > never.txt", { cwd: workdir, signal: controller.signal });
    expect(result.ok).toBe(false);
    expect(result.aborted).toBe(true);
    expect(existsSync(join(workdir, "never.txt"))).toBe(false);
  });

  test("04 债 ③：ToolContext.signal 透传给 bash（工具 execute 收到取消即杀子进程）", async () => {
    const controller = new AbortController();
    const tool = createBashTool();
    const pending = tool.execute(
      { command: "echo started; sleep 30" },
      { cwd: workdir, signal: controller.signal },
    ) as Promise<{ ok: boolean; content: string }>;
    await Bun.sleep(200);
    controller.abort();
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.content).toContain("已中断");
  });

  test("读入的文件不泄漏：后台进程 pid 文件在超时后对应进程已死", async () => {
    const result = await executeBashTool(
      { command: "sleep 30 & echo $! > child.pid; sleep 30", timeout_ms: 150 },
      workdir,
    );
    expect(result.ok).toBe(false);
    await Bun.sleep(200);
    const pid = Number(readFileSync(join(workdir, "child.pid"), "utf8").trim());
    expect(Number.isInteger(pid)).toBe(true);
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });
});
