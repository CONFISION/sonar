#!/usr/bin/env bun
/**
 * 构建分发产物（可选）：
 * - `bun run build`            → dist/sonar.js（单文件 JS，用 bun 运行，需 Bun 运行时）
 * - `bun run compile` / `--compile` → 追加 dist/sonar（bun build --compile 出的单文件可执行，自带 Bun 运行时）
 *
 * 构建后自动做冒烟校验：
 * 1. `--help` 能打印中文帮助；
 * 2. 在全新 SONAR_HOME 下启动（非 TTY）能把仓库自带 SYSTEM 模板原文写入 SYSTEM.md
 *    （验证 assets/SYSTEM.default.md 已随包内嵌，编译产物不依赖仓库文件系统）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const ENTRY = join(ROOT, "packages/cli/src/main.ts");
const DIST = join(ROOT, "dist");
const ASSET = join(ROOT, "assets", "SYSTEM.default.md");
const compile = process.argv.includes("--compile");

function fail(message: string): never {
  process.stderr.write(`\n构建失败：${message}\n`);
  process.exit(1);
}

function runBuild(args: string[]): void {
  const result = Bun.spawnSync([process.execPath, ...args], {
    cwd: ROOT,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (result.exitCode !== 0) fail(`bun ${args.join(" ")} 退出码 ${result.exitCode}`);
}

/** 用给定命令跑产物：--help 必须中文可用；非 TTY 启动必须写入默认 SYSTEM 模板原文。 */
function verify(command: string[], label: string): void {
  const help = Bun.spawnSync([...command, "--help"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const helpText = help.stdout.toString("utf8");
  if (help.exitCode !== 0 || !helpText.includes("声呐（sonar）")) {
    fail(`${label} --help 未输出中文帮助（退出码 ${help.exitCode}）`);
  }

  const tempHome = mkdtempSync(join(tmpdir(), "sonar-build-smoke-"));
  try {
    const sonarHome = join(tempHome, "sonar-home");
    const launch = Bun.spawnSync(command, {
      cwd: tempHome,
      env: { ...process.env, SONAR_HOME: sonarHome },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const systemPath = join(sonarHome, "SYSTEM.md");
    if (!existsSync(systemPath)) {
      fail(
        `${label} 首次启动没有在全新 SONAR_HOME 下写入 SYSTEM.md（退出码 ${launch.exitCode}：${launch.stderr
          .toString("utf8")
          .trim()}）`,
      );
    }
    const written = readFileSync(systemPath);
    const expected = readFileSync(ASSET);
    if (!written.equals(expected)) {
      fail(`${label} 写入的 SYSTEM.md 与 assets/SYSTEM.default.md 不是字节一致`);
    }
  } finally {
    rmSync(tempHome, { recursive: true, force: true });
  }
  process.stdout.write(`  ✓ ${label}：--help 正常，默认 SYSTEM 模板内嵌且首次写入字节一致\n`);
}

mkdirSync(DIST, { recursive: true });

// 1) 单文件 JS 包
const bundlePath = join(DIST, "sonar.js");
runBuild(["build", ENTRY, "--target", "bun", "--outfile", bundlePath]);
verify([process.execPath, bundlePath], "dist/sonar.js");

// 2) 可选：单文件可执行（内置 Bun 运行时）
if (compile) {
  const binPath = join(DIST, "sonar");
  runBuild(["build", "--compile", ENTRY, "--outfile", binPath]);
  verify([binPath], "dist/sonar（compile）");
}

process.stdout.write(`\n分发产物已生成：${compile ? "dist/sonar.js + dist/sonar" : "dist/sonar.js"}\n`);
