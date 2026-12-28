#!/usr/bin/env bash
set -euo pipefail
umask 077
cd -- "$(dirname -- "$0")"
action=${1:-8799}

message() {
  printf '[额度一念] %s\n' "$1" >&2
  if [[ "$action" == --desktop || "$action" == --stop ]] && [[ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]] && command -v notify-send >/dev/null; then
    notify-send '额度一念' "$1" >/dev/null 2>&1 || :
  fi
}
fail() { message "$1"; exit 1; }

# 只探测实际可用的接口。部分发行版裁剪了内置模块。
probe_node() {
  "$1" --no-warnings -e '
    const major = Number(process.versions.node.split(".")[0]);
    if (major < 20) process.exit(1);
    const missing = [];
    try {
      const db = new (require("node:sqlite").DatabaseSync)(":memory:");
      db.close();
    } catch { missing.push("SQLite"); }
    if (typeof require("node:zlib").zstdDecompressSync !== "function") missing.push("Zstandard");
    if (typeof globalThis.WebSocket !== "function") missing.push("WebSocket");
    console.log(process.version + "|" + missing.join("、") + "|" + (process.allowedNodeEnvironmentFlags.has("--use-env-proxy") ? "proxy" : "direct"));
  ' 2>/dev/null
}

if [[ -n "${QUOTAMIND_NODE:-}" ]]; then
  runtime=$QUOTAMIND_NODE
  features=$(probe_node "$runtime") || fail '指定的 Node.js 无法运行或版本低于 20。建议使用 Node.js 24。'
elif [[ -x "$PWD/runtime/bin/node" ]] && features=$(probe_node "$PWD/runtime/bin/node"); then
  runtime="$PWD/runtime/bin/node"
else
  runtime=$(command -v node) || fail '未找到 Node.js。请使用包含 Node.js 24 的 Linux 便携包。'
  features=$(probe_node "$runtime") || fail '需要 Node.js 20 或更高版本，建议使用 Node.js 24。'
fi
IFS='|' read -r version missing proxy_mode <<< "$features"
if [[ "$action" == --check ]]; then
  printf 'Node.js %s  %s\n' "$version" "$runtime"
  if [[ -n "$missing" ]]; then
    message "基础模式，缺少 $missing。建议使用 Node.js 24。"
    exit 2
  fi
  printf 'SQLite、Zstandard、WebSocket 均可用。\n'
  exit 0
fi
opts=()
if [[ "$proxy_mode" == proxy ]]; then opts+=(--use-env-proxy); fi
if [[ -n "$missing" && "$action" != --stop && "$action" != --status ]]; then
  message "Node.js $version 缺少 $missing，部分本地统计或同步不可用。建议使用 Node.js 24。"
fi
case "$action" in
  --desktop|--status|--stop)
    [[ "$(uname -s)" == Linux ]] || fail '桌面启动器适用于 Linux。其他系统请用 bash start.sh。'
    command -v flock >/dev/null || fail '请安装 util-linux 提供的 flock。'
    profile="${XDG_DATA_HOME:-$HOME/.local/share}/quotamind"
    [[ "$profile" == /* ]] || fail '用户数据目录必须是绝对路径。'
    mkdir -p -- "$profile" || fail '无法创建用户数据目录。'
    [[ -O "$profile" && ! -L "$profile" ]] || fail '需要当前用户拥有的独立数据目录。'
    chmod 700 -- "$profile"
    export QUOTA_BOARD_DESKTOP=1 QUOTA_BOARD_DATA="$profile/data"
    # 持有目录锁的进程独占面板。重复启动不依赖 PID 文件。
    exec 9< "$profile"
    role=client
    if flock -n 9; then
      if [[ "$action" != --desktop ]]; then message '面板未运行。'; exit 0; fi
      role=owner
    fi
    exec "$runtime" "${opts[@]}" packaging/linux/desktop.mjs "$role" "$action"
    ;;
  --shortcuts)
    exec "$runtime" packaging/linux/shortcuts.mjs "${2:-$PWD}"
    ;;
  *)
    [[ "$action" =~ ^[0-9]{1,5}$ ]] && ((10#$action <= 65535)) || fail '用法：bash start.sh [端口 | --check | --desktop | --status | --stop | --shortcuts 目录]'
    if [[ "$proxy_mode" != proxy ]]; then
      printf '[quota-board] 当前 Node 不支持自动读取代理的选项，将尝试直连。\n' >&2
    fi
    exec "$runtime" "${opts[@]}" server.mjs --port "$action"
    ;;
esac
