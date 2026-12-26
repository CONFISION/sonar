# 测试与验证

## 一键命令

```bash
bun test                 # 586 pass / 0 fail（50 个测试文件）
bun run typecheck        # tsc --noEmit -p tsconfig.json
bun run build            # dist/sonar.js + 默认 SYSTEM 模板内嵌冒烟
bun run compile          # 额外产出 dist/sonar 单文件可执行（平台相关，约 150MB）
bun run smoke:install    # 真实 bun install -g 临时全局 + 假 provider 的 sonar -p / --json 冒烟
bun run dod:check        # 一键自动检查：bun test + typecheck + build + 安装冒烟
```

## 自动化覆盖

- `packages/ai`：OpenAI 兼容 / Anthropic Messages 两协议的流式 SSE 解析、错误脱敏、取消与超时。
- `packages/core`：提示词层、工具调用与权限、会话树、上下文压缩、Skill、MCP 与 ACP 引擎逻辑。
- `packages/cli`：真实 PTY + `@xterm/headless` 驱动中文 TUI，并 spawn 真实 `sonar` 进程覆盖 `-p` / `--json` / `--resume` / `acp`。
- 自动化测试只使用本机 `127.0.0.1` 假 provider / 假 MCP，不联网，也不包含真实模型凭据。

## 手动验证边界

真实模型带工具对话、真实 ACP 客户端（如 Zed）连接，以及实际 CI 运行属于人工验收范围；本仓库的自动化测试不把它们写成已自动通过。
