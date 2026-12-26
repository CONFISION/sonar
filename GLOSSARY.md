# GLOSSARY — 声呐（sonar）领域术语

- **声呐（sonar）**：本项目的名字与命令名。一个自主可控的 coding harness。
- **harness**：包在模型外面、把对话变成可执行工作的那一层：会话、工具调用、上下文管理、技能、MCP、ACP 等。不是模型本身。
- **harness 运行时后端（harness runtime backend）**：声呐被别的软件（如编辑器）通过 ACP 驱动时的角色：对方是宿主，我们是执行者。
- **会话（session）**：一段持久记录的对话，可保存、恢复、分叉。
- **回合（turn）**：用户发出一次消息 → 模型给出最终答复，其间可能穿插多次工具调用。
- **工具（tool）**：模型可调用的操作。分内置工具与外部（MCP）工具。
- **技能（skill）**：一个带 `SKILL.md` 的目录。平时只暴露名字与一句话描述，用到时才加载全文。
- **MCP**：Model Context Protocol。声呐作为客户端连接外部 MCP 服务器，把它们的工具带给模型。
- **ACP**：Agent Client Protocol。声呐作为 agent 被 ACP 客户端（如 Zed）驱动。
- **系统提示词（SYSTEM）**：发往模型 system 位置的唯一内容，来自 `SYSTEM.md`。就近优先：项目 `.sonar/SYSTEM.md` 存在则用它，否则用全局 `~/.sonar/SYSTEM.md`。它必须保持稳定，以守住缓存前缀。
- **上下文注入（context injection）**：不属于 system prompt、但随请求带给模型的约束内容块——人设与项目约定走这条路。
- **项目约定（AGENTS）**：对具体项目的约束，由 `AGENTS.md` 提供，自动扫描，作为上下文注入；有变更时下次对话前热重载。与 SYSTEM、人设是不同维度的约束。
- **人设（persona）**：项目 `personas/` 下的一份身份设定（`<name>.md`），决定「谁在说话」，作为上下文注入；只在对话开始时注入一次，改动走 `/reload`。不设全局，不设默认。
- **上下文压缩（compaction）**：把早期对话替换成摘要，给上下文腾空间。
- **权限模式（permission mode）**：`full-access`（不弹审批，直接执行）或 `ask`（工具执行前询问）。
- **提示词零内嵌**：代码不得附加隐藏指令；发往模型的每一段 system 文本都能在文件里找到出处。
