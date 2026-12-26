import { once } from "node:events";
import { Readable } from "node:stream";
import type { Express } from "express";
import express from "express";
import type { AdbServerClient } from "@yume-chan/adb";
import { PACKAGE_PATTERN, parseUserId } from "../shared/apps";
import { parseDeviceAddress } from "../shared/address";

const BATTERY_STATUS: Record<string, string> = {
  "1": "未知",
  "2": "充电中",
  "3": "未充电",
  "4": "暂停充电",
  "5": "已充满",
};

export const DEVICE_CONTROL_COMMANDS: Record<string, readonly string[]> = {
  back: ["input", "keyevent", "4"],
  home: ["input", "keyevent", "3"],
  recents: ["input", "keyevent", "187"],
  power: ["input", "keyevent", "26"],
  wake: ["input", "keyevent", "224"],
  sleep: ["input", "keyevent", "223"],
  "vol-up": ["input", "keyevent", "24"],
  "vol-down": ["input", "keyevent", "25"],
  mute: ["input", "keyevent", "164"],
  "media-play": ["input", "keyevent", "85"],
  "media-next": ["input", "keyevent", "87"],
  "media-prev": ["input", "keyevent", "88"],
  notifications: ["cmd", "statusbar", "expand-notifications"],
  "quick-settings": ["cmd", "statusbar", "expand-settings"],
  collapse: ["cmd", "statusbar", "collapse"],
};

