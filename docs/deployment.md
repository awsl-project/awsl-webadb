# 部署、联网与排障

[快速开始](../README.md) · [设备操作](guide.md) · [CLI 与 MCP](automation.md) · [源码构建](development.md) · [English](../README.en.md#install-and-connect)

## 选择安装渠道

| 渠道 | ADB | FFmpeg | 澎湃互联桥接程序 |
| --- | --- | --- | --- |
| Linux / macOS 独立程序 | 另装 | 文件和链接推流时另装 | 另配 |
| [macOS 本机编译](../README.md#macos-源码构建) | 另装 | 文件和链接推流时另装 | 另配 |
| Linux / macOS Homebrew | 另装 | Formula 依赖 | 另配 |
| GHCR 发布镜像 | 已包含 | 已包含 | v0.8.14 起已包含 |
| 仓库源码构建的 Docker 镜像 | 已包含 | 已包含 | 构建时编译并复制到镜像 |
| Bun 源码服务 | 另装 | 文件和链接推流时另装 | 按需构建 |

### 独立程序

Linux 和 macOS 用户从 [GitHub Releases](https://github.com/awsl-project/awsl-webadb/releases/latest) 同一版本下载 `SHA256SUMS` 和一个程序。运行 `uname -m`，`x86_64` 对应 amd64，`arm64` 或 `aarch64` 对应 arm64。

| 系统 | amd64 | arm64 |
| --- | --- | --- |
| Linux | `awsl-webadb-linux-amd64` | `awsl-webadb-linux-arm64` |
| macOS | `awsl-webadb-macos-amd64` | `awsl-webadb-macos-arm64` |

在下载目录执行，按系统和架构修改 `file`。macOS 独立程序从 v0.8.19 起恢复提供，未经过 Apple 公证。

```bash
file=awsl-webadb-linux-amd64
if [ "$(uname)" = Darwin ]; then
  grep "  $file$" SHA256SUMS | shasum -a 256 -c -
else
  grep "  $file$" SHA256SUMS | sha256sum -c -
fi
```

确认输出文件名正确且校验结果为 `OK` 后再安装。先装好 [Android Platform Tools](https://developer.android.com/tools/releases/platform-tools)，需要媒体解码时安装 [FFmpeg](https://ffmpeg.org/download.html)。

```bash
mkdir -p "$HOME/.local/bin"
install -m 755 "$file" "$HOME/.local/bin/awsl-webadb"
export PATH="$HOME/.local/bin:$PATH"
adb start-server
awsl-webadb serve
```

`export` 只影响当前终端。如需长期使用，请把该目录加入 shell 启动配置。升级时停止运行中的服务，校验并替换程序后重启。

### Homebrew

配方会安装 FFmpeg。macOS 请先执行 `brew install --cask android-platform-tools`，Linux 请用发行版包管理器安装 ADB。

```bash
brew tap awsl-project/webadb https://github.com/awsl-project/awsl-webadb.git
brew install awsl-project/webadb/awsl-webadb
adb start-server
awsl-webadb serve
```

需要后台运行时，先退出前台的 `serve` 并确保 ADB 已启动。

```bash
brew services start awsl-project/webadb/awsl-webadb
awsl-webadb doctor
```

升级时执行 `brew update && brew upgrade awsl-project/webadb/awsl-webadb`，再用 `brew services restart awsl-project/webadb/awsl-webadb` 重启后台服务。

### Docker

[发布镜像启动命令](../README.md#docker)只把网页端口映射到宿主机回环地址。容器启动自己的 ADB server，默认使用无线调试。进入网页配对后，在另一终端检查容器看到的设备。

```bash
docker exec webadb /app/awsl-webadb devices -f table
docker exec webadb /app/awsl-webadb doctor
```

保留 `/var/lib/awsl-webadb` 数据卷，里面有 ADB 授权密钥和服务端数据。更新发布镜像时先 `docker pull ghcr.io/awsl-project/awsl-webadb:latest`，停止旧容器，使用相同卷名重建。Compose 默认给卷名加项目名前缀，切换启动方式前核对实际卷名。

仅当宿主机需要直接使用容器 ADB 时，才在启动命令中加 `-e WEBADB_EXPOSE_ADB=1 -p 127.0.0.1:5037:5037`。确认宿主机端口空闲，不向公网发布 ADB。

## 小米澎湃互联

[源码镜像](../Dockerfile)和 v0.8.14 起的 [GHCR 发布镜像](../docker/Dockerfile.release)均内置对应架构的 `/app/hyperconnect-bridge`。升级时保留数据卷，用新镜像重建容器即可。若之前手动挂载了桥接程序，移除该挂载和 `HYPERCONNECT_BRIDGE_BIN` 覆盖配置即可使用内置版本。

在「设备连接」中选中目标物理机，展开「澎湃互联」并刷新。可在浏览器开发者工具的「网络」面板查看本次状态请求的响应。`available` 和 `running` 均为 `true` 表示该物理机的桥接程序已启动。直接访问当前站点的 `/api/hyperconnect/status` 只能检查本机。

本机服务可安装 Rust 1.92 或更新版本及 `protoc`，然后在仓库根目录执行以下命令。

```bash
(cd native/hyperconnect && cargo build --release -p hyperconnect-bridge)
export HYPERCONNECT_BRIDGE_BIN="$PWD/native/hyperconnect/target/release/hyperconnect-bridge"
awsl-webadb serve
```

源码运行时最后一行改用 `bun run dev`。也可以把可执行的 `hyperconnect-bridge` 放在 `awsl-webadb` 旁边。由 WebADB 按需启动桥接进程。使用后台服务时要给服务进程配置路径。登录步骤见[连接手机](guide.md#连接手机)。

使用 Docker Bridge 时，局域网 mDNS 组播可能无法进入容器。先点亮手机屏幕，在「澎湃互联」中输入手机 IPv4 地址并点击「直连」。手机在投屏协商中提供 `server_port` 时，桥接程序会从接收视频的 UDP 端口向手机发包，建立回传路径，通常无需发布额外的 UDP 端口。若能连接却没有画面，请检查手机上的投屏授权，以及局域网防火墙是否允许双向 UDP 通信。

若手机没有提供 `server_port` 且视频无法回传，Linux 本机用户可选用 Host 网络排障。在 [Compose 配置](../docker-compose.yml) 中移除 `ports`，设置 `network_mode: host`，同时将 `HOST` 设为 `127.0.0.1` 并保持 `WEBADB_EXPOSE_ADB` 关闭。此时仅能从本机访问，原先通过容器名连接的反向代理需要另行配置。

## 配置与数据

| 环境变量 | 命令行选项 | 默认值或用途 |
| --- | --- | --- |
| `HOST` / `PORT` | `--host` / `--port` | 普通服务 `127.0.0.1:3000`，容器内部 `0.0.0.0:3000` |
| `ADB_SERVER_HOST` / `ADB_SERVER_PORT` | `--adb-host` / `--adb-port` | `127.0.0.1:5037` |
| `FFMPEG_PATH` | `--ffmpeg` | 默认从服务端 PATH 查找 |
| `STATIC_DIR` | `--static-dir` | 覆盖网页资源位置 |
| `WEBADB_DATA_DIR` | `--data-dir` | 默认 `~/.local/share/awsl-webadb` |
| `ALLOWED_ORIGINS` | — | 允许的完整网页来源，多个用逗号分隔 |
| `WEBADB_MCP_TOKEN` | — | 仅用于 MCP Bearer 认证 |
| `WEBADB_NODE_TOKEN` | — | HTTP 节点间请求令牌 |
| `WEBADB_RELAYS` | — | 初始中继地址，用逗号分隔 |
| `HYPERCONNECT_BRIDGE_BIN` | — | 指定澎湃互联桥接程序 |
| `WEBADB_SECRET_KEY` | — | 可选的澎湃互联凭证加密主密钥，配置后需妥善保管 |

`metadata/` 按设备、用户、包名和语言缓存应用名称与图标 7 天，可重建。`favorites/` 保存长期收藏，`connections/` 保存无线重连记录。迁移时保留完整数据目录、ADB 密钥和自行配置的密钥。数据卷、邀请码和登录凭证请勿放进公开日志或截图。

## 远程访问

1. 保留本机回环监听。让带身份验证的 HTTPS 代理保护网页、API、WebSocket 和媒体流。只有需要直接跨主机访问时才扩大监听范围，并用防火墙限制来源。
2. 在服务端配置 `ALLOWED_ORIGINS=https://webadb.example.org`，替换为实际来源，含协议和非默认端口，不含路径。保留正确的 Host、Origin 和 WebSocket 升级请求头，允许 SSE 流式响应。
3. [MCP](automation.md#mcp) 经过代理或容器网络时设置 `WEBADB_MCP_TOKEN`，转发 Authorization、MCP 请求头及流式响应。只需 MCP 时可仅代理 `/mcp`。来源白名单、MCP 令牌和节点令牌都不能代替全站登录。

### 多台物理机

在「设备连接 → 添加物理机」填写 HTTP(S) 节点地址与令牌，或使用 Mesh 邀请码加入网络。在「网络与安全」管理成员。以下变量由使用者提供，`INVITE` 为完整邀请码，`NODE_ID` 从 `nodes` 输出取得。

```bash
awsl-webadb join "$INVITE"
awsl-webadb nodes -f table
awsl-webadb devices --host-node "$NODE_ID" -f table
awsl-webadb p2p-debug -f table
```

物理机需保持服务运行。Mesh 先通过 Relay 交换信令，再尝试 WebRTC 直连。CLI 在同一数据目录内按网络复用身份。撤销成员会影响其所有关联会话。Mesh HTTP 请求和响应各限 11 MiB，大文件建议用本机或 HTTP 节点。实时麦克风请使用本机或 HTTP 节点。

自托管控制台可在构建网页后运行 `awsl-webadb relay --host 127.0.0.1 --static-dir dist`。本机普通服务与控制台的登录入口不同。解除账号绑定后原网络的物理机不会自动迁移。

## 常见问题

| 现象 | 先检查 |
| --- | --- |
| 网页无设备 | 在运行 WebADB 的主机执行 `awsl-webadb doctor`。若 `adb devices` 显示 `unauthorized`，解锁手机确认授权。Docker 请检查容器里的 ADB |
| 无线配对成功但无法连接 | 从无线调试主页重新读取连接端口。配对码弹窗的端口仅用于配对 |
| 代理返回 403 或画面不更新 | 核对公开来源与 Host，检查登录、WebSocket 升级、SSE 缓冲及超时设置 |
| PWA 登录循环或不更新 | 允许 `/?webadb-login=1` 走首页认证流程，登录后确认 `/sw.js` 和预缓存资源没有返回登录 HTML。旧 iOS 入口仍遮挡顶部时，从 Safari 重新添加 |
| Mesh 一直中继 | 运行 `awsl-webadb p2p-debug --host-node "$NODE_ID"`。检查本地网络授权、UDP、ICE 与 STUN。使用 Fake-IP 时检查 `stun.cloudflare.com`、`stun.l.google.com` 的解析和直连规则，以及局域网路由与 mDNS 组播 `224.0.0.251` |
| 澎湃互联入口提示未构建 | 在目标物理机检查桥接文件、架构、执行权限和服务进程环境。能登录却发现不到设备时检查网络隔离和 mDNS |
| 推流有预览，应用没有画面 | 确认应用在同一设备的独立窗口，检查 ROM、隐私开关和应用相机权限。切换尺寸后重新打开应用内相机 |
