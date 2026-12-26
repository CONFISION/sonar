// 来源：fork 自 oh-my-pi（MIT，见 packages/tui/LICENSE 与 NOTICE.md）的终端 UI 包；声呐改造见 NOTICE.md。
/** `icon`: a named glyph from the theme's symbol preset, tinted by its tone. */
import type { WireIconProps, WireTone } from "../../compat/wire.ts";
import { definePainter, EMPTY_BLOCK } from "../paint";
import { lineBlock } from "./badge";

definePainter("icon", (node, cx) => {
	const props = node.props() as WireIconProps & { tone?: WireTone };
	const glyph = cx.theme.symbols.icon(props.name);
	if (!glyph) return EMPTY_BLOCK;
	return lineBlock(props.tone ? cx.theme.style(props.tone, glyph) : glyph, cx);
});
