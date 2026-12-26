/**
 * 终端输出保护（纯 JS 空实现）。
 *
 * omp 在接管终端时把 fd 1/2 重定向到私有日志，再通过一个独立 fd 写画面；声呐 v1 只保留
 * 终端渲染路径，直接把画面写到 `process.stdout`，因此这里不重定向任何描述符。
 * 来源：fork 自 oh-my-pi（MIT）`packages/utils/src/terminal-output-guard.ts` 的接口形状。
 */
export function terminalOutputFd(): number | null {
	return null;
}

export function guardTerminalOutput(_options?: { readonly stdout?: boolean }): boolean {
	return false;
}

export function setTerminalOutputRedirectTarget(): void {
	// 不重定向 stdout/stderr。
}

export function releaseTerminalOutput(): void {
	// 没有需要恢复的描述符。
}

export function isTerminalOutputGuarded(): boolean {
	return false;
}
