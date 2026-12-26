/**
 * 终端是否处于无界面环境（纯 JS）。供桌面通知等旁路功能判断。
 * 来源：fork 自 oh-my-pi（MIT）`packages/utils/src/env.ts`。
 */
let headless = !process.stdout.isTTY;

export function isTerminalHeadless(): boolean {
	return headless;
}

export function setTerminalHeadless(value: boolean): boolean {
	const previous = headless;
	headless = value;
	return previous;
}
