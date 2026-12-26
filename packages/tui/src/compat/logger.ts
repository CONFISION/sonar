// 来源：fork 自 oh-my-pi（MIT，见 packages/tui/LICENSE 与 NOTICE.md）的终端 UI 包；声呐改造见 NOTICE.md。
/**
 * 最小日志器（纯 JS）。TUI 运行期间绝不写 stdout/stderr（会破坏整屏画面）；
 * 设置 `SONAR_TUI_LOG` 时把记录追加到该文件，否则静默。
 *
 * 来源：fork 自 oh-my-pi（MIT）`packages/utils/src/logger.ts` 的对外接口形状。
 */
import { appendFileSync } from "node:fs";

type Level = "error" | "warn" | "info" | "debug";

function write(level: Level, message: string, context?: Record<string, unknown>): void {
	const file = process.env.SONAR_TUI_LOG;
	if (!file) return;
	try {
		const line = `${new Date().toISOString()} ${level} ${message}${
			context === undefined ? "" : ` ${JSON.stringify(context)}`
		}\n`;
		appendFileSync(file, line, "utf8");
	} catch {
		// 日志失败不影响界面。
	}
}

export const logger = {
	error: (message: string, context?: Record<string, unknown>) => write("error", message, context),
	warn: (message: string, context?: Record<string, unknown>) => write("warn", message, context),
	info: (message: string, context?: Record<string, unknown>) => write("info", message, context),
	debug: (message: string, context?: Record<string, unknown>) => write("debug", message, context),
	flush: () => {},
	currentLogFile: () => (process.env.SONAR_TUI_LOG ? process.env.SONAR_TUI_LOG : undefined),
};

export function error(message: string, context?: Record<string, unknown>): void {
	logger.error(message, context);
}
export function warn(message: string, context?: Record<string, unknown>): void {
	logger.warn(message, context);
}
export function info(message: string, context?: Record<string, unknown>): void {
	logger.info(message, context);
}
export function debug(message: string, context?: Record<string, unknown>): void {
	logger.debug(message, context);
}
export const flush = logger.flush;
export const currentLogFile = logger.currentLogFile;