function normalizeRemotePath(input: string) {
  if (!input || input === ".") return "/sdcard";
  const segments: string[] = [];
  for (const segment of input.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return `/${segments.join("/")}`;
}

export function installDeviceApi(app: Express, adbClient: AdbServerClient) {
  const selectDevice = async (value: unknown) => {
    const raw = String(value ?? "").trim();
    const devices = await adbClient.getDevices(["device"]);
    if (!raw) {
      if (devices.length !== 1) {
        throw new Error(
          devices.length === 0
            ? "未检测到已授权的 Android 设备"
            : "检测到多台设备，请使用 --device 指定 transport ID",
        );
      }
      return devices[0]!;
    }
    if (!/^\d{1,20}$/.test(raw)) throw new Error("无效的 transport ID");
    const found = devices.find((item) => String(item.transportId) === raw);
    if (!found) throw new Error(`未找到 transport ID 为 ${raw} 的在线设备`);
    return found;
  };

  const withAdb = async <T>(
    transportId: unknown,
    work: (
      adb: Awaited<ReturnType<AdbServerClient["createAdb"]>>,
      device: Awaited<ReturnType<typeof selectDevice>>,
    ) => Promise<T>,
  ) => {
    const target = await selectDevice(transportId);
    const adb = await adbClient.createAdb({ transportId: target.transportId });
    try {
      return await work(adb, target);
    } finally {
      await adb.close().catch(() => undefined);
    }
  };

  app.get("/api/device/info", async (req, res) => {
    try {
      const info = await withAdb(req.query.transportId, async (adb, target) => {
        const run = (command: string[]) =>
          adb.subprocess.noneProtocol.spawn(command).wait().toString();
        const [manufacturer, model, androidVersion, sdkVersion, size, battery] =
          await Promise.all([
            run(["getprop", "ro.product.manufacturer"]),
            run(["getprop", "ro.product.model"]),
            run(["getprop", "ro.build.version.release"]),
            run(["getprop", "ro.build.version.sdk"]),
            run(["wm", "size"]),
            run(["dumpsys", "battery"]),
          ]);
        const level = Number(battery.match(/level:\s*(\d+)/i)?.[1]);
        const scale = Number(battery.match(/scale:\s*(\d+)/i)?.[1]) || 100;
        const statusCode = battery.match(/status:\s*(\d+)/i)?.[1] ?? "";
        const batteryPercent = Number.isFinite(level)
          ? Math.round((level / scale) * 100)
          : null;
        return {
          transportId: String(target.transportId),
          serial: target.serial,
          manufacturer: manufacturer.trim() || "—",
          model: model.trim() || "—",
          androidVersion: androidVersion.trim() || "—",
          sdkVersion: sdkVersion.trim() || "—",
          resolution:
            (size.match(/Override size:\s*([^\n]+)/i) ??
              size.match(/Physical size:\s*([^\n]+)/i))?.[1]?.trim() || "—",
          batteryPercent,
          batteryLevel: batteryPercent !== null ? `${batteryPercent}%` : "—",
          batteryStatus: BATTERY_STATUS[statusCode] ?? "未知",
          charging: statusCode === "2" || statusCode === "5",
        };
      });
      res.setHeader("Cache-Control", "no-store");
      res.json(info);
    } catch (error) {
      res.status(400).json({
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post(
    "/api/device/pair",
    express.json({ limit: "4kb" }),
    async (req, res) => {
      try {
        const parsed = parseDeviceAddress(String(req.body?.address ?? ""));
        if (!parsed) throw new Error("请提供有效的 HOST:PORT 地址");
        const address = parsed.address;
        const code = String(req.body?.code ?? "").trim();
        if (!/^\d{6}$/.test(code)) throw new Error("配对码应为 6 位数字");
        const message = await adbClient.wireless.pair(address, code);
        res.json({ ok: true, address, message });
      } catch (error) {
        res.status(400).json({
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  );

  app.post(
    "/api/device/control",
    express.json({ limit: "4kb" }),
    async (req, res) => {
      try {
        const action = String(req.body?.action ?? "").trim();
        const command = DEVICE_CONTROL_COMMANDS[action];
        if (!command) {
          throw new Error(
            `不支持的控制动作，可选：${Object.keys(DEVICE_CONTROL_COMMANDS).join(", ")}`,
          );
        }
        await withAdb(req.body?.transportId, async (adb) => {
          const output = await adb.subprocess.noneProtocol
            .spawn([...command])
            .wait()
            .toString();
          if (/Error:|Exception|Permission Denial/i.test(output)) {
            throw new Error(output.trim());
          }
        });
        res.json({ ok: true, action });
      } catch (error) {
        res.status(400).json({
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  );

  app.post(
    "/api/device/stop-app",
    express.json({ limit: "4kb" }),
    async (req, res) => {
      try {
        const packageName = String(req.body?.packageName ?? "").trim();
        if (!PACKAGE_PATTERN.test(packageName)) {
          throw new Error("无效的应用包名");
        }
        const userId = parseUserId(
          req.body?.userId === undefined ? 0 : req.body.userId,
        );
        await withAdb(req.body?.transportId, async (adb) => {
          const output = await adb.subprocess.noneProtocol
            .spawn(["am", "force-stop", "--user", String(userId), packageName])
            .wait()
            .toString();
          if (/Error:|Exception|Permission Denial/i.test(output)) {
            throw new Error(output.trim());
          }
        });
        res.json({ ok: true, packageName, userId });
      } catch (error) {
        res.status(400).json({
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  );

  app.get("/api/device/screenshot", async (req, res) => {
    try {
      const data = await withAdb(req.query.transportId, async (adb) => {
        const bytes = new Uint8Array(
          await adb.subprocess.noneProtocol.spawn(["screencap", "-p"]).wait(),
        );
        if (
          ![137, 80, 78, 71, 13, 10, 26, 10].every(
            (value, index) => bytes[index] === value,
          )
        ) {
          throw new Error("设备没有返回有效的 PNG 截图");
        }
        return bytes;
      });
      res
        .setHeader("Cache-Control", "no-store")
        .type("image/png")
        .send(Buffer.from(data));
    } catch (error) {
      res.status(400).json({
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post(
    "/api/device/shell",
    express.json({ limit: "16kb" }),
    async (req, res) => {
      try {
        const rawCommand = req.body?.command;
        const command =
          typeof rawCommand === "string"
            ? rawCommand.trim()
            : Array.isArray(rawCommand) &&
                rawCommand.every((item) => typeof item === "string")
              ? rawCommand
              : "";
        if (!command || (Array.isArray(command) && command.length === 0)) {
          throw new Error("请提供要执行的 shell 命令");
        }
        const stdout = await withAdb(req.body?.transportId, async (adb) =>
          adb.subprocess.noneProtocol.spawn(command).wait().toString(),
        );
        res.json({ stdout });
      } catch (error) {
        res.status(400).json({
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  );

  app.get("/api/device/files", async (req, res) => {
    try {
      const remotePath = normalizeRemotePath(
        String(req.query.path ?? "/sdcard"),
      );
      const entries = await withAdb(req.query.transportId, async (adb) => {
        const list = await adb.sync.readdir(remotePath);
        return list
          .filter((entry) => entry.name !== "." && entry.name !== "..")
          .map((entry) => ({
            name: entry.name,
            type: entry.type === 4 ? "directory" : "file",
            size: Number(entry.size),
            mtime: Number(entry.mtime),
          }))
          .sort(
            (a, b) =>
              Number(b.type === "directory") -
                Number(a.type === "directory") ||
              a.name.localeCompare(b.name, "zh-CN"),
          );
      });
      res.setHeader("Cache-Control", "no-store");
      res.json({ path: remotePath, entries });
    } catch (error) {
      res.status(400).json({
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.get("/api/device/files/download", async (req, res) => {
    try {
      const remotePath = normalizeRemotePath(String(req.query.path ?? ""));
      if (!req.query.path || remotePath === "/") {
        throw new Error("请指定要下载的文件路径");
      }
      await withAdb(req.query.transportId, async (adb) => {
        const stream = adb.sync.read(remotePath);
        const reader = stream.getReader();
        const abort = new AbortController();
        const onClose = () => {
          abort.abort();
          void reader.cancel().catch(() => undefined);
        };
        res.once("close", onClose);
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Content-Type", "application/octet-stream");
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done || res.destroyed) break;
            if (value && !res.write(value)) {
              await once(res, "drain", { signal: abort.signal });
            }
          }
          if (!res.destroyed) res.end();
        } finally {
          res.off("close", onClose);
          reader.releaseLock();
        }
      });
    } catch (error) {
      if (res.headersSent) res.destroy();
      else if (!res.destroyed) {
        res.status(400).json({
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  });

  app.post("/api/device/files/upload", async (req, res) => {
    try {
      const remotePath = normalizeRemotePath(String(req.query.path ?? ""));
      if (!req.query.path || remotePath === "/") {
        throw new Error("请指定目标文件路径");
      }
      const bytes = await withAdb(req.query.transportId, async (adb) => {
        let total = 0;
        const webStream = Readable.toWeb(req) as unknown as ReadableStream<
          Uint8Array<ArrayBuffer>
        >;
        const counting = webStream.pipeThrough(
          new TransformStream<
            Uint8Array<ArrayBuffer>,
            Uint8Array<ArrayBuffer>
          >({
            transform(chunk, controller) {
              total += chunk.byteLength;
              controller.enqueue(chunk);
            },
          }),
        );
        await adb.sync.write({
          filename: remotePath,
          file: counting as unknown as Parameters<typeof adb.sync.write>[0]["file"],
        });
        return total;
      });
      res.json({ ok: true, path: remotePath, bytes });
    } catch (error) {
      res.status(400).json({
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });
}
