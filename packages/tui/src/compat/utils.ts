/**
 * pi-utils 兼容层（纯 JS）。
 *
 * 来源：fork 自 oh-my-pi（MIT，见 packages/tui/LICENSE）`packages/utils/src/index.ts`
 * 中被 TUI 实际使用的那一小部分；其余与终端界面无关的能力（归档、日志全集、正则引擎等）
 * 不再引入。所有实现都是纯 JS，不调用任何原生插件。
 */
export { DEFAULT_TAB_WIDTH } from "./tab-spacing.ts";
export { errorMessage } from "./type-guards.ts";
export { escapeLength } from "./ansi-escape.ts";
export { flattenLine, formatDuration, romanNumeral } from "./format.ts";
export { isEnoent } from "./fs-error.ts";
export { segmentGraphemes } from "./graphemes.ts";
export { sanitizeText } from "./sanitize-text.ts";
export { logger } from "./logger.ts";

/** `PATH` 里查找可执行文件；找不到返回 null。 */
export function $which(command: string): string | null {
	return Bun.which(command);
}

/** 事件循环相位诊断的纯 JS 空实现：声呐 v1 不采集相位归因。 */
export function resetLoopPhaseWindow(): void {
	// 无状态：声呐 TUI 不启用相位统计。
}

export function takeLoopPhaseAttribution(): undefined {
	return undefined;
}
