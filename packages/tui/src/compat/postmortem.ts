/**
 * 进程收尾兜底（纯 JS、最小实现）。
 *
 * 来源：fork 自 oh-my-pi（MIT）`packages/utils/src/postmortem.ts` 的对外接口形状。
 * 声呐 TUI 只用它登记终端恢复句柄、标记终端失效以及在断线时退出进程。
 */
export const Reason = {
	EXIT: "exit",
} as const;
export type Reason = (typeof Reason)[keyof typeof Reason];

type Handler = (reason: string) => void | Promise<void>;

const handlers = new Map<string, Handler>();
let terminalDead = false;

export function register(name: string, handler: Handler): () => void {
	handlers.set(name, handler);
	return () => {
		if (handlers.get(name) === handler) handlers.delete(name);
	};
}

export function declareTerminalDead(): void {
	terminalDead = true;
}

export function isTerminalDeclaredDead(): boolean {
	return terminalDead;
}

export function markExpectedCleanupError<T extends object>(reason: T): T {
	return reason;
}

export function isExpectedCleanupError(reason: unknown): boolean {
	return reason instanceof Error && reason.message.includes("terminal stopped during startup");
}

export async function quit(code = 0, _options: Record<string, unknown> = {}): Promise<void> {
	for (const handler of [...handlers.values()]) {
		try {
			await handler(Reason.EXIT);
		} catch {
			// 收尾失败不阻止退出。
		}
	}
	process.exit(code);
}
