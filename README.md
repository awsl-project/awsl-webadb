# WebADB Desk

[English](README.en.md) · [快速开始](#第一次连接) · [使用指南](docs/guide.md) · [CLI 与 MCP](docs/automation.md) · [部署](docs/deployment.md) · [开发](docs/development.md) · [更新日志](CHANGELOG.md)

在浏览器里操作 Android 手机。你可以镜像主屏，也可以把多个应用打开成独立窗口，随后用 CLI 或 MCP 接着操作同一窗口。常规使用无需 root。

![WebADB 桌面，显示设备连接、手机镜像、文件管理和电话等工具](docs/images/desktop.webp)

## 第一次连接

在能连接手机的机器上运行 WebADB。同一台机器的浏览器可打开 [本机桌面](http://127.0.0.1:3000)。

| 使用环境 | 推荐方式 | 设备连接 |
| --- | --- | --- |
| NAS 或已有 Docker 的主机 | [启动容器](#docker) | 无线调试或小米澎湃互联 |
| Linux 电脑 | [下载独立程序](docs/deployment.md#独立程序) 或 [Homebrew](docs/deployment.md#homebrew) | USB 或无线调试 |
| macOS 电脑 | [Homebrew](docs/deployment.md#homebrew)、[独立程序](docs/deployment.md#独立程序) 或 [本机编译](#macos-源码构建) | USB 或无线调试 |

### Docker

命令只监听宿主机的回环地址。从另一台电脑访问 NAS 时，可在电脑上运行 `ssh -N -L 3000:127.0.0.1:3000 user@nas`，将 `user@nas` 换成登录账号和主机名。保持隧道开启，再打开[本机桌面](http://127.0.0.1:3000)。也可使用[带身份验证的 HTTPS 反向代理](docs/deployment.md#远程访问)。

```bash
docker run --rm --name webadb \
  -p 127.0.0.1:3000:3000 \
  -v awsl-webadb-data:/var/lib/awsl-webadb \
  ghcr.io/awsl-project/awsl-webadb:latest
```

在「设备连接 → ADB 无线」中先配对，再用无线调试主页上的端口连接。两个端口通常不同。小米用户也可以点亮手机，在「澎湃互联」登录同一小米账号，输入手机 IP 直连。连接后可[使用 Hyper Connect 桌面和独立应用窗口](docs/guide.md#澎湃互联hyper-connect桌面)。[容器升级与投屏排障](docs/deployment.md#小米澎湃互联)

### macOS 源码构建

安装 Git、Node.js、[项目指定版本的 Bun](package.json) 和 [Android Platform Tools](https://developer.android.com/tools/releases/platform-tools)。确保 `adb` 在 PATH 中。文件和链接推流还需 FFmpeg。若旧版 Homebrew 服务仍在运行，请先停止它。

```bash
git clone https://github.com/awsl-project/awsl-webadb.git
cd awsl-webadb
bun install --frozen-lockfile
bun run build:binary
adb start-server
./bin/awsl-webadb serve
```

在仓库根目录用 `./bin/awsl-webadb` 运行 CLI。升级时停止服务，执行 `git pull --ff-only`，重新安装依赖、构建并启动。

### 连接与访问

- **USB**　开启手机的 USB 调试，接入数据线并确认授权。运行 `adb devices`，状态为 `device` 后在网页选择「手机镜像」。
- **远程访问**　默认只监听本机。访问者能操作手机、读取文件和短信。远程使用时请给[整个站点配置身份验证和 HTTPS](docs/deployment.md#远程访问)。`WEBADB_MCP_TOKEN` 只保护 `/mcp`。

## 从桌面开始

| 想做什么 | 打开哪里 |
| --- | --- |
| 镜像主屏、截图、操作多个应用或分身 | [手机镜像与应用窗口](docs/guide.md#桌面和窗口) |
| 上传、查找和下载文件 | 文件管理，可访问范围由 Android 决定 |
| 拨号、接听、收发短信、查看通话记录 | [WebADB 电话](docs/guide.md#webadb-电话) |
| 让应用读取图片、视频、直播或浏览器摄像头 | [推流](docs/guide.md#虚拟摄像头)，需要 Android 16 VirtualCamera 和独立应用窗口 |
| 在手机上像应用一样打开网页 | [安装到主屏](docs/guide.md#安装到主屏) |

<details>
<summary>查看手机桌面、双卡拨号和短信截图（模拟数据）</summary>

<table>
<tr><th>手机桌面</th><th>双卡拨号</th><th>短信会话</th></tr>
<tr><td><img src="docs/images/mobile.webp" alt="深色手机桌面" width="240"></td><td><img src="docs/images/phone.webp" alt="选择通话 SIM 卡和号码" width="240"></td><td><img src="docs/images/sms.webp" alt="短信回复与手机端发送入口" width="240"></td></tr>
</table>

</details>

## CLI 与 MCP

只连接一台支持独立窗口的手机时，可用下面的命令打开设置、列出可点击元素、保存截图并关闭窗口。

```bash
session=$(awsl-webadb open com.android.settings -q)
awsl-webadb elements "$session" --clickable -f table
awsl-webadb screenshot "$session" -o settings.jpg
awsl-webadb close "$session"
```

MCP 客户端通过 Streamable HTTP 连接 `http://127.0.0.1:3000/mcp`。调用 `sessions` 找到网页里的窗口，再将它的 `id` 传给 `screenshot` 或 `elements`。[客户端配置与自动化示例](docs/automation.md)

## 参与开发

[目录与模块边界](docs/development.md#目录与模块边界) · [本地运行](docs/development.md#源码运行) · [验证清单](docs/verification.md) · [第三方声明](THIRD_PARTY_NOTICES.md)
