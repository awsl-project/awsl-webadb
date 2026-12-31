#!/usr/bin/env bash
set -euo pipefail

work=$(mktemp -d "$RUNNER_TEMP/idroid.XXXXXXXX")
sudo apt-get update -qq
sudo apt-get install -y --no-install-recommends cmake ninja-build g++ zlib1g-dev zstd unzip

git clone --depth 1 --branch v0.14.1 https://github.com/tiann/iDroid.git "$work/iDroid"
git clone --depth 1 --branch v1.3.0 https://github.com/owngoal-dev/xcodebuild-linux-action-arm64.git "$work/runtime"
scripts="$work/runtime/scripts"
"$scripts/setup-idroid-macos.sh" "$work"

guest="$work/root/work/workspace"
mkdir -p "$guest/bin" bin
cp -a src dist node_modules package.json tsconfig.json "$guest/"
tgz=$(npm pack --silent --pack-destination "$work" "@oven/bun-darwin-aarch64@$(bun --version)")
tar xzf "$work/$tgz" -C "$guest/bin" --strip-components=2 package/bin/bun
node -p 'require("./package.json").version' > "$guest/version"

"$scripts/run-xcodebuild-linux.sh" --root "$work/root" --ikernel "$work/build-ikernel/ikernel" \
  --timeout 360 -- /bin/sh -ec '
    cd /work/workspace
    test "$(uname -sm)" = "Darwin arm64"
    export PATH="$PWD/bin:$PATH"
    bun run compile:aot --outfile bin/awsl-webadb-macos-arm64
    test "$(bin/awsl-webadb-macos-arm64 --version)" = "$(cat version)"
    bin/awsl-webadb-macos-arm64 --help
  '
install -m 755 "$guest/bin/awsl-webadb-macos-arm64" bin/
