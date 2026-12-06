#!/usr/bin/env bash
# Build Cortex and Cortex Code and pack both into evals/.dist, where the Harbor
# adapter installs them from. Rerun after any change you want a trial to see.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
dist="$root/evals/.dist"
mkdir -p "$dist"
find "$dist" -maxdepth 1 -name 'animus-labs-*.tgz' -delete
cd "$root"
npm run build -w packages/cortex -w packages/cortex-code
npm pack -w packages/cortex -w packages/cortex-code --pack-destination "$dist" >/dev/null
# What was packed, so every trial can record the exact build it ran.
sha="$(git rev-parse HEAD)"
dirty=false
git diff --quiet HEAD -- packages/cortex packages/cortex-code || dirty=true
[ "$dirty" = true ] && echo "warning: packages/ has uncommitted changes; this build is not reproducible from $sha" >&2
printf '{"gitSha":"%s","dirty":%s,"packedAt":"%s"}\n' "$sha" "$dirty" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$dist/build.json"
ls -1 "$dist"
