#!/usr/bin/env bash
set -euo pipefail

work=$(mktemp -d "$RUNNER_TEMP/idroid.XXXXXXXX")
tools="$RUNNER_TEMP/idroid-tools"
if [[ ! -x "$tools/ikernel" || ! -x "$tools/fwprep" || ! -f "$tools/fetch-macos-firmware.py" ||
      ! -x "$tools/configure-headless-launchd.sh" || ! -x "$tools/run-xcodebuild-linux.sh" ]]; then
  git clone --depth 1 --branch v1.3.0 https://github.com/owngoal-dev/xcodebuild-linux-action-arm64.git "$work/runtime"
  mkdir -p "$tools"
  cp "$work/runtime/scripts/"{fetch-macos-firmware.py,configure-headless-launchd.sh,run-xcodebuild-linux.sh} "$tools/"
fi

python3 "$tools/fetch-macos-firmware.py" --out "$work/firmware" &
download=$!
if [[ -d "$work/runtime" ]]; then
  sudo apt-get update -qq
  sudo apt-get install -y --no-install-recommends cmake ninja-build g++ zlib1g-dev zstd unzip
  git clone --depth 1 --branch v0.14.1 https://github.com/tiann/iDroid.git "$work/iDroid"
  cmake -S "$work/iDroid" -B "$work/build" -G Ninja -DCMAKE_BUILD_TYPE=RelWithDebInfo
  cmake --build "$work/build" -j"$(nproc)"
  install -m 755 "$work/build/ikernel" "$tools/"
  python3 "$work/runtime/patches/fwprep-headless-macos.py" "$work/iDroid/tools/fwprep/install.go"
  CGO_ENABLED=1 "$work/iDroid/tools/fwprep/with-apfs.sh" build -trimpath -o "$tools/fwprep" .
fi
wait "$download"

mkdir -p "$work/root"
IDROID_HEADLESS_MACOS=1 "$tools/fwprep" install -firmware "$work/firmware" \
  -root "$work/root" -ikernel "$tools/ikernel" -device MacBookAir10,1
"$tools/configure-headless-launchd.sh" "$work/root"
mkdir -p "$work/root/private/tmp"
"$tools/ikernel" --root "$work/root" --panel-port 0 /usr/bin/sw_vers
"$tools/ikernel" --root "$work/root" --panel-port 0 /usr/bin/uname -a

guest="$work/root/work/workspace"
mkdir -p "$guest/bin" bin
cp -a src dist node_modules package.json tsconfig.json "$guest/"
tgz=$(npm pack --silent --pack-destination "$work" "@oven/bun-darwin-aarch64@$(bun --version)")
tar xzf "$work/$tgz" -C "$guest/bin" --strip-components=2 package/bin/bun
node -p 'require("./package.json").version' > "$guest/version"

"$tools/run-xcodebuild-linux.sh" --root "$work/root" --ikernel "$tools/ikernel" \
  --timeout 360 -- /bin/sh -ec '
    cd /work/workspace
    test "$(uname -sm)" = "Darwin arm64"
    export PATH="$PWD/bin:$PATH"
    bun run compile:aot --outfile bin/awsl-webadb-macos-arm64
    test "$(bin/awsl-webadb-macos-arm64 --version)" = "$(cat version)"
    bin/awsl-webadb-macos-arm64 --help
  '
install -m 755 "$guest/bin/awsl-webadb-macos-arm64" bin/
