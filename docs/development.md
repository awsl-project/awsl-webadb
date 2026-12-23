# 开发与维护

返回[中文介绍](../README.md) · [English overview](../README.en.md)

## 源码运行

使用 Bun 1.5.0、Android Platform Tools 和已允许 USB 调试的手机。CI 从 `package.json` 的 `packageManager` 读取 Bun 版本。文件摄像头还需要后端安装 FFmpeg（可用 `FFMPEG_PATH` 指定可执行文件），容器已包含 FFmpeg。

```bash
bun install
adb start-server
bun run dev
```

- 开发网页：`http://127.0.0.1:5173`
- 后端 / CLI 服务：`http://127.0.0.1:3000`
- ADB Server：`127.0.0.1:5037`

生产运行：

```bash
bun run check
bun test
bun run build
bun run start
```

原屏镜像使用 scrcpy 4.1。独立应用会话通过 Android VirtualDevice、VirtualTouchscreen、ImageReader 和 UiAutomation 提供黑屏手机上的画面与操作，当前真机验收环境为 Android 16。独立窗口和文件摄像头需要 ROM 实现相应系统接口并允许 ADB shell 创建虚拟设备；不支持时返回错误，不尝试 root。应用本身也可能限制多屏、截图或音频捕获。

WebADB 创建的虚拟屏在支持 `setDisplayCutout()` 的 ROM 上统一声明 1 像素顶部安全区。应用可按虚拟屏边界布局，截图与输入使用相同坐标。缺少该接口的 ROM 沿用原显示配置。

可配置 `PORT`、`HOST`、`ADB_SERVER_HOST`、`ADB_SERVER_PORT`、`STATIC_DIR` 与 `ALLOWED_ORIGINS`。默认仅监听本机；需要可信局域网访问时显式设置 `HOST=0.0.0.0`。局域网使用本机 IP 或主机名访问；自定义域名和生产反向代理请配置允许的完整来源，例如 `ALLOWED_ORIGINS=https://webadb.example.com`；多个来源用逗号分隔。本服务提供完整 ADB 控制能力，远程访问应使用具备身份验证的 HTTPS 代理。

## MCP

