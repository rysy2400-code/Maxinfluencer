#!/usr/bin/env bash
# 部署 web/worker 到指定 SHA；crawler 按平台注册表中的 active release 部署。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
TARGET_SHA="${1:-$(git -C "$REPO_ROOT" rev-parse HEAD)}"

fail=0
pids=()
names=()

bash "$REPO_ROOT/ops/deploy.sh" web "$TARGET_SHA" & pids+=($!); names+=("web")
bash "$REPO_ROOT/ops/deploy.sh" worker "$TARGET_SHA" & pids+=($!); names+=("worker")

for i in "${!pids[@]}"; do
  if ! wait "${pids[$i]}"; then
    echo "[deploy] failed: ${names[$i]}" >&2
    fail=1
  fi
done

if [[ "$fail" -eq 0 ]]; then
  for role in youtube tiktok instagram; do
    (unset TARGET_SHA; "$SCRIPT_DIR/deploy-platform-crawlers.sh" "$role") &
    pids+=($!)
    names+=("crawler-role:$role")
  done
  for i in 0 1 2; do
    idx=$((${#pids[@]} - 3 + i))
    if ! wait "${pids[$idx]}"; then
      echo "[deploy] failed: ${names[$idx]}" >&2
      fail=1
    fi
  done
fi

if [[ "$fail" -ne 0 ]]; then
  echo "[deploy] completed with failures at sha=$TARGET_SHA" >&2
  exit 1
fi

echo "[deploy] web/worker OK at sha=$TARGET_SHA; crawler roles OK at registry releases"
