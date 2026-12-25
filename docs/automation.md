# CLI 与 MCP

[安装](../README.md) · [网页操作](guide.md) · [远程与多机](deployment.md) · [English](../README.en.md#cli-and-mcp)

先在主机运行 `awsl-webadb serve`。命令行、网页和 MCP 连接同一后端。下面示例用 `awsl-webadb`，在源码目录可以换成 `bun run cli`。两张终端图使用当前 CLI 连接模拟服务的输出，设备、会话和媒体都是示例。

## 选对设备与用户

```bash
awsl-webadb --version
awsl-webadb doctor
awsl-webadb devices -f table
awsl-webadb users -d 1 -f table
awsl-webadb apps -d 1 --user 0 --search settings -f table
```

| 参数 | 选择的对象 | 怎么取得 |
| --- | --- | --- |
| `--url` | WebADB 服务 | 默认 `http://127.0.0.1:3000`，也可设置 `WEBADB_URL` |
| `--host-node` | 服务管理的物理机 | `nodes -f table`，默认 `local`，也可设置 `WEBADB_NODE` |
| `-d` / `--device` | 这台主机连接的 Android 设备 | `devices` 的 `transportId`，表格的 ID 列。单设备可省略，重连后重新查询 |
| `-u` / `--user` | 手机里的用户或分身 | `users` 的数值 ID，打开应用默认用 `0`。工作资料需先解锁 |
| `SESSION` | 独立应用窗口 | `open -q` 返回完整 ID。也可用唯一前缀、包名或 `@last`。并发操作或同包名分身请保存完整 ID |

命令默认返回 JSON，常见列表支持 `-f table`。脚本可用 `--compact` 取单行 JSON。`xml` 未指定输出文件时直接打印 XML。完整命令见 `awsl-webadb --help`。

## 检查和操作应用

把下面的 `1` 和 `0` 替换为实际设备与用户 ID。相同设备、用户和包名会复用原会话。

```bash
session=$(awsl-webadb open com.android.settings -d 1 --user 0 -q)
awsl-webadb sessions -f table
awsl-webadb elements "$session" --clickable -f table
awsl-webadb xml "$session" -o settings.xml
awsl-webadb screenshot "$session" -o settings.jpg
```

![列设备、打开设置、列会话并读取可点击元素](images/cli-app.webp)

优先按无障碍树中的文字、资源 ID 或描述定位。以下命令分别演示不同方式，按实际页面选用。页面改变后重新读取 `nodeId`。坐标取自窗口原始截图，网页缩放不改变坐标系。

```bash
awsl-webadb wait "$session" --text "显示" --timeout 10000
awsl-webadb click "$session" --text "显示"
awsl-webadb click "$session" --description "搜索"
awsl-webadb text "$session" "蓝牙"
awsl-webadb click "$session" --resource-id com.example:id/search
awsl-webadb click "$session" --node 12
awsl-webadb tap "$session" 100 200
awsl-webadb swipe "$session" 100 800 100 200 --duration 300
awsl-webadb key "$session" BACK
```

`text` 替换输入内容，`insert` 插入文字。未指定元素时先让目标输入框获得焦点。没有可用元素树时用截图和坐标操作。

### 批处理

在设置首页等待目标文字出现再截图，按设备语言调整 `text`。输入是 JSON 数组，可保存为 `steps.json` 并改用 `awsl-webadb batch "$session" steps.json`。时间单位为毫秒，失败会停止执行，已完成的操作保留。

```bash
awsl-webadb batch "$session" --stdin <<'JSON'
[
  {"type":"wait","text":"显示","timeout":10000},
  {"type":"screenshot","output":"settings-home.jpg"}
]
JSON
awsl-webadb close "$session"
```

`close` 释放共享窗口。`stop PACKAGE` 会强制停止 Android 应用，可能丢失未保存的状态。

## 主屏与文件

这些命令作用于设备，不需要打开独立窗口。路径按实际文件替换，上传前确认目标位置无同名重要文件。

```bash
awsl-webadb info -d 1
awsl-webadb screen-capture -d 1 -o phone.png
awsl-webadb ls /sdcard/Download -d 1 -f table
awsl-webadb push ./sample.txt /sdcard/Download/sample.txt -d 1
awsl-webadb pull /sdcard/Download/sample.txt -d 1 -o ./downloaded.txt
```

## 后台推流

每台设备使用一路来源。以下启动命令任选其一，将示例路径或域名换成实际媒体。文件由 CLI 上传给服务端，链接由服务端读取。两者都需要服务端安装 FFmpeg。

```bash
awsl-webadb camera start ./image.png
awsl-webadb camera start ./summit.mp4 --aspect 3:4
awsl-webadb camera start https://media.example.org/photo.jpg --kind image
awsl-webadb camera start https://media.example.org/clip.mp4 --kind video
awsl-webadb camera start https://media.example.org/live.m3u8 --kind stream --aspect 16:9
```

HTTP(S) 直链要显式指定 `--kind`。HLS、RTSP 和 RTMP 实时流用 `stream`。多设备时给每条命令加相同的 `-d`。`camera start` 返回后可关闭终端，推流继续。浏览器摄像头需在[网页](guide.md#虚拟摄像头)启动并保持采集页打开。

```bash
awsl-webadb camera status
awsl-webadb camera pause
awsl-webadb camera resume
awsl-webadb camera stop
```

![后台视频的来源、输出尺寸、暂停状态和帧数](images/cli-camera.webp)

## MCP

WebADB 在同一端口提供 Streamable HTTP。客户端可直接访问 `/mcp`，无需本地启动 CLI。支持 `mcpServers` 和 HTTP 类型的客户端可参考以下配置。

```json
{
  "mcpServers": {
    "webadb": { "type": "http", "url": "http://127.0.0.1:3000/mcp" }
  }
}
```

Codex 用户可在 `~/.codex/config.toml` 添加以下配置。

```toml
[mcp_servers.webadb]
url = "http://127.0.0.1:3000/mcp"
```

默认只允许本机直连。远程、反代或从宿主机访问容器时，在服务端和客户端设置同一随机令牌 `WEBADB_MCP_TOKEN`，客户端使用 `Authorization: Bearer <令牌>`。Codex 在同一节加入 `bearer_token_env_var = "WEBADB_MCP_TOKEN"`。配置令牌后，本机请求也需携带令牌。外部访问请改用 HTTPS，并按[部署指南](deployment.md#远程访问)保护其他接口。

MCP 工具可执行 Android shell 命令和写入文件。仅向可信客户端授权。初次验证可以要求客户端“列出设备和当前窗口，只读取指定窗口的截图和可点击元素”。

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
