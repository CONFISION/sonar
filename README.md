# sonar（声呐）

> 一条在深水里靠回声看路的鲸鱼。

自主可控的 coding harness：自己掌控提示词、工具、会话与界面。

- 功能标杆：pi
- TUI 标杆：omp（中文界面）
- 支持 skill、MCP、工具调用、上下文管理、会话树、ACP
- 提示词零内嵌、数据零暗门：配置、凭据、会话全部是 `~/.sonar/` 下的明文文件；不检查版本、不自动拉模型目录、不自动装东西

设计文档从 [`GLOSSARY.md`](GLOSSARY.md) 和 [`docs/adr/`](docs/adr/) 开始；测试与验证说明见 [`docs/testing.md`](docs/testing.md)。

## 安装

前置：安装 [Bun](https://bun.sh)（仓库在 Bun 1.5.0 上构建与验证；`bun` 需在 `PATH` 中）。

### 从本机仓库（或刚 clone 下来的源码）

```bash
# 在仓库根目录执行
bun install -g .

# 想先试装到临时目录、不污染真实全局环境：
BUN_INSTALL=/tmp/sonar-install bun install -g .
/tmp/sonar-install/bin/sonar --help
```

### 从 GitHub 仓库

```bash
bun install -g git+https://github.com/CONFISION/sonar.git
```

需要当前机器能通过 HTTPS 访问 GitHub。也可以指定分支/标签：`bun install -g git+https://github.com/CONFISION/sonar.git#main`。

### 安装后的验证

```bash
sonar --help          # 中文帮助；不读配置、不写任何文件
```

如果提示找不到 `sonar`，把 Bun 全局 bin 目录加入 `PATH`（默认是 `~/.bun/bin`；自定义过 `BUN_INSTALL` 时是 `$BUN_INSTALL/bin`）：

```bash
export PATH="$HOME/.bun/bin:$PATH"
```

安装说明：仓库根包 `sonar` 声明了 `bin.sonar -> packages/cli/src/main.ts`，且根 `package.json` 没有任何外部依赖（开发依赖都在 workspace 包里）。运行时通过 `tsconfig.json` 的 `paths` 直接解析 `@sonar/*` 源码，所以 `bun install -g` 装完即可运行，不需要再在安装目录里 `bun install`，也不联网拉依赖。

### 可选：构建分发产物

```bash
bun run build     # dist/sonar.js（单文件 JS，用 bun 运行）
bun run compile   # 额外产出 dist/sonar（bun build --compile 单文件可执行，自带 Bun 运行时，约 150MB，按目标平台生成）
```

两者构建后都会自动冒烟：`--help` 正常、全新 `SONAR_HOME` 下首次启动写入的 `SYSTEM.md` 与 `assets/SYSTEM.default.md` 字节一致（默认 SYSTEM 模板已随包内嵌，编译产物不依赖仓库文件系统）。`dist/` 已被 `.gitignore` 忽略；日常使用 `bun install -g` 不需要先构建。

## 首次初始化

第一次运行（任何会读配置的模式：TUI / `-p` / `acp`）都会做两件事：

1. 若 `$SONAR_HOME/SYSTEM.md` 不存在，自动写入仓库自带的英文简易模板（`assets/SYSTEM.default.md`）；**已有则绝不覆盖**。
2. 读取 `$SONAR_HOME/config.json`；缺失、字段非法，或含明文 `apiKey` 但文件权限不安全（见下「凭据文件权限（600）」）会输出中文报错并退出（退出码 1），不会偷偷创建配置或联网。

`$SONAR_HOME` 默认是 `~/.sonar`，可用环境变量 `SONAR_HOME` 覆盖。目录约定：

```
~/.sonar/
├── SYSTEM.md               # 全局 system 提示词（首次运行自动写入，可自由修改）
├── AGENTS.md               # 全局项目约定（可选）
├── config.json             # 模型 / 权限 / MCP 配置（需自行创建）
├── skills/<name>/SKILL.md  # 全局技能（可选）
├── data/
│   ├── sessions/<project>/<session-id>.jsonl   # 树形 append-only 会话
│   ├── logs/
│   └── cache/
└── themes/                 # TUI 自定义主题（可选）
```

项目级文件放在工作区 `<cwd>/.sonar/` 下：`SYSTEM.md`、`personas/<name>.md`、`skills/<name>/SKILL.md`，以及工作区根的 `AGENTS.md`。

## 配置：`config.json`

全部配置来自 `$SONAR_HOME/config.json`（明文 JSON，容忍 UTF-8 BOM，未知额外字段不阻塞加载）：

```jsonc
{
  // 当前默认模型 id（必须是 models 中的键；不写则无法跑回合/TUI 装配）
  "model": "my-model",
  "providers": {
    // 名称为自定义 key，models 里通过 name 引用
    "local": {
      "protocol": "openai",                // "openai"（OpenAI 兼容 chat completions）或 "anthropic"（Messages）
      "baseUrl": "http://127.0.0.1:8080/v1",
      "apiKeyEnv": "LOCAL_API_KEY"         // 从环境变量读凭据；也可写 "apiKey": "明文凭据"
    }
  },
  "models": {
    "my-model": {
      "provider": "local",
      "contextWindow": 128000              // 可选，token 数；配置后启用自动压缩并显示用量百分比
    }
  },
  "permissions": "full-access",            // "full-access"（默认）或 "ask"
  "mcp": {
    "servers": {
      "docs": {
        "type": "stdio",
        "command": "node",
        "args": ["/path/to/my-mcp-server.mjs"],
        "env": { "TOKEN": "..." },         // 可选
        "cwd": "/path/to/server"           // 可选，缺省用声呐当前工作目录
      },
      "search": {
        "type": "http",                    // 也接受 "streamable-http" / "streamableHttp"
        "url": "http://127.0.0.1:3001/mcp",
        "headers": { "Authorization": "Bearer ..." }   // 可选
      }
    }
  }
}
```

字段说明：

| 字段 | 说明 |
| --- | --- |
| `model` | 默认模型 id，必须在 `models` 中已定义 |
| `providers.<name>.protocol` | `openai`：OpenAI 兼容 `/chat/completions` 流式 SSE；`anthropic`：Anthropic Messages 流式 SSE |
| `providers.<name>.baseUrl` | `http(s)` 端点地址；OpenAI 兼容端点会自动补 `/chat/completions`、Anthropic 会自动补 `/v1/messages`（已写全路径则不再追加） |
| `providers.<name>.apiKey` | 明文凭据；写在 `config.json` 时该文件必须为 `0600`（仅属主可读写），group/other 有权限或属主非当前用户将拒绝加载（见下） |
| `providers.<name>.apiKeyEnv` | 保存凭据的环境变量名；与 `apiKey` 二选一即可（`apiKey` 优先）。仅用 `apiKeyEnv` 时 `config.json` 不受 `0600` 限制（`0644` 可加载） |
| `models.<id>.provider` | 引用 `providers` 中的名称 |
| `models.<id>.contextWindow` | 可选正整数 token 数；缺省时不启用自动压缩、不伪造总量/百分比 |
| `permissions` | `full-access`（默认，不弹审批直接执行）或 `ask`（工具执行前确认） |
| `mcp.servers.<name>.type` | `stdio`（需要 `command`，可选 `args` / `env` / `cwd`）或 `http` / `streamable-http` / `streamableHttp`（需要 `url`，可选 `headers`） |

凭据也可以用环境变量注入，不写明文：

```bash
export LOCAL_API_KEY="..."
sonar -p "读一下 README 并总结"
```

### 凭据文件权限（600）

- **拒绝加载口径**：`config.json` 含明文 `apiKey` 时，POSIX 下要求文件权限 `0600`（`mode & 0o077` 必须为 0，仅属主可读写）且属主为当前运行用户。若 group/other 有任意权限位（如 `0644` / `0640` / `0604`）或属主不是当前用户，声呐**拒绝加载**并输出中文报错：含文件路径、实际权限（如 `0644`）、要求 `0600` 以及修复命令 `chmod 600 <路径>`（属主不符时提示由属主处理）；报错绝不打印 `apiKey` 的值。
- **修复入口**：手动运行 `chmod 600 ~/.sonar/config.json`，或运行 `sonar --fix-permissions`：它只检查 config 并确认含明文 `apiKey` 后把该文件收紧为 `0600`（不含明文 `apiKey` 时报告无需修改、不动文件；不修改其他字段或其它文件）。修复后再启动即可正常加载。
- **`apiKeyEnv` 不受影响**：只用 `apiKeyEnv`（无明文 `apiKey`）或无需凭据的 `config.json` 即使 `0644` 也可正常加载。
- **Windows**：没有 POSIX 权限位，跳过这项检查（不误报）；`--fix-permissions` 报告跳过且不改文件。
- 声呐不会自动创建 `config.json`（需自行创建）；含明文 `apiKey` 的配置文件创建后请设成 `0600`。

## 命令行用法

```
sonar [选项]
sonar --resume [会话 ID]
sonar -p "提示词" [--json]
sonar --resume [会话 ID] -p "提示词" [--json]
sonar acp
sonar --fix-permissions
```

| 用法 | 行为 |
| --- | --- |
| `sonar` | stdin/stdout 都是交互终端时打开全屏中文 TUI；非 TTY（管道/脚本）打印中文就绪摘要，退出码 0 |
| `sonar --help` / `-h` | 打印中文帮助并退出（不读配置、不写任何文件） |
| `sonar -p "提示"` / `--print "提示"` | 非交互一次性回合：最终文本流式写到 stdout，结束换行；错误到 stderr，退出码 1 |
| `sonar -p "提示" --json` | 与 `-p` 连用：stdout 逐行输出 JSON 事件流（文本/思考/工具调用/工具结果/用量/压缩/结束等），stdout 不夹杂其他文本 |
| `sonar --resume [ID]` | 恢复旧会话当前分支继续聊；缺省 ID 恢复当前项目最近更新的会话；可与 `-p` / `--json` 组合，也可直接启动 TUI；`--resume=<id>` 亦可 |
| `sonar acp` | 作为 ACP（Agent Client Protocol）1.x agent 端，经 stdio 行分隔 JSON-RPC 2.0 被外部客户端驱动 |
| `sonar --fix-permissions` | 检查 `config.json`：含明文 `apiKey` 且权限过宽时收紧为 `0600`（只改该文件）；仅用 `apiKeyEnv` 时不改文件并提示无需修改；Windows 跳过 |

退出码约定：`0` 成功；`1` 配置/初始化/会话/模型/运行时错误（中文报错在 stderr）；`2` 用法错误（未知参数、缺提示词、`--json` 单独出现、重复参数等）。

`permissions=ask` 且非交互（`-p`）时无法弹确认卡片：工具会自动拒绝（拒绝结果以中文文案送回模型）并继续回合，不挂死、不误执行。

## Slash 命令（24 条）

在 TUI 输入框敲 `/` 打开命令面板（支持名称/中文描述过滤、`↑↓` 选择、`Tab` 补全、`Enter` 执行、`Esc` 关闭），或直接输入命令：

| 命令 | 说明 |
| --- | --- |
| `/help` | 查看所有可用命令与说明 |
| `/hotkeys` | 查看键盘快捷键 |
| `/model [id]` | 查看或切换当前模型（按 config 重新装配 provider，错误中文提示不崩） |
| `/effort [off/low/medium/high]` | 查看或设置思考强度 |
| `/tools` | 列出可用工具（名称/描述/来源，含 MCP 工具） |
| `/context` | 查看当前上下文占用明细（分段/总量/窗口/预留/阈值/是否已压缩） |
| `/usage` | 查看当前会话累计用量 |
| `/compact [补充指令]` | 压缩当前对话上下文（结构化摘要落盘，可附补充指令） |
| `/new` | 开启新会话 |
| `/resume` | 列出或恢复当前项目的旧会话 |
| `/session` | 查看当前会话信息 |
| `/fork` | 在当前节点开启新分支 |
| `/tree` | 查看会话树或跳转到指定节点 |
| `/rename <标题>` | 重命名当前会话 |
| `/export` | 导出当前分支为 Markdown |
| `/copy` | 复制最后一条助手回复到剪贴板（优先平台命令，不可用回退 OSC 52） |
| `/skills [名]` | 查看技能列表与诊断；带名字看 `SKILL.md` 全文 |
| `/mcp` | 查看 MCP 服务器连接状态（connected/error）与工具 |
| `/settings` | 查看当前可见设置 |
| `/system` | 查看实际发送的 system 原文（字节一致，所见即所发） |
| `/persona <名>` | 选择项目人设（`.sonar/personas/<名>.md`） |
| `/permissions [ask/full-access]` | 查看或切换权限模式 |
| `/retry` | 重试上一条用户请求 |
| `/quit` | 退出声呐 |

补充：`/reload` 作为兼容别名保留，用于人设文档改动后追加新注入块（旧块保留，下一回合生效）。v1 的 24 条命令在 TUI 中全部实现；`sonar acp` 会通过 `available_commands_update` 向 ACP 客户端公布这 24 条，并在描述里标注哪些在 ACP 下本地已实现（`/help /model /effort /tools /context /usage /compact /permissions /session /rename /settings /system /skills /mcp`），其余标为后续版本。

其他常用交互：`!命令` 直接执行本地 shell 命令（不经过模型，显示独立卡片）；`Esc` 关闭面板/中断当前回合；回合进行中首次 `Ctrl+C` 只中断当前回合，空闲时双击退出；`Ctrl+O` 展开/折叠思考块、工具卡与注入块；`ask` 审批卡上用 `y` / `n` 允许/拒绝。

## 提示词与数据规则

- **SYSTEM（系统提示词）**：唯一来源是 `SYSTEM.md`，逐字节读入、不 trim、不拼——项目 `.sonar/SYSTEM.md` 存在就只用项目（不拼全局），否则用 `$SONAR_HOME/SYSTEM.md`，都没有就不发 system message。`/system` 显示的就是实际发出去的原文。
- **AGENTS（项目约定）**：自动扫描全局 `$SONAR_HOME/AGENTS.md`（先）与工作区根 `AGENTS.md`（后），不扫 `.sonar/AGENTS.md` 或子目录。作为上下文注入块进入会话树（不是 system prompt）；文件变化时在下一回合前追加新注入块，旧块保留。
- **人设（persona）**：只从项目 `.sonar/personas/<name>.md` 读取，无全局、无默认；`/persona <名>` 只在对话开始时注入一次；改动人设后用 `/reload` 追加新注入块生效。
- **技能（skill）**：放在项目 `.sonar/skills/<name>/SKILL.md` 或全局 `$SONAR_HOME/skills/<name>/SKILL.md`（同名时项目覆盖全局；`SKILL.md` 可用 YAML frontmatter 提供 `name` / `description`）。平时只把名称 + 一句话描述作为注入块暴露；模型真正需要时调用内置 `skill` 工具加载全文，`/skills <名>` 也可看全文。
- **会话树**：每条消息带 `id` / `parentId`，以 append-only JSONL 落在 `$SONAR_HOME/data/sessions/<project>/<session-id>.jsonl`；`/fork` 开分支、`/tree` 跳转任意节点、`--resume` / `/resume` 恢复。
- **上下文压缩**：配置了 `contextWindow` 时，接近阈值会在下一次请求前自动压缩；`/compact` 可手动触发。摘要为结构化五节（目标 / 进展 / 决定 / 下一步 / 改动文件），旧历史仍保留在会话树与导出中。
- **MCP**：在 `mcp.servers` 声明的 stdio / streamable HTTP 服务器会被连接，工具像内置工具一样可被模型调用（命名 `mcp__<server>__<tool>`）；单个坏 server 只表现为 `/mcp` 中的 error，不阻塞其他 server 与回合。
- **权限两档**：默认 `full-access`；`/permissions ask` 切到逐工具确认。权限策略始终由声呐自己的配置决定，即使被 ACP 客户端驱动也不向宿主发 `session/request_permission`（`ask` 下工具自动拒绝并继续回合）。

## 作为 ACP agent 使用（Zed 等 ACP 客户端）

`sonar acp` 是 ACP（Agent Client Protocol）1.x 的 agent 端：stdio 行分隔 JSON-RPC 2.0，stdout 只输出合法 ACP 消息（日志在 stderr）。支持 `initialize`、`session/new`、`session/load`、`session/resume`、`session/prompt`（流式文本/思考/工具调用更新/取消）、`session/cancel`、`configOptions`（模型与思考强度 off/low/medium/high）、24 条 `available_commands`；会话 `cwd` 由客户端的 `session/new` 传入，配置与数据仍取 `$SONAR_HOME`。

在客户端的自定义 ACP agent 配置里登记命令即可：

```jsonc
// Zed settings.json 示例
{
  "agent_servers": {
    "sonar": { "command": "sonar", "args": ["acp"] }
  }
}
```

其他支持自定义 ACP agent 的宿主同理：登记命令 `sonar acp`；远程主机可填 `ssh <host> sonar acp`。权限听声呐自己的（默认 full access；ask 下不向宿主发 `session/request_permission`，工具自动拒绝并继续回合）。

## 测试与开发

```bash
bun install              # 安装 workspace 开发依赖（根包无依赖，dev 工具在 packages/cli；bunfig 固定 hoisted 布局）
bun test                 # 全量测试（core / ai / tui / cli 端到端，Linux 上约 40–50 秒）
bun run typecheck        # tsc --noEmit -p tsconfig.json
bun run build            # dist/sonar.js + 冒烟（含默认 SYSTEM 模板内嵌校验）
bun run compile          # 追加 dist/sonar 单文件可执行（约 150MB，平台相关）
bun run smoke:install    # 真实 bun install -g 临时全局安装 + 假 provider 的 sonar -p / --json 冒烟
bun run dod:check        # 一键 DoD 自动检查（bun test + typecheck + build + 安装冒烟；加 -- --compile 含编译）
```

测试缝（详见 spec 的 Testing Decisions）：`packages/ai` 两协议流式解析单元测试；`packages/core` 引擎 API（脚本化假 provider、假工具、真 MCP 子进程/本地 HTTP server、会话树/压缩/权限/提示词/skill）；`packages/cli` 用真实 PTY + 终端模拟器（`@xterm/headless`）跑 TUI 行为，并 spawn 真实 `sonar` 进程覆盖 `-p` / `--json` / `--resume` / `acp`。所有自动化测试只用本机 `127.0.0.1` 假 provider / 假 MCP，不联网。

测试范围与验证边界见 [`docs/testing.md`](docs/testing.md)：自动化覆盖以本机假 provider 与假 MCP 为准，真实模型与外部 ACP 客户端的实连体验需由使用者自行验证。

### CI

仓库提供 [`.github/workflows/ci.yml`](.github/workflows/ci.yml)：在 push / PR / 手动触发时执行 `bun install --frozen-lockfile` → `bun run typecheck` → `bun test`；不包含发布、部署或任何外发步骤。

### 跨平台

代码按 Linux / macOS / Windows 设计：`bash` 工具按平台选择 shell（POSIX 用 `/bin/sh -c`，Windows 用 `ComSpec` / `cmd.exe /d /s /c`），进程树终止在 POSIX 走进程组、Windows 退回单进程；`/copy` 使用平台剪贴板命令并回退 OSC 52；TUI 终端驱动与输入解码含 win32 分支；路径使用 `node:path` 与 `os.homedir()`（配置目录支持 `~/` 与 `~\` 展开）。**Linux 实机验收通过**；macOS / Windows 不阻塞 v1，未实机验收，已知平台假设包括：

- PTY 测试（`packages/cli/test/pty-helper.py` / `tui-pty-harness.ts`）依赖 POSIX `pty` 与 `python3`，Windows 原生终端不可直接运行；
- 桌面通知仅 Linux freedesktop D-Bus（不存在时静默跳过）；
- 状态行 git 段依赖 `git` 在 `PATH` 中（不可用时不显示，不报错）；
- `bun build --compile` 产物按构建平台生成；
- `/copy` 在 Linux 上需 `wl-copy` / `xclip` / `xsel` / `termux-clipboard-set` 之一，否则回退 OSC 52。

## 致谢与许可

- 本项目以 MIT 许可发布（见 [`LICENSE`](LICENSE)）。
- 终端 UI 部分基于 omp 的 pi-tui 思路与实现并做了中文本地化，上游版权与许可见 [`packages/tui/LICENSE`](packages/tui/LICENSE)。
