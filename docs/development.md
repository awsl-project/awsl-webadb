# 开发与维护

[首页](../README.md) · [使用指南](guide.md) · [CLI 与 MCP](automation.md) · [部署配置](deployment.md) · [验证清单](verification.md)

## 源码运行

使用 [package.json](../package.json) 的 `packageManager` 指定的 Bun 版本。执行安装时会下载 scrcpy server 4.1。设备联调需要 Android Platform Tools，媒体回归需要 PATH 中的 FFmpeg。图标、PWA 和独立程序检查还需要 Node.js。

```bash
bun install --frozen-lockfile
adb start-server
bun run dev
```

| 入口 | 本地地址或命令 | 用途 |
| --- | --- | --- |
| Vite | `http://127.0.0.1:5173` | 前端热更新，代理 API、认证和 WebSocket |
| Bun 后端 | `http://127.0.0.1:3000` | 服务端、CLI 和 `/mcp`。MCP 客户端直连这个端口 |
| ADB Server | `127.0.0.1:5037` | 后端与手机通信 |
| CLI | `bun run cli --help` | 无需安装全局程序 |

要检查生产静态资源，退出开发服务后执行 `bun run build` 和 `bun run start`，在 3000 端口访问。环境变量、数据目录与多机配置见[部署文档](deployment.md#配置与数据)。

## 目录与模块边界

WebADB 的网页、服务端和命令行使用同一份 `package.json` 和 `bun.lock`。从仓库根目录运行 Bun 命令。Worker 有独立的部署配置，Android 和 Rust 组件各自编译。

| 路径 | 职责与入口 |
| --- | --- |
| [src/web](../src/web) | [浏览器入口](../src/web/main.tsx)、React 组件、样式和 PWA。别名 `@/` 指向这里 |
| [src/server](../src/server) | [HTTP 与 WebSocket](../src/server/index.ts)、ADB 会话、设备桥接和 MCP |
| [src/cli](../src/cli) | [命令入口](../src/cli/index.ts)。`serve` 启动服务端，其他命令通过客户端访问服务 |
| [src/shared](../src/shared) | 跨端协议、数据类型、解析和 Mesh 客户端。这里不依赖网页、服务端或命令入口 |
| [worker](../worker) | 可选的 Cloudflare 服务，负责多台主机之间的 Mesh 信令与中继。仅在本机操作手机时无需部署它 |
| [native/android](../native/android) · [native/hyperconnect](../native/hyperconnect) | 手机上运行的 Java 辅助程序，以及主机上运行的 Rust 小米互联桥接程序 |
| [src/web/public](../src/web/public) · [scripts](../scripts) · [tests](../tests) | 静态资源、构建工具和回归测试。前端输出到 `dist/`，独立程序输出到 `bin/` |
| [Dockerfile](../Dockerfile) · [docker](../docker) · [工作流](../.github/workflows) | 根目录保留源码镜像入口和 [Compose 配置](../docker-compose.yml)，容器启动脚本与发布镜像定义放在 `docker/` |

网页和 Worker 只从共享层复用应用代码。CLI 启动服务端，也能复用主机上的 Mesh 身份与诊断能力。MCP 与 CLI 通过 [共享自动化逻辑](../src/shared/automation.ts) 选择窗口和过滤控件，服务端无需导入 CLI。

[静态资源](../src/web/public) 包括图标、字体和两个 Android 辅助程序。Vite 将它们复制到 `dist/`，访问路径从站点根目录开始，例如 `/phone/webadb-phone.jar`。这里的文件可以被浏览器读取，请勿放入密钥或本地配置。

## 按功能定位代码

| 改动 | 入口 | 需要关注 |
| --- | --- | --- |
| 桌面、工具、弹层 | [App](../src/web/App.tsx)、[Launcher](../src/web/components/Launcher.tsx)、[通用组件](../src/web/components/ui) | 按连接能力加载工具、手机与桌面布局、旧收藏、键盘焦点、明暗主题 |
| 应用窗口 | [前端会话](../src/web/hooks/useAppWindows.ts)、[服务端会话](../src/server/app-sessions.ts)、[共享类型](../src/shared/sessions.ts) | 用户隔离、会话复用、窗口关闭与资源释放 |
| 手机镜像与推流 | [窗口预览](../src/web/lib/app-preview.ts)、[推流面板](../src/web/components/FileCameraPanel.tsx)、[浏览器采集](../src/web/lib/browser-camera.ts) | 区分窗口下行与摄像头上行，检查重连与回退 |
| WebADB 电话 | [面板](../src/web/components/PhoneLinkPanel.tsx)、[实时桥接](../src/server/phone-bridge.ts)、[共享解析](../src/shared/phone.ts)、[Android 端](../native/android/phone) | 实时事件与轮询、来电校验、双卡、发送回执和语音路由 |
| 小米澎湃互联 | [面板](../src/web/components/HyperConnectPanel.tsx)、[进程管理](../src/server/hyperconnect/bridge.ts)、[Rust 工作区](../native/hyperconnect) | 独立可执行文件、账号存储、局域网发现、退出清理 |
| 客户端 | [CLI](../src/cli/index.ts)、[MCP](../src/server/mcp)、[协议](../src/shared) | 同一窗口的选择和复用，HTTP 与 Mesh 的传输限制 |

## Android 辅助程序

仓库包含 [相机 JAR](../src/web/public/camera/webadb-camera.jar) 和 [电话 JAR](../src/web/public/phone/webadb-phone.jar)。普通前端开发可直接使用。改动 Java 代码后，在前端构建前重建对应产物。CI 使用 JDK 21 编译 Java 17 字节码，再由 D8 生成 DEX。设置 `JAVA_HOME` 指向 JDK 21 后，在仓库根目录执行以下命令。

```bash
bash scripts/fetch-camera-tools.sh "$PWD/.release/camera-tools"
export CAMERA_JAVA_HOME="$JAVA_HOME"
export CAMERA_ANDROID_JAR="$PWD/.release/camera-tools/android-all.jar"
export CAMERA_R8_JAR="$PWD/.release/camera-tools/r8.jar"
bash scripts/build-camera.sh
bash scripts/build-phone.sh
```

两个脚本共用 Android 16 系统 API 和 R8 工具，版本与 SHA-256 见[下载脚本](../scripts/fetch-camera-tools.sh)。相机脚本运行预览尺寸回归，电话脚本运行音频策略路由测试。D8 的最低 API 参数仅决定打包兼容性，实际功能仍取决于系统服务与 shell 权限。

独立应用使用 VirtualDevice、VirtualTouchscreen、ImageReader 和 UiAutomation。支持 `setDisplayCutout()` 的 ROM 声明 1 像素顶部安全区。虚拟相机依赖 Android 16 VirtualCamera。为兼容 Camera1，输出高度超过 1080 时额外声明等比偶数预览尺寸，例如 960 × 1280 同时提供 810 × 1080。原始输入保持不变。

电话辅助程序由服务端通过 ADB 推送并启动，无需用户安装电话 APK。调试来电时区分实时桥接的通话标识和轮询模式的号码、卡槽检查。仅记录脱敏的状态变化。

## 小米澎湃互联

Rust 工作区使用 2024 edition，最低 Rust 1.92，需要 `protoc`。以下命令匹配 [CI](../.github/workflows/check.yml) 的测试范围，最后一条生成 `native/hyperconnect/target/release/hyperconnect-bridge`。

```bash
cd native/hyperconnect
cargo test -p mi-proto -p hyperconnect-bridge
cargo test -p mi-core unix_secret_round_trip_and_legacy_migration
cargo build --release -p hyperconnect-bridge
cd ..
```

WebADB 在启动桥接时查找显式路径、程序同目录和源码构建目录。服务端通过回环地址、临时端口与令牌管理桥接进程。打包差异和发现失败处理见[部署说明](deployment.md#小米澎湃互联)。

## Android 用户与应用分身

`GET /api/users?transportId=1` 返回用户 ID 与当前用户标记。`GET /api/apps?transportId=1` 读取可访问用户，传 `userId` 可筛选。部分用户的读取错误出现在 `warnings`。无法取得用户列表时返回错误。

`POST /api/app-sessions` 接收数值 `userId`，默认 0。会话按设备、用户和包名复用，输入与截图使用窗口自己的显示 ID。本机通过 `/api/app-events` 订阅 SSE，Mesh 节点轮询 `/api/app-state`。元数据与图标也按用户隔离。主用户收藏使用裸包名，其他用户使用 `用户ID:包名`。工作资料锁定和跨用户显示受系统策略约束。

## 视频传输与调试

点右上角设备菜单的「调试信息」可切换所有窗口的视频统计，或在独立窗口顶栏的「更多操作」中只开启当前应用的统计。先辨认传输方向，再看速率和延迟。

| 路径 | 画面与传输 | 读数含义 |
| --- | --- | --- |
| 独立窗口 | 静止时差分 JPEG，持续运动时尝试 H.264。优先 WebRTC，失败时走 ADB | JPEG 延迟含请求处理和响应时间，H.264 使用会话探测。静止时 0 FPS 可能只是没有画面变化 |
| 手机镜像 | scrcpy 输出 H.264，画质档位独立于应用窗口 | 延迟来自节点健康检查。帧率按浏览器实际绘制统计 |
| 虚拟摄像头 | 服务端解码文件与链接。浏览器摄像头优先尝试 WebCodecs H.264，可回退 JPEG。传输可走 WebRTC 或 HTTP | 预览下方显示发往手机的压缩画面速率。HTTP 从发帧到手机确认，WebRTC 根据往返时间及服务端到手机耗时估算 |

速率按十进制 KB/s 或 MB/s 计算，不含音频、控制消息、协议头和重传。窗口接收速率不含摄像头上传。请求往返时间不能代表从触摸到画面刷新的总延迟。

### 预览与视频切换

`screenshot?preview=1&tiles=1&since=0` 先取完整帧，后续 `since` 使用上一张成功绘制的帧标识。未变化时返回 204。调整尺寸或丢失基准时重新取整帧。空闲时逐步放慢请求，本机和中继的等待上限不同。

Android 先求变化范围，再在范围内划分 64×64 像素的块。跳过未变块，把每个变化块收紧到 16 像素对齐的矩形，按行序竖向拼成一张 JPEG。每块在拼图中占用的高度向上补齐至 16 的倍数。超过 64 块或拼图面积达到原矩形的三分之二时，沿用单矩形或整帧，限制绘制次数和额外开销。

响应头 `X-WebADB-Frame` 支持 `标识`、`标识,x,y` 和 `标识,t,x,y,宽,高,...` 三种形式。Mesh 也转发该头。浏览器只解码一次，校验所有块后逐块贴回，每次更新只计一帧。调试浮层的“JPEG N块”显示最近一帧的分块数。速率不含分块坐标所在的响应头。

[AppPreview](../src/web/lib/app-preview.ts) 根据连续更新的大小、次数和测得的往返时间判断运动。500 ms 内连续大幅变化、持续动画或高延迟下连续变化均可触发视频。首个视频帧绘制前继续显示 JPEG。连续约 10 秒每秒绘制不足 4 帧后回落，重新请求完整基准帧。

### 动态画质与声音

独立应用窗口的 H.264 视频自动调节码率和分辨率。WebRTC 依据带宽估算和丢包情况调整。ADB 比较帧时间戳与到达时间的变化，传输积压或解码队列过长时降低码率，稳定后逐步恢复。码率不足时立即降低分辨率，达到上一档所需码率的 1.4 倍并维持至少 2 秒后再逐级提升。调试信息显示实际画面尺寸，Android 显示尺寸和静态 JPEG 预览不受影响。

| 传输路径 | 起始码率 / 上限（Mbps） | 视频长边上限（像素） |
| --- | --- | --- |
| WebRTC 或 ADB 直连 | 4 / 12 | 1920、1280、854 |
| ADB 经 Mesh 中继 | 0.55 / 2 | 720、540、426 |

旧节点或手机编码器不可用时回退到 scrcpy，直连使用固定目标码率 8 Mbps、长边上限 1080 像素，中继使用 0.55 Mbps、长边上限 720 像素。

应用窗口共用设备声音。Android 13 及以上优先使用 [scrcpy playback](https://github.com/Genymobile/scrcpy/blob/master/doc/audio.md#source)，在手机静音时也能接收允许采集的媒体声音。启动失败时回退到整机输出，旧系统直接使用整机输出。应用拒绝采集时可能返回静音数据。开启声音后，调试信息中的 dBFS 是浏览器播放通道采样时的峰值，所有应用窗口显示同一音频电平，电脑系统音量不计入该数值。

### 摄像头联调

[输出比例](../src/shared/camera-formats.ts) 与界面共用。`camera-test.html` 供 Android Chrome 联调 `getUserMedia()` 和扫码使用，`camera-clock.html` 提供带时间和二维码的画布，两者都需要页面保持打开。内部验收通过 ADB reverse 访问后端，远程 ADB 或容器需核对回连路径。保留系统隐私设置，用测试素材验证，结束后停止供帧并撤销测试权限。

## 界面与 PWA

通用控件使用 shadcn/ui 与 Radix，布局使用 Tailwind CSS 4，图标使用 Lucide。主题变量见 [ui.css](../src/web/styles/ui.css)。共享组件放在 [components/ui](../src/web/components/ui)，从对应文件直接导入。窗口复用 `WindowBar`、`WindowTitle`、`WindowAction`，内容分组使用 `Card`，无数据时使用 `Empty`，镜像与独立应用共用 `StreamState`。组件只接收展示数据和事件，设备请求、拖拽和投屏生命周期由调用方管理。

Liquid 的共享外观放在 [ui/liquid.css](../src/web/components/ui/liquid.css)，应用专用布局放在 [liquid-apps.css](../src/web/styles/liquid-apps.css)。弹层会挂在 `body` 下，主题从 `html[data-skin]` 继承。修改后用 `bun run test:ui <独立可执行文件路径>` 检查桌面、手机横竖屏、主题切换和投屏保留。改动 [PWA 图标源](../src/web/public/pwa-icon.svg) 后运行 `bun run icons:generate` 和 `bun run icons:check`，再构建网页并执行 `bun run pwa:check`。

工作台、镜像和弹层跟随可视区域高度。页面内全屏复用窗口和画布，退出时恢复尺寸和位置。验收覆盖软键盘、横竖屏切换和安全区。触屏 WebKit 独立 PWA 的状态栏兼容逻辑在 [index.html](../index.html)。旧主屏入口可能保留安装时的状态栏样式，需与重新添加的入口分别检查。

## 构建独立程序

```bash
bun run build:binary
node scripts/smoke-binary.mjs bin/awsl-webadb
```

默认使用 Bun AOT 为当前系统和架构编译，`build:cli` 为别名。分发时只需主程序，外部 source map 留作调试。内置网页及 Android 辅助程序随构建进入二进制，ADB、FFmpeg 和可选 Rust 桥接程序仍由主机提供。

若 AOT 编译或运行遇到兼容问题，可生成另一个文件。两种构建都会先构建前端。

```bash
bun run build:binary:compat
node scripts/smoke-binary.mjs bin/awsl-webadb-compat
```

兼容版交叉编译前先执行 `bun run build`，再运行例如 `bun run compile:compat --target=bun-linux-x64-baseline --outfile bin/awsl-webadb-linux-amd64-compat`。源码 Docker 镜像默认 AOT，可用 `docker build --build-arg BUILD_MODE=compat -t awsl-webadb:compat .` 切换。

## 多机与更新

Worker 入口参与根目录类型检查。在 `worker/` 中运行 `npm ci` 后，可用 `npx wrangler deploy --dry-run` 检查打包。连接和传输限制见[多台物理机](deployment.md#多台物理机)。

Git 节点要求工作区无已修改的跟踪文件，并且上游可快进。非 Git 源码节点使用 `awsl-webadb update-node --tarball-url URL`，只使用可信的完整源码包，归档根目录需包含 `package.json` 和 `bun.lock`。更新会在 `.release/` 内执行冻结锁文件安装和前端构建，需要容纳新旧两份依赖的空间。成功后 `.release/webadb-previous/` 保留原构建、依赖，以及 Git 提交号或更新包替换的源码。未受进程管理器托管时需手动重启。独立程序通过原安装渠道升级。

从旧目录结构迁移时，优先使用 `bun run start`、`bun run dev` 和 `bun run cli`。直接调用源码的服务需将 `server/index.ts` 和 `cli/index.ts` 改为 `src/server/index.ts` 和 `src/cli/index.ts`。重新编译 Rust 桥接并同步更新自定义的 `HYPERCONNECT_BRIDGE_BIN`。

旧版非 Git 更新器要求归档中有顶层 `cli/`、`server/`、`shared/` 和 `public/`。首次跨目录升级时，将完整源码解压到新目录，保留原配置和数据，安装依赖并验证启动后再切换服务。之后可继续使用源码包更新。

## 发布与 Homebrew

1. [Check](../.github/workflows/check.yml) 对主分支和 PR 运行回归。类型检查与依赖审计、普通测试、AOT 测试、前端与 Android 辅助程序构建、Rust 桥接并行运行。网页通过 PWA 检查后，Linux 和 macOS 的 amd64、arm64 分成四个并行任务，每个任务独立校验，发版时按架构上传单个程序。Linux amd64 还运行浏览器回归。主分支保护检查 `check` 汇总各项结果。
2. [Build and Release](../.github/workflows/ci-docker-build.yml) 验证标签与 `package.json` 中的版本严格匹配，形式为 `vX.Y.Z`。发布复用同一套检查，同时构建两种架构的 Docker 桥接程序。每个 Linux 程序在原生运行器上编译并执行冒烟测试。[macOS 构建](../.github/actions/build-macos/action.yml)在 Ubuntu ARM64 上由 Apple Cross 执行构建命令并验证两份 Mach-O 的架构与动态链接。Intel 版使用 Bun 交叉打包。[Apple Silicon 版](../.github/actions/build-macos/arm64.sh)借助 owngoal 的启动脚本准备 iDroid，在 Darwin 内执行 Bun AOT 编译并运行 `--version` 和 `--help`，最后校验签名结构。两个 macOS 任务均跳过 Xcode 和 SDK 下载，按运行器架构共享 Apple Cross 的 Rust 校验程序缓存。ARM64 额外缓存 iDroid 内核、固件工具和启动脚本。冷启动时下载固件与编译工具并行，每次构建都重新解包 macOS，系统文件和项目代码不写入这些缓存。升级时使用正式版标签，并同步更新 Apple Cross 构建与校验步骤。发布内容包括四份程序、`SHA256SUMS`、`awsl-webadb.rb`，以及带版本和 `latest` 标签的双架构 Linux 镜像。
3. [Update Homebrew Formula](../.github/workflows/update-homebrew.yml) 按四份程序的校验值生成 [Formula](../Formula/awsl-webadb.rb)。有变化时创建或复用 PR，主动触发检查并回写结果，通过后为指定提交启用自动 Squash 合并。只有配方变更时，主检查会重建配方、逐字节比对并检查 Ruby 语法。配方合并本身不会再次触发版本发布。

本地复核时在仓库根目录运行以下命令。将 `SHA256SUMS` 放在当前目录，使用与当前版本匹配的发布文件。输出到临时文件，避免覆盖工作区配方。

```bash
tag="v$(node -p "require('./package.json').version")"
formula=$(mktemp)
node scripts/homebrew-formula.mjs "$tag" SHA256SUMS > "$formula"
ruby -c "$formula"
diff -u Formula/awsl-webadb.rb "$formula"
```

[验证清单](verification.md) · [测试素材](../tests/fixtures/README.md) · [第三方依赖与许可证](../THIRD_PARTY_NOTICES.md)
