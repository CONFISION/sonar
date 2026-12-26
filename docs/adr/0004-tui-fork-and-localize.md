# 0004 · TUI：fork omp 的 pi-tui 并汉化

- 状态：已接受
- 日期：2026-12-22
- 来源：需求对齐 Q9

## 背景

TUI 的标杆是 omp，但 omp 的 `packages/tui`（MIT）依赖它的原生 Rust 模块 `@oh-my-pi/pi-natives`（宽度、高亮、diff、mermaid），并且带着 Tern Surface Protocol 那条我们不需要的渲染路径。直接 npm 依赖最省事但不便改；从零写最慢。

## 决定

把 omp `packages/tui` 源码 vendor（fork）进本仓 `packages/tui`：

- 只保留终端渲染路径，砍掉 Tern / SSP；
- 把 `pi-natives` 的依赖换成纯 JS 实现；
- 界面文案汉化。

## 后果

- 工作量介于「直接用依赖」与「从零写」之间，比从零写小得多。
- 样式、文案、行为完全可改。
- 不再自动跟随 omp 上游，要不要合并上游改动由我们自己判断。
