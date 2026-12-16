#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if [[ ! -d node_modules ]]; then
  echo "请先在本目录运行 npm ci（或 npm install）。" >&2
  exit 1
fi
if [[ -z "${CMAKE:-}" ]] && ! command -v cmake >/dev/null 2>&1; then
  if [[ -x "${HOME}/.cache/rustdesk-build-deps/root/usr/bin/cmake" ]]; then
    export CMAKE="${HOME}/.cache/rustdesk-build-deps/root/usr/bin/cmake"
  fi
fi
npm run build
cargo build --profile release-fast --manifest-path src-tauri/Cargo.toml --bin antigravity-tools
exec "./src-tauri/target/release-fast/antigravity-tools" "$@"
