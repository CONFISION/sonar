// 来源：fork 自 oh-my-pi（MIT，见 packages/tui/LICENSE 与 NOTICE.md）的终端 UI 包；声呐改造见 NOTICE.md。
/** Development JSX runtime entry; same elements as `jsx-runtime`, source positions ignored. */
import { jsx } from "./element";
import type { JSXNode } from "./types";

export { Fragment } from "./element";
export type { JSX } from "./types";

/** Dev-mode factory: the extra arguments (static flag, source, self) carry nothing pi-tui uses. */
export function jsxDEV(type: unknown, props: Readonly<Record<string, unknown>>, key?: string): JSXNode {
	return jsx(type, props, key);
}
