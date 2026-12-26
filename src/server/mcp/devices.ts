import { z } from "zod";
import { PACKAGE_PATTERN } from "../../shared/apps";
import { CAMERA_FORMATS } from "../../shared/camera-formats";
import { DEVICE_CONTROL_COMMANDS } from "../device-api";
import { readBoundedBody } from "../read-bounded-body";
import { MAX_FILE_BYTES, query, type WebAdbApi } from "./api";
import { device, host, size, result, type RegisterTool } from "./tools";

const packageName = z.string().regex(PACKAGE_PATTERN);
const userId = z.int().min(0).max(21474).optional();
const path = z.string().min(1).describe("Android 文件路径");
const address = z.string().min(1).describe("HOST:PORT");
const aspect = z.enum(CAMERA_FORMATS.map((f) => f.value)).optional();
const base64 = z
  .base64()
  .max(4 * Math.ceil(MAX_FILE_BYTES / 3))
  .describe("文件内容，Base64 编码，解码后最多 11 MiB");

function decode(data: string) {
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > MAX_FILE_BYTES) throw new Error("文件超过 11 MiB");
  return bytes;
}

async function target(api: WebAdbApi, id?: string) {
  if (id) return id;
  const devices = await api.json<{ transportId: string }[]>("/app-sessions/devices");
  if (!devices.length) throw new Error("未检测到已授权的 Android 设备");
  if (devices.length > 1) throw new Error("检测到多台设备，请指定 transportId");
  return devices[0].transportId;
}

