/**
 * 首次运行初始化：$SONAR_HOME/SYSTEM.md 不存在时写入仓库自带的英文简易 SYSTEM。
 * 已存在绝不覆盖（提示词归用户所有）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
// 编译单文件（bun build --compile）或打包产物里没有仓库文件系统，模板原文随包内嵌；
// 源码/全局安装运行时仍优先读仓库 assets/SYSTEM.default.md（字节一致）。
import embeddedDefaultSystem from "../../../assets/SYSTEM.default.md" with { type: "text" };
import { sonarPathsFromHome } from "./config.ts";

/** SYSTEM 初始化相关错误（中文消息）。 */
export class BootstrapError extends Error {
  readonly path: string;

  constructor(targetPath: string, message: string) {
    super(message);
    this.name = "BootstrapError";
    this.path = targetPath;
  }
}

/** 仓库根 assets/SYSTEM.default.md 的绝对路径。 */
export function defaultSystemTemplatePath(): string {
  return fileURLToPath(new URL("../../../assets/SYSTEM.default.md", import.meta.url));
}

/** 读取仓库自带的英文简易 SYSTEM 模板原文（不改写任何字节）。 */
export function readDefaultSystemTemplate(): string {
  const templatePath = defaultSystemTemplatePath();
  try {
    return readFileSync(templatePath, "utf8");
  } catch (error) {
    const code = (error as { code?: string }).code;
    // 源码或全局安装：模板文件就在仓库/安装目录里；读不到再说。
    // 编译单文件/打包产物：模板文件不存在（ENOENT），使用随包内嵌的同一份原文。
    if (code === "ENOENT" && typeof embeddedDefaultSystem === "string" && embeddedDefaultSystem.length > 0) {
      return embeddedDefaultSystem;
    }
    const detail = code === "ENOENT" ? "文件不存在" : error instanceof Error ? error.message : String(error);
    throw new BootstrapError(templatePath, `找不到默认 SYSTEM 模板：${templatePath}\n${detail}`);
  }
}

export interface EnsureDefaultSystemResult {
  path: string;
  /** 本次调用是否新建了 SYSTEM.md。 */
  created: boolean;
}

/**
 * 确保 $SONAR_HOME/SYSTEM.md 存在：
 * - 已存在：原样保留，返回 created=false；
 * - 不存在：自动建目录并写入 assets/SYSTEM.default.md 原文，返回 created=true。
 */
export function ensureDefaultSystem(sonarHome: string): EnsureDefaultSystemResult {
  // 目录布局只在 config.ts 的 sonarPathsFromHome 定义，避免多处各拼一遍路径。
  const { home, systemFile: target } = sonarPathsFromHome(sonarHome);

  if (existsSync(target)) {
    return { path: target, created: false };
  }

  // 先读模板再建目录：模板缺失时不留下副作用。
  const template = readDefaultSystemTemplate();

  try {
    mkdirSync(home, { recursive: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new BootstrapError(home, `无法创建声呐配置目录：${home}\n${detail}`);
  }

  try {
    // wx：只在文件不存在时创建，避免并发覆盖。
    writeFileSync(target, template, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if ((error as { code?: string }).code === "EEXIST") {
      return { path: target, created: false };
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new BootstrapError(target, `无法写入默认 SYSTEM 文件：${target}\n${detail}`);
  }

  return { path: target, created: true };
}
