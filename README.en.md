# WebADB Desk

[简体中文](README.md) · [Quick start](#install-and-connect) · [Desktop tools](#desktop-tools) · [CLI and MCP](#cli-and-mcp) · [Development](#development) · [Releases](https://github.com/awsl-project/awsl-webadb/releases/latest)

Control Android from a browser. Mirror the phone’s screen or open apps in separate windows, then use the CLI or MCP to control the same windows. Normal use requires no root access.

![WebADB desktop with device, mirroring, file and phone tools](docs/images/desktop.webp)

## Install and connect

Run WebADB on a machine that can reach your phone. Open the [local desktop](http://127.0.0.1:3000) in a browser on that machine.

| Host | Install | Connect |
| --- | --- | --- |
| NAS or Docker host | [Docker](#docker-and-wireless-debugging) | Wireless debugging or Xiaomi Hyper Connect |
| Linux | [Binary or Homebrew](#install-on-linux-or-macos) | USB or wireless debugging |
| macOS | [Binary or Homebrew](#install-on-linux-or-macos), [build locally](#build-on-macos) | USB or wireless debugging |

### Docker and wireless debugging

The command binds to loopback on the Docker host. To reach a NAS from another computer, run `ssh -N -L 3000:127.0.0.1:3000 user@nas` on that computer using your SSH login and hostname. Keep the tunnel open and visit the [local desktop](http://127.0.0.1:3000). An authenticated HTTPS reverse proxy also works.

```bash
docker run --rm --name webadb \
  -p 127.0.0.1:3000:3000 \
  -v awsl-webadb-data:/var/lib/awsl-webadb \
  ghcr.io/awsl-project/awsl-webadb:latest
```

The container runs its own ADB server and FFmpeg. The command keeps pairing keys in a named volume and does not pass through USB. Enable Wireless debugging on the phone. In **设备连接 → ADB 无线**, use the pairing dialog’s address and code first, then connect to the address on the main Wireless debugging screen. The two ports usually differ. Verify with `docker exec webadb /app/awsl-webadb devices -f table`.

### Install on Linux or macOS

<details>
<summary>Standalone binary</summary>

Download the matching file and `SHA256SUMS` from the [same release](https://github.com/awsl-project/awsl-webadb/releases/latest). Install [ADB](https://developer.android.com/tools/releases/platform-tools) separately. File and URL camera sources also require [FFmpeg](https://ffmpeg.org/download.html) on the server.

| Host | x86-64 | ARM64 |
| --- | --- | --- |
| Linux | `awsl-webadb-linux-amd64` | `awsl-webadb-linux-arm64` |
| macOS | `awsl-webadb-macos-amd64` | `awsl-webadb-macos-arm64` |

In the download directory, set `file` to the name above. Continue only after the check reports `OK`.

```bash
file=awsl-webadb-linux-amd64
if [ "$(uname)" = Darwin ]; then
  grep "  $file$" SHA256SUMS | shasum -a 256 -c -
else
  grep "  $file$" SHA256SUMS | sha256sum -c -
fi
```

```bash
mkdir -p "$HOME/.local/bin"
install -m 755 "$file" "$HOME/.local/bin/awsl-webadb"
export PATH="$HOME/.local/bin:$PATH"
adb start-server
awsl-webadb serve
```

</details>

<details>
<summary>Homebrew and USB</summary>

On macOS, run `brew install --cask android-platform-tools`. On Linux, install ADB with your distribution’s package manager. The Homebrew formula installs FFmpeg. Enable USB debugging in Developer options and connect your phone with a data cable.

```bash
brew tap awsl-project/webadb https://github.com/awsl-project/awsl-webadb.git
brew install awsl-project/webadb/awsl-webadb
adb start-server
adb devices
```

Unlock the phone and approve the debugging prompt. Run `adb devices` again and look for `device` in the state column. Start the server in the foreground.

```bash
awsl-webadb serve
```

Open the **[local desktop](http://127.0.0.1:3000)**, select the phone in **设备连接** (Devices) and choose **手机镜像** (Mirror). Leave the server running. In a second terminal, run `awsl-webadb devices -f table` or `awsl-webadb doctor` to check the connection.

</details>

### Build on macOS

For a native AOT build, follow these steps. Install Git, Node.js, the Bun version specified in [package.json](package.json) and [Android Platform Tools](https://developer.android.com/tools/releases/platform-tools). Add `adb` to your PATH. File and URL camera sources require FFmpeg. Stop any older Homebrew service before starting the new server.

```bash
git clone https://github.com/awsl-project/awsl-webadb.git
cd awsl-webadb
bun install --frozen-lockfile
bun run build:binary
adb start-server
./bin/awsl-webadb serve
```

Open the [local desktop](http://127.0.0.1:3000). Use `./bin/awsl-webadb` for CLI commands from the repository root. To update, stop the server, run `git pull --ff-only`, reinstall dependencies, rebuild and restart.

For USB, enable USB debugging on the phone, connect the cable and approve the prompt. Check that `adb devices` lists the phone as `device`.

**Protect remote access.** Anyone with access to the desktop can operate the phone and read files and messages. Use an authenticated HTTPS reverse proxy for the entire site. `WEBADB_MCP_TOKEN` only protects `/mcp`.

## Desktop tools

| Task | Where to start |
| --- | --- |
| Control the physical screen | **手机镜像** uses scrcpy. **设备控制** opens navigation, volume, power and screenshot controls. |
| Run apps side by side | Search for an app and select the correct Android user or work profile. The ROM must allow the ADB shell to create a virtual device. Some apps restrict capture or secondary displays. |
| Transfer files | **文件管理** browses, uploads and downloads files within Android’s access restrictions. |
| Call or text | **WebADB 电话** includes a dialer, SMS threads, call history and SIM status. Check the SIM and recipient before sending. The phone-side composer requires a final tap on the phone. Browser call audio and eSIM switching depend on device and SIM support. |
| Provide camera input | **推流** accepts an image, a looping video, a direct media URL or the browser camera. This requires Android 16 VirtualCamera support and applies to WebADB app windows only. |
| Connect compatible Xiaomi devices | **设备连接 → 澎湃互联** uses a separate LAN bridge. Select the phone to open the WebADB desktop. Open an app on the phone or in the mirror. **全部应用 → 最近应用** automatically refreshes the recent apps and icons supplied by Hyper Connect without ADB. Sign in with the same Xiaomi account and enable cross-device features on the phone. |
| Install the PWA | Use the browser’s install menu or Safari’s Add to Home Screen over HTTPS or localhost. Device actions require a live server. |

<table>
<tr><th>Mobile desktop</th><th>Dual SIM dialer</th><th>SMS thread</th></tr>
<tr><td><img src="docs/images/mobile.webp" alt="Dark mobile desktop" width="240"></td><td><img src="docs/images/phone.webp" alt="SIM selector and dial pad" width="240"></td><td><img src="docs/images/sms.webp" alt="SMS reply options" width="240"></td></tr>
</table>

Screenshots show the current UI with simulated devices and fictional data.

<details>
<summary>Xiaomi bridge and camera examples</summary>

**Docker** — Both source builds and published images starting with v0.8.14 include `hyperconnect-bridge` for amd64 and arm64. Recreate the container with the new image and your existing data volume. No separate bridge mount is needed.

**Standalone or Homebrew** — With Rust 1.92 or later and `protoc` installed, run these commands in the repository. Start the server from the same shell or set the variable in its service configuration.

```bash
(cd native/hyperconnect && cargo build --release -p hyperconnect-bridge)
export HYPERCONNECT_BRIDGE_BIN="$PWD/native/hyperconnect/target/release/hyperconnect-bridge"
```

If Docker Bridge blocks multicast discovery, wake the phone and enter its IPv4 address in **澎湃互联**. WebADB queries the phone directly and can reuse a previously authenticated port for the same account and IP. When the phone advertises its media ports, the bridge sends packets from its receiving sockets before playback so video can return through NAT.

| Xiaomi account and discovery | Image input |
| --- | --- |
| ![Xiaomi connection panel](docs/images/connect.webp) | ![Image preview](docs/images/camera-image.webp) |
| **Looping video** | **Direct stream** |
| ![Portrait video](docs/images/camera-video.webp) | ![Stream URL](docs/images/camera-link.webp) |

</details>

## CLI and MCP

With one compatible phone connected, open Settings, inspect clickable elements and save the window. Use `screen-capture` for the physical display.

```bash
session=$(awsl-webadb open com.android.settings -q)
awsl-webadb elements "$session" --clickable -f table
awsl-webadb screenshot "$session" -o settings.jpg
awsl-webadb close "$session"
awsl-webadb screen-capture -o phone.png
```

With multiple devices, pass `-d` the transport ID from `devices`. Use `users` and `--user` for profiles. Window commands accept the session ID, a unique prefix, a package name or `@last`. Prefer the full ID for concurrent scripts.

![CLI output from a simulated app session](docs/images/cli-app.webp)

File and URL sources keep running on the server after the terminal or browser closes. Explicitly stop them when finished. URLs require `--kind image`, `--kind video` or `--kind stream`. Browser camera input needs HTTPS or localhost and an open capture page.

```bash
awsl-webadb camera start ./clip.mp4 --aspect 3:4
awsl-webadb camera status
awsl-webadb camera stop
```

For MCP, point a Streamable HTTP client at `http://127.0.0.1:3000/mcp`. A local Codex configuration looks like this.

```toml
[mcp_servers.webadb]
url = "http://127.0.0.1:3000/mcp"
```

Call `sessions`, then pass a window’s `id` as `session` to `elements` or `screenshot`. For remote use, configure the same `WEBADB_MCP_TOKEN` on the server and client, change the URL to HTTPS and add `bearer_token_env_var = "WEBADB_MCP_TOKEN"` to the same section. Without a token the server accepts only direct local MCP access.

## Development

Clone the repository, install the Bun version in [package.json](package.json), then run `bun install --frozen-lockfile`, `adb start-server` and `bun run dev`. Open the [development UI](http://127.0.0.1:5173). The API and MCP endpoint stay on port 3000.

The browser, backend, CLI and shared code live under [src](src). [native](native) contains the Android helpers and Xiaomi bridge. The [Cloudflare Worker](worker) deploys separately.

## Further reading

[User guide (中文)](docs/guide.md) · [CLI and MCP (中文)](docs/automation.md) · [Hosting and troubleshooting (中文)](docs/deployment.md) · [Development (中文)](docs/development.md) · [Verification (中文)](docs/verification.md) · [Changelog](CHANGELOG.md) · [Third-party notices](THIRD_PARTY_NOTICES.md)