`serve` 和源码后端在同一端口提供 [Streamable HTTP](https://modelcontextprotocol.io/specification/latest/basic/transports) 入口 `/mcp`。默认 URL 为 `http://127.0.0.1:3000/mcp`。协议请求无状态，Android 应用会话由 WebADB 维护，可跨客户端复用。服务端兼容带 `initialize` 的客户端和使用 `server/discover` 的客户端。

[Codex 客户端](https://developers.openai.com/codex/mcp/)可在 `~/.codex/config.toml` 中添加以下内容。

```toml
[mcp_servers.webadb]
url = "http://127.0.0.1:3000/mcp"
```

远程访问时换为 HTTPS 地址，并在同一节设置 `bearer_token_env_var = "WEBADB_MCP_TOKEN"`。在服务端和客户端环境中分别设置相同的随机令牌，避免把密钥写进 URL。Docker 可用 `-e WEBADB_MCP_TOKEN` 传入。代理应转发 Authorization、MCP 请求头及流式响应，公开域名需加入 `ALLOWED_ORIGINS`。即使令牌正确，Host 和 Origin 也必须通过校验。令牌只对 MCP 生效，建议代理只公开 `/mcp` 或为其他接口另设认证。

| 操作 | 调用方式 |
| --- | --- |
| 选择设备 | `devices` 取得字符串 `transportId`，单设备可省略。默认本机，可向 `nodes` 传 `includeMesh: true` 查询 Mesh，后续调用传相同的 `hostNode` |
| 打开应用 | `users` 和 `apps` 可查分身与包名。`open` 接收 `{"packageName":"com.android.settings","userId":0}`，返回 `id` |
| 读取页面 | 将 `id` 作为 `session` 调用 `screenshot`、`xml`、`elements` 或 `wait`。也支持唯一前缀、包名和 `@last`。手机主屏截图使用 `screen_capture` |
| 操作窗口 | `click` 使用 `nodeId`、`text`、`resourceId` 或 `description` 之一。`text`、`insert` 用 `value` 传入内容。`tap`、`long_press` 和 `swipe` 按截图像素定位 |
| 批量操作 | `batch` 接收 `{"session":"@last","steps":[{"type":"wait","text":"搜索"},{"type":"screenshot"}]}`。时长单位为毫秒，失败即停止，已完成的操作保留 |
| 文件与相机 | `push`、`pull` 的 `path` 是 Android 路径。`push` 与 `camera_file` 传 `base64`，单文件解码后上限 11 MiB。较大媒体用 `camera_start` 传直链和 `kind`。推流持续到 `camera_stop` |
| 只读诊断 | `health`、`doctor`、`node_version`、`adb_status`、`mesh_status` 和 `p2p_debug`。MCP 仅使用已有主机和网络配置，不提供主机软件管理、节点增删或 Mesh 配对审批 |

完整参数由 `tools/list` 提供。客户端也可读取 `webadb://devices`、`webadb://sessions`、`webadb://nodes`，或使用 `inspect_app` 提示词检查窗口。

## 构建独立程序

默认使用 Bun 1.5.0 的 AOT 编译器为当前系统和 CPU 架构生成机器码。`build:cli` 保留为 `build:binary` 的别名。

```bash
bun run build:binary
node scripts/smoke-binary.mjs bin/awsl-webadb
```

AOT 和 `--trim` 在 Bun 1.5.0 中仍为实验功能。AOT 构建使用 `--sourcemap=external`，生成的 `.map` 和 `.map.js` 仅用于调试。分发时只需要可执行文件。

如果 AOT 编译失败或运行异常，可从源码自行构建字节码兼容版。两个构建命令都会先构建前端，输出文件互不覆盖。

```bash
bun run build:binary:compat
node scripts/smoke-binary.mjs bin/awsl-webadb-compat
```

兼容版使用 `--trim --bytecode --bytecode-depth=0 --format=esm`，保留 CLI 的顶层 `await`。需要交叉编译时，先运行 `bun run build`，再指定目标平台，例如 `bun run compile:compat --target=bun-linux-x64-baseline --outfile bin/awsl-webadb-linux-amd64-compat`。

从源码构建 Docker 镜像时，默认使用 AOT。需要回退时传入 `BUILD_MODE=compat`。

```bash
docker build -t awsl-webadb .
docker build --build-arg BUILD_MODE=compat -t awsl-webadb:compat .
```

CI 运行 `bun test` 和 `bun test --aot`。发布时先构建一次前端，再在 Linux 和 macOS 的 x64、arm64 原生运行器上各编译一份 AOT 程序。每个程序都从空目录验证服务、客户端、参数、来源限制和内置资源。任一构建或检查失败都会停止发布。

## 配置与数据

| 环境变量 | 默认值 / 用途 |
| --- | --- |
| `HOST` / `PORT` | `127.0.0.1` / `3000` |
| `ADB_SERVER_HOST` / `ADB_SERVER_PORT` | `127.0.0.1` / `5037` |
| `FFMPEG_PATH` | FFmpeg 可执行文件路径；默认从 PATH 查找 |
| `STATIC_DIR` | 覆盖内置网页资源目录 |
| `WEBADB_DATA_DIR` | 默认 `~/.local/share/awsl-webadb` |
| `ALLOWED_ORIGINS` | 允许的完整网页来源，多个以逗号分隔 |
| `WEBADB_MCP_TOKEN` | MCP 专用 Bearer 令牌。留空仅允许本机直连 |
| `WEBADB_URL` | CLI 服务地址，默认 `http://127.0.0.1:3000` |

名称和图标按设备、Android 用户、包名、语言缓存 7 天，命中时直接使用；首页按需读取图标，全部应用按需加载其他名称和图标。收藏按设备永久保存，首次使用会迁移浏览器旧收藏；其他浏览器在打开或重新聚焦时读取服务端收藏。`metadata/` 可删除，`favorites/` 不设有效期。可通过 `serve --data-dir PATH` 覆盖目录。

## 多机与更新

| 能力 | 本机 | HTTP(S) 节点 | Mesh |
| --- | --- | --- | --- |
| 注册 | `awsl-webadb serve` | 在「添加物理机」中填写地址与令牌 | 用邀请码加入，在「网络与安全」中管理成员 |
| 文件 | CLI 流式读写 | CLI 经节点代理转发 | HTTP 请求与响应各限 11 MiB，浏览器 ADB 文件流单独传输 |
| 相机与麦克风 | 支持 | 支持，代理保留摄像头帧来源标识 | 支持相机，暂不支持实时麦克风 |
| 故障定位 | `awsl-webadb doctor` | 检查地址、令牌及 ADB 通道 | `awsl-webadb p2p-debug -f table` 检查 Relay、STUN 与 ICE |

本机服务的 `/auth/*` 返回 404。自托管控制台可用 `awsl-webadb relay --host 127.0.0.1 --static-dir dist` 启动。Worker 入口随根项目执行 `bun run check`，在 `worker/` 中执行 `npm ci` 后可用 `npx wrangler deploy --dry-run` 验证打包。

CLI 在 `WEBADB_DATA_DIR` 下为每个网络保存独立密钥。并发会话共享成员记录，吊销该成员会关闭所有关联会话。已有的历史授权记录不会自动清理。切换到 Relay 或直连时，自动画质建议在下次启动镜像时生效。

Git 节点要求工作区无已修改的跟踪文件，并且上游可快进。非 Git 源码节点使用 `awsl-webadb update-node --tarball-url URL`，只使用可信的完整源码包，归档根目录需包含 `package.json` 和 `bun.lock`。更新会在 `.release/` 内执行冻结锁文件安装和前端构建，需要容纳新旧两份依赖的空间。成功后 `.release/webadb-previous/` 保留原构建、依赖，以及 Git 提交号或更新包替换的源码。未受进程管理器托管时需手动重启。独立程序通过原安装渠道升级。

## 视频传输与调试

点击右上角的设备状态，打开「视频调试信息」，对所有窗口生效。应用窗口底栏的同名按钮只切换该窗口。推流面板在预览画面下方直接显示同类信息，速率是服务端发给手机的压缩画面字节，延迟的算法因传输方式而异：本机摄像头走 HTTP 时，从浏览器发出一帧算到手机确认收到；走 WebRTC 时是估算值，由连接的往返时间加上服务端到手机的耗时得出，两者分别采样，不对应同一帧；其他来源从服务端发出算到手机确认收到。各应用窗口和独立镜像分别按实际采样时间计算每秒接收的压缩画面字节和绘制帧数。速率按十进制 KB/s 或 MB/s 显示，不含音频、控制消息、程序上传、协议头及重传。画面静止时 JPEG 的 0 FPS 表示没有新画面需要绘制。

独立应用窗口的 H.264 视频自动调节码率和分辨率。WebRTC 依据带宽估算和丢包情况调整。ADB 比较帧时间戳与到达时间的变化，传输积压或解码队列过长时降低码率，稳定后逐步恢复。码率不足时立即降低分辨率，达到上一档所需码率的 1.4 倍并维持至少 2 秒后再逐级提升。调试信息显示实际画面尺寸，Android 显示尺寸和静态 JPEG 预览不受影响。

| 传输路径 | 起始码率 / 上限（Mbps） | 视频长边上限（像素） |
| --- | --- | --- |
| WebRTC 或 ADB 直连 | 4 / 12 | 1920、1280、854 |
| ADB 经 Mesh 中继 | 0.55 / 2 | 720、540、426 |

旧节点或手机编码器不可用时回退到 scrcpy，直连使用固定目标码率 8 Mbps、长边上限 1080 像素，中继使用 0.55 Mbps、长边上限 720 像素。

应用窗口共用设备声音。Android 13 及以上优先使用 [scrcpy playback](https://github.com/Genymobile/scrcpy/blob/master/doc/audio.md#source)，在手机静音时也能接收允许采集的媒体声音。启动失败时回退到整机输出，旧系统直接使用整机输出。应用拒绝采集时可能返回静音数据。开启声音后，调试信息中的 dBFS 是浏览器播放通道采样时的峰值，所有应用窗口显示同一音频电平，电脑系统音量不计入该数值。

延迟取决于传输路径。JPEG 计时从请求发出到收到图片或无变化响应，包含处理时间。应用 H.264 用会话探测，手机镜像用节点健康检查，每五秒更新一次。这两项表示请求往返耗时，无法据此判断输入到屏幕显示的总延迟。

| 路径 | 发送策略 |
| --- | --- |
| 独立窗口 | Android 最多每秒处理 8 次预览请求，预览宽度上限 720 像素。按上一帧的标识比较缩放后的像素，未变时返回 204，分散变化按 64×64 像素分块，集中变化发送单个矩形。未使用分块且矩形面积达到画面 90%、客户端丢失基准帧或显示重建时发送整帧。空闲时逐步拉长到约 750 ms 一次，交互时恢复。 |
| 持续运动 | 支持 WebCodecs 时，在最近 2 秒内收到至少 8 个 JPEG 更新、合计达到 260 KB，且相邻更新间隔不超过 500 ms，就启动该应用的 H.264。同一时间窗内达到 12 帧和 160 KB 的持续动画也会切换。回落后 60 秒内再次播放的门槛降到 5 帧和 180 KB。首个视频帧绘制前继续显示 JPEG。优先尝试 WebRTC，连接失败后通过 ADB 传输。 |
| 暂停与恢复 | 按秒统计实际绘制的帧数，连续约 10 秒每秒不足 4 帧就停止视频，先用完整 JPEG 重建差分基准。启动超时或解码报错时继续 JPEG，等待 60 秒再尝试视频。 |
| 手机镜像 | scrcpy 直接输出 H.264，流畅档目标 1.2 Mbps / 24 FPS，均衡档 3 Mbps / 30 FPS。最小化或被铺满工作区的窗口遮挡超过 10 秒后暂停，重新显示时恢复。 |
| 虚拟摄像头 | 文件和链接由服务端解码，静态图片重复供帧时只向手机发送重绘命令，预览按来源标识复用。连续视频及本机摄像头沿用 JPEG 输入，当前窗口的下行指标不含摄像头上传。 |

应用窗口首次需要 H.264 时，`POST /api/app-sessions/:id/video-server` 让连接手机的节点从本地资源把 scrcpy 程序写到手机。每台设备并发请求共用一次上传，每个窗口独立启动编码进程。设备辅助服务关闭时清理程序。旧节点缺少该接口时沿用浏览器上传。手机镜像和声音服务保持独立。

差分请求为 `screenshot?preview=1&tiles=1&since=0`，后续将上一张成功绘制的帧标识作为 `since`。首次请求或基准帧失效时发送完整 JPEG。省略 `tiles=1` 时兼容单矩形客户端，省略 `since` 时始终返回完整图片。

Android 先求变化范围，再在范围内划分 64×64 像素的块。跳过未变块，把每个变化块收紧到 16 像素对齐的矩形，按行序竖向拼成一张 JPEG。每块在拼图中占用的高度向上补齐至 16 的倍数。超过 64 块或拼图面积达到原矩形的三分之二时，沿用单矩形或整帧，限制绘制次数和额外开销。

响应头 `X-WebADB-Frame` 支持 `标识`、`标识,x,y` 和 `标识,t,x,y,宽,高,...` 三种形式。Mesh 也转发该头。浏览器只解码一次，校验所有块后逐块贴回，每次更新只计一帧。调试浮层的“JPEG N块”显示最近一帧的分块数。速率不含分块坐标所在的响应头。

参考 [Windows 桌面复制的更新区域](https://learn.microsoft.com/en-us/windows/win32/direct3ddxgi/desktop-dup-api)、[RFB 增量更新](https://www.rfc-editor.org/rfc/rfc6143.html#section-7.5.3) 和 [scrcpy 视频配置](https://github.com/Genymobile/scrcpy/blob/master/doc/video.md)。

## 验证与限制

内部联调页面 `camera-test.html` 用于在 Android Chrome 中检查相机画面，产品界面不提供该测试入口。开始推流后，在该页面打开摄像头并允许网站访问，使用真实 `getUserMedia()` 和 `BarcodeDetector` 核对画面与二维码。不会自动访问扫码链接。验收网页通过随机 ADB reverse 端口访问运行后端的电脑，要求 ADB server 与 WebADB 服务运行在同一台机器；远程容器需要自行保证该路径可达。

需要 Android 16 的 VirtualCamera API，具体兼容性依 ROM 而定。小米隐身模式、系统相机隐私开关或 Chrome 权限可能阻止相机读取；服务不会修改这些系统隐私设置，也不会全局授予 Chrome 相机权限。扫码验收仅在本次虚拟设备上下文授权，并在结束时撤销。本机已完成 960 × 1280 视频扫码与实时时钟画面验收；详细验证范围见 [验证记录](verification.md)。

手机主屏可保持黑屏。保存的截图使用应用原始分辨率。虚拟相机声明 30 FPS，后台视频按最高 12 FPS 处理，实际送帧速率受媒体和 ADB 通道影响。`camera-clock.html` 是额外的浏览器画布验收工具，显示当前时间和二维码，用于观察画面变化；该工具依赖页面保持打开，不属于正式后台媒体来源。

Camera1 的初始预览要求宽高不超过 1920 × 1080，见 [AOSP Parameters](https://android.googlesource.com/platform/frameworks/av/+/refs/heads/android16-release/services/camera/libcameraservice/api1/client2/Parameters.h)。仅声明 960 × 1280 会导致旧接口初始化失败，即使 Camera2 页面正常。helper 保留原输入档，并在高度超过 1080 时增加等比、偶数尺寸的兼容档，例如 810 × 1080；`scripts/build-camera.sh` 在打包前执行八项预览尺寸回归检查。

重建手机 helper（Java 21）：

```bash
bash scripts/fetch-camera-tools.sh .release/camera-tools
CAMERA_JAVA_HOME=/path/to/jdk-21 \
CAMERA_ANDROID_JAR="$PWD/.release/camera-tools/android-all.jar" \
CAMERA_R8_JAR="$PWD/.release/camera-tools/r8.jar" \
bash scripts/build-camera.sh
```

也可指定已有工具：

```bash
CAMERA_JAVA_HOME=/path/to/jdk-21 \
CAMERA_ANDROID_JAR=/path/to/android-16-system-api.jar \
CAMERA_R8_JAR=/path/to/r8.jar \
bash scripts/build-camera.sh
```

仓库内提供已编译的 `public/camera/webadb-camera.jar`。构建使用 Android 16 系统 API stubs 或对应 Robolectric `android-all.jar`、Java 21 与 R8 / D8，输出 Java 17 字节码及 DEX；构建工具不进入手机 helper。

## 容器

```bash
docker run --rm \
  -p 127.0.0.1:3000:3000 \
  -v awsl-webadb-data:/var/lib/awsl-webadb \
  ghcr.io/awsl-project/awsl-webadb:latest
```

容器内的 ADB 默认只监听回环地址。如需从宿主机直接使用 ADB，可同时添加 `-e WEBADB_EXPOSE_ADB=1 -p 127.0.0.1:5037:5037`。

容器自动启动 ADB server，使用 Wi-Fi 设备，不支持 USB 直通。持久化目录保存 ADB 授权密钥与配对缓存。也可以用 `docker compose up --build`。镜像与独立发行版使用同一个程序，可通过 `docker exec CONTAINER /app/awsl-webadb devices` 调用客户端；保留 `/app/webadb` 兼容软链接。

除单文件 Formula 更新外，主分支 push 和 PR 自动运行类型检查、回归测试、依赖审计、Android helper 编译、独立程序构建与冒烟测试。helper 工具版本和 SHA-256 校验固定在 `scripts/fetch-camera-tools.sh`。发布流水线执行同样的检查，然后生成 CLI、构建 Linux amd64 / arm64 镜像并发布 GitHub Release。字体本地提供，更新字体使用 `scripts/fetch-fonts.py`；界面图标直接引用 Lucide SVG。PWA 离线只提供页面，设备操作仍需后端连接。

依赖覆盖固定安全修复版本。构建依赖 `deepmerge` 因[上游原型污染问题](https://github.com/TehShrike/deepmerge/issues/273)尚无修复版本，暂用兼容其 API 的 [`@stackline/deepmerge` 1.1.0](https://github.com/alexandroit/stackline-deepmerge)；更新时需检查 CommonJS / ESM 导出、配置合并与 PWA 构建。`filelist` 同时升级到 2.0.2，以兼容新版 `minimatch` 的命名导出。

开源依赖与构建工具说明见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。

## 界面开发

通用控件使用 shadcn/ui（Radix），布局使用 Tailwind CSS 4，图标统一使用 Lucide SVG。配置见 `components.json`，组件源码位于 `src/components/ui`；新增组件可运行 `bunx shadcn@latest add <组件名>`。主题色通过 `src/styles/ui.css` 映射 One Half 变量。原有窗口与设备画面样式放在 `legacy` CSS 层，组件样式和工具类在其后，避免反复覆盖。

应用中心、连接、设置、控制、摄像头及元素面板按需加载。新增界面优先组合现有组件，不新增测试入口或复制按钮、弹层和焦点管理逻辑。

PWA 与页头共用 `public/pwa-icon.svg`。修改后运行 `bun run icons:generate`，统一输出普通图标、192 / 512 / 1024 自适应图标、Apple 120 / 152 / 167 / 180 图标、16 / 32 / 48 PNG 与 ICO，以及 Safari 固定标签单色图标；`bun run icons:check` 验证生成资源未过期。自适应与 Apple 图标使用不透明方形底色，标志完整保留在自适应安全区内。

`index.html` 的 `.ios-pwa-status-strip` 位于 React 根节点外，仅在触屏 WebKit 的独立 PWA 中显示。固定的 11 px 空条使用主题面板色和 `background-clip: text`，通过顶部颜色采样尝试抑制 iOS 27 模糊，不占布局或拦截点击；这是待 iOS 27 真机验证的临时兼容方案。外接鼠标时用 `any-pointer: coarse` 检测触屏。工作台、镜像和弹层使用 `--app-viewport-height` 跟随可视区域高度，处理旋转、缩放和软键盘。安装入口使用 iOS 默认状态栏。旧入口可能沿用安装时的 `black-translucent`，让系统模糊层覆盖页面顶部。验收时在同一台 iPhone 上分别检查升级后的旧入口和从新版首页重新添加的入口，观察顶栏文字、横竖屏安全区和镜像退出按钮。

PWA 在线启动时由反向代理处理首页认证。工作台通过 `/api/health` 区分登录跳转 / 401、403 和连接失败，点击「重新登录」会顶层打开同源 `/?webadb-login=1`。反向代理应像处理 `/` 一样处理这个入口，并从该浏览器会话完成登录。

从 0.5.6 原地升级时，保持登录并打开已有 PWA，点击「刷新更新」，也可彻底关闭 PWA 后再打开以激活已下载的新版。安装标识和地址不变。如果旧 PWA 的会话已经过期，且代理会把 `/sw.js` 或预缓存资源重定向到登录页，旧 PWA 无法下载这次更新。先恢复该 PWA 的登录会话，再触发更新。

镜像全屏复用原窗口和画布，仅在网页内部铺满可用区域，不调用 Fullscreen API；全屏隐藏顶栏与侧栏，只显示右上角退出按钮，支持 Esc 退出并恢复原窗口位置、尺寸及操作栏。画面等比缩放，使用 `100dvh` 并保留四侧安全区。

## Homebrew 发布集成

本仓库同时作为源码仓库和 Homebrew Tap，Formula 位于 `Formula/awsl-webadb.rb`。仓库名无需改成 `homebrew-*`：首次添加 Tap 时显式提供 Git URL，参见 [Homebrew Taps 文档](https://docs.brew.sh/Taps.html)。

```bash
brew tap awsl-project/webadb https://github.com/awsl-project/awsl-webadb.git
brew install awsl-project/webadb/awsl-webadb
# macOS 安装 ADB；Linux 使用发行版包管理器安装 adb
brew install --cask android-platform-tools
adb start-server
brew services start awsl-project/webadb/awsl-webadb
awsl-webadb devices
```

Formula 选择 Linux / macOS 的 x64 / arm64 二进制，依赖 FFmpeg，并提供 `brew services` 定义；ADB 单独安装。运行服务前应先启动 ADB server。

推送版本 tag 后，GitHub Release 只发布四份 AOT 程序、校验清单 `SHA256SUMS` 和 Homebrew 配方 `awsl-webadb.rb`。Homebrew 和官方 Docker 镜像使用同一批 AOT 程序。

**Update Homebrew Formula** 使用内置 `GITHUB_TOKEN` 创建 PR 并启用自动 Squash 合并。只修改 `Formula/awsl-webadb.rb` 时，必需的 `check` 会读取当前版本 Release 的 `SHA256SUMS`，重新生成 Formula、逐字节比对并检查 Ruby 语法。涉及其他文件时运行完整 CI。

也可手动运行该 workflow，传入已发布的 `vX.Y.Z`；版本必须匹配默认分支 `package.json`，避免旧发布覆盖当前 Formula。没有变更时不创建提交。发布工作流由 tag 触发，机器人更新 Formula 的普通提交不会重复发版。

本地生成与核对：

```bash
node scripts/homebrew-formula.mjs vX.Y.Z /path/to/SHA256SUMS > Formula/awsl-webadb.rb
ruby -c Formula/awsl-webadb.rb
```

同组织 maxx 的桌面程序采用 Cask；本项目是命令行服务，使用 Formula。[Formula 服务定义](https://docs.brew.sh/Formula-Cookbook#service-files)。

## Android 用户与应用分身

`GET /api/users?transportId=1` 返回用户 ID 与当前用户标记；`GET /api/apps?transportId=1` 读取所有可访问用户，支持 `userId=999` 筛选，受限用户的读取错误放在 `warnings`。未读取到用户列表时直接报错。

应用和会话包含数值 `userId`。`POST /api/app-sessions` 接收 `userId`，默认 `0`；启动、解析入口与结束应用均明确指定用户。会话按设备、用户和包名复用，截图、元素和输入沿用会话自己的显示 ID；SSE 同步完整用户身份。

`app-metadata`、`app-icon` 同样接受 `userId`；缓存按用户隔离。收藏中的主用户仍保存裸包名，其他用户保存 `用户ID:包名`，兼容旧收藏且互不覆盖。资料锁定、工作策略或 ROM 对跨用户虚拟显示的限制由系统决定，不自动解除；内部 Chrome 相机验收入口仅针对主用户。
