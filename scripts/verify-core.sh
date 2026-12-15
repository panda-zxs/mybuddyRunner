#!/usr/bin/env bash
set -euo pipefail
cd "$SOURCE_DIR"
heartbeat() {
  while sleep 60 >/dev/null 2>&1; do
    echo "Core verification active: $(date -u '+%H:%M:%S UTC')"
    ps -eo pid,ppid,pcpu,rss,comm | awk 'NR == 1 || /rustc|cargo|clippy/' || true
  done
}
heartbeat &
heartbeat_pid=$!
trap 'kill "$heartbeat_pid" 2>/dev/null || true' EXIT
stage() {
  local label="$1"
  shift
  echo "::group::$label"
  local started=$SECONDS
  local status=0
  "$@" || status=$?
  echo "$label: $((SECONDS - started))s, exit=$status"
  echo "::endgroup::"
  return "$status"
}
if [ ! -f Cargo.toml ] && [ -f codex-rs/Cargo.toml ]; then
  if [ -f scripts/check-guardrails.py ]; then
    stage 'Core guardrails' python3 scripts/check-guardrails.py
  fi
  cd codex-rs
  stage 'Core workspace check' cargo check --workspace --locked
  stage 'Core mybuddy tests' cargo test --locked \
    -p mybuddy-stream-protocol \
    -p mybuddy-llm-protocol \
    -p mybuddy-model-runtime \
    -p mybuddy-engine-ext \
    -p mybuddy-auth \
    -p mybuddy-user-terminal \
    -p mybuddy-market-authoring \
    -p mybuddy-remote-ssh \
    -p mybuddy-remote-control \
    -p mybuddy-ext-media \
    -p mybuddy-ext-cron \
    -p mybuddy-ext-channel \
    -p mybuddy-ext-office \
    -p mybuddy-ext-os-stt \
    -p mybuddy-core-app
  exit 0
fi
stage 'Core format' cargo fmt --all -- --check
stage 'Core Clippy' cargo clippy --workspace --locked -- -D warnings
if command -v cargo-nextest >/dev/null 2>&1; then
  stage 'Core workspace tests' cargo nextest run --workspace --locked
else
  stage 'Core workspace tests' cargo test --workspace --locked
fi
