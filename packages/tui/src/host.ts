/**
 * Host: 在进程终端上运行一个 {@link Surface}。
 *
 * 来源：fork 自 oh-my-pi（MIT）`packages/tui/src/host.ts`；声呐 fork 只保留进程终端渲染路径，
 * 删除了原生终端表面协议的协商与原生后端，所有输入与渲染都经由
 * `driver/*` + `TermBackend`（见 `term/backend.ts`）。
 *
 * @example
 * ```ignore
 * const surface = createSurface(() => ({ main: …, dock: … }));
 * const host = await startHost({ surface, theme: () => theme, title: "声呐", screen: () => "fullscreen" });
 * …
 * await host.stop();
 * ```
 */
import type { FramePlan, InputEvent, TerminalDriver } from "./driver/contract";
import { createTerminalDriver, type ProcessTerminalDriver, type TerminalDriverOptions } from "./driver";
import type { MouseTracking } from "./driver/io";
import { replaysPromptMarks } from "./driver/caps/identity";
import type { KeyEvent } from "./events";
import type { Surface } from "./surface";
import {
	driverImages,
	type ReplayOptions,
	type SelectionMotion,
	TermBackend,
	type TermBackendOptions,
	type TranscriptScroll,
} from "./term/backend";
import type { Theme } from "./theme/contract";
import { prepareHighlighting } from "./text/highlight";
import type { Accessor } from "./reactive";

/** Configuration of {@link startHost}. */
export interface HostOptions extends Pick<
	TermBackendOptions,
	| "screen"
	| "isPrompt"
	| "copySelection"
	| "copyOnSelect"
	| "wheelLines"
	| "scrollbar"
	| "exitTranscript"
	| "spinnerInterval"
	| "reduceMotion"
	| "separator"
	| "frameInterval"
	| "hyperlinks"
	| "textSizing"
	| "clock"
> {
	readonly surface: Surface;
	readonly theme: Accessor<Theme>;
	readonly title?: string;
	/** Keys nothing on the focus path consumed (global shortcuts). Return true when handled. */
	readonly onKey?: (key: KeyEvent) => boolean;
	/** Sees every decoded input event before routing; true consumes it. */
	readonly intercept?: (event: InputEvent) => boolean;
	/** Driver configuration (resize policy, image budget, test streams). */
	readonly driver?: TerminalDriverOptions;
	/** 启动时清屏（第一帧在同一写入里清屏与 scrollback）。 */
	readonly clear?: boolean;
	/** Called synchronously right before the in-process terminal renderer starts. */
	readonly beforeTerminalRenderer?: () => void;
}

/** 终端渲染器呈现过的一帧（帧观察者读取）。 */
export interface PresentedFrame {
	/** Rows this frame wrote to terminal history (each batch reported once). */
	readonly history: readonly string[];
	/** The history was replaced (a display reset): drop earlier history before adding `history`. */
	readonly reset: boolean;
	/** The live rows: the inline viewport, or the fullscreen layer's. */
	readonly viewport: readonly string[];
	/** `viewport` is a fullscreen layer on the alternate screen (history untouched). */
	readonly alt: boolean;
	readonly cursor: { readonly row: number; readonly col: number } | null;
	readonly columns: number;
	readonly rows: number;
}

/** A running surface. */
export interface Host {
	/** 是否由原生终端渲染（fork 已移除原生路径，恒为 false，保留字段便于调用方判断）。 */
	readonly native: boolean;
	/** 12 小时制偏好（终端时钟未提供，恒为 undefined）。 */
	readonly hour12: boolean | undefined;
	readonly driver: ProcessTerminalDriver;
	/** 节点 `node` 是否已有行写入终端历史（终端渲染器永不把行退回到历史之外）。 */
	retired(node: import("./node").UiNode): boolean;
	contentInHistory(node: import("./node").UiNode): boolean;
	/** 按当前 main 区域重放终端历史。 */
	replayHistory(options?: ReplayOptions): void;
	redescribe(_node: import("./node").UiNode): void;
	renew(): void;
	releaseFirstFrame(): void;
	/** 把 `event` 当作终端输入交给当前焦点节点。 */
	dispatch(event: InputEvent): void;
	feature(_name: string): boolean;
	checkoutShown(): boolean;
	/** 临时把终端交给 `run`（外部编辑器、作业控制暂停）：暂停渲染与输入，结束后重绘。 */
	suspend<R>(run: () => Promise<R>): Promise<R>;
	/** 观察终端渲染器呈现的每一帧。 */
	onFrame(listener: (frame: PresentedFrame) => void): () => void;
	/** 即使画面没变也请求一帧。 */
	requestFrame(): void;
	/** 立即呈现待处理变化（不等定时器）。 */
	presentNow(): void;
	setMouse(tracking: MouseTracking): void;
	scroll(by: TranscriptScroll): boolean;
	openSearch(): boolean;
	copySelection(): boolean;
	extendSelection(motion: SelectionMotion): boolean;
	/** 停止渲染、恢复终端。 */
	stop(): Promise<void>;
}

