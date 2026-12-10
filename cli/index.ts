#!/usr/bin/env bun
import { readFile, writeFile, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { basename, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { version } from "../package.json";
import { parseUserId } from "../shared/apps";
import { fetchSessionExport } from "../shared/session-export";
import { cameraFormat } from "../shared/camera-formats";
import {
  filterElements,
  formatTable,
  parseCliArgs,
  resolveSessionTarget,
  type ElementNode,
  type SessionSummary,
} from "./helpers";

const parsed = parseCliArgs(process.argv.slice(2));
const { options, flags, positional } = parsed;
const [command, id, ...values] = positional;

const usage = `awsl-webadb ${version} — 同一个程序作为服务端或客户端

服务与诊断：
  awsl-webadb serve [--host 127.0.0.1] [--port 3000]
    [--adb-host 127.0.0.1] [--adb-port 5037]
    [--static-dir PATH] [--ffmpeg PATH] [--data-dir PATH]
  awsl-webadb health                          检查服务端与 ADB 连接
  awsl-webadb doctor                          诊断服务端、ADB、设备与 FFmpeg

设备连接与控制：
  awsl-webadb devices [--format table]
  awsl-webadb info [-d DEVICE]                查看型号、Android 版本、分辨率与电量
  awsl-webadb pair HOST:PORT CODE             无线调试配对
  awsl-webadb connect|remember|disconnect|forget HOST:PORT
  awsl-webadb remembered [--format table]
  awsl-webadb control ACTION [-d DEVICE]      back|home|recents|power|wake|sleep|vol-up|vol-down|mute|notifications|quick-settings|collapse
  awsl-webadb screen-capture -o screen.png [-d DEVICE]
  awsl-webadb shell [-d DEVICE] -- CMD...     执行设备 shell 命令
  awsl-webadb stop PACKAGE [-d DEVICE] [-u 0] 强行停止应用

文件管理：
  awsl-webadb ls [PATH] [-d DEVICE] [--format table]
  awsl-webadb pull REMOTE [-o LOCAL] [-d DEVICE]
  awsl-webadb push LOCAL REMOTE [-d DEVICE]

应用与会话（SESSION 支持完整 ID、短前缀、包名或 @last）：
  awsl-webadb users [-d DEVICE] [--format table]
  awsl-webadb apps [-d DEVICE] [-u 0] [--search KEYWORD] [--user-only] [--format table]
  awsl-webadb open PACKAGE [-d DEVICE] [-u 0] [--width 1080 --height 1920]
  awsl-webadb sessions [--format table]
  awsl-webadb resize SESSION WIDTH HEIGHT
  awsl-webadb focus|minimize|restart SESSION
  awsl-webadb keyboard SESSION on|off
  awsl-webadb screenshot SESSION -o app.jpg
  awsl-webadb xml SESSION [-o app.xml]
  awsl-webadb elements SESSION [--text ...] [--resource-id ...] [--description ...] [--clickable] [--format table]
  awsl-webadb wait SESSION [--text ...] [--resource-id ...] [--description ...] [--timeout 10000] [--interval 400]
  awsl-webadb tap SESSION X Y
  awsl-webadb long-press SESSION X Y [--duration 600]
  awsl-webadb swipe SESSION X Y END_X END_Y [--duration 300]
  awsl-webadb scroll SESSION up|down|left|right [--duration 300]
  awsl-webadb click SESSION --text|--resource-id|--description|--node VALUE
  awsl-webadb text SESSION "内容" [--resource-id ...]
  awsl-webadb insert SESSION "追加内容" [--resource-id ...]
  awsl-webadb key SESSION BACK|HOME|ENTER|TAB|ESC|DELETE|RECENTS|KEYCODE
  awsl-webadb batch SESSION [STEPS.json | --stdin]
  awsl-webadb close SESSION

虚拟摄像头后台推流：
  awsl-webadb camera start ./image.png|./video.mp4 [-d DEVICE] [--aspect original|3:4|4:3|9:16|16:9|1:1]
  awsl-webadb camera start URL --kind image|video|stream [-d DEVICE] [--aspect ...]
  awsl-webadb camera status|pause|resume|stop [-d DEVICE]

全局选项：
  --url http://127.0.0.1:3000   指定服务地址（或 WEBADB_URL）
  -f, --format json|table       输出格式（默认 json）
  --compact                     单行紧凑 JSON 输出
  -t, --timeout MS              请求超时毫秒数（默认 30000）
  -q, --quiet                   静默模式（仅输出必要值）
  -h, --help / -v, --version    显示帮助或版本`;

const url = (
  options.get("url") ??
  process.env.WEBADB_URL ??
  "http://127.0.0.1:3000"
).replace(/\/$/, "");

const format = (options.get("format") ?? "json").toLowerCase();
const quiet = flags.has("quiet");
const compact = flags.has("compact");

const numeric = (value: string | undefined, label: string) => {
  if (!value || !/^-?\d+$/.test(value)) throw new Error(`${label} 需要整数`);
  return Number(value);
};

const requestTimeoutMs = options.has("timeout")
  ? Math.max(1000, numeric(options.get("timeout"), "timeout"))
  : 30_000;

function printJson(data: unknown) {
  if (quiet) return;
  console.log(compact ? JSON.stringify(data) : JSON.stringify(data, null, 2));
}

async function rawFetch(
  targetUrl: string,
  init: RequestInit & { duplex?: "half" } = {},
  timeoutMs = requestTimeoutMs,
) {
  try {
    return await fetch(targetUrl, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/ECONNREFUSED|Unable to connect|fetch failed/i.test(msg)) {
      throw new Error(
        `无法连接到 WebADB 服务 (${url})，请先启动服务：awsl-webadb serve`,
      );
    }
    throw error;
  }
}

async function request(
  path: string,
  method = "GET",
  body?: object,
  base = "/api/app-sessions",
) {
  const response = await rawFetch(url + base + path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    const error = (await response.json().catch(() => ({}))) as {
      message?: string;
    };
    throw new Error(error.message || `服务返回 ${response.status}`);
  }
  return response;
}

const selector = () => {
  const result: Record<string, string> = {};
  for (const [flag, key] of [
    ["text", "text"],
    ["resource-id", "resourceId"],
    ["description", "description"],
    ["node", "nodeId"],
  ]) {
    if (options.has(flag!)) result[key!] = options.get(flag!)!;
  }
  return result;
};

async function resolveDeviceId(): Promise<string> {
  const specified = options.get("device");
  if (specified) return specified;
  const devices = (await (await request("/devices")).json()) as {
    transportId: string;
  }[];
  if (devices.length !== 1) {
    throw new Error(
      devices.length === 0
        ? "未检测到已授权的 Android 设备"
        : "检测到多台设备，请用 --device 指定 transport ID",
    );
  }
  return devices[0]!.transportId;
}

async function resolveSessionId(input: string | undefined): Promise<string> {
  if (input && /^[a-f0-9-]{36}$/i.test(input)) return input;
  const sessions = (await (await request("")).json()) as SessionSummary[];
  return resolveSessionTarget(input, sessions);
}

const KEY_MAP: Record<string, number> = {
  BACK: 4,
  HOME: 3,
  ENTER: 66,
  TAB: 61,
  ESC: 111,
  DELETE: 67,
  RECENTS: 187,
  VOLUME_UP: 24,
  VOLUME_DOWN: 25,
  POWER: 26,
  SPACE: 62,
};

function parseKeyCode(value: string | undefined) {
  return (
    KEY_MAP[value?.toUpperCase() ?? ""] ?? numeric(value, "KEYCODE")
  );
}

async function runWaitForElement(
  sessionId: string,
  filter: { text?: string; resourceId?: string; description?: string; clickableOnly?: boolean },
  timeoutMs: number,
  intervalMs: number,
) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const payload = (await (
      await request(`/${sessionId}/elements`)
    ).json()) as { elements: ElementNode[] };
    const matched = filterElements(payload.elements ?? [], filter);
    if (matched.length > 0) return matched;
    if (Date.now() >= deadline) {
      throw new Error(`等待元素超时（${timeoutMs}ms）`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

async function main() {
  if (flags.has("version")) {
    console.log(version);
    return;
  }
  if (!command || flags.has("help") || command === "help") {
    console.log(usage);
    return;
  }

  if (command === "serve") {
    if (id)
      throw new Error("serve 不接受位置参数，请使用 --host、--port 等选项");
    const variables: Record<string, string> = {
      host: "HOST",
      port: "PORT",
      "adb-host": "ADB_SERVER_HOST",
      "adb-port": "ADB_SERVER_PORT",
      "static-dir": "STATIC_DIR",
      ffmpeg: "FFMPEG_PATH",
      "data-dir": "WEBADB_DATA_DIR",
    };
    for (const [key, value] of options) {
      const variable = variables[key];
      if (!variable) throw new Error(`serve 不支持 --${key}`);
      if (key === "port" || key === "adb-port") {
        const port = numeric(value, key);
        if (port < 1 || port > 65535)
          throw new Error(`${key} 应在 1–65535 范围内`);
      }
      process.env[variable] =
        key === "static-dir" || key === "ffmpeg" || key === "data-dir"
          ? resolve(value)
          : value;
    }
    process.env.NODE_ENV ??= "production";
    await import("../server/index");
    return;
  }

  if (command === "health") {
    const data = await (await request("", "GET", undefined, "/api/health")).json();
    printJson(data);
    return;
  }

  if (command === "doctor") {
    const report: Record<string, unknown> = {
      cliVersion: version,
      serverUrl: url,
      server: { ok: false },
      devices: [],
      ffmpeg: { ok: false },
    };
    try {
      const health = await (
        await request("", "GET", undefined, "/api/health")
      ).json();
      report.server = { ok: true, ...(health as object) };
      report.devices = await (await request("/devices")).json();
    } catch (error) {
      report.server = {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    const ff = spawnSync(process.env.FFMPEG_PATH || "ffmpeg", ["-version"], {
      encoding: "utf8",
      timeout: 3000,
    });
    if (ff.status === 0) {
      report.ffmpeg = {
        ok: true,
        version: ff.stdout.split(/\r?\n/)[0] ?? "",
      };
    } else {
      report.ffmpeg = { ok: false, error: "未找到 ffmpeg（媒体推流需要）" };
    }
    printJson(report);
    return;
  }

  if (command === "pair") {
    const code = values[0];
    if (!id || !code) throw new Error("pair 用法：awsl-webadb pair HOST:PORT CODE");
    const data = await (
      await request("/pair", "POST", { address: id, code }, "/api/device")
    ).json();
    printJson(data);
    return;
  }

  if (
    ["remembered", "remember", "connect", "disconnect", "forget"].includes(
      command,
    )
  ) {
    const list = command === "remembered";
    if (!list && !id) throw new Error("请指定 HOST:PORT");
    const data = await (
      await request(
        list ? "" : "/" + command,
        list ? "GET" : "POST",
        list ? undefined : { address: id },
        "/api/connections",
      )
    ).json();
    if (list && format === "table" && Array.isArray(data)) {
      console.log(
        formatTable(
          ["ADDRESS", "PAUSED", "CONNECTED", "ERROR"],
          data.map((d: Record<string, unknown>) => [
            String(d.address ?? ""),
            d.paused ? "yes" : "no",
            d.connected ? "yes" : "no",
            String(d.lastError ?? ""),
          ]),
        ),
      );
      return;
    }
    printJson(data);
    return;
  }

  if (command === "devices") {
    const data = (await (await request("/devices")).json()) as Array<
      Record<string, unknown>
    >;
    if (format === "table") {
      console.log(
        formatTable(
          ["ID", "SERIAL", "MODEL", "STATE"],
          data.map((d) => [
            String(d.transportId ?? ""),
            String(d.serial ?? ""),
            String(d.model ?? "—"),
            String(d.state ?? "device"),
          ]),
        ),
      );
      return;
    }
    printJson(data);
    return;
  }

  if (command === "info") {
    const query = options.has("device")
      ? `?transportId=${encodeURIComponent(options.get("device")!)}`
      : "";
    const data = await (
      await request(`/info${query}`, "GET", undefined, "/api/device")
    ).json();
    printJson(data);
    return;
  }

  if (command === "control") {
    if (!id) throw new Error("control 需要动作名，例如 home、back、wake、vol-up");
    const data = await (
      await request(
        "/control",
        "POST",
        { action: id, transportId: options.get("device") },
        "/api/device",
      )
    ).json();
    printJson(data);
    return;
  }

  if (command === "stop") {
    if (!id) throw new Error("stop 需要应用包名");
    const data = await (
      await request(
        "/stop-app",
        "POST",
        {
          packageName: id,
          userId: parseUserId(options.get("user") ?? 0),
          transportId: options.get("device"),
        },
        "/api/device",
      )
    ).json();
    printJson(data);
    return;
  }

  if (command === "screen-capture") {
    const output = options.get("output") ?? id;
    if (!output) throw new Error("screen-capture 需要 --output screen.png");
    const query = options.has("device")
      ? `?transportId=${encodeURIComponent(options.get("device")!)}`
      : "";
    const response = await request(
      `/screenshot${query}`,
      "GET",
      undefined,
      "/api/device",
    );
    await writeFile(output, new Uint8Array(await response.arrayBuffer()));
    printJson({ path: resolve(output) });
    return;
  }

  if (command === "shell") {
    const cmdParts = id ? [id, ...values] : [];
    if (!cmdParts.length) throw new Error("shell 需要要执行的命令");
    const data = (await (
      await request(
        "/shell",
        "POST",
        {
          command: cmdParts.length === 1 ? cmdParts[0] : cmdParts,
          transportId: options.get("device"),
        },
        "/api/device",
      )
    ).json()) as { stdout: string };
    if (format === "plain" || quiet) {
      process.stdout.write(data.stdout);
      return;
    }
    printJson(data);
    return;
  }

  if (command === "ls") {
    const params = new URLSearchParams();
    if (options.has("device")) params.set("transportId", options.get("device")!);
    if (id) params.set("path", id);
    const data = (await (
      await request(`/files?${params}`, "GET", undefined, "/api/device")
    ).json()) as {
      path: string;
      entries: Array<{ name: string; type: string; size: number; mtime: number }>;
    };
    if (format === "table") {
      console.log(
        formatTable(
          ["TYPE", "SIZE", "NAME"],
          data.entries.map((e) => [
            e.type === "directory" ? "DIR" : "FILE",
            e.type === "directory" ? "-" : String(e.size),
            e.name,
          ]),
        ),
      );
      return;
    }
    printJson(data);
    return;
  }

  if (command === "pull") {
    if (!id) throw new Error("pull 需要设备上的远程文件路径");
    const output = options.get("output") ?? values[0] ?? basename(id);
    const params = new URLSearchParams({ path: id });
    if (options.has("device")) params.set("transportId", options.get("device")!);
    const response = await request(
      `/files/download?${params}`,
      "GET",
      undefined,
      "/api/device",
    );
    await writeFile(output, new Uint8Array(await response.arrayBuffer()));
    printJson({ remote: id, path: resolve(output) });
    return;
  }

  if (command === "push") {
    const remote = values[0];
    if (!id || !remote) throw new Error("push 用法：awsl-webadb push LOCAL REMOTE");
    const localPath = resolve(id);
    const info = await stat(localPath);
    if (!info.isFile()) throw new Error("本地路径不是文件");
    const params = new URLSearchParams({ path: remote });
    if (options.has("device")) params.set("transportId", options.get("device")!);
    const stream = createReadStream(localPath);
    try {
      const response = await rawFetch(
        `${url}/api/device/files/upload?${params}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(info.size),
          },
          body: stream as unknown as BodyInit,
          duplex: "half",
        },
        Math.max(requestTimeoutMs, 120_000),
      );
      const data = await response.json();
      if (!response.ok) {
        throw new Error(
          (data as { message?: string }).message || `服务返回 ${response.status}`,
        );
      }
      printJson(data);
    } finally {
      stream.destroy();
    }
    return;
  }

  if (command === "apps" || command === "users") {
    const transportId = await resolveDeviceId();
    const params = new URLSearchParams({ transportId });
    if (options.has("user"))
      params.set("userId", String(parseUserId(options.get("user"))));
    const response = await rawFetch(`${url}/api/${command}?${params}`);
    const data = (await response.json()) as Record<string, unknown>;
    if (!response.ok)
      throw new Error(
        (data.message as string) || `服务返回 ${response.status}`,
      );
    if (command === "apps") {
      let list = (data.apps as Array<Record<string, unknown>>) ?? [];
      const userOnly = flags.has("user-only");
      if (userOnly) {
        list = list.filter((a) => !a.system);
      }
      const search = options.get("search")?.toLowerCase();
      if (search) {
        list = list.filter(
          (a) =>
            String(a.name ?? "").toLowerCase().includes(search) ||
            String(a.packageName ?? "").toLowerCase().includes(search),
        );
      }
      if (format === "table") {
        console.log(
          formatTable(
            ["USER", "PACKAGE", "NAME", "SYSTEM"],
            list.map((a) => [
              String(a.userId ?? 0),
              String(a.packageName ?? ""),
              String(a.name ?? ""),
              a.system ? "yes" : "no",
            ]),
          ),
        );
        return;
      }
      printJson(search || userOnly ? { ...data, apps: list } : data);
      return;
    }
    if (format === "table" && Array.isArray(data.users)) {
      console.log(
        formatTable(
          ["ID", "NAME", "RUNNING"],
          (data.users as Array<Record<string, unknown>>).map((u) => [
            String(u.id ?? ""),
            String(u.name ?? ""),
            u.running ? "yes" : "no",
          ]),
        ),
      );
      return;
    }
    printJson(data);
    return;
  }

  if (command === "sessions") {
    const data = (await (await request("")).json()) as SessionSummary[];
    if (format === "table") {
      console.log(
        formatTable(
          ["ID", "DEVICE", "USER", "PACKAGE", "SIZE", "MINIMIZED"],
          data.map((s) => [
            s.id.slice(0, 8),
            s.transportId,
            s.userId,
            s.packageName,
            `${s.width ?? "?"}x${s.height ?? "?"}`,
            s.minimized ? "yes" : "no",
          ]),
        ),
      );
      return;
    }
    printJson(data);
    return;
  }

  if (command === "open") {
    if (!id) throw new Error("open 需要应用包名");
    const body = {
      packageName: id,
      userId: parseUserId(options.get("user") ?? 0),
      transportId: options.get("device"),
      width: options.has("width")
        ? numeric(options.get("width"), "width")
        : undefined,
      height: options.has("height")
        ? numeric(options.get("height"), "height")
        : undefined,
    };
    const data = (await (await request("", "POST", body)).json()) as {
      id?: string;
    };
    if (quiet && data.id) {
      console.log(data.id);
      return;
    }
    printJson(data);
    return;
  }

  if (command === "camera") {
    const query = options.has("device")
      ? `?transportId=${encodeURIComponent(options.get("device")!)}`
      : "";
    const operation = id || "status";
    const read = async (response: Response) => {
      if (!response.ok)
        throw new Error(
          ((await response.json().catch(() => ({}))) as { message?: string })
            .message || `服务返回 ${response.status}`,
        );
      return response.json();
    };
    let result: unknown;
    if (operation === "start") {
      const input = values[0];
      if (!input)
        throw new Error("camera start 需要图片、视频文件路径或媒体链接");
      const kind = options.get("kind") || "auto";
      const aspect = cameraFormat(options.get("aspect")).value;
      if (!["auto", "image", "video", "stream"].includes(kind))
        throw new Error("kind 应为 auto、image、video 或 stream");
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) {
        if (kind === "auto")
          throw new Error("媒体链接必须用 --kind image|video|stream 指明类型");
        result = await read(
          await rawFetch(`${url}/api/system-camera/url${query}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: input, kind, aspect }),
          }),
        );
      } else {
        const path = resolve(input);
        const info = await stat(path);
        if (!info.isFile()) throw new Error("需要本地图片或视频文件");
        const fileKind =
          kind === "auto"
            ? /\.(png|jpe?g|gif|webp|avif|bmp|heic)$/i.test(path)
              ? "image"
              : "video"
            : kind;
        if (fileKind !== "image" && fileKind !== "video")
          throw new Error("本地文件类型应为 image 或 video");
        const params = new URLSearchParams({
          kind: fileKind,
          aspect,
          name: path.split(/[\\/]/).at(-1)!,
        });
        if (options.has("device"))
          params.set("transportId", options.get("device")!);
        const stream = createReadStream(path);
        try {
          result = await read(
            await rawFetch(
              `${url}/api/system-camera/file?${params}`,
              {
                method: "POST",
                headers: {
                  "Content-Type": "application/octet-stream",
                  "Content-Length": String(info.size),
                },
                body: stream as unknown as BodyInit,
                duplex: "half",
              },
              Math.max(requestTimeoutMs, 120_000),
            ),
          );
        } finally {
          stream.destroy();
        }
      }
      printJson({ background: true, camera: result });
    } else {
      if (!["status", "pause", "resume", "stop"].includes(operation))
        throw new Error("camera 支持 start、status、pause、resume、stop");
      const pause = operation === "pause" || operation === "resume";
      result = await read(
        await rawFetch(
          `${url}/api/system-camera${pause ? "/pause" : ""}${query}`,
          {
            method: pause ? "POST" : operation === "stop" ? "DELETE" : "GET",
            headers: { "Content-Type": "application/json" },
            body: pause
              ? JSON.stringify({ paused: operation === "pause" })
              : undefined,
          },
        ),
      );
      printJson(result);
    }
    return;
  }

  const sessionCommands = new Set([
    "screenshot",
    "xml",
    "elements",
    "wait",
    "close",
    "resize",
    "focus",
    "minimize",
    "restart",
    "keyboard",
    "tap",
    "long-press",
    "swipe",
    "scroll",
    "click",
    "text",
    "insert",
    "key",
    "batch",
  ]);
  if (!sessionCommands.has(command)) {
    throw new Error(`未知命令：${command}\n${usage}`);
  }

  const sessionId = await resolveSessionId(id);
  const path = `/${sessionId}`;

  if (command === "screenshot" || command === "xml") {
    const output = options.get("output");
    if (!output && command === "screenshot")
      throw new Error("截图需要 --output app.jpg");
    const suffix =
      command === "screenshot" ? "/screenshot" : "/elements?format=xml";
    const blob = await fetchSessionExport(
      url + "/api/app-sessions" + path + suffix,
      command,
    );
    if (output) {
      await writeFile(output, new Uint8Array(await blob.arrayBuffer()));
      printJson({ path: resolve(output) });
    } else {
      process.stdout.write(await blob.text());
    }
    return;
  }

  if (command === "elements") {
    const raw = (
      (await (await request(path + "/elements")).json()) as {
        elements: ElementNode[];
      }
    ).elements;
    const filtered = filterElements(raw, {
      text: options.get("text"),
      resourceId: options.get("resource-id"),
      description: options.get("description"),
      clickableOnly: flags.has("clickable"),
    });
    if (format === "table") {
      console.log(
        formatTable(
          ["NODE", "TEXT", "RESOURCE_ID", "DESC", "CLICK"],
          filtered.map((n) => [
            String(n.nodeId ?? ""),
            String(n.text ?? "").slice(0, 32),
            String(n.resourceId ?? ""),
            String(n.description ?? "").slice(0, 24),
            n.clickable ? "yes" : "no",
          ]),
        ),
      );
      return;
    }
    printJson(filtered);
    return;
  }

  if (command === "wait") {
    const filter = {
      text: options.get("text"),
      resourceId: options.get("resource-id"),
      description: options.get("description"),
      clickableOnly: flags.has("clickable"),
    };
    if (!filter.text && !filter.resourceId && !filter.description) {
      throw new Error("wait 需要 --text、--resource-id 或 --description");
    }
    const timeoutMs = options.has("timeout")
      ? numeric(options.get("timeout"), "timeout")
      : 10_000;
    const intervalMs = options.has("interval")
      ? Math.max(100, numeric(options.get("interval"), "interval"))
      : 400;
    const matched = await runWaitForElement(
      sessionId,
      filter,
      timeoutMs,
      intervalMs,
    );
    printJson(matched);
    return;
  }

  if (command === "close") {
    printJson(await (await request(path, "DELETE")).json());
    return;
  }

  if (command === "resize") {
    const width = numeric(values[0], "WIDTH");
    const height = numeric(values[1], "HEIGHT");
    printJson(await (await request(path, "PATCH", { width, height })).json());
    return;
  }

  if (command === "focus" || command === "minimize" || command === "restart") {
    const patch =
      command === "focus"
        ? { focus: true }
        : command === "minimize"
          ? { minimized: true }
          : { restart: true };
    printJson(await (await request(path, "PATCH", patch)).json());
    return;
  }

  if (command === "keyboard") {
    const mode = values[0]?.toLowerCase();
    if (mode !== "on" && mode !== "off") {
      throw new Error("keyboard 用法：awsl-webadb keyboard SESSION on|off");
    }
    printJson(
      await (
        await request(path, "PATCH", { nativeKeyboard: mode === "on" })
      ).json(),
    );
    return;
  }

  if (command === "batch") {
    const source = flags.has("stdin") || !values[0]
      ? await new Promise<string>((resolveStdin, rejectStdin) => {
          const chunks: Buffer[] = [];
          process.stdin.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
          process.stdin.on("end", () =>
            resolveStdin(Buffer.concat(chunks).toString("utf8")),
          );
          process.stdin.on("error", rejectStdin);
        })
      : await readFile(resolve(values[0]), "utf8");
    const steps = JSON.parse(source) as Array<Record<string, unknown>>;
    if (!Array.isArray(steps)) throw new Error("batch 输入应为 JSON 步骤数组");
    const results: Array<Record<string, unknown>> = [];
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!;
      const type = String(step.type ?? "");
      if (type === "sleep") {
        const ms = Math.max(0, Number(step.ms ?? 300));
        await new Promise((r) => setTimeout(r, ms));
        results.push({ step: i, type, ok: true });
      } else if (type === "wait") {
        const matched = await runWaitForElement(
          sessionId,
          {
            text: step.text ? String(step.text) : undefined,
            resourceId: step.resourceId ? String(step.resourceId) : undefined,
            description: step.description ? String(step.description) : undefined,
          },
          Number(step.timeout ?? 10_000),
          Number(step.interval ?? 400),
        );
        results.push({ step: i, type, ok: true, count: matched.length });
      } else if (type === "screenshot") {
        const output = String(step.output ?? `step-${i}.jpg`);
        const blob = await fetchSessionExport(
          url + "/api/app-sessions" + path + "/screenshot",
          "screenshot",
        );
        await writeFile(output, new Uint8Array(await blob.arrayBuffer()));
        results.push({ step: i, type, ok: true, path: resolve(output) });
      } else {
        const payload =
          type === "click"
            ? { ...step, type: "clickElement" }
            : type === "text"
              ? { ...step, type: "setText" }
              : type === "insert"
                ? { ...step, type: "insertText" }
                : type === "key" && typeof step.key === "string"
                  ? { type: "key", keyCode: parseKeyCode(step.key) }
                  : step;
        await request(path + "/action", "POST", payload);
        results.push({ step: i, type, ok: true });
      }
    }
    printJson({ ok: true, steps: results });
    return;
  }

  let action: object;
  if (command === "tap") {
    action = {
      type: "tap",
      x: numeric(values[0], "X"),
      y: numeric(values[1], "Y"),
    };
  } else if (command === "long-press") {
    action = {
      type: "longPress",
      x: numeric(values[0], "X"),
      y: numeric(values[1], "Y"),
      duration: options.has("duration")
        ? numeric(options.get("duration"), "duration")
        : 600,
    };
  } else if (command === "swipe") {
    action = {
      type: "swipe",
      x: numeric(values[0], "X"),
      y: numeric(values[1], "Y"),
      endX: numeric(values[2], "END_X"),
      endY: numeric(values[3], "END_Y"),
      duration: options.has("duration")
        ? numeric(options.get("duration"), "duration")
        : 300,
    };
  } else if (command === "scroll") {
    action = {
      type: "scroll",
      direction: values[0] ?? "up",
      duration: options.has("duration")
        ? numeric(options.get("duration"), "duration")
        : 300,
    };
  } else if (command === "click") {
    action = { type: "clickElement", ...selector() };
  } else if (command === "text" || command === "insert") {
    if (values[0] === undefined) throw new Error(`${command} 需要输入内容`);
    action = {
      type: command === "insert" ? "insertText" : "setText",
      value: values[0],
      ...selector(),
    };
  } else if (command === "key") {
    action = {
      type: "key",
      keyCode: parseKeyCode(values[0]),
    };
  } else {
    throw new Error(`未知命令：${command}\n${usage}`);
  }

  printJson(await (await request(path + "/action", "POST", action)).json());
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