export function registerDevices(tool: RegisterTool) {
  tool(
    "devices",
    "列出已授权的 Android 设备及 transportId",
    host,
    async (_, api) => result({ devices: await api.json("/app-sessions/devices") }),
    true,
  );
  tool(
    "info",
    "读取型号、系统版本、分辨率和电池状态",
    device,
    async ({ transportId }, api) => result(await api.json("/device/info" + query({ transportId }))),
    true,
  );
  tool(
    "pair",
    "用手机显示的无线调试配对码配对",
    { ...host, address, code: z.string().regex(/^\d{6}$/) },
    async ({ address, code }, api) => result(await api.json("/device/pair", "POST", { address, code })),
  );
  tool(
    "remembered",
    "列出已记住的无线设备和自动重连状态",
    host,
    async (_, api) => result({ connections: await api.json("/connections") }),
    true,
  );
  for (const [name, description] of Object.entries({
    connect: "连接无线设备",
    disconnect: "断开无线设备并暂停重连",
    remember: "记住无线设备并自动重连",
    forget: "移除无线设备的自动重连记录",
  })) {
    tool(name, description, { ...host, address }, async ({ address }, api) =>
      result(await api.json("/connections/" + name, "POST", { address })),
    );
  }
  tool(
    "control",
    "操作手机主屏导航、音量、媒体、电源或通知栏",
    {
      ...device,
      action: z.enum(Object.keys(DEVICE_CONTROL_COMMANDS)),
    },
    async ({ transportId, action }, api) =>
      result(await api.json("/device/control", "POST", { transportId, action })),
  );
  tool(
    "shell",
    "在 Android 设备执行 ADB shell 命令，可能改变设备或数据",
    {
      ...device,
      command: z.union([z.string().min(1), z.array(z.string()).min(1)]),
    },
    async ({ transportId, command }, api) =>
      result(await api.json("/device/shell", "POST", { transportId, command })),
  );
  tool(
    "screen_capture",
    "获取手机主屏 PNG 截图。独立窗口请用 screenshot",
    device,
    async ({ transportId }, api) => {
      const response = await api.request("/device/screenshot" + query({ transportId }));
      const data = await readBoundedBody(response, MAX_FILE_BYTES);
      if (data.length < 8 || data.readUInt32BE(0) !== 0x89504e47) throw new Error("无效的 PNG 截图");
      return { content: [{ type: "image", mimeType: "image/png", data: data.toString("base64") }] };
    },
    true,
  );

  tool(
    "ls",
    "列出 Android 目录，默认 /sdcard",
    { ...device, path: path.optional() },
    async ({ transportId, path }, api) =>
      result(await api.json("/device/files" + query({ transportId, path }))),
    true,
  );
  tool(
    "pull",
    "下载 Android 文件为 Base64，最多 11 MiB",
    { ...device, path },
    async ({ transportId, path }, api) => {
      const response = await api.request(
        "/device/files/download" + query({ transportId, path }),
        "GET",
        undefined,
        120_000,
      );
      const data = await readBoundedBody(response, MAX_FILE_BYTES);
      return result({ path, bytes: data.length, base64: data.toString("base64") });
    },
    true,
  );
  tool(
    "push",
    "上传文件到 Android，覆盖已有目标",
    { ...device, path, base64 },
    async ({ transportId, path, base64 }, api) =>
      result(
        await api.json(
          "/device/files/upload" + query({ transportId, path }),
          "POST",
          decode(base64),
          120_000,
        ),
      ),
  );

  tool(
    "users",
    "读取 Android 用户和分身 ID",
    device,
    async ({ transportId }, api) =>
      result(await api.json("/users" + query({ transportId: await target(api, transportId) }))),
    true,
  );
  tool(
    "apps",
    "列出应用。可按用户、包名或名称搜索，userOnly 排除系统应用",
    {
      ...device,
      userId,
      search: z.string().optional(),
      userOnly: z.boolean().optional(),
    },
    async ({ transportId, userId, search, userOnly }, api) => {
      const params = query({ transportId: await target(api, transportId), userId });
      const data = await api.json<{ apps: { name: string; packageName: string; system: boolean }[] }>(
        "/apps" + params,
      );
      const keyword = search?.toLowerCase();
      data.apps = data.apps.filter(
        (app) =>
          (!userOnly || !app.system) &&
          (!keyword ||
            app.name?.toLowerCase().includes(keyword) ||
            app.packageName.toLowerCase().includes(keyword)),
      );
      return result(data);
    },
    true,
  );
  tool(
    "open",
    "打开或复用应用窗口，返回的 id 用作 session。默认用户 0，尺寸 1080×1920",
    {
      ...device,
      packageName,
      userId,
      width: size.optional(),
      height: size.optional(),
    },
    async ({ hostNode, ...body }, api) => result(await api.json("/app-sessions", "POST", body)),
  );
  tool(
    "stop",
    "强制停止指定用户的应用，默认用户 0",
    { ...device, packageName, userId },
    async ({ hostNode, ...body }, api) => result(await api.json("/device/stop-app", "POST", body)),
  );

  tool(
    "camera_start",
    "以媒体直链启动或替换后台虚拟摄像头。需主动停止",
    {
      ...device,
      url: z.url({ protocol: /^(https?|rtsps?|rtmps?)$/ }),
      kind: z.enum(["image", "video", "stream"]),
      aspect,
    },
    async ({ transportId, url, kind, aspect }, api) =>
      result(await api.json("/system-camera/url" + query({ transportId }), "POST", { url, kind, aspect })),
  );
  tool(
    "camera_file",
    "上传图片或循环视频，启动或替换后台虚拟摄像头",
    {
      ...device,
      name: z.string().min(1).max(200),
      kind: z.enum(["image", "video"]),
      aspect,
      base64,
    },
    async ({ transportId, name, kind, aspect, base64 }, api) =>
      result(
        await api.json(
          "/system-camera/file" + query({ transportId, name, kind, aspect }),
          "POST",
          decode(base64),
          120_000,
        ),
      ),
  );
  for (const [action, label] of Object.entries({
    status: "查看",
    pause: "暂停",
    resume: "恢复",
    stop: "停止",
  })) {
    const pause = action === "pause" || action === "resume";
    tool(
      "camera_" + action,
      label + "虚拟摄像头推流",
      device,
      async ({ transportId }, api) =>
        result(
          await api.json(
            "/system-camera" + (pause ? "/pause" : "") + query({ transportId }),
            pause ? "POST" : action === "stop" ? "DELETE" : "GET",
            pause ? { paused: action === "pause" } : undefined,
          ),
        ),
      action === "status",
    );
  }
}
