#!/usr/bin/env bash
# This package is deliberately outside pnpm-workspace.yaml (no lockfile churn).
# After `pnpm install` at the repo root, link the workspace deps it compiles
# and tests against.
set -euo pipefail
pkg="$(cd "$(dirname "$0")/.." && pwd)"
repo="$(cd "$pkg/../.." && pwd)"
mkdir -p "$pkg/node_modules/@paperclipai" "$pkg/node_modules/@types"
ln -sfn "$repo/packages/adapters/kimi-local" "$pkg/node_modules/@paperclipai/adapter-kimi-local"
ln -sfn "$repo/packages/adapter-utils" "$pkg/node_modules/@paperclipai/adapter-utils"
ln -sfn "$(readlink -f "$repo/packages/adapter-utils/node_modules/@types/node")" "$pkg/node_modules/@types/node"
echo "linked into $pkg/node_modules"
