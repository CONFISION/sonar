# 声呐 TUI 的 fork 来源与许可

`packages/tui` 的终端渲染底座 fork 自 **oh-my-pi**（can1357/oh-my-pi，**v19.8.6** 源码快照）的终端 UI 包：

- 上游包：`packages/tui`（MIT），以及其声明式属性类型/工具片段所来自的 `packages/wire`、`packages/utils`（MIT）。
- `src/compat/marked/*` 与 `src/compat/marked-list.ts` 取自上游 `packages/utils` 的 marked 兼容重实现（与 marked 的行为/接口对齐）。marked 上游采用 MIT 许可，版权归
  Copyright (c) 2018+, MarkedJS (https://github.com/markedjs/) 与 Copyright (c) 2011-2018, Christopher Jeffrey (https://github.com/chjj/)；
  这些兼容层代码按 MIT 随本目录 `LICENSE` 分发。
- 许可证原文：见本目录 `LICENSE`（Copyright (c) 2025 Mario Zechner；2025-2026 Can Bölük；2026 Stencil Labs, Inc.，MIT License）。
- 每个源文件头部保留来源注释；本文件说明声呐 fork 的改造范围。

## 声呐 fork 的改造

1. **只保留终端渲染路径**：删除原生终端表面协议（Surface Protocol）的传输/协商文件与原生后端，删去相关启动探测、事件类型与探测逻辑；`host.ts` 直接启动进程终端驱动 + `TermBackend`。
2. **原生扩展依赖改为纯 JS**：`src/compat/natives.ts` 以纯 JS/运行时内置能力实现宽度测量、裁剪与换行、轻量语法高亮（词法级，非完整语法树）、词级 diff、文件轮询等。
   - mermaid 渲染与 SIXEL 编码属于声呐 v1 明确不做的范围：mermaid 抛错后由 markdown 层降级为代码块，SIXEL 编码失败后由文本占位降级。
   - **kitty/iTerm2 图片编码渲染与 LaTeX 渲染代码仍随 fork 保留**（与上游一致；目前骨架未启用，后续按 ticket 范围接入或裁剪）。
   - Windows 原生控制台输入读取退化为普通 stdin（POSIX PTY 正常）。
3. **删掉了只服务原生路径的文件**：`src/native/**`、`src/debug/**`、`src/testing/**`、`src/diag/**`（仅保留 `src/blobs.ts` 的纯 JS blob 登记表）。
4. **主题**：原样保留 `src/theme/data/defaults.json` / `symbols.json` 等上游主题数据（`titanium` token 来自原数据），默认 `titanium`。
5. **文案汉化**：ticket 03 骨架界面文案集中在 `src/copy.zh.ts`；`src/app.ts` 为全屏中文界面骨架（品牌区 / 空 transcript / 输入框 / 状态行）。vendor 其它组件（picker/prefs/transcript-search 等）的英文文案仍随上游保留，留待后续票按需汉化。
6. **品牌与环境变量**：用户可见的通知应用名/标题（桌面通知、OSC 99、多路复用通知默认标题）改为「声呐」；上游 `PI_*` 环境变量名作为上游兼容保留，声呐新增变量使用 `SONAR_*`（如 `SONAR_HOME`、`SONAR_SYMBOLS`、`SONAR_TUI_LOG`）。
7. **真实终端测试**：`packages/cli/test/tui-pty.test.ts` 用 Python PTY helper + `@xterm/headless` 终端模拟器解析屏幕做断言；该集成测试需 POSIX 平台且 `PATH` 中有 `python3`（不满足时整组跳过）。
