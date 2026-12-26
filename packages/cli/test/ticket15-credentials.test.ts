/**
 * ticket 15：凭据文件与权限 600。
 *
 * 口径（与 README / help 一致）：
 * - 含明文 apiKey 的 config.json 必须为 0600（mode & 0o077 === 0）且属主为当前用户；
 *   权限过宽（0644 / 0640 / 0604 等）或属主不符 → 拒绝加载（ConfigError kind=insecure-permissions），
 *   中文报错含路径、实际权限、要求 0600 与 `chmod 600 <path>` 修复命令，绝不打印 apiKey；
 * - 仅用 apiKeyEnv（无明文 apiKey）或无需凭据的 config.json 不受限制（0644 可加载）；
 * - Windows 无 POSIX 权限位：跳过检查，不误报；
 * - `sonar --fix-permissions` / fixConfigPermissions 只把确认含明文 apiKey 的 config.json 收紧为 0600，
 *   不改其他文件；不含明文 apiKey 时报告无需修改。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  checkConfigCredentialPermissions,
  checkCredentialFilePermission,
  configHasPlaintextApiKey,
  ConfigError,
  fixConfigPermissions,
  formatFileMode,
  loadConfig,
} from "@sonar/cli";

const CLI_ENTRY = resolve(import.meta.dir, "../src/main.ts");

/** 测试用假凭据：任何报错/输出都不得出现这个字面值。 */
const SECRET = "ticket15-dummy-secret-9f3a7c";

let tempRoot: string;
let fakeHome: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-t15-"));
  fakeHome = join(tempRoot, "home");
  mkdirSync(fakeHome, { recursive: true });
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function sonarHomePath(name = "sonar-home"): string {
  return join(tempRoot, name);
}

function writeConfig(home: string, raw: unknown, mode: number): string {
  mkdirSync(home, { recursive: true });
  const filePath = join(home, "config.json");
  writeFileSync(filePath, JSON.stringify(raw, null, 2), "utf8");
  chmodSync(filePath, mode);
  return filePath;
}

function modeOf(filePath: string): string {
  return formatFileMode(statSync(filePath).mode);
}

function apiKeyConfig(): Record<string, unknown> {
  return {
    model: "m",
    providers: { local: { protocol: "openai", baseUrl: "http://127.0.0.1:9/v1", apiKey: SECRET } },
    models: { m: { provider: "local" } },
  };
}

function apiKeyEnvConfig(): Record<string, unknown> {
  return {
    model: "m",
    providers: { local: { protocol: "openai", baseUrl: "http://127.0.0.1:9/v1", apiKeyEnv: "SONAR_TEST_KEY" } },
    models: { m: { provider: "local" } },
  };
}

function credentialFreeConfig(): Record<string, unknown> {
  return {
    model: "m",
    providers: { local: { protocol: "openai", baseUrl: "http://127.0.0.1:9/v1" } },
    models: { m: { provider: "local" } },
  };
}

function captureConfigError(action: () => unknown): ConfigError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error as ConfigError;
  }
  throw new Error("期望抛出 ConfigError，但调用没有抛出错误");
}

// ---------------------------------------------------------------------------
// 纯函数：权限判定 / 明文 apiKey 识别
// ---------------------------------------------------------------------------

describe("checkCredentialFilePermission（纯函数）", () => {
  test("POSIX 0600（仅属主可读写）安全", () => {
    expect(checkCredentialFilePermission({ mode: 0o100600, uid: 1000 }, { platform: "linux", euid: 1000 })).toEqual({
      safe: true,
    });
  });

  test("POSIX 无 group/other 位（如 0700）按 mode & 0o077 口径安全", () => {
    expect(checkCredentialFilePermission({ mode: 0o100700, uid: 1000 }, { platform: "linux", euid: 1000 })).toEqual({
      safe: true,
    });
  });

  test.each([
    [0o100644, "0644"],
    [0o100640, "0640"],
    [0o100604, "0604"],
    [0o100660, "0660"],
    [0o100601, "0601"],
  ])("POSIX group/other 有权限位（%s → %s）不安全", (mode, expectedText) => {
    const verdict = checkCredentialFilePermission({ mode, uid: 1000 }, { platform: "linux", euid: 1000 });
    expect(verdict).toEqual({ safe: false, issue: "group-or-other", actualMode: expectedText });
  });

  test("POSIX 属主不是当前用户 → 不安全（issue=owner）", () => {
    const verdict = checkCredentialFilePermission({ mode: 0o100600, uid: 1001 }, { platform: "linux", euid: 1000 });
    expect(verdict).toEqual({ safe: false, issue: "owner", actualMode: "0600", uid: 1001, euid: 1000 });
  });

  test("Windows 无 POSIX 权限位：0644 也跳过检查、不误报", () => {
    expect(checkCredentialFilePermission({ mode: 0o100644, uid: 0 }, { platform: "win32", euid: 1000 })).toEqual({
      safe: true,
    });
    expect(checkCredentialFilePermission({ mode: 0o100604, uid: 1 }, { platform: "win32", euid: 0 })).toEqual({
      safe: true,
    });
  });

  test("formatFileMode 输出四位八进制文本", () => {
    expect(formatFileMode(0o100644)).toBe("0644");
    expect(formatFileMode(0o100600)).toBe("0600");
    expect(formatFileMode(0o100604)).toBe("0604");
  });
});

