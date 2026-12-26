// 来源：fork 自 oh-my-pi（MIT，见 packages/tui/LICENSE 与 NOTICE.md）的终端 UI 包；声呐改造见 NOTICE.md。
/**
 * `spinner`: a frame picked from the terminal clock at the environment's
 * spinner cadence, then its label. Reading `cx.now()` makes the animation
 * tick repaint it; a still cadence (0) draws the first frame.
 */
import type { WireSpinnerProps, WireTone } from "../../compat/wire.ts";
import { definePainter, type PaintContext } from "../paint";
import { lineBlock } from "./badge";
import { styledText } from "./layout";

/** `orbit` is a ring with a dot circling it natively; here an arc travelling around the cell. */
const SPINNER_STYLES: Readonly<Record<string, readonly string[]>> = {
	braille: ["⣾", "⣽", "⣻", "⢿", "⡿", "⣟", "⣯", "⣷"],
	starburst: ["✶", "✸", "✹", "✺", "✹", "✸"],
	orbit: ["◜", "◠", "◝", "◞", "◡", "◟"],
};

/**
 * Index of the frame a `count`-frame spinner shows now, at `cx.spinnerInterval`. Still spinners
 * (interval 0) show frame 0 without reading the clock, so they never schedule animation ticks.
 */
export function spinnerIndex(cx: PaintContext, count: number): number {
	const interval = cx.spinnerInterval;
	if (interval <= 0 || count <= 0) return 0;
	return Math.floor(cx.now() / interval) % count;
}

/** The spinner frame shown at the current clock (the theme's status frames by default). */
export function spinnerFrame(cx: PaintContext, style?: WireSpinnerProps["style"]): string {
	const frames = (style && SPINNER_STYLES[style]) || cx.theme.symbols.spinnerFrames;
	if (frames.length === 0) return "";
	return frames[spinnerIndex(cx, frames.length)]!;
}

definePainter("spinner", (node, cx) => {
	const props = node.props() as WireSpinnerProps & { tone?: WireTone };
	const frame = cx.theme.style(props.tone ?? "accent", spinnerFrame(cx, props.style));
	const label = styledText(cx.theme, props.label);
	return lineBlock(label ? `${frame} ${label}` : frame, cx);
});
