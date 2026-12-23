# WebADB Desk

**[简体中文](README.md) · [English](README.en.md)**

[MCP](#mcp) · [CLI 操作 App](#cli-操作-app) · [CLI 后台推流](#cli-后台推流) · [安装](#安装与启动) · [功能](#功能)

通过网页、MCP 或 CLI 打开、查看和操作 Android 应用，将图片、视频或视频流作为虚拟摄像头输入。**一个二进制，同时作为服务端和客户端，无需 root。**

![WebADB 桌面主页](docs/images/desktop.webp)

<details>
<summary>更多截图：手机、虚拟摄像头、CLI</summary>

<table>
<tr><th>手机主页</th><th>图片 → 虚拟摄像头</th></tr>
<tr><td align="center"><img src="docs/images/mobile.webp" alt="手机竖屏布局" width="230"></td><td><img src="docs/images/camera-image.webp" alt="图片后台推流，原始比例" width="640"></td></tr>
<tr><th>循环视频 → 虚拟摄像头</th><th>媒体链接 → 虚拟摄像头</th></tr>
<tr><td><img src="docs/images/camera-video.webp" alt="循环视频推流，3:4 输出" width="640"></td><td><img src="docs/images/camera-link.webp" alt="明确选择实时视频流，16:9 输出" width="640"></td></tr>
<tr><th>CLI 操作 App</th><th>CLI 后台推流</th></tr>
<tr><td><img src="docs/images/cli-app.webp" alt="CLI 打开应用、读取 XML、点击元素的演示输出" width="640"></td><td><img src="docs/images/cli-camera.webp" alt="CLI 启动、查看和暂停后台推流的演示输出" width="640"></td></tr>
</table>

</details>

## MCP

启动 WebADB 服务后，在支持 **Streamable HTTP** 的 MCP 客户端中添加 `http://127.0.0.1:3000/mcp`。客户端无需安装 WebADB CLI、ADB 或启动子进程。使用 `mcpServers` 的客户端可参考以下配置。

```json
{
  "mcpServers": {
    "webadb": { "type": "http", "url": "http://127.0.0.1:3000/mcp" }
  }
}
```

可以直接说「列出设备，打开设置并截图，告诉我当前页面有哪些选项」。MCP 与网页共享应用窗口和虚拟摄像头，截图直接返回图片。工具、资源和参数见[接入说明](docs/development.md#mcp)。

**访问权限** 默认仅允许本机直连。远程、反向代理或从宿主机访问容器时，在服务端设置 `WEBADB_MCP_TOKEN`，客户端发送 `Authorization: Bearer <同一令牌>`。设置后本机也需令牌。该令牌仅保护 `/mcp`。MCP 仅提供主机和网络的只读查询与诊断。设备工具可执行 Android Shell 和覆盖文件，请仅授权可信客户端。远程访问请使用 HTTPS 并保护其他 WebADB 接口。

## CLI 操作 App

CLI 无需打开网页，与网页共用应用会话，操作、焦点、最小化和关闭状态实时同步。

```bash
awsl-webadb devices
awsl-webadb open com.android.chrome --device 1
awsl-webadb sessions

# 把 SESSION 替换成 open 返回的 id
awsl-webadb screenshot SESSION --output app.jpg
awsl-webadb xml SESSION --output app.xml
awsl-webadb elements SESSION

# 根据文字、资源 ID、无障碍描述或最近读取的元素 ID 操作
awsl-webadb click SESSION --text "确定"
awsl-webadb click SESSION --resource-id com.example:id/button
awsl-webadb click SESSION --description "搜索"
awsl-webadb click SESSION --node NODE_ID
awsl-webadb text SESSION "hello" --resource-id com.example:id/input

# 不提供元素树的页面也可通过截图坐标操作
awsl-webadb tap SESSION 100 200
awsl-webadb swipe SESSION 100 800 100 200 --duration 300
awsl-webadb key SESSION BACK
awsl-webadb close SESSION
```

`SESSION` 为 `open` 返回的会话 ID。`--device` 使用设备 transport ID，单设备可省略。`open --width 1080 --height 1920` 设置显示尺寸，同一用户下重复打开同一应用会复用会话。

应用分身按 Android 用户区分；网页会分别显示同包名的应用，窗口、运行状态和收藏独立。CLI 用 `--user` 选择用户，省略时为 `0`：

```bash
awsl-webadb users
awsl-webadb apps --user 999
awsl-webadb open com.tencent.mm --user 0
awsl-webadb open com.tencent.mm --user 999
```

两个 `open` 返回不同的 `SESSION`，后续截图、元素和操作命令使用各自的 ID。用户 ID 以 `users` 输出为准；锁定或受策略限制的资料会返回错误，不会自动解锁或修改权限。

`--url` 或 `WEBADB_URL` 指定服务端，默认 `http://127.0.0.1:3000`。控制命令返回 JSON；`xml` 不带 `--output` 时直接输出 XML。

截图和坐标使用应用原始分辨率。XML / JSON 来自无障碍树，页面变化后需重新读取元素 ID。`text` 不指定元素时写入当前焦点输入框。网页“页面与元素”面板提供同样的操作。

## CLI 后台推流

将文件或媒体直链作为虚拟摄像头输入，供 **WebADB 独立应用窗口内的应用**读取。

```bash
# 图片持续供帧；本地视频循环播放
awsl-webadb camera start ./image.png
awsl-webadb camera start ./video.mp4 --aspect original
awsl-webadb camera start ./video.mp4 --aspect 9:16

# 链接必须明确类型：image、video 或 stream
awsl-webadb camera start https://media.example.com/image.png --kind image
awsl-webadb camera start https://media.example.com/video.mp4 --kind video
awsl-webadb camera start rtsp://camera.example.com/live --kind stream
awsl-webadb camera start https://media.example.com/live.m3u8 --kind stream

awsl-webadb camera status
awsl-webadb camera pause
awsl-webadb camera resume
awsl-webadb camera stop
```

支持 HTTP(S) 图片 / 视频直链及 HLS、RTSP、RTMP 视频流，**不接受普通网页地址**。链接必须指定 `--kind image|video|stream`，多设备使用 `--device`。

`camera start` 返回后由服务端持续推流，**关闭 CLI、网页或应用窗口不会停止推流**。网页和其他 CLI 客户端可查看、切换、暂停或停止来源。

图片持续供帧，视频循环播放；实时流暂停时冻结画面，恢复后读取最新帧。本地文件仅上传到后端，停止或切换时清理，不写入手机存储。

## 安装与启动

### 1. 独立二进制

从 [GitHub Releases](https://github.com/awsl-project/awsl-webadb/releases/latest) 下载对应平台的 AOT 程序，并用同页 `SHA256SUMS` 校验。

| 系统 | 架构 | 文件 |
| --- | --- | --- |
| Linux | x64 | `awsl-webadb-linux-amd64` |
| Linux | arm64 | `awsl-webadb-linux-arm64` |
| macOS | Intel | `awsl-webadb-macos-amd64` |
| macOS | Apple Silicon | `awsl-webadb-macos-arm64` |

以 macOS Apple Silicon 为例，在下载目录执行：

```bash
chmod +x awsl-webadb-macos-arm64
mkdir -p ~/.local/bin
mv awsl-webadb-macos-arm64 ~/.local/bin/awsl-webadb
export PATH="$HOME/.local/bin:$PATH"
adb start-server
awsl-webadb serve
```

打开 **http://127.0.0.1:3000**，另开终端使用 CLI。程序内置网页和 Android 服务组件，无需安装 Bun 或 Node.js。

服务端需要 [ADB](https://developer.android.com/tools/releases/platform-tools)，手机需开启并授权 USB 调试；文件和媒体链接推流还需 [FFmpeg](https://ffmpeg.org/download.html)，可用 `--ffmpeg PATH` 指定。macOS 使用 `brew install --cask android-platform-tools` 和 `brew install ffmpeg` 安装依赖，Linux 使用发行版包管理器。

### 2. Homebrew

```bash
brew tap awsl-project/webadb https://github.com/awsl-project/awsl-webadb.git
brew install awsl-project/webadb/awsl-webadb
# macOS；Linux 请通过发行版安装 adb
brew install --cask android-platform-tools
adb start-server
awsl-webadb serve
# 或交给 Homebrew 后台管理：
# brew services start awsl-project/webadb/awsl-webadb
```

自动安装 FFmpeg，ADB 需单独安装。升级：`brew update && brew upgrade awsl-project/webadb/awsl-webadb`。

### 3. Docker

```bash
docker run --rm \
  -p 127.0.0.1:3000:3000 \
  -v awsl-webadb-data:/var/lib/awsl-webadb \
  ghcr.io/awsl-project/awsl-webadb:latest
```

支持 Linux amd64 / arm64，内置 ADB 和 FFmpeg，**仅支持 Wi-Fi 设备，不支持 USB 直通**。数据卷保存授权、配对、收藏与缓存。容器内调用 CLI：`docker exec CONTAINER /app/awsl-webadb devices`。

默认仅开放 Web 服务。若需让宿主机的 ADB 客户端直连容器，同时添加 `-e WEBADB_EXPOSE_ADB=1 -p 127.0.0.1:5037:5037`。

### 4. 源码运行

使用 Bun 1.5.0 和 ADB。文件和媒体链接推流需要 FFmpeg。

```bash
git clone https://github.com/awsl-project/awsl-webadb.git
cd awsl-webadb
bun install
adb start-server
bun run dev
```

开发网页为 http://127.0.0.1:5173，后端为 http://127.0.0.1:3000。源码 CLI 使用 `bun run cli …`。构建与配置见[开发文档](docs/development.md)。

`bun run build:binary` 生成本机 AOT 程序 `bin/awsl-webadb`。如遇兼容性问题，可在源码目录运行 `bun run build:binary:compat`，自行构建字节码版 `bin/awsl-webadb-compat`。

### 无线设备自动重连

在「连接 → 设备列表」中，对已授权的无线设备选择「记住并自动重连」。记录保存在服务端数据目录的 `connections/`。保留 Docker 数据卷重建容器后，服务端会自行连回手机，每台设备独立重试，最长间隔两分钟。主动断开会暂停重连，手动连回后恢复。「移除记忆」停止后续重试。若提示需要授权，请在手机上确认或重新配对；无线调试端口改变后，连接并记住新地址，再移除旧记录。

```bash
awsl-webadb connect 192.168.1.88:37123
awsl-webadb remember 192.168.1.88:37123
awsl-webadb remembered
awsl-webadb disconnect 192.168.1.88:37123
awsl-webadb forget 192.168.1.88:37123
```

### 安装为 PWA

电脑端通过 Chrome / Edge 地址栏的安装入口，或 Safari 的“添加到程序坞”安装；手机端通过浏览器菜单“安装应用”，iPhone / iPad 通过 Safari“分享 → 添加到主屏幕”。远程访问需要 HTTPS，本机可使用 `localhost` 或 `127.0.0.1`。PWA 复用已运行的服务端，离线时只能打开界面。

iOS 27 上，若旧主屏入口升级后仍有模糊盖住顶栏，请在服务端更新后移除旧入口，再从 Safari 打开新版首页并重新添加。iOS 可能保留添加入口时的状态栏样式。

## 功能

| 能力 | 说明 |
| --- | --- |
| 网页桌面 | 电脑多窗口、手机触控与全屏应用；One Half 明暗主题、跟随系统、PWA 安装与更新提示 |
| 设备连接 | USB / Wi-Fi、调试授权状态、无线配对与连接、多设备切换；通过后端 ADB server 连接 |
| 状态与控制 | 设备信息、电量与充电状态；导航、音量、媒体、电源 / 唤醒 / 休眠、通知栏、快捷设置和设备 PNG 截图 |
| 应用窗口 | 系统分身 / 多用户、独立收藏与运行状态、独立显示、横竖屏、分辨率调整、触摸 / 拖动 / 滚轮 / 键盘输入 |
| 窗口布局 | 等比最大化后仍可拖动标题栏。支持自由调整尺寸的应用另有「铺满工作区」，还原时恢复原尺寸 |
| 视频传输 | 静止画面跳过传输，分散变化只发送有更新的分块，集中变化发送单矩形 JPEG，持续高流量时尝试 H.264，优先经 WebRTC（UDP）直连，无法直连时使用 ADB。独立窗口底栏可选「自动」「速度优先」「质量优先」，WebRTC 和支持动态编码的 ADB 视频都会根据网络调整码率。右上角设备菜单或应用窗口底栏开启「视频调试信息」，逐窗口查看编码、传输方式、画面分辨率、延迟、接收速率和帧率，含独立和全屏镜像。详见[统计口径](docs/development.md#视频传输与调试) |
| 页面读取 | 单应用 JPEG 截图、XML / JSON 无障碍元素、元素选择与点击、截图坐标操作；网页与 CLI 共用会话 |
| 原屏镜像 | 基于 scrcpy 4.1 查看并操作手机主屏；画质切换、页面内部全屏，横竖屏等比适配；全屏隐藏顶栏和侧栏，仅保留退出按钮 |
| 文件管理 | 目录导航、搜索、排序、上传、下载和进度；覆盖确认，支持的浏览器可流式保存大文件 |
| 虚拟摄像头 | 图片、循环视频、媒体链接和浏览器本机摄像头，网页与 CLI 共享推流状态 |
| 画面比例 | 原始、3:4、4:3、9:16、16:9、1:1；预览与 Android 虚拟相机使用相同输出尺寸 |
| 声音 | 播放手机音频输出，实验性支持向独立应用窗口发送本机麦克风 |
| 服务端存储 | 名称与图标缓存 7 天；收藏按设备永久保存，不设有效期 |
| 单程序部署 | 一个二进制作为服务端或客户端；Linux / macOS 各两种架构，另有双架构容器 |

## 摄像头与会话

在独立应用窗口中，先点选 Android 输入框，再点底栏的笔形按钮，输入文字后点「发送」或按回车。右侧键盘按钮显示当前模式。默认跟随操作设备，触屏使用远端 Android 软键盘，电脑使用本机键盘。也可在菜单中单独为当前窗口指定键盘，选择「自动跟随设备」即可恢复默认。

网页可将访问 WebADB 的电脑或手机摄像头实时推送到 Android。通过 HTTPS 或本机 localhost 打开 WebADB，选择目标设备，在「摄像头 → 本机摄像头」中选择输出比例，点击「开始推流」并允许使用摄像头。收起面板后可继续操作应用，关闭采集网页会停止推流。网页和 CLI 都可以查看状态或停止推流。

虚拟摄像头需要 **Android 16 VirtualCamera API**，独立窗口需要 ROM 支持 VirtualDevice 并允许 ADB shell 使用。摄像头输入仅作用于 WebADB 应用窗口，不替换手机主屏摄像头；前后摄像头共用来源，手机主屏可保持黑屏。部分应用可能限制多屏、截图或音频捕获。

推流需手动开始，不含音轨。系统隐私开关和应用相机权限仍生效。

在独立窗口标题栏点击扬声器即可在电脑播放手机声音。Android 13 及以上优先采集应用播放音频，手机静音时电脑仍可出声。应用可限制采集。多个应用窗口共用声音开关和输出电平。

在独立窗口底栏点击麦克风图标并授权，即可将浏览器的本机麦克风作为 Android 录音输入。网页需通过 HTTPS 或 localhost 打开，Android 应用仍需获得录音权限。每台设备同时只接受一路麦克风，关闭或最小化窗口会停止发送。该功能取决于 ROM 的虚拟音频支持和 ADB shell 的音频路由权限。

| 输出比例 | 输出尺寸 |
| --- | --- |
| `original`（默认） | 保持来源比例，长边 ≤ 1280，不放大，宽高取偶数 |
| `3:4` | 960 × 1280 |
| `4:3` | 1280 × 960 |
| `9:16` | 720 × 1280 |
| `16:9` | 1280 × 720 |
| `1:1` | 1280 × 1280 |

固定比例等比缩放、居中补黑，不裁剪、不拉伸。`--aspect` 或网页比例选择在下一次开始 / 切换时生效。启停推流和更改输出尺寸会保留同设备上已打开的应用窗口。尺寸变化时只重建虚拟摄像头，应用可能需要重新打开相机。实时流来源尺寸变化需重新开始推流。

当输出高度超过 1080 时，额外提供等比兼容预览档，支持微信扫一扫等使用旧相机接口的页面；后台供帧和原始输出尺寸保持不变，应用可自行选择预览档。

应用会话无读取或操作 15 分钟后释放，关闭窗口或 `close` 立即释放。推流独立于应用会话，需手动停止；设备断开或服务退出时自动释放。

## 多机互联与 P2P 诊断

一台 HTTPS Web 控制台可同时控制多台物理机及其连接的 Android 设备：浏览器与物理机先通过 Relay 完成端到端加密握手与 WebRTC 信令交换，随后自动升级为局域网 / NAT 穿透的 **WebRTC P2P 直连**。

```bash
# 物理机加入网络并常驻运行
awsl-webadb join <webadb-invite:...>
awsl-webadb serve --host 127.0.0.1 --port 3000

# 查看在线节点及各通道延迟，或跨机器直接控制手机
awsl-webadb nodes -f table
awsl-webadb devices --host-node <节点名> -f table
awsl-webadb info --host-node <节点名>

# 诊断 P2P / STUN / Fake-IP / ICE 候选人
awsl-webadb p2p-debug -f table
awsl-webadb p2p-debug --host-node <节点名>
```

如果同局域网仍回退到 `Relay 通道`，可先运行 `awsl-webadb p2p-debug -f table` 排查。使用 Mihomo / Clash / Surge 等 Fake-IP TUN 代理时，**无需关闭全局 Fake-IP**，仅对 WebADB P2P 所需的极小范围放行即可：

- `dns.fake-ip-filter` 放行 STUN 域名：`stun.cloudflare.com`、`stun.l.google.com`
- `rules` 顶部对上述两个 STUN 域名配置 `DIRECT`
- `tun.route-exclude-address` 放行局域网网段与 mDNS 组播地址 `224.0.0.251/32`
- macOS「系统设置 → 隐私与安全性 → 本地网络」确认已允许当前浏览器访问本地网络

也可以在「设备连接 → 添加物理机」中选择局域网直连，填写物理机的 HTTP(S) 地址和令牌。Mesh 节点支持本页隐藏和恢复。在添加物理机页面可忘记浏览器保存的网络，或解除当前账号绑定。解绑后控制台会生成新网络，原网络中的物理机不会自动迁移。

CLI 在同一数据目录内按网络复用身份，并发命令会建立独立会话。Mesh HTTP 上传和响应各限 11 MiB，大文件可用本机或 HTTP 直连。实时麦克风需要本机或 HTTP 节点。详见[开发说明](docs/development.md)。

## 配置与文档

服务端默认仅监听本机。`serve` 支持 `--host`、`--port`、`--adb-host`、`--adb-port`、`--ffmpeg`、`--static-dir` 和 `--data-dir`，也兼容对应环境变量。默认数据目录为 `~/.local/share/awsl-webadb`：`metadata/` 缓存可删除，`favorites/` 是永久收藏。

可信局域网访问需显式设置 `--host 0.0.0.0`；远程访问请使用带身份验证的 HTTPS 代理，并通过 `ALLOWED_ORIGINS` 配置允许的完整来源。PWA 离线仅提供页面，设备操作需要后端在线。

- [开发、构建、配置和 Homebrew 集成](docs/development.md)
- [真机与媒体验证记录](docs/verification.md)
- [第三方依赖说明](THIRD_PARTY_NOTICES.md)
- `awsl-webadb --help` / `awsl-webadb --version`
