// 来源：fork 自 oh-my-pi（MIT，见 packages/tui/LICENSE 与 NOTICE.md）的终端 UI 包；声呐改造见 NOTICE.md。
/**
 * `button` input: ⏎/␣ on a focused button runs its click action (⏎: the
 * widget keymap's `select.confirm` keys; a click goes through the backend's hit).
 */
import type { WireButtonProps } from "../../compat/wire.ts";
import { clickAction } from "../painters/button";
import { widgetKeyMatches } from "../keymap";
import { defineWidget } from "../widgets";

defineWidget("button", {
	key(node, key, cx) {
		if (key.kind === "release" || (key.id !== "space" && !widgetKeyMatches(key, "select.confirm"))) return false;
		const props = node.props() as WireButtonProps;
		if (props.disabled || props.busy) return true;
		cx.emit({ type: "action", key: cx.keypath, act: clickAction(node), mods: [] });
		return true;
	},
});
