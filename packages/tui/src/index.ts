// 来源：fork 自 oh-my-pi（MIT，见 packages/tui/LICENSE 与 NOTICE.md）的终端 UI 包；声呐改造见 NOTICE.md。
/** 包名常量，便于测试与自检。 */
export const PACKAGE_NAME = "@sonar/tui";

export * from "./children";
export * from "./element";
export * from "./events";
export * from "./flow";
export * from "./node";
export * from "./reactive";
export * from "./surface";
export * from "./types";
export * from "./host";

export { startSonarTui, runSonarTui, resolveSymbolPreset, type SonarTuiApp, type SonarTuiEnv, type SonarTuiOptions } from "./app.ts";
export { SONAR_ZH_COPY } from "./copy.zh.ts";
export * from "./slash.ts";
