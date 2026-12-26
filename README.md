# WebADB Desk

[English](README.en.md) · [使用指南](docs/guide.md) · [CLI 与 MCP](docs/automation.md) · [部署与排障](docs/deployment.md) · [更新日志](CHANGELOG.md)

在浏览器里操作 Android 手机。用「手机镜像」接管原屏，或把多个应用分别打开成窗口。网页、命令行和 MCP 可以接着操作同一个窗口，也能共享虚拟摄像头。

`awsl-webadb` 同时提供服务端和命令行客户端。ADB 运行在连接手机的主机上，浏览器只需访问网页。常规操作无需 root。

![WebADB 浅色桌面，包含七个内置工具和示例应用](docs/images/desktop.webp)

## 第一次连接

以下以 Linux 和 USB 为例。macOS 用户请先[克隆仓库并在本机编译](#macos-源码构建)。

打开手机的开发者选项，启用 USB 调试，用数据线连接电脑。用发行版包管理器安装 ADB。Linux 上的 Homebrew 配方会安装 FFmpeg。

```bash
brew tap awsl-project/webadb https://github.com/awsl-project/awsl-webadb.git
brew install awsl-project/webadb/awsl-webadb
adb start-server
adb devices
```

解锁手机并确认调试授权。再次执行 `adb devices`，看到设备状态为 `device` 后启动服务。

```bash
awsl-webadb serve
```

打开 **[本机桌面](http://127.0.0.1:3000)**，在「设备连接」里选择手机，点「手机镜像」检查画面。保持服务运行，另开终端执行 `awsl-webadb devices -f table` 可查看同一批设备。

### macOS 源码构建

从 v0.8.16 起，macOS 用户从源码构建。准备好 Git、Node.js、[Bun](package.json)（版本见 `packageManager`）和 [Android Platform Tools](https://developer.android.com/tools/releases/platform-tools)，确保 `adb` 在 PATH 中。文件和链接推流还需要 FFmpeg。若旧版本仍通过 Homebrew 在后台运行，先停止旧服务。

```bash
git clone https://github.com/awsl-project/awsl-webadb.git
cd awsl-webadb
bun install --frozen-lockfile
bun run build:binary
adb start-server
./bin/awsl-webadb serve
```

打开[本机桌面](http://127.0.0.1:3000)。在仓库根目录用 `./bin/awsl-webadb` 运行 CLI。升级时停止服务，执行 `git pull --ff-only`，重新安装依赖、构建并启动。

### 其他安装方式

| 场景 | 安装与启动 |
| --- | --- |
| Linux，无需 Bun | 从 [Releases](https://github.com/awsl-project/awsl-webadb/releases/latest) 下载对应架构的程序和 `SHA256SUMS`，按[独立程序安装步骤](docs/deployment.md#独立程序)校验并安装。另装 ADB，文件和链接推流需 FFmpeg |
| Docker，无线调试 | 运行下方命令，打开本机桌面，在「设备连接 → ADB 无线」配对并连接手机。容器内有独立的 ADB 和 FFmpeg |
| 修改代码或本地构建 | 克隆仓库，执行 `bun install --frozen-lockfile`、`adb start-server`、`bun run dev`。访问 [开发网页](http://127.0.0.1:5173)，后端仍在 3000 端口。详见[开发文档](docs/development.md) |

```bash
docker run --rm --name webadb \
  -p 127.0.0.1:3000:3000 \
  -v awsl-webadb-data:/var/lib/awsl-webadb \
  ghcr.io/awsl-project/awsl-webadb:latest
```

**远程访问前请保护整个站点。** 能访问 WebADB 的人可能操作设备、读取文件和短信。保留回环监听，使用带身份验证的 HTTPS 反向代理。`WEBADB_MCP_TOKEN` 只保护 `/mcp`。[网络配置与访问边界](docs/deployment.md#远程访问)

## 从桌面开始

| 想做什么 | 从哪里开始 | 使用条件 |
| --- | --- | --- |
| 操作主屏、调音量、截图 | 手机镜像、设备控制 | 授权 ADB，镜像使用 scrcpy |
| 同时操作多个应用或分身 | 搜索应用，选择对应 Android 用户的图标 | ROM 允许 shell 创建虚拟设备，部分应用限制多屏 |
| 上传、下载或查找文件 | 文件管理 | 受 Android 文件访问权限限制 |
| 拨号、接听、收发短信或查看通话记录 | [WebADB 电话](docs/guide.md#webadb-电话) | 通话语音和 eSIM 切换取决于设备与卡片支持 |
| 让应用读取图片、循环视频、直播或本机摄像头 | [推流](docs/guide.md#虚拟摄像头) | 需要 Android 16 VirtualCamera 支持，仅作用于独立应用窗口 |
| 通过局域网连接兼容的小米设备 | 设备连接 → 澎湃互联 | 源码 Docker 镜像及 v0.8.14 起的发布镜像已内置 [hyperconnect-bridge](docs/deployment.md#小米澎湃互联)。独立二进制和 Homebrew 安装需另配 |
| 切换主题、安装到主屏或更新页面 | WebADB 设置、浏览器安装菜单 | 远程安装 PWA 需要 HTTPS，操作设备时后端须在线 |

<table>
<tr><th>手机桌面</th><th>双卡拨号</th><th>短信会话</th></tr>
<tr><td><img src="docs/images/mobile.webp" alt="深色手机桌面" width="240"></td><td><img src="docs/images/phone.webp" alt="选择通话 SIM 卡和号码" width="240"></td><td><img src="docs/images/sms.webp" alt="短信回复与手机端发送入口" width="240"></td></tr>
</table>

截图使用当前界面和虚构数据。更多示例见[设备连接与推流](docs/guide.md)。

## 用 CLI 和 MCP 操作同一窗口

以下示例假设只连接一台支持独立窗口的手机。先打开设置，再查看可点击元素并保存截图。

```bash
session=$(awsl-webadb open com.android.settings -q)
awsl-webadb elements "$session" --clickable -f table
awsl-webadb screenshot "$session" -o settings.jpg
awsl-webadb close "$session"
```

MCP 客户端使用 Streamable HTTP 连接 `http://127.0.0.1:3000/mcp`。可调用 `sessions` 查找网页已打开的窗口，再把其 `id` 传给 `screenshot` 或 `elements` 的 `session` 参数。[客户端配置、批处理与后台推流](docs/automation.md)

## 维护与验证

[构建与发布](docs/development.md) · [验证清单与历史记录](docs/verification.md) · [第三方声明](THIRD_PARTY_NOTICES.md)
