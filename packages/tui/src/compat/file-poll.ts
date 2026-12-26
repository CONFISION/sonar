/**
 * 文件变更轮询（纯 JS）：`fs.watchFile` + 比较 mtime/size/inode，返回清理函数。
 * 来源：fork 自 oh-my-pi `packages/natives/native/file-poll.js`（MIT）的纯 JS 原实现。
 */
import * as fs from "node:fs";

export function pollFile(file: string, onChange: () => void, intervalMs: number): () => void {
	const listener = (curr: fs.Stats, prev: fs.Stats): void => {
		if (curr.mtimeMs !== prev.mtimeMs || curr.ino !== prev.ino || curr.size !== prev.size) onChange();
	};
	try {
		fs.watchFile(file, { interval: intervalMs }, listener);
	} catch {
		return () => {};
	}
	return () => {
		fs.unwatchFile(file, listener);
	};
}
