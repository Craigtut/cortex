#!/usr/bin/env bash
# Build the self-contained install the Harbor adapter puts into each task
# container: Node plus Cortex and Cortex Code with every dependency, for
# linux/amd64 (what Terminal-Bench images are). Built once here, so a trial
# installs by unpacking one file: no package manager, no downloads, nothing
# that depends on the task image's mirrors or the network at setup time.
#
#   ./scripts/pack.sh                  build from this checkout
#   ./scripts/pack.sh --npm 0.7.0      bundle a published version instead
#
# Rerun after any change you want a trial to see. Needs Docker.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
dist="$root/evals/.dist"
platform="linux/amd64"
node_image="node:24-bookworm-slim"
bundle="cortex-eval-linux-amd64.tgz"

npm_version=""
if [ "${1:-}" = "--npm" ]; then
  npm_version="${2:?usage: pack.sh [--npm <version>]}"
fi

mkdir -p "$dist"
find "$dist" -maxdepth 1 \( -name 'animus-labs-*.tgz' -o -name "$bundle" -o -name build.json \) -delete

if [ -n "$npm_version" ]; then
  specs="@animus-labs/cortex@$npm_version @animus-labs/cortex-code@$npm_version"
  source_json="\"npm\":\"$npm_version\""
else
  cd "$root"
  npm run build -w packages/cortex -w packages/cortex-code
  npm pack -w packages/cortex -w packages/cortex-code --pack-destination "$dist" >/dev/null
  specs="$(cd "$dist" && ls animus-labs-cortex-[0-9]*.tgz animus-labs-cortex-code-[0-9]*.tgz | sed 's|^|/dist/|' | tr '\n' ' ')"
  sha="$(git rev-parse HEAD)"
  dirty=false
  git diff --quiet HEAD -- packages/cortex packages/cortex-code || dirty=true
  [ "$dirty" = true ] && echo "warning: packages/ has uncommitted changes; this build is not reproducible from $sha" >&2
  source_json="\"gitSha\":\"$sha\",\"dirty\":$dirty"
fi

# Install inside the target platform so platform-specific dependencies (the
# ripgrep binary) are the Linux ones, then pack Node in beside them.
node_version="$(docker run --rm --platform "$platform" -v "$dist:/dist" "$node_image" bash -euo pipefail -c "
  mkdir -p /build && cd /build
  echo '{\"name\":\"cortex-eval\",\"private\":true}' > package.json
  npm install --no-audit --no-fund --loglevel=error $specs >&2
  mkdir -p node/bin && cp \"\$(command -v node)\" node/bin/node
  node/bin/node node_modules/@animus-labs/cortex-code/dist/index.js --version >&2
  tar -czf /dist/$bundle -C /build node node_modules package.json
  node --version
")"

printf '{%s,"node":"%s","platform":"%s","packedAt":"%s"}\n' \
  "$source_json" "$node_version" "$platform" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$dist/build.json"
ls -lh "$dist"
