// 来源：fork 自 oh-my-pi（MIT，见 packages/tui/LICENSE 与 NOTICE.md）的终端 UI 包；声呐改造见 NOTICE.md。
/** Time source for the input pipeline; injectable so decoder tests are deterministic. */
export interface Clock {
	now(): number;
	/** Run `fn` after `ms`; returns a canceller. */
	schedule(ms: number, fn: () => void): () => void;
}

export const systemClock: Clock = {
	now: () => performance.now(),
	schedule(ms, fn) {
		const timer = setTimeout(fn, ms);
		return () => clearTimeout(timer);
	},
};