/** `driver` presenting through `notify`: each history batch is reported once, when written. */
function tapFrames(driver: TerminalDriver, notify: (frame: PresentedFrame) => void): TerminalDriver {
	let reported: number | undefined;
	const present = (plan: FramePlan): number | undefined => {
		const written = driver.present(plan);
		const fresh = plan.history !== undefined && plan.history.id !== reported && written === plan.history.id;
		if (fresh) reported = plan.history!.id;
		notify({
			history: fresh ? plan.history!.rows : [],
			reset: fresh && plan.history!.kind === "replay",
			viewport: plan.fullscreen ?? plan.viewport,
			alt: plan.fullscreen !== undefined,
			cursor: plan.cursor,
			columns: driver.columns,
			rows: driver.rows,
		});
		return written;
	};
	return Object.create(driver, { present: { value: present } }) as TerminalDriver;
}

/**
 * 启动进程终端驱动并渲染 `surface`（仅终端渲染路径）。
 */
export async function startHost(options: HostOptions): Promise<Host> {
	// Grammar regexes compile lazily on first use: compile the common ones before first paint.
	void prepareHighlighting();
	const driver = createTerminalDriver({
		deferShellLine: () => options.screen?.() === "fullscreen",
		...options.driver,
	});

	// 驱动探测期间敲下的按键先攒着，渲染器就绪后再投递。
	const early: InputEvent[] = [];
	const offEarly = driver.onInput(event => {
		if (event.type === "key" || event.type === "paste") early.push(event);
	});
	await driver.start();
	if (options.title) driver.setTitle(options.title);

	const frameListeners = new Set<(frame: PresentedFrame) => void>();
	let mouse: MouseTracking = "off";

	const termRenderer = () => {
		let mouse: MouseTracking = "off";
		options.beforeTerminalRenderer?.();
		const presenting = tapFrames(driver, frame => {
			for (const listener of frameListeners) listener(frame);
		});
		const backend = new TermBackend({
			surface: options.surface,
			driver: presenting,
			theme: options.theme,
			images: driverImages(driver.images, () => driver.capabilities),
			replayHistoryMarks: () => replaysPromptMarks(driver.identity),
			...(options.separator ? { separator: options.separator } : {}),
			...(options.frameInterval === undefined ? {} : { frameInterval: options.frameInterval }),
			...(options.hyperlinks ? { hyperlinks: options.hyperlinks } : {}),
			...(options.textSizing ? { textSizing: options.textSizing } : {}),
			...(options.clock ? { clock: options.clock } : {}),
			...(options.spinnerInterval === undefined ? {} : { spinnerInterval: options.spinnerInterval }),
			...(options.reduceMotion ? { reduceMotion: options.reduceMotion } : {}),
			...(options.screen ? { screen: options.screen } : {}),
			...(options.isPrompt ? { isPrompt: options.isPrompt } : {}),
			...(options.copySelection ? { copySelection: options.copySelection } : {}),
			...(options.copyOnSelect ? { copyOnSelect: options.copyOnSelect } : {}),
			...(options.wheelLines ? { wheelLines: options.wheelLines } : {}),
			...(options.scrollbar ? { scrollbar: options.scrollbar } : {}),
			...(options.exitTranscript ? { exitTranscript: options.exitTranscript } : {}),
			...(options.onKey ? { onKey: options.onKey } : {}),
			...(options.intercept ? { intercept: options.intercept } : {}),
		});
		backend.start();
		return backend;
	};

	let backend: TermBackend | undefined;
	let stopped = false;
	const host: Host = {
		native: false,
		hour12: undefined,
		driver,
		retired: node => backend?.retired(node) ?? false,
		contentInHistory: node => backend?.contentInHistory(node) ?? false,
		replayHistory: replayOptions => backend?.replayHistory(replayOptions),
		redescribe: () => {},
		renew: () => {},
		releaseFirstFrame: () => {},
		dispatch: event => backend?.dispatch(event),
		feature: () => false,
		checkoutShown: () => false,
		onFrame(listener) {
			frameListeners.add(listener);
			return () => frameListeners.delete(listener);
		},
		requestFrame: () => backend?.requestRender(),
		presentNow: () => backend?.presentPending(),
		setMouse(tracking) {
			mouse = tracking;
			driver.setMouse(tracking, options.screen?.() === "fullscreen");
			if (tracking === "off") backend?.clearHover();
		},
		scroll: by => backend?.scroll(by) ?? false,
		openSearch: () => backend?.openSearch() ?? false,
		copySelection: () => backend?.copySelection() ?? false,
		extendSelection: motion => backend?.extendSelection(motion) ?? false,
		async suspend(run) {
			if (!backend) return run();
			backend.renderNow();
			backend.stop();
			await driver.stop();
			try {
				return await run();
			} finally {
				await driver.start();
				const fullscreen = options.screen?.() === "fullscreen";
				if (fullscreen) driver.setMouse(mouse, true);
				if (!fullscreen || backend.wroteHistory) driver.resetDisplay();
				backend.start();
			}
		},
		async stop() {
			if (stopped) return driver.stop();
			stopped = true;
			try {
				if (backend) {
					// 优雅退出：整份 transcript 先写回终端历史，再把终端交还。
					try {
						backend.flush();
					} finally {
						backend.stop();
					}
				}
			} finally {
				await driver.stop();
			}
		},
	};
	if (options.clear) driver.resetDisplay();
	backend = termRenderer();
	offEarly();
	for (const event of early) if (!options.intercept?.(event)) host.dispatch(event);
	return host;
}
