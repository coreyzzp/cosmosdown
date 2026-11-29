#!/usr/bin/env bash
# 一键构建 macOS 发行包，安装到「应用程序」并打开。
# 用法：./scripts/build-install.sh
# 可选：INSTALL_DIR、OPEN_APP=0（只安装不打开）
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [[ -f "${HOME}/.cargo/env" ]]; then
  # shellcheck disable=SC1091
  source "${HOME}/.cargo/env"
fi

PRODUCT="SwimAudio"
BUNDLE_ID="com.corey.miniubrowser"
BINARY="miniubrowser"
INSTALL_DIR="${INSTALL_DIR:-/Applications}"
APP_SRC="${ROOT}/src-tauri/target/release/bundle/macos/${PRODUCT}.app"
APP_DEST="${INSTALL_DIR%/}/${PRODUCT}.app"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "目前只支持在 macOS 上构建并安装。" >&2
  exit 1
fi

if [[ "${APP_DEST}" != */"${PRODUCT}.app" || "${APP_DEST}" == "${APP_SRC}" ]]; then
  echo "安装路径必须是 ${PRODUCT}.app，且不能覆盖构建产物。" >&2
  exit 1
fi

if ! command -v pnpm >/dev/null 2>&1; then
  echo "未找到 pnpm。请先安装 pnpm 10（本仓库指定 pnpm@10.12.1）。" >&2
  exit 1
fi

if ! command -v cargo >/dev/null 2>&1; then
  echo "未找到 cargo。请先安装 Rust stable。" >&2
  exit 1
fi

echo "→ 安装依赖"
pnpm install --frozen-lockfile

echo "→ 构建并打包（前端 + Rust release，首次会比较久）"
pnpm tauri:build

if [[ ! -d "${APP_SRC}/Contents" ]]; then
  echo "没有找到应用包：${APP_SRC}" >&2
  exit 1
fi

mkdir -p "${INSTALL_DIR}"
if [[ ! -w "${INSTALL_DIR}" ]]; then
  echo "没有写入权限：${INSTALL_DIR}" >&2
  echo "可改用：INSTALL_DIR=\"${HOME}/Applications\" ${0}" >&2
  exit 1
fi

if pgrep -x "${BINARY}" >/dev/null 2>&1; then
  echo "→ 正在退出正在运行的 ${PRODUCT}"
  osascript -e "tell application id \"${BUNDLE_ID}\" to quit" || true
  for _ in $(seq 1 20); do
    pgrep -x "${BINARY}" >/dev/null 2>&1 || break
    sleep 0.5
  done
  if pgrep -x "${BINARY}" >/dev/null 2>&1; then
    echo "${PRODUCT} 仍在运行。请先手动退出后再安装，避免覆盖正在写入设备的进程。" >&2
    exit 1
  fi
fi

echo "→ 安装到 ${APP_DEST}"
rm -rf "${APP_DEST}"
ditto "${APP_SRC}" "${APP_DEST}"
xattr -dr com.apple.quarantine "${APP_DEST}" 2>/dev/null || true

if [[ "${OPEN_APP:-1}" != "0" ]]; then
  echo "→ 打开 ${PRODUCT}"
  open "${APP_DEST}"
fi

echo "已安装：${APP_DEST}"
