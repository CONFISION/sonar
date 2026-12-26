/**
 * 声呐 TUI 的中文文案单点（zh-CN）。
 *
 * 界面里的所有中文文案都从这里取，不在渲染/布局代码里散落字面量；
 * 品牌 glyph 也集中于此（占位 `◈`，后续换声呐/鲸品牌图标只改这一处）。
 */
import { ABORTED_MESSAGE, COMPACTION_LABEL } from "@sonar/core";

/** `/mcp` 状态标签（中文 + 协议状态词，便于对照 config 与日志）。 */
const MCP_CONNECTED_LABEL = "connected（已连接）";
const MCP_ERROR_LABEL = "error（错误）";

export const SONAR_ZH_COPY = {
  /** 终端窗口标题。 */
  windowTitle: "声呐",
  brand: {
    /** 品牌占位 glyph（TUI-REPLICA-SPEC §0-4：由 omp 的 π 换声呐 glyph，占位 ◈）。 */
    glyph: "◈",
    name: "声呐",
    tagline: "自主可控的 coding harness",
  },
  transcript: {
    /** 用户消息块前缀（与 userMessageBg 背景一起区分于模型输出）。 */
    userPrefix: "你：",
    /** Esc 中断当前回合后的提示行（与 core 的 aborted 事件消息同源，避免两处文案漂移）。 */
    aborted: ABORTED_MESSAGE,
    /** 引擎/回合错误提示前缀。 */
    errorLabel: "错误：",
    /** TUI 启动时没有拿到 provider（正常由 CLI 装配，这里兜底提示）。 */
    missingProvider: "未配置模型，无法发送消息；请检查 config.json。",
  },
  status: {
    modelLabel: "模型",
    modelUnset: "未配置",
    /** 状态行思考强度段标签。 */
    effortLabel: "思考",
    /** 状态行累计用量（cost/usage 段）标签。 */
    costLabel: "用量",
    sessionName: "新会话",
    /** 状态行上下文用量（配置了模型窗口时显示 用量/窗口 (百分比)）。 */
    contextWithWindow: (used: string, window: string, percent: number) =>
      `上下文 ${used}/${window} (${percent}%)`,
    /** 未配置 contextWindow 时只显示估算用量，不造假总数（不显示 /窗口 与百分比）。 */
    contextWithoutWindow: (used: string) => `上下文 ${used}（估算）`,
    contextPending: "上下文 …",
  },
  composer: {
    /** 输入框空状态占位文本。 */
    placeholder: "输入消息，回车发送…",
    /** 当前回合运行中、输入框空时的占位文本（提示可按 Esc 中断）。 */
    busyPlaceholder: "模型回复中…（按 Esc 中断）",
    /** 手动 /compact 运行中、输入框空时的占位文本（提示可按 Esc 取消）。 */
    compactingPlaceholder: "正在压缩上下文…（按 Esc 取消）",
    /** 空闲态首次按 Ctrl+C 后的提示（TUI-REPLICA-SPEC §3.4：非运行态双击 Ctrl+C 退出）。 */
    ctrlCExitHint: "再按一次 Ctrl+C 退出（回合进行中按 Ctrl+C 只中断当前回合）。",
  },
  thinking: {
    /** 思考块标题。 */
    title: "思考过程",
    /** 思考内容字数单位。 */
    unit: "字",
    /** 折叠状态下的按键提示（Ctrl+O 展开）。 */
    expandHint: "Ctrl+O 展开",
    /** 展开状态下的按键提示（Ctrl+O 折叠）。 */
    collapseHint: "Ctrl+O 折叠",
  },
  tool: {
    /** 工具卡标题动词（按工具名映射；未列出的工具直接显示原名）。 */
    titles: {
      read: "读取",
      write: "写入",
      edit: "编辑",
      bash: "命令",
      glob: "查找",
      grep: "搜索",
      skill: "技能",
    } as Readonly<Record<string, string>>,
    /** 工具卡运行中状态。 */
    running: "执行中",
    /** 工具卡成功状态。 */
    success: "成功",
    /** 工具卡失败状态。 */
    failure: "失败",
    /** 工具卡因回合中断而未完成状态。 */
    interrupted: "已中断",
    /** 参数里没有可展示的路径/参数时的占位。 */
    noTarget: "（无参数）",
    /** 成功卡片的行数摘要。 */
    linesLabel: (count: number) => `${count} 行`,
    /** 折叠输出时提示还有多少行未显示（Ctrl+O 展开）。 */
    moreLines: (count: number) => `… 剩余 ${count} 行（Ctrl+O 展开）`,
    /** 折叠输出时单行被宽度截断的提示（Ctrl+O 展开）。 */
    truncatedHint: "… 内容已截断（Ctrl+O 展开）",
    /** 工具卡输出小标（TUI-REPLICA-SPEC §0-3：Output 小标取 toolTitle 前景色）。 */
    outputLabel: "Output",
    /** Write/Edit diff 行号前缀（3 位 gutter）。 */
    diffGutter: (lineNo: number) => String(lineNo).padStart(3),
  },
  /** 权限模式与 `/permissions` 命令文案（集中管理）。 */
  permissions: {
    /** 两档权限模式名（与 config.json 的 permissions 取值一致）。 */
    fullAccess: "full-access",
    ask: "ask",
    /** 切换后的提示行：模式名 + 一句话说明。 */
    switched: (mode: "full-access" | "ask") =>
      mode === "ask"
        ? "权限模式：ask（每个工具执行前需要确认）"
        : "权限模式：full-access（直接执行工具，不弹确认）",
    /** 用法提示（不带参数往返切换，也可显式设置）。 */
    usage: "用法：/permissions [ask|full-access]（不带参数则在两档间切换）。",
    unknownArg: (arg: string) => `未知的权限模式：${arg}。`,
  },
  /** ask 模式的工具执行确认卡片（inline，y/N）。 */
  approval: {
    title: (name: string) => `需要确认：允许执行工具 ${name}？[y/N]`,
    hint: "按 y 允许，n 拒绝（Enter 视为拒绝，Esc 取消当前回合）。",
    allowed: "已允许执行。",
    denied: "已拒绝：已跳过该工具。",
    cancelled: "已取消：当前回合已中断。",
  },
  /** 上下文注入块（AGENTS / persona）折叠与展开文案（ticket 07）。 */
  injection: {
    /** 折叠/展开状态下的按键提示（与思考块同一套 Ctrl+O 语义）。 */
    expandHint: "Ctrl+O 展开",
    collapseHint: "Ctrl+O 折叠",
    /** 注入块标题：统一前缀 + 注入来源标签（如「AGENTS.md（全局）」「人设：alice」）。 */
    title: (label: string) => `注入块 · ${label}`,
    /** 内容行数摘要。 */
    linesLabel: (count: number) => `${count} 行`,
  },
  /** `/system` 文本命令文案（所见即所发）。 */
  system: {
    /** 项目 .sonar/SYSTEM.md 与全局 $SONAR_HOME/SYSTEM.md 都不存在。 */
    unset: "未配置 SYSTEM（项目 .sonar/SYSTEM.md 与全局 SYSTEM.md 均不存在）。",
    /** SYSTEM.md 存在但为空文件（没有可发送的 system 原文）。 */
    empty: "未配置 SYSTEM（SYSTEM.md 为空文件）。",
  },
  /** `/persona <名>` 与 `/reload` 文本命令文案（ticket 07）。 */
  persona: {
    usage: "用法：/persona <名称>（从项目 .sonar/personas/<名称>.md 读取人设）。",
    invalidName: (name: string) =>
      `非法的人设名称：${JSON.stringify(name)}（只能使用字母、数字、下划线与连字符等，不能以点开头或包含路径分隔符）。`,
    missing: (name: string) => `人设不存在：未找到项目 .sonar/personas/${name}.md。`,
    selected: (name: string) => `已选择人设：${name}（将在对话开始时注入一次）。`,
    selectedStarted: (name: string) => `已选择人设：${name}（当前对话已开始，不会自动注入；可用 /reload 重载生效）。`,
  },
  reload: {
    noSession: "当前没有会话存储，无法重载人设。",
    noPersona: "未选择人设，无需重载。",
    missing: (name: string) => `人设不存在：未找到项目 .sonar/personas/${name}.md。`,
    unchanged: (name: string) => `人设未变化：${name}。`,
    reloaded: (name: string) => `已重载人设：${name}。`,
  },
  /** `/session` 会话信息文案（ticket 08）。 */
  sessionInfo: {
    usage: "用法：/session（查看当前会话信息，不接受参数）。",
    noStore: "当前没有会话存储，无法查看会话信息。",
    unnamed: "（未命名）",
    emptyValue: "（空）",
    idLabel: "会话 ID",
    titleLabel: "标题",
    pathLabel: "文件路径",
    fileNameLabel: "文件名",
    messagesLabel: "消息数",
    nodeLabel: "当前节点",
    leavesLabel: "分支叶子",
    line: (label: string, value: string) => `${label}：${value}`,
    messagesValue: (total: number, branch: number) => `${total}（当前分支 ${branch} 条）`,
    leavesValue: (count: number) => `${count} 个`,
  },
  /** `/new` 开新会话文案（ticket 08）。 */
  sessionNew: {
    usage: "用法：/new（开新会话，不接受参数）。",
    noStore: "当前没有会话存储，无法开启新会话。",
    created: (id: string, oldFile: string) => `已开启新会话：${id}。旧会话文件保留：${oldFile}`,
  },
  /** `/resume` 列出/恢复旧会话文案（ticket 08）。 */
  sessionResume: {
    noStore: "当前没有会话存储，无法恢复会话。",
    listHeader: "可恢复的会话（当前项目，最近更新在前）：",
    listEmpty: "当前项目还没有可恢复的会话。",
    listHint: "使用 /resume <会话 ID> 恢复并接着聊。",
    listCurrentMark: "▶ ",
    listOtherMark: "  ",
    listLine: (
      id: string,
      title: string | undefined,
      messageCount: number,
      branchCount: number,
      updatedAt: string,
    ) =>
      `${id}${title !== undefined ? `  「${title}」` : ""}  消息 ${messageCount} · 分支 ${branchCount} · 更新 ${updatedAt}`,
    listInvalid: (message: string) => `  （损坏：${message}）`,
    resumed: (id: string, count: number) => `已恢复会话：${id}（${count} 条消息）。`,
  },
  /** `/fork` 在节点开新分支文案（ticket 08）。 */
  sessionFork: {
    noStore: "当前没有会话存储，无法开分支。",
    empty: "当前会话为空，无法开分支。",
    forked: (id: string) => `已在节点 ${id} 开启新分支；后续消息将接在该节点之后（旧分支保留）。`,
  },
  /** `/tree` 展示会话树并跳转节点文案（ticket 08）。 */
  sessionTree: {
    noStore: "当前没有会话存储，无法查看会话树。",
    empty: "当前会话为空，还没有可展示的树。",
    header: (current: string, total: number, leaves: number) =>
      `会话树（当前节点：${current}，共 ${total} 条记录 / ${leaves} 个分支叶子）：`,
    none: "（空）",
    currentMarker: "← 当前",
    leafMarker: "（叶子）",
    compactionKeepFrom: (id: string) => `（保留自 ${id}）`,
    jumped: (id: string) => `已跳转到节点：${id}；后续消息将接在该节点之后。`,
    roles: {
      user: "用户",
      assistant: "助手",
      tool: "工具",
      injected: "注入块",
      compaction: "压缩摘要",
    } as Readonly<Record<string, string>>,
    emptySummary: "（空）",
    toolCallSummary: "工具调用",
  },
  /** `/rename` 重命名当前会话文案（ticket 08）。 */
  sessionRename: {
    noStore: "当前没有会话存储，无法重命名。",
    usage: "用法：/rename <新标题>（重命名当前会话，不修改历史消息行）。",
    renamed: (title: string) => `会话已重命名：${title}`,
  },
  /** `/export` 导出当前分支可读记录文案（ticket 08）。 */
  sessionExport: {
    noStore: "当前没有会话存储，无法导出。",
    empty: "当前分支还没有可导出的消息。",
    exported: (path: string, count: number) => `已导出当前分支（${count} 条消息）：${path}`,
    failed: (message: string) => `导出失败：${message}`,
    markdownTitle: "声呐会话导出",
    sessionIdLabel: "会话 ID",
    sessionTitleLabel: "标题",
    exportedAtLabel: "导出时间",
    branchLabel: "当前分支（root → 节点）",
    messagesLabel: "消息数",
    unnamed: "（未命名）",
    emptyContent: "（无内容）",
    userHeading: "用户",
    assistantHeading: "助手",
    injectedHeading: (label: string) => `注入块 · ${label}`,
    compactionHeading: "压缩摘要",
    compactionKeepFrom: (id: string) => `- 压缩保留边界（keepFrom）：${id}`,
    toolHeading: (name: string, status: string) => `工具 · ${name} · ${status}`,
    toolOk: "成功",
    toolError: "失败",
    toolCancelled: "已中断",
    toolCallLine: (name: string, args: string) => `工具调用：${name}(${args})`,
    messagesValue: (count: number) => `${count} 条`,
  },
  /** `/copy` 复制最后一条助手回复文案（ticket 08）。 */
  sessionCopy: {
    noStore: "当前没有会话存储，无法复制回复。",
    usage: "用法：/copy（复制最后一条助手回复，不接受参数）。",
    empty: "当前会话还没有可复制的助手回复。",
    copied: (count: number) => `已复制最后一条助手回复到剪贴板（${count} 字）。`,
    unavailable: (reason: string) => `剪贴板不可用：${reason}`,
    /** clipboard.ts 的兜底原因文案（全部集中在此，TUI 不再散落中文）。 */
    clipboardNoChannel: "未找到可用的剪贴板通道",
    clipboardCommandFailed: "平台剪贴板命令执行失败",
    clipboardOsc52Unavailable: "终端剪贴板（OSC 52）不可用",
  },
  /** 上下文用量状态的 `/context` 明细文案（ticket 09）。 */
  contextCommand: {
    usage: "用法：/context（查看当前上下文估算明细，不接受参数）。",
    header: "上下文状态（估算；真实 usage 可用时优先采用）：",
    current: (tokens: number, source: string) => `当前占用：${tokens} token（来源：${source}）`,
    sourceUsage: "真实 usage 回报",
    sourceEstimate: "估算",
    segments: "分段估算：",
    labels: {
      system: "system",
      injected: "injected",
      user: "user",
      assistant: "assistant",
      tool: "tool",
    } as const,
    segmentLine: (label: string, tokens: number) => `  ${label}：${tokens} token`,
    total: (tokens: number) => `总量估算：${tokens} token`,
    window: (compact: string, tokens: number) => `模型窗口：${compact}（${tokens} token）`,
    windowUnset: "模型窗口：未配置（仅显示估算用量，不显示总数与百分比）",
    reserve: (tokens: number) => `输出预留：${tokens} token`,
    threshold: (compact: string, tokens: number) => `自动压缩阈值：${compact}（${tokens} token）`,
    thresholdUnset: "自动压缩阈值：未启用（未配置模型窗口，或窗口不大于输出预留）",
    compactedYes: (id: string) => `是否已压缩：是（当前摘要节点：${id}）`,
    compactedNo: "是否已压缩：否",
    unknownNode: "（未知）",
    systemError: (message: string) => `系统提示词：读取失败（本次估算未计入 system；${message}）`,
  },
  /** `/usage` 会话累计用量文案（ticket 09）。 */
  usageCommand: {
    usage: "用法：/usage（查看当前会话累计用量，不接受参数）。",
    header: "会话累计用量（当前分支）：",
    input: (tokens: number) => `输入：${tokens} token`,
    output: (tokens: number) => `输出：${tokens} token`,
    total: (tokens: number) => `总计：${tokens} token`,
    requests: (requests: number, compaction: number) =>
      compaction > 0
        ? `真实 usage 回报：${requests} 次模型请求（含压缩摘要请求 ${compaction} 次）`
        : `真实 usage 回报：${requests} 次模型请求`,
    noRealUsage: "真实 usage 回报：尚无（仅显示估算）。",
    lastEstimate: (tokens: number) => `上次估算：${tokens} token`,
  },
  /** `/compact` 手动压缩与自动压缩提示文案（ticket 09）。 */
  compaction: {
    /** 摘要记录标签（与 core 落盘 label 同源，避免两处漂移）。 */
    label: COMPACTION_LABEL,
    usage: "用法：/compact [补充指令]（把当前对话压缩为结构化摘要；可附带补充要求）。",
    noSession: "当前没有会话存储，无法压缩上下文。",
    noProvider: "未配置模型，无法压缩上下文。",
    empty: "当前会话还没有可压缩的内容。",
    done: (id: string, kept: number, before: number, after: number, instruction?: string) =>
      `已压缩上下文：摘要已写入（节点 ${id}，${before} → ${after} token），保留最近 ${kept} 条消息。` +
      (instruction !== undefined ? `补充指令：${instruction}` : ""),
    autoNotice: (before: number, after: number, kept: number) =>
      `已自动压缩上下文：${before} → ${after} token，保留最近 ${kept} 条消息。`,
    failed: (message: string) => `压缩失败：${message}`,
    aborted: "已取消压缩。",
  },
  /** `!命令` 直跑的 exec-run 卡片文案（折叠提示用圆括号风格，区别于工具卡）。 */
  exec: {
    running: "执行中…（Esc 取消）",
    success: "完成",
    cancelled: "已取消",
    failure: (exitCode: number | undefined, timedOut: boolean) =>
      timedOut ? "失败（超时）" : exitCode === undefined ? "失败" : `失败（退出码 ${exitCode}）`,
    hiddenHint: (count: number) => `… 剩余 ${count} 行 (Ctrl+O 展开)`,
    truncatedHint: "… 内容已截断 (Ctrl+O 展开)",
    emptyCommand: "命令不能为空：在 ! 后面输入要执行的命令。",
  },
  /** `/` 命令面板（ticket 10）：行样式按 TUI-REPLICA-SPEC §0-9，中文文案集中在此。 */
  slash: {
    palette: {
      /** 底部键提示（含当前序号/总数，滚动窗口也能看出还有多少条）。 */
      hint: (position: number, total: number) =>
        `↑↓ 选择 · Enter 执行 · Tab 补全 · Esc 关闭 · ${position}/${total}`,
      /** 没有匹配命令时的占位行。 */
      empty: "没有匹配的命令",
      /** 未实现命令在面板里的明确状态标签。 */
      plannedTag: "后续版本",
    },
    /** 24 条命令的中文描述（面板与 /help 共用）。 */
    commands: {
      help: "查看所有可用命令与说明",
      hotkeys: "查看键盘快捷键",
      model: "查看或切换当前模型",
      effort: "查看或设置思考强度（off/low/medium/high）",
      tools: "列出可用工具（名称/描述/来源）",
      context: "查看当前上下文占用明细",
      usage: "查看当前会话累计用量",
      compact: "压缩当前对话上下文（可附补充指令）",
      new: "开启新会话",
      resume: "列出或恢复当前项目的旧会话",
      session: "查看当前会话信息",
      fork: "在当前节点开启新分支",
      tree: "查看会话树或跳转到指定节点",
      rename: "重命名当前会话",
      export: "导出当前分支为 Markdown",
      copy: "复制最后一条助手回复",
      skills: "查看与管理技能",
      mcp: "查看与管理 MCP 服务器",
      settings: "查看当前可见设置",
      system: "查看实际发送的 system 原文",
      persona: "选择项目人设（.sonar/personas/<名>.md）",
      permissions: "查看或切换权限模式（ask/full-access）",
      retry: "重试上一条用户请求",
      quit: "退出声呐",
    },
    /** 命令派发时的通用提示。 */
    notices: {
      /** 未实现的命令（v1 24 条均已实现，保留给后续版本）：明确「后续版本」、不崩。 */
      planned: (name: string) => `/${name} 为后续版本功能，本版本尚未实现。`,
      /** 未知命令：中文提示，不发给模型。 */
      unknown: (name: string) => `未知命令：/${name}。输入 /help 查看可用命令。`,
      /** 命令不接受参数时的中文用法提示。 */
      unexpectedArgs: (name: string, usage?: string) =>
        `/${name} 不接受这些参数。` + (usage !== undefined ? `用法：${usage}` : ""),
    },
  },
  /** `/help` 命令列表文案。 */
  help: {
    header: (count: number) => `斜杠命令（共 ${count} 条，输入 / 打开命令面板）：`,
    plannedSuffix: "（后续版本）",
    line: (name: string, description: string, planned: boolean) =>
      `  /${name}    ${description}${planned ? "（后续版本）" : ""}`,
  },
  /** `/hotkeys` 快捷键说明文案。 */
  hotkeys: {
    header: "键盘快捷键：",
    lines: [
      "  Enter        发送消息（slash 面板中执行选中命令）",
      "  Tab          补全选中的 slash 命令",
      "  ↑ / ↓        浏览输入历史（slash 面板中移动选择）",
      "  Esc          关闭 slash 面板 / 中断当前回合",
      "  Ctrl+C       回合进行中中断当前回合；空闲时双击退出",
      "  Ctrl+Q       退出声呐",
      "  Ctrl+O       展开/折叠思考块、工具卡与注入块",
      "  y / n        ask 审批卡片中允许 / 拒绝执行工具",
    ],
  },
  /** `/model` 查看/切换模型文案。 */
  model: {
    usage: "用法：/model [模型 ID]（不带参数列出可用模型与当前模型）。",
    header: (count: number, current: string) => `可用模型（共 ${count} 个；当前：${current}）：`,
    currentMark: "▶ ",
    otherMark: "  ",
    currentLabel: "（当前）",
    none: "config.json 未定义任何可用模型。",
    switchUnavailable: "当前运行环境不支持切换模型。",
    unknown: (id: string, available: readonly string[]) =>
      `未知的模型：${id}。` +
      (available.length > 0 ? `可用模型：${available.join("、")}。` : "config.json 未定义任何可用模型。"),
    switched: (id: string) => `已切换模型：${id}。`,
    failed: (message: string) => `切换模型失败：${message}`,
  },
  /** `/effort` 思考强度文案。 */
  effort: {
    usage: "用法：/effort [off|low|medium|high]（不带参数显示当前思考强度）。",
    levels: ["off", "low", "medium", "high"] as const,
    current: (level: string) => `当前思考强度：${level}（可用档位：off / low / medium / high）。`,
    switched: (level: string) => `思考强度已设为：${level}。`,
    unknown: (arg: string) => `未知的思考强度：${arg}。可用档位：off / low / medium / high。`,
  },
  /** `/tools` 工具列表文案。 */
  tools: {
    usage: "用法：/tools（列出可用工具，不接受参数）。",
    header: (count: number) => `可用工具（共 ${count} 个）：`,
    empty: "当前没有可用工具。",
    sourceBuiltin: "内置",
    sourceExternal: "外部",
    sourceMcp: (server: string) => `MCP：${server}`,
    line: (name: string, source: string, description: string) => `  ${name}（${source}）：${description}`,
  },
  /** `/skills [名称]` 技能列表与按需查看全文文案（ticket 11）。 */
  skills: {
    usage: "用法：/skills [技能名]（不带参数列出已发现技能；带名称查看 SKILL.md 全文与路径）。",
    header: (total: number, project: number, global: number) =>
      `已发现技能（共 ${total} 个：项目 ${project} 个、全局 ${global} 个）：`,
    scopeProject: "项目",
    scopeGlobal: "全局",
    line: (name: string, scope: string, description: string) => `  ${name}（${scope}）：${description}`,
    none: (projectDir: string, globalDir: string) =>
      `尚未发现技能。将 SKILL.md 放入 ${projectDir}/<名称>/SKILL.md（项目）或 ${globalDir}/<名称>/SKILL.md（全局）后自动发现。`,
    diagnosticsHeader: (count: number) => `技能诊断（共 ${count} 条；这些文件已跳过或需修正）：`,
    diagnosticLine: (message: string) => `  ${message}`,
    detailHeader: (name: string, scope: string) => `技能：${name}（${scope}）`,
    detailPath: (path: string) => `路径：${path}`,
    detailSeparator: "────",
  },
  /** `/mcp` 连接状态文案（ticket 12）。 */
  mcp: {
    usage: "用法：/mcp（列出 MCP 服务器连接状态，不接受参数）。",
    none:
      "尚未配置 MCP 服务器。在 config.json 的 mcp.servers 中声明 stdio（type: \"stdio\"，command/args/env/cwd）" +
      '或 streamable HTTP（type: "http"，url/headers）服务器后即可接入。',
    header: (total: number, connected: number, errors: number) =>
      `MCP 服务器（共 ${total} 个：已连接 ${connected} 个、错误 ${errors} 个）：`,
    statusConnected: MCP_CONNECTED_LABEL,
    statusError: MCP_ERROR_LABEL,
    connectedLine: (name: string, type: string, toolCount: number) =>
      `  ${name}（${type}）：状态 ${MCP_CONNECTED_LABEL}，工具 ${toolCount} 个`,
    errorLine: (name: string, type: string, toolCount: number) =>
      `  ${name}（${type}）：状态 ${MCP_ERROR_LABEL}，工具 ${toolCount} 个`,
    errorSummary: (message: string) => `    错误摘要：${message}`,
    unknownError: "MCP 服务器连接失败（无错误详情）。",
  },
  /** `/settings` 可见设置文案。 */
  settings: {
    usage: "用法：/settings（查看当前设置，不接受参数）。",
    header: "当前设置：",
    labels: {
      model: "模型",
      effort: "思考强度",
      permissions: "权限模式",
      contextWindow: "上下文窗口",
      cwd: "工作目录",
      repoRoot: "仓库根目录",
      sonarHome: "SONAR_HOME",
      config: "配置文件",
      mcp: "MCP 服务器",
      session: "会话 ID",
    },
    line: (label: string, value: string) => `  ${label}：${value}`,
    unset: "（未配置）",
    mcpUnset: "（未配置）",
    mcpSummary: (total: number, connected: number, errors: number) =>
      `${total} 个（已连接 ${connected}、错误 ${errors}）`,
  },
  /** `/retry` 重试上一条用户请求文案。 */
  retry: {
    usage: "用法：/retry（重试上一条用户请求，不接受参数）。",
    noSession: "当前没有会话存储，无法重试。",
    empty: "当前会话还没有可重试的用户请求。",
  },
  /** `/quit` 退出文案。 */
  quit: {
    usage: "用法：/quit（退出声呐，等同于 Ctrl+Q）。",
  },
  /** 状态行 git 段（有仓库时才显示分支，脏工作区带 `*`）。 */
  git: {
    dirtyMark: "*",
  },
  fallback: {
    /** 声呐 v1 明确不做 mermaid 渲染（由 markdown 层降级为代码块）。 */
    mermaidUnsupported: "声呐 TUI 不渲染 mermaid 图（v1 范围外）",
    /** 声呐 v1 不做内联图片（SIXEL 编码降级为文本占位）。 */
    sixelUnsupported: "声呐 TUI v1 不启用 SIXEL 内联图片",
  },
} as const;
