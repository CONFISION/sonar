#!/usr/bin/env bash
# 声呐 v1 DoD 自动检查（轻量入口）：
#   bash scripts/dod-check.sh [--compile]
# 依次执行：bun test（全量 531+ 用例）→ bun run typecheck → bun run build（bundle + 内嵌模板冒烟）
#           → 安装冒烟（bun install -g 临时全局 + 假 provider 的 sonar -p / --json）
# 加 --compile 时额外验证 bun build --compile 单文件可执行（约 150MB，生成在 dist/，已被 .gitignore 忽略）。
#
# 逐条 DoD 证据与「手动待验」项见 docs/testing.md；本脚本只跑可自动复现的部分。
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 1

COMPILE=0
for arg in "$@"; do
  case "$arg" in
    --compile) COMPILE=1 ;;
    -h|--help)
      sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "未知参数：$arg（支持 --compile / --help）" >&2
      exit 2
      ;;
  esac
done

BUN="${BUN:-}"
if [ -z "$BUN" ]; then
  if command -v bun >/dev/null 2>&1; then
    BUN="$(command -v bun)"
  elif [ -x "$HOME/.bun/bin/bun" ]; then
    BUN="$HOME/.bun/bin/bun"
  else
    echo "找不到 bun：请先安装 Bun（https://bun.sh）或设置 BUN=/path/to/bun。" >&2
    exit 1
  fi
fi
export PATH="$(dirname "$BUN"):$PATH"

TMP_LOG="$(mktemp -d "${TMPDIR:-/tmp}/sonar-dod-check-XXXXXX")"
cleanup() { rm -rf "$TMP_LOG"; }
trap cleanup EXIT

PASS_COUNT=0
FAIL_COUNT=0
RESULTS=()

run_step() {
  local label="$1"
  shift
  local log="$TMP_LOG/$(echo "$label" | tr ' /' '__').log"
  echo "── $label"
  if "$@" >"$log" 2>&1; then
    local detail
    detail="$(tail -n 1 "$log" | tr -d '\r')"
    echo "   PASS  ${detail}"
    RESULTS+=("PASS  $label")
    PASS_COUNT=$((PASS_COUNT + 1))
  else
    echo "   FAIL  输出末尾如下（完整日志在本次临时目录，退出后清理）："
    tail -n 25 "$log" | sed 's/^/         /'
    RESULTS+=("FAIL  $label")
    FAIL_COUNT=$((FAIL_COUNT + 1))
  fi
}

run_step "DoD ⑩ 全量测试（bun test）" "$BUN" test
run_step "类型检查（bun run typecheck）" "$BUN" run typecheck
if [ "$COMPILE" -eq 1 ]; then
  run_step "构建 bundle + compile（bun run compile）" "$BUN" run compile
else
  run_step "构建 bundle + 内嵌模板冒烟（bun run build）" "$BUN" run build
fi
run_step "安装冒烟（bun install -g → sonar --help / -p / --json）" "$BUN" scripts/install-smoke.ts

echo
echo "======== DoD 自动检查摘要 ========"
for line in "${RESULTS[@]}"; do
  echo "  $line"
done
echo "  通过 $PASS_COUNT 项，失败 $FAIL_COUNT 项"
echo "  逐条 DoD 证据（含手动待验项）见 docs/testing.md"
if [ "$FAIL_COUNT" -gt 0 ]; then
  exit 1
fi
exit 0
