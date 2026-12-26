/**
 * 目录约定（纯 JS）。
 *
 * 来源：fork 自 oh-my-pi（MIT）`packages/utils/src/dirs.ts`；声呐只在需要主题目录时使用，
 * 默认落在 `$SONAR_HOME/themes`（SONAR_HOME 缺省 `~/.sonar`）。
 */
import * as os from "node:os";
import * as path from "node:path";

export function sonarHome(): string {
	const configured = process.env.SONAR_HOME?.trim();
	if (configured) return configured;
	return path.join(os.homedir(), ".sonar");
}

export function getCustomThemesDir(): string {
	return path.join(sonarHome(), "themes");
}
