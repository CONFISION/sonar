# 0001 · 实现语言与运行时：TypeScript + Bun

- 状态：已接受
- 日期：2026-12-22
- 来源：需求对齐 Q1 / Q6

## 背景

功能标杆 pi 与界面标杆 omp 都是 TypeScript；MCP、ACP 的 SDK 生态也以 TS 为主。项目需要在 Linux / macOS / Windows 上都能跑，并允许使用第三方库。

## 决定

- 用 TypeScript 实现，运行时选 Bun 唯一基线，不排斥第三方依赖。
- 跨平台交给 TS / Bun 承担，不锁定 Linux-only，也不要求「零依赖单文件」。
- 分发要容易（他有宏大计划）：优先 `bun install -g` / `bunx`，需要时可用 `bun build --compile` 出平台单文件。

## 后果

- 本机需要安装 Bun（当前未装）。
- 放弃旧声呐的 Go / 零依赖路线。