describe("configHasPlaintextApiKey（纯函数）", () => {
  test("provider 含非空字符串 apiKey → true", () => {
    expect(configHasPlaintextApiKey(apiKeyConfig())).toBe(true);
    expect(
      configHasPlaintextApiKey({
        providers: { a: { apiKeyEnv: "X" }, b: { apiKey: SECRET, apiKeyEnv: "Y" } },
      }),
    ).toBe(true);
  });

  test("仅 apiKeyEnv / 无凭据 / 空白 apiKey / 非对象 → false", () => {
    expect(configHasPlaintextApiKey(apiKeyEnvConfig())).toBe(false);
    expect(configHasPlaintextApiKey(credentialFreeConfig())).toBe(false);
    expect(configHasPlaintextApiKey({ providers: { a: { apiKey: "   " } } })).toBe(false);
    expect(configHasPlaintextApiKey({ providers: { a: { apiKey: 123 } } })).toBe(false);
    expect(configHasPlaintextApiKey(null)).toBe(false);
    expect(configHasPlaintextApiKey({ providers: [] })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// loadConfig 权限检查（真实文件 chmod）
// ---------------------------------------------------------------------------

describe("loadConfig 凭据文件权限", () => {
  test("明文 apiKey + 0600 → 正常加载，apiKey 保留", () => {
    const home = sonarHomePath();
    writeConfig(home, apiKeyConfig(), 0o600);

    const config = loadConfig(home);
    expect(config.providers.local?.apiKey).toBe(SECRET);
    expect(config.model).toBe("m");
  });

  test("明文 apiKey + 0644 → 拒绝加载：中文报错含路径/实际权限/要求 0600/修复命令，且不打印 apiKey", () => {
    const home = sonarHomePath();
    const filePath = writeConfig(home, apiKeyConfig(), 0o644);

    const error = captureConfigError(() => loadConfig(home));
    expect(error.kind).toBe("insecure-permissions");
    expect(error.path).toBe(filePath);
    expect(error.message).toContain(filePath);
    expect(error.message).toContain("明文 apiKey");
    expect(error.message).toContain("0644");
    expect(error.message).toContain("0600");
    expect(error.message).toContain(`chmod 600 ${filePath}`);
    expect(error.message).toContain("sonar --fix-permissions");
    expect(error.message).toContain("拒绝");
    // 中文错误文案
    expect(error.message).toMatch(/[\u4e00-\u9fff]/);
    // 绝不打印 apiKey 值
    expect(error.message).not.toContain(SECRET);
  });

  test.each([
    [0o640, "0640"],
    [0o604, "0604"],
    [0o660, "0660"],
  ])("明文 apiKey + 0o%s（%s）→ 拒绝且报错含实际权限", (mode, expectedText) => {
    const home = sonarHomePath(`home-${expectedText}`);
    const filePath = writeConfig(home, apiKeyConfig(), mode);

    const error = captureConfigError(() => loadConfig(home));
    expect(error.kind).toBe("insecure-permissions");
    expect(error.message).toContain(expectedText);
    expect(error.message).toContain(`chmod 600 ${filePath}`);
    expect(error.message).not.toContain(SECRET);
  });

  test("同时有明文 apiKey 与 apiKeyEnv，0644 仍拒绝（按含明文 apiKey 处理）", () => {
    const home = sonarHomePath();
    const raw = apiKeyConfig();
    (raw["providers"] as Record<string, Record<string, unknown>>)["local"]!["apiKeyEnv"] = "SONAR_TEST_KEY";
    writeConfig(home, raw, 0o644);

    const error = captureConfigError(() => loadConfig(home));
    expect(error.kind).toBe("insecure-permissions");
    expect(error.message).not.toContain(SECRET);
  });

  test("仅 apiKeyEnv + 0644 → 正常加载（不受 0600 限制）", () => {
    const home = sonarHomePath();
    writeConfig(home, apiKeyEnvConfig(), 0o644);

    const config = loadConfig(home);
    expect(config.providers.local?.apiKeyEnv).toBe("SONAR_TEST_KEY");
    expect(config.providers.local?.apiKey).toBeUndefined();
  });

  test("无凭据的 config + 0644 → 正常加载（不误伤）", () => {
    const home = sonarHomePath();
    writeConfig(home, credentialFreeConfig(), 0o644);

    const config = loadConfig(home);
    expect(config.model).toBe("m");
    expect(config.providers.local).toEqual({ protocol: "openai", baseUrl: "http://127.0.0.1:9/v1" });
  });

  test("含明文 apiKey 但 0644 且字段另有错误：先报权限拒绝（不暴露字段值）", () => {
    const home = sonarHomePath();
    const raw = apiKeyConfig();
    (raw["providers"] as Record<string, Record<string, unknown>>)["local"]!["protocol"] = "grpc";
    writeConfig(home, raw, 0o644);

    const error = captureConfigError(() => loadConfig(home));
    expect(error.kind).toBe("insecure-permissions");
    expect(error.message).not.toContain(SECRET);
  });

  test("非法 JSON 且含 apiKey 字面值 + 0644：解析报错也不泄露密钥", () => {
    const home = sonarHomePath();
    mkdirSync(home, { recursive: true });
    const filePath = join(home, "config.json");
    writeFileSync(filePath, `{"providers":{"local":{"apiKey":"${SECRET}"}`, "utf8");
    chmodSync(filePath, 0o644);

    const error = captureConfigError(() => loadConfig(home));
    expect(error.kind).toBe("invalid-json");
    expect(error.message).not.toContain(SECRET);
  });

  test("Windows 分支：含明文 apiKey + 0644 也不误报（loadConfig 平台注入 win32 可加载）", () => {
    const home = sonarHomePath();
    const filePath = writeConfig(home, apiKeyConfig(), 0o644);

    expect(() =>
      checkConfigCredentialPermissions(filePath, apiKeyConfig(), { platform: "win32", euid: 1000 }),
    ).not.toThrow();

    const config = loadConfig(home, { platform: "win32" });
    expect(config.providers.local?.apiKey).toBe(SECRET);
    // 默认（非 Windows）仍拒绝
    expect(captureConfigError(() => loadConfig(home)).kind).toBe("insecure-permissions");
  });

  test("symlink 按目标真实权限检查：指向 0644 目标仍拒绝，指向 0600 目标放行", () => {
    const targetBad = join(tempRoot, "target-bad.json");
    writeFileSync(targetBad, JSON.stringify(apiKeyConfig()), "utf8");
    chmodSync(targetBad, 0o644);
    const homeBad = sonarHomePath("home-symlink-bad");
    mkdirSync(homeBad, { recursive: true });
    symlinkSync(targetBad, join(homeBad, "config.json"));

    const error = captureConfigError(() => loadConfig(homeBad));
    expect(error.kind).toBe("insecure-permissions");
    expect(error.message).toContain("0644");

    const targetGood = join(tempRoot, "target-good.json");
    writeFileSync(targetGood, JSON.stringify(apiKeyConfig()), "utf8");
    chmodSync(targetGood, 0o600);
    const homeGood = sonarHomePath("home-symlink-good");
    mkdirSync(homeGood, { recursive: true });
    symlinkSync(targetGood, join(homeGood, "config.json"));

    expect(loadConfig(homeGood).providers.local?.apiKey).toBe(SECRET);
  });
});

// ---------------------------------------------------------------------------
// fixConfigPermissions 修复入口（函数）
// ---------------------------------------------------------------------------

describe("fixConfigPermissions 修复入口", () => {
  test("明文 apiKey + 0644 → 收紧为 0600（报告原权限），之后 loadConfig 成功且密钥未变", () => {
    const home = sonarHomePath();
    const filePath = writeConfig(home, apiKeyConfig(), 0o644);
    const contentBefore = readFileSync(filePath, "utf8");

    const result = fixConfigPermissions(home);
    expect(result).toEqual({
      status: "fixed",
      path: filePath,
      previousMode: "0644",
      newMode: "0600",
    });
    expect(modeOf(filePath)).toBe("0600");
    expect(readFileSync(filePath, "utf8")).toBe(contentBefore);

    const config = loadConfig(home);
    expect(config.providers.local?.apiKey).toBe(SECRET);
  });

  test("明文 apiKey + 0640 → 收紧为 0600", () => {
    const home = sonarHomePath();
    const filePath = writeConfig(home, apiKeyConfig(), 0o640);

    const result = fixConfigPermissions(home);
    expect(result).toMatchObject({ status: "fixed", previousMode: "0640", newMode: "0600" });
    expect(modeOf(filePath)).toBe("0600");
    expect(loadConfig(home).providers.local?.apiKey).toBe(SECRET);
  });

  test("明文 apiKey + 已 0600 → already-safe，不修改", () => {
    const home = sonarHomePath();
    const filePath = writeConfig(home, apiKeyConfig(), 0o600);

    const result = fixConfigPermissions(home);
    expect(result).toEqual({ status: "already-safe", path: filePath, mode: "0600" });
    expect(modeOf(filePath)).toBe("0600");
  });

  test("仅 apiKeyEnv + 0644 → no-credential，绝不改权限", () => {
    const home = sonarHomePath();
    const filePath = writeConfig(home, apiKeyEnvConfig(), 0o644);

    const result = fixConfigPermissions(home);
    expect(result).toEqual({ status: "no-credential", path: filePath });
    expect(modeOf(filePath)).toBe("0644");
  });

  test("无凭据 config + 0644 → no-credential，绝不改权限", () => {
    const home = sonarHomePath();
    const filePath = writeConfig(home, credentialFreeConfig(), 0o644);

    const result = fixConfigPermissions(home);
    expect(result).toEqual({ status: "no-credential", path: filePath });
    expect(modeOf(filePath)).toBe("0644");
  });

  test("非法 JSON + 0644 → 抛 invalid-json，且不改文件权限（不盲改非凭据文件）", () => {
    const home = sonarHomePath();
    mkdirSync(home, { recursive: true });
    const filePath = join(home, "config.json");
    writeFileSync(filePath, '{ "providers": ', "utf8");
    chmodSync(filePath, 0o644);

    const error = captureConfigError(() => fixConfigPermissions(home));
    expect(error.kind).toBe("invalid-json");
    expect(error.path).toBe(filePath);
    expect(modeOf(filePath)).toBe("0644");
  });

  test("配置文件缺失 → 抛 missing，不创建文件", () => {
    const home = sonarHomePath();
    const filePath = join(home, "config.json");

    const error = captureConfigError(() => fixConfigPermissions(home));
    expect(error.kind).toBe("missing");
    expect(error.path).toBe(filePath);
    expect(existsSync(filePath)).toBe(false);
  });

  test("只改目标 config.json，不隐式改同目录其它文件", () => {
    const home = sonarHomePath();
    const filePath = writeConfig(home, apiKeyConfig(), 0o644);
    const otherPath = join(home, "notes.txt");
    writeFileSync(otherPath, "keep me\n", "utf8");
    chmodSync(otherPath, 0o644);

    expect(fixConfigPermissions(home).status).toBe("fixed");
    expect(modeOf(filePath)).toBe("0600");
    expect(modeOf(otherPath)).toBe("0644");
    expect(readFileSync(otherPath, "utf8")).toBe("keep me\n");
  });

  test("Windows 平台（注入）→ skipped-platform，不改权限", () => {
    const home = sonarHomePath();
    const filePath = writeConfig(home, apiKeyConfig(), 0o644);

    const result = fixConfigPermissions(home, { platform: "win32" });
    expect(result).toEqual({ status: "skipped-platform", path: filePath });
    expect(modeOf(filePath)).toBe("0644");
  });

  test("属主不是当前用户（注入 euid 模拟）→ cannot-fix-owner，不改权限", () => {
    const home = sonarHomePath();
    const filePath = writeConfig(home, apiKeyConfig(), 0o644);
    const actualUid = statSync(filePath).uid;

    const result = fixConfigPermissions(home, { euid: actualUid + 1 });
    expect(result).toMatchObject({
      status: "cannot-fix-owner",
      path: filePath,
      actualMode: "0644",
      uid: actualUid,
      euid: actualUid + 1,
    });
    expect(modeOf(filePath)).toBe("0644");
  });
});

// ---------------------------------------------------------------------------
// CLI 进程级：--fix-permissions 与拒绝/放行行为
// ---------------------------------------------------------------------------

interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function runSonar(args: string[], sonarHome: string): CliResult {
  const result = Bun.spawnSync({
    cmd: [process.execPath, CLI_ENTRY, ...args],
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      SONAR_HOME: sonarHome,
    },
    cwd: fakeHome,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode ?? -1,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

describe("CLI：--fix-permissions 与凭据权限口径", () => {
  test("--help 写清 600 口径、修复入口、apiKeyEnv 不受影响与 Windows 跳过", () => {
    const home = sonarHomePath();
    const result = runSonar(["--help"], home);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("--fix-permissions");
    expect(result.stdout).toContain("明文 apiKey");
    expect(result.stdout).toContain("0600");
    expect(result.stdout).toContain("0644");
    expect(result.stdout).toContain("chmod 600");
    expect(result.stdout).toContain("apiKeyEnv");
    expect(result.stdout).toContain("Windows");
    expect(existsSync(home)).toBe(false);
  });

  test("含明文 apiKey + 0644：启动被拒绝（退出码 1），stderr 含路径/0644/0600/修复命令且不泄 apiKey", () => {
    const home = sonarHomePath();
    const filePath = writeConfig(home, apiKeyConfig(), 0o644);

    const result = runSonar([], home);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(filePath);
    expect(result.stderr).toContain("0644");
    expect(result.stderr).toContain("0600");
    expect(result.stderr).toContain(`chmod 600 ${filePath}`);
    expect(result.stderr).toContain("sonar --fix-permissions");
    expect(result.stdout).not.toContain(SECRET);
    expect(result.stderr).not.toContain(SECRET);
  });

  test("含明文 apiKey + 0600：非 TTY 启动正常输出就绪摘要（退出码 0）", () => {
    const home = sonarHomePath();
    writeConfig(home, apiKeyConfig(), 0o600);

    const result = runSonar([], home);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("声呐（sonar）已就绪。");
    expect(result.stderr).toBe("");
  });

  test("仅 apiKeyEnv + 0644：非 TTY 启动正常（退出码 0，不受 0600 限制）", () => {
    const home = sonarHomePath();
    const filePath = writeConfig(home, apiKeyEnvConfig(), 0o644);

    const result = runSonar([], home);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("声呐（sonar）已就绪。");
    expect(modeOf(filePath)).toBe("0644");
  });

  test("--fix-permissions：0644 → 0600，修复后 loadConfig 成功；再跑一次提示已安全", () => {
    const home = sonarHomePath();
    const filePath = writeConfig(home, apiKeyConfig(), 0o644);

    const first = runSonar(["--fix-permissions"], home);
    expect(first.exitCode).toBe(0);
    expect(first.stdout).toContain(filePath);
    expect(first.stdout).toContain("0644");
    expect(first.stdout).toContain("0600");
    expect(first.stderr).toBe("");
    expect(modeOf(filePath)).toBe("0600");
    expect(loadConfig(home).providers.local?.apiKey).toBe(SECRET);
    expect(first.stdout).not.toContain(SECRET);

    const second = runSonar(["--fix-permissions"], home);
    expect(second.exitCode).toBe(0);
    expect(second.stdout).toContain("已是 0600");
    expect(second.stderr).toBe("");
  });

  test("--fix-permissions：仅 apiKeyEnv + 0644 → 不改文件并说明无需修改", () => {
    const home = sonarHomePath();
    const filePath = writeConfig(home, apiKeyEnvConfig(), 0o644);

    const result = runSonar(["--fix-permissions"], home);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("apiKeyEnv");
    expect(result.stdout).toContain("未修改");
    expect(result.stdout).toContain(filePath);
    expect(modeOf(filePath)).toBe("0644");
  });

  test("--fix-permissions 不接受额外参数（退出码 2）", () => {
    const home = sonarHomePath();
    const result = runSonar(["--fix-permissions", "extra"], home);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("--fix-permissions");
    expect(result.stderr).toContain("不接受额外参数");
  });

  test("--fix-permissions：缺失配置 → 退出码 1 中文报错，不创建文件", () => {
    const home = sonarHomePath();
    const result = runSonar(["--fix-permissions"], home);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("未找到配置文件");
    expect(result.stderr).toContain(join(home, "config.json"));
    expect(existsSync(join(home, "config.json"))).toBe(false);
  });

  test("--fix-permissions：非法 JSON → 退出码 1，不盲改宽权限文件", () => {
    const home = sonarHomePath();
    mkdirSync(home, { recursive: true });
    const filePath = join(home, "config.json");
    writeFileSync(filePath, '{ "providers": ', "utf8");
    chmodSync(filePath, 0o644);

    const result = runSonar(["--fix-permissions"], home);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("不是合法的 JSON");
    expect(modeOf(filePath)).toBe("0644");
  });

  test("-p 后跟 --fix-permissions 视为缺少提示词（退出码 2，不触发修复）", () => {
    const home = sonarHomePath();
    const result = runSonar(["-p", "--fix-permissions"], home);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("需要一个提示词");
  });
});
