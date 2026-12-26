// 来源：fork 自 oh-my-pi（MIT，见 packages/tui/LICENSE 与 NOTICE.md）的终端 UI 包；声呐改造见 NOTICE.md。
/** `badge`: a short tone-colored chip (`[truncated]`, `[3]`). */
import type { WireBadgeProps, WireTone } from "../../compat/wire.ts";
import { truncate } from "../../text/width";
import { type Block, definePainter, EMPTY_BLOCK, type PaintContext } from "../paint";

/** One row cut to the width; empty text paints nothing. */
export function lineBlock(text: string, cx: PaintContext): Block {
	return text === "" ? EMPTY_BLOCK : { rows: [truncate(text, cx.width, cx.theme.symbols.ellipsis)] };
}

definePainter("badge", (node, cx) => {
	const props = node.props() as WireBadgeProps & { tone?: WireTone };
	if (!props.text) return EMPTY_BLOCK;
	return lineBlock(cx.theme.style(props.tone ?? "muted", `[${props.text}]`), cx);
});
