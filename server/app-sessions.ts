import { readdir, readFile, mkdtemp, rm } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename, dirname } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  openCameraFile,
  openCameraUrl,
  type CameraUrlSource,
} from "./camera-source";
import type { Express, Response as HttpResponse } from "express";
import express from "express";
import type { Adb, AdbServerClient } from "@yume-chan/adb";
import { ReadableStream as AdbStream } from "@yume-chan/stream-extra";
import { WebSocket } from "ws";
import {
  createFileCamera,
  type FileCameraSession,
} from "../src/lib/file-camera";
import type { AdbConnection } from "../src/types";
import { directVideo, relayVideo } from "../shared/app-video";
import { validTouchPacket } from "../shared/touch";
import { createTaskQueue } from "./task-queue";
import {
  receiveCamera,
  sendDisplay,
  type DisplaySession,
  type RtcSession,
} from "./rtc";
import {
  browserCameraSize,
  cameraFormat,
  parseVideoBatch,
  VIDEO_CONTENT_TYPE,
  VIDEO_KEY,
  VIDEO_PREVIEW,
} from "../shared/camera-formats";
import { PACKAGE_PATTERN, parseUserId } from "../shared/apps";
import { MICROPHONE_PACKET_BYTES } from "../shared/microphone";
import {
  CAMERA_HEIGHT,
  CAMERA_WIDTH,
  videoServerPath,
  type AppSessionState,
  type CameraState,
  type SessionSnapshot,
} from "../shared/sessions";

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const integer = (value: unknown, min: number, max: number) => {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  )
    throw new Error(`需要 ${min}–${max} 范围内的整数`);
  return value;
};

export function installAppSessions(
  app: Express,
  client: AdbServerClient,
  helperPath: string,
  publicPort = 3000,
  dependencies = { createFileCamera, openCameraFile, openCameraUrl },
) {
  type Device = { adb: AdbConnection; helper: FileCameraSession; video?: Promise<string> };
  type Session = AppSessionState & {
    lastUsed: number;
    reverseAddress?: string;
  };
  type Camera = CameraState & { lastSeen: number; preview?: Buffer };
  const devices = new Map<string, Promise<Device>>();
  const sessions = new Map<string, Session>();
  const pendingPreviews = new Map<string, Promise<Record<string, unknown>>>();
  const microphones = new Map<
    string,
    { session: Session; socket: WebSocket; shared: boolean }
  >();
  const cameras = new Map<string, Camera>();
  const pendingSources = new Map<string, symbol>();
  const listeners = new Set<HttpResponse>();
  const sources = new Map<
    string,
    { source: CameraUrlSource; cleanup: () => Promise<void> }
  >();
  const disposeMediaSource = async (transportId: string) => {
    const active = sources.get(transportId);
    sources.delete(transportId);
    if (!active) return;
    try {
      await active.source.close();
    } finally {
      await active.cleanup();
    }
  };
  const deviceQueue = createTaskQueue();
  const actionQueue = createTaskQueue();
  let shuttingDown = false;
  let openingSessions = 0;
  let lastFrameEvent = 0;
  let lastFocus = 0;
  const focusStamp = () => (lastFocus = Math.max(Date.now(), lastFocus + 1));
  const enqueue = deviceQueue.run;
  const control = <T>(transportId: string, work: () => Promise<T>) =>
    actionQueue.run(transportId, () =>
      enqueue(transportId, async () => {
        if (shuttingDown) throw new Error("服务正在关闭");
        return work();
      }),
    );
  const sessionInfo = ({
    lastUsed: _lastUsed,
    reverseAddress: _reverse,
    ...session
  }: Session): AppSessionState => session;
  const snapshot = (): SessionSnapshot => ({
    sessions: [...sessions.values()].map(sessionInfo),
    cameras: [...cameras.values()].map(
      ({ lastSeen: _seen, preview: _preview, ...camera }) => camera,
    ),
  });
  const emit = () => {
    const payload = `data: ${JSON.stringify(snapshot())}\n\n`;
    for (const response of listeners) {
      if (response.destroyed || response.writableLength > 512_000) {
        response.end();
        listeners.delete(response);
        continue;
      }
      response.write(payload);
    }
  };
  const cameraFor = (transportId: string) => {
    let state = cameras.get(transportId);
    if (state) return state;
    state = {
      aspect: "original",
      transportId,
      enabled: false,
      sourceName: "",
      sourceKind: "",
      managedBy: "server",
      paused: false,
      error: "",
      producerId: "",
      frames: 0,
      lastFrameAt: 0,
      lastSeen: 0,
      width: CAMERA_WIDTH,
      height: CAMERA_HEIGHT,
    };
    cameras.set(transportId, state);
    return state;
  };
  const stopSource = async (transportId: string) => {
    // Invalidate the preview before awaiting fallible decoder/file cleanup.
    // Keep the error and last negotiated size for the next status read.
    const camera = cameraFor(transportId);
    camera.enabled = false;
    camera.paused = false;
    camera.producerId = "";
    camera.sourceName = "";
    camera.sourceKind = "";
    camera.preview = undefined;
    camera.frames = 0;
    camera.lastFrameAt = 0;
    camera.link = undefined;
    camera.lastSeen = 0;
    try {
      await disposeMediaSource(transportId);
    } finally {
      emit();
      // A rollback can open a helper and then fail to restore its displays.
      await closeIdleDevice(transportId);
    }
  };
  const selectTransport = async (value: unknown) => {
    let id = String(value ?? "");
    if (!id) {
      const connected = await client.getDevices(["device"]);
      if (connected.length !== 1) throw new Error("请指定设备 transport ID");
      id = String(connected[0]!.transportId);
    }
    if (!/^\d{1,20}$/.test(id)) throw new Error("无效的 transport ID");
    return id;
  };
  const device = (transportId: string) => {
    const existing = devices.get(transportId);
    if (existing) return existing;
    const pending = (async () => {
      const adb = await client.createAdb({ transportId: BigInt(transportId) });
      try {
        const bytes = await readFile(helperPath);
        const helper = await dependencies.createFileCamera(
          adb,
          1080,
          1920,
          cameraFor(transportId).enabled,
          () => {
            if (shuttingDown) throw new Error("服务正在关闭");
          },
          new Response(bytes).body!,
          cameraFor(transportId).width,
          cameraFor(transportId).height,
        );
        void helper.disconnected
          .then(() =>
            enqueue(transportId, async () => {
              if (devices.get(transportId) !== pending) return;
              try {
                await stopSource(transportId);
              } finally {
                for (const session of [...sessions.values()])
                  if (session.transportId === transportId)
                    await closeSession(session.id);
                await closeDevice(transportId);
              }
            }),
          )
          .catch(() => undefined);
        return { adb, helper };
      } catch (error) {
        await adb.close().catch(() => undefined);
        throw error;
      }
    })();
    devices.set(transportId, pending);
    void pending.catch(() => {
      if (devices.get(transportId) === pending) devices.delete(transportId);
    });
    return pending;
  };
  const startEncoder = async (session: Session, bitrate: number, maxSide: number) => {
    const current = await devices.get(session.transportId);
    if (!current || sessions.get(session.id) !== session) throw new Error("应用会话已关闭");
    const socketName = `webadb-video-${crypto.randomUUID()}`;
    await current.helper.request({
      type: "startEncoder", displayId: session.displayId, maxSide, bitrate, socketName,
    });
    return { adb: current.adb, socketName };
  };
  const prepareVideo = async (current: Device) => {
    const token = crypto.randomUUID();
    const filename = videoServerPath(token);
    try {
      const assets = join(dirname(helperPath), "../assets");
      const files = await readdir(assets).catch(() => []);
      const name = files.find(name => /^server-[\w-]+\.bin$/.test(name));
      const bytes = await readFile(name
        ? join(assets, name)
        : "node_modules/@yume-chan/fetch-scrcpy-server/server.bin");
      await current.adb.sync.write({
        filename, permission: 0o400,
        file: new AdbStream({ start(controller) { controller.enqueue(bytes); controller.close(); } }),
      });
      return token;
    } catch (error) {
      current.video = undefined;
      await current.adb.rm(filename, { force: true }).catch(() => undefined);
      throw error;
    }
  };
  const closeDevice = async (transportId: string) => {
    microphones.get(transportId)?.socket.close(1001, "虚拟设备已关闭");
    const pending = devices.get(transportId);
    devices.delete(transportId);
    const current = await pending?.catch(() => undefined);
    if (!current) return;
    try {
      const token = await current.video?.catch(() => undefined);
      if (token) await current.adb.rm(videoServerPath(token), { force: true }).catch(() => undefined);
      await current.helper.close();
    } catch (error) {
      const camera = cameraFor(transportId);
      if (!camera.enabled && camera.producerId) await stopSource(transportId);
      throw error;
    } finally {
      await current.adb.close().catch(() => undefined);
    }
  };
  const closeIdleDevice = async (transportId: string) => {
    if (
      devices.has(transportId) &&
      !cameraFor(transportId).enabled &&
      ![...sessions.values()].some((item) => item.transportId === transportId)
    )
      await closeDevice(transportId);
  };
  const activeMicPackages = (transportId: string) =>
    [...sessions.values()]
      .filter((item) => item.transportId === transportId && !item.minimized)
      .map(({ packageName, userId }) => ({ packageName, userId }));
  const syncMicrophone = async (transportId: string) => {
    const active = microphones.get(transportId);
    if (!active) return;
    if (!active.shared) {
      if (
        sessions.get(active.session.id) !== active.session ||
        active.session.minimized
      ) {
        active.socket.close(1001, "应用窗口已关闭或最小化");
      }
      return;
    }
    const packages = activeMicPackages(transportId);
    if (!packages.length) {
      active.socket.close(1001, "所有应用窗口已关闭或最小化");
      return;
    }
    const current = await devices.get(transportId)?.catch(() => undefined);
    if (!current) {
      active.socket.close(1011, "虚拟麦克风设备已断开");
      return;
    }
    try {
      const response = await current.helper.request({
        type: "updateMicrophone",
        packages,
      });
      if (response.type !== "microphone") {
        throw new Error("虚拟麦克风路由更新失败");
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      active.socket.close(
        1011,
        Array.from(reason || "虚拟麦克风路由更新失败").slice(0, 30).join(""),
      );
    }
  };
  const streamMicrophone = async (
    socket: WebSocket,
    id: string,
    supportsSharedHandshake = false,
  ) => {
    socket.on("error", () => socket.terminate());
    const session = sessions.get(id);
    if (shuttingDown || !session || session.minimized) {
      socket.close(1008, "应用窗口未打开");
      return;
    }
    const { transportId } = session;
    if (microphones.has(transportId)) {
      socket.close(1008, "此设备已有窗口正在使用麦克风");
      return;
    }
    const closed = new Promise<void>((resolve) => socket.once("close", resolve));
    const entry = { session, socket, shared: false };
    microphones.set(transportId, entry);
    let current: Device | undefined;
    let audio: Adb.Socket | undefined;
    try {
      await control(transportId, async () => {
        if (socket.readyState !== WebSocket.OPEN) return;
        if (sessions.get(id) !== session || session.minimized)
          throw new Error("应用窗口未打开");
        current = await device(transportId);
        const socketName = `webadb-mic-${crypto.randomUUID()}`;
        const response = await current.helper.request({
          type: "startMicrophone",
          displayId: session.displayId,
          socketName,
          shared: supportsSharedHandshake,
          packages: supportsSharedHandshake
            ? activeMicPackages(transportId)
            : [{ packageName: session.packageName, userId: session.userId }],
        });
        if (response.type !== "microphone")
          throw new Error("手机端麦克风响应无效");
        entry.shared = supportsSharedHandshake && response.shared === true;
        audio = await current.adb.createSocket(`localabstract:${socketName}`);
      });
      if (!audio || socket.readyState !== WebSocket.OPEN) return;
      const writer = audio.writable.getWriter();
      void audio.closed.then(
        () => socket.close(1011, "手机端麦克风通道已关闭"),
        () => socket.close(1011, "手机端麦克风通道已断开"),
      );
      let writing = false;
      socket.on("message", (bytes, binary) => {
        if (socket.readyState !== WebSocket.OPEN) return;
        if (!binary || !Buffer.isBuffer(bytes) ||
            bytes.length !== MICROPHONE_PACKET_BYTES) {
          socket.close(1003, "无效的麦克风音频帧");
          return;
        }
        const now = Date.now();
        if (entry.shared) {
          for (const item of sessions.values()) {
            if (item.transportId === transportId && !item.minimized) {
              item.lastUsed = now;
            }
          }
        } else {
          session.lastUsed = now;
        }
        if (writing) return;
        writing = true;
        void writer.write(bytes)
          .catch(() => socket.close(1011, "麦克风传输中断"))
          .finally(() => {
            writing = false;
          });
      });
      socket.send(
        supportsSharedHandshake
          ? entry.shared
            ? "ready:shared"
            : "ready:single"
          : "ready",
      );
      await closed;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      socket.close(1011, Array.from(reason).slice(0, 30).join(""));
    } finally {
      try {
        await audio?.close();
      } catch {}
      await enqueue(transportId, async () => {
        try {
          if (current && current === await devices.get(transportId))
            await current.helper.request({ type: "stopMicrophone" });
        } finally {
          microphones.delete(transportId);
        }
      }).catch(() => undefined);
    }
  };
  /** Passes touches straight to the phone, past the queue that screenshots and commands share. */
  const streamTouch = async (socket: WebSocket, id: string) => {
    socket.on("error", () => socket.terminate());
    const session = sessions.get(id);
    if (shuttingDown || !session) {
      socket.close(1008, "应用窗口未打开");
      return;
    }
    const closed = new Promise<void>((resolve) => socket.once("close", resolve));
    let channel: Adb.Socket | undefined;
    try {
      const socketName = `webadb-touch-${crypto.randomUUID()}`;
      await enqueue(session.transportId, async () => {
        const current = await devices.get(session.transportId);
        if (!current || sessions.get(id) !== session)
          throw new Error("应用会话已关闭");
        await current.helper.request({
          type: "startTouch",
          displayId: session.displayId,
          socketName,
        });
        channel = await current.adb.createSocket(`localabstract:${socketName}`);
      });
      if (!channel || socket.readyState !== WebSocket.OPEN) return;
      const writer = channel.writable.getWriter();
      void channel.closed.then(
        () => socket.close(1011, "手机端触控通道已关闭"),
        () => socket.close(1011, "手机端触控通道已断开"),
      );
      socket.on("message", (bytes, binary) => {
        if (
          !binary ||
          !Buffer.isBuffer(bytes) ||
          sessions.get(id) !== session ||
          !validTouchPacket(bytes, session.width, session.height)
        ) {
          socket.close(1003, "无效的触控数据");
          return;
        }
        session.lastUsed = Date.now();
        void writer
          .write(bytes)
          .catch(() => socket.close(1011, "触控传输中断"));
      });
      socket.send("ready");
      await closed;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      socket.close(1011, Array.from(reason).slice(0, 30).join(""));
    } finally {
      await Promise.resolve(channel?.close()).catch(() => undefined);
    }
  };
  const run = (args: string[], adb: AdbConnection) =>
    adb.subprocess.noneProtocol.spawn(args.map(quote)).wait().toString();
  const launch = async (session: Session, current: Device) => {
    const resolved = await run(
      [
        "cmd",
        "package",
        "resolve-activity",
        "--brief",
        "--user",
        String(session.userId),
        "-a",
        "android.intent.action.MAIN",
        "-c",
        "android.intent.category.LAUNCHER",
        session.packageName,
      ],
      current.adb,
    );
    const component = resolved
      .trim()
      .split(/\r?\n/)
      .find((line) => line.startsWith(session.packageName + "/"));
    if (!component) throw new Error("此应用没有可打开的 Launcher 页面");
    const launched = await run(
      [
        "am",
        "start",
        "-W",
        "--user",
        String(session.userId),
        "--display",
        String(session.displayId),
        "-n",
        component,
      ],
      current.adb,
    );
    if (/Error:|Exception|Permission Denial/.test(launched))
      throw new Error(launched.trim());
    const activities = await run(
      ["dumpsys", "activity", "activities", session.packageName],
      current.adb,
    ).catch(() => "");
    const display = activities.split(/^Display #/m)
      .find((part) => part.startsWith(session.displayId + " "));
    const orientation = display?.match(/requestedOrientation=SCREEN_ORIENTATION_(\w+)/)?.[1];
    const portrait = orientation?.endsWith("PORTRAIT");
    const landscape = orientation?.endsWith("LANDSCAPE");
    session.fixedAspect = Boolean(portrait || landscape || orientation === "LOCKED" ||
      display?.includes("resizeMode=RESIZE_MODE_UNRESIZEABLE"));
    if ((portrait && session.width > session.height) || (landscape && session.height > session.width))
      await resizeSession(session, session.height, session.width);
    if (session.cameraTest) {
      if (cameraFor(session.transportId).enabled)
        await current.helper.request({
          type: "authorizeCamera",
          packageName: session.packageName,
        });
      if (!session.reverseAddress)
        session.reverseAddress = await current.adb.reverse.addExternal(
          "tcp:0",
          `tcp:${publicPort}`,
        );
      const result = await run(
        [
          "am",
          "start",
          "--user",
          String(session.userId),
          "--display",
          String(session.displayId),
          "-a",
          "android.intent.action.VIEW",
          "-d",
          `http://localhost:${session.reverseAddress.slice(4)}/camera-test.html`,
          "-p",
          session.packageName,
        ],
        current.adb,
      );
      if (/Error:|Exception|Permission Denial/.test(result))
        throw new Error(result.trim());
      return;
    }
  };
  const createDisplay = async (session: Session, current: Device) => {
    session.displayId = await current.helper.createDisplay(
      session.width,
      session.height,
    );
    try {
      await current.helper.request({
        type: "imePolicy",
        displayId: session.displayId,
        local: session.nativeKeyboard,
      });
      await launch(session, current);
      session.revision++;
    } catch (error) {
      await current.helper
        .releaseDisplay(session.displayId)
        .catch(() => undefined);
      throw error;
    }
  };
  // WebRTC media runs beside the command queue; these only track what must be closed.
  const viewers = new Map<string, Set<DisplaySession>>();
  const cameraPeers = new Map<string, RtcSession>();
  const closeViewers = (id: string) => {
    for (const viewer of viewers.get(id) ?? []) viewer.close();
    viewers.delete(id);
  };
  const closeCameraPeer = (transportId: string) => {
    const peer = cameraPeers.get(transportId);
    cameraPeers.delete(transportId);
    peer?.close();
  };
  const offerSdp = (value: unknown) => {
    if (typeof value !== "string" || !value.startsWith("v=0") || value.length > 32_000)
      throw new Error("WebRTC 请求无效");
    return value;
  };

  const resizeSession = async (
    session: Session,
    width: number,
    height: number,
  ) => {
    if (width === session.width && height === session.height) return;
    closeViewers(session.id);
    const current = await device(session.transportId);
    await current.helper.request({
      type: "resizeDisplay",
      displayId: session.displayId,
      width,
      height,
    });
    session.width = width;
    session.height = height;
    session.revision++;
  };
  const closeSession = async (id: string) => {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    closeViewers(id);
    await syncMicrophone(session.transportId);
    const current = await devices
      .get(session.transportId)
      ?.catch(() => undefined);
    if (session.reverseAddress)
      await current?.adb.reverse
        .remove(session.reverseAddress)
        .catch(() => undefined);
    await current?.helper
      .releaseDisplay(session.displayId)
      .catch(() => undefined);
    await closeIdleDevice(session.transportId);
    emit();
  };
  const setCamera = async (
    transportId: string,
    enabled: boolean,
    size = {
      width: cameraFor(transportId).width,
      height: cameraFor(transportId).height,
    },
  ) => {
    const camera = cameraFor(transportId);
    if (
      camera.enabled === enabled &&
      camera.width === size.width &&
      camera.height === size.height
    ) {
      if (!enabled) await stopSource(transportId);
      return;
    }
    const open = [...sessions.values()].filter(
      (item) => item.transportId === transportId,
    );
    // A live helper owns the displays, touchscreens and microphone together.
    // Only replace the helper when there are no app windows to preserve.
    const apply = async (active: boolean, width: number, height: number) => {
      if (open.length) {
        const current = await devices.get(transportId);
        if (!current) throw new Error("应用窗口已断开");
        await current.helper.configureCamera(active, width, height);
        if (active && open.some((item) => item.cameraTest))
          await current.helper.request({
            type: "authorizeCamera",
            packageName: "com.android.chrome",
          });
      } else if (active) await device(transportId);
    };
    const oldEnabled = camera.enabled;
    const oldSize = { width: camera.width, height: camera.height };
    camera.enabled = enabled;
    camera.width = size.width;
    camera.height = size.height;
    if (!open.length) await closeDevice(transportId);
    try {
      await apply(enabled, size.width, size.height);
    } catch (error) {
      camera.enabled = oldEnabled;
      Object.assign(camera, oldSize);
      try {
        await apply(oldEnabled, oldSize.width, oldSize.height);
        if (oldEnabled && camera.preview)
          await receiveFrame(transportId, camera.preview);
      } catch {
        if (open.length)
          await apply(false, oldSize.width, oldSize.height).catch(() => undefined);
        else await closeDevice(transportId);
        camera.enabled = false;
        camera.preview = undefined;
        camera.error = "摄像头恢复失败，请重新推流";
        await stopSource(transportId);
      }
      emit();
      throw error;
    }
    if (!enabled) {
      closeCameraPeer(transportId);
      await stopSource(transportId);
    } else emit();
  };

  /** Sends one frame to the phone and records what the camera panel shows about it. */
  const measured = async <T>(
    camera: Camera,
    codec: "H.264" | "JPEG",
    transport: "WebRTC" | "HTTP" | undefined,
    bytes: Buffer,
    send: (bytes: Buffer) => Promise<T>,
  ) => {
    const start = performance.now();
    const result = await send(bytes);
    camera.link = {
      codec,
      transport,
      bytes: (camera.link?.bytes ?? 0) + bytes.length,
      latency: performance.now() - start,
    };
    return result;
  };

  const receiveFrame = async (transportId: string, bytes: Buffer) => {
    const camera = cameraFor(transportId);
    const current = await devices.get(transportId);
    if (!current) throw new Error("摄像头服务已断开");
    camera.lastSeen = Date.now();
    camera.frames = await measured(
      camera,
      "JPEG",
      camera.managedBy === "browser" ? "HTTP" : undefined,
      bytes,
      (data) => current.helper.sendFrame(data),
    );
    camera.lastFrameAt = Date.now();
    camera.preview = bytes;
    if (Date.now() - lastFrameEvent > 1000) {
      lastFrameEvent = Date.now();
      emit();
    }
  };
  const receiveVideo = async (
    transportId: string,
    units: { kind: number; bytes: Buffer }[],
  ) => {
    const camera = cameraFor(transportId);
    const current = await devices.get(transportId);
    if (!current) throw new Error("摄像头服务已断开");
    camera.lastSeen = Date.now();
    let keyframe = false;
    for (const unit of units) {
      if (unit.kind === VIDEO_PREVIEW) {
        camera.preview = unit.bytes;
        continue;
      }
      const key = unit.kind === VIDEO_KEY;
      // After a decoder reset only a key frame can resume the picture.
      if (keyframe && !key) continue;
      const result = await measured(camera, "H.264", "HTTP", unit.bytes, (data) =>
        current.helper.sendVideo(data, key),
      );
      camera.frames = result.frames;
      keyframe = result.keyframe;
      camera.lastFrameAt = Date.now();
    }
    if (Date.now() - lastFrameEvent > 1000) {
      lastFrameEvent = Date.now();
      emit();
    }
    return keyframe;
  };
  const startSource = async (
    transportId: string,
    source: CameraUrlSource,
    cleanup: () => Promise<void>,
  ) => {
    await setCamera(transportId, true, source);
    await disposeMediaSource(transportId);
    const camera = cameraFor(transportId);
    camera.aspect = source.aspect;
    camera.preview = undefined;
    camera.frames = 0;
    camera.lastFrameAt = 0;
    camera.link = undefined;
    camera.producerId = crypto.randomUUID();
    camera.managedBy = "server";
    camera.paused = false;
    camera.error = "";
    camera.sourceName = source.name;
    camera.sourceKind = source.kind;
    camera.lastSeen = Date.now();
    const entry = { source, cleanup };
    sources.set(transportId, entry);
    source.start(
      (bytes) =>
        enqueue(transportId, async () => {
          if (
            shuttingDown ||
            sources.get(transportId) !== entry ||
            !camera.enabled ||
            camera.paused
          )
            return;
          await receiveFrame(transportId, bytes);
        }),
      (error) => {
        void enqueue(transportId, async () => {
          if (sources.get(transportId) !== entry) return;
          camera.error = error.message;
          await setCamera(transportId, false);
          emit();
        }).catch(() => undefined);
      },
    );
    emit();
  };

  app.use(["/api/app-sessions", "/api/system-camera"], (_req, res, next) => {
    if (shuttingDown) {
      res.status(503).json({ message: "服务正在关闭" });
      return;
    }
    next();
  });
  app.get("/api/app-state", (_req, res) => res.json(snapshot()));
  app.get("/api/app-events", (_req, res) => {
    res.set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    listeners.add(res);
    res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
    const timer = setInterval(() => res.write(": keepalive\n\n"), 15_000);
    res.once("close", () => {
      clearInterval(timer);
      listeners.delete(res);
    });
  });
  app.use(
    "/api/system-camera",
    express.json({ limit: "40kb" }),
    express.raw({ type: ["image/jpeg", VIDEO_CONTENT_TYPE], limit: "8mb" }),
  );
  app.all(/^\/api\/system-camera(?:\/.*)?$/, async (req, res) => {
    try {
      const transportId = await selectTransport(
        req.query.transportId ?? req.body?.transportId,
      );
      const camera = cameraFor(transportId);
      const operation = req.path.split("/").at(-1);
      if (req.method === "GET") {
        if (operation === "frame") {
          if (!camera.enabled || !camera.preview) {
            res.sendStatus(204);
            return;
          }
          res
            .set("Cache-Control", "no-store")
            .type("image/jpeg")
            .send(camera.preview);
          return;
        }
        res.json(
          snapshot().cameras.find((item) => item.transportId === transportId),
        );
        return;
      }
      if (
        (operation === "url" || operation === "file") &&
        req.method === "POST"
      ) {
        const intent = Symbol();
        pendingSources.set(transportId, intent);
        let cleanup = async () => {};
        let source: CameraUrlSource | undefined;
        let accepted = false;
        try {
          if (operation === "url")
            source = await dependencies.openCameraUrl(
              req.body?.url,
              req.body?.kind,
              req.body?.aspect,
            );
          else {
            const kind = req.query.kind;
            if (kind !== "image" && kind !== "video")
              throw new Error("请指定图片或视频类型");
            const folder = await mkdtemp(join(tmpdir(), "webadb-camera-"));
            cleanup = () => rm(folder, { recursive: true, force: true });
            const file = join(folder, "source");
            let received = 0;
            const maximum =
              kind === "image" ? 20 * 1024 * 1024 : 1024 * 1024 * 1024;
            const limit = new Transform({
              transform(chunk, _encoding, callback) {
                received += chunk.length;
                callback(
                  received > maximum
                    ? new Error(
                        kind === "image" ? "图片超过 20 MB" : "视频超过 1 GB",
                      )
                    : null,
                  chunk,
                );
              },
            });
            await pipeline(req, limit, createWriteStream(file));
            if (!received) throw new Error("文件为空");
            const name = basename(
              String(req.query.name || "本地媒体").replaceAll("\\", "/"),
            ).slice(0, 200);
            source = await dependencies.openCameraFile(
              file,
              kind,
              name,
              req.query.aspect,
            );
          }
          await control(transportId, async () => {
            if (pendingSources.get(transportId) !== intent) {
              res.status(409).json({ message: "推流请求已被后续操作取消" });
              return;
            }
            await startSource(transportId, source!, cleanup);
            accepted = true;
            res.json(
              snapshot().cameras.find(
                (item) => item.transportId === transportId,
              ),
            );
          });
        } finally {
          if (pendingSources.get(transportId) === intent)
            pendingSources.delete(transportId);
          if (!accepted) {
            try {
              await source?.close();
            } finally {
              await cleanup();
            }
          }
        }
        return;
      }
      if (operation === "pause" && req.method === "POST") {
        await enqueue(transportId, async () => {
          const entry = sources.get(transportId);
          if (!entry || typeof req.body?.paused !== "boolean")
            throw new Error("没有可暂停的后台来源");
          entry.source.pause(req.body.paused);
          camera.paused = req.body.paused;
          emit();
          res.json(
            snapshot().cameras.find((item) => item.transportId === transportId),
          );
        });
        return;
      }
      if (operation === "rtc" && req.method === "POST") {
        const offer = offerSdp(req.body?.sdp);
        const producerId = req.headers["x-source-id"];
        const owns = () =>
          !shuttingDown &&
          camera.enabled &&
          camera.managedBy === "browser" &&
          camera.producerId === producerId;
        if (!owns()) {
          res.status(409).json({ message: "此视频源已停止或已被接管" });
          return;
        }
        closeCameraPeer(transportId);
        const peer = await receiveCamera(offer, async (bytes, key) => {
          const current = await devices.get(transportId);
          if (!owns() || !current || cameraPeers.get(transportId) !== peer)
            throw new Error("此视频源已停止或已被接管");
          const result = await measured(camera, "H.264", "WebRTC", bytes, (data) =>
            current.helper.sendVideo(data, key),
          );
          camera.frames = result.frames;
          camera.lastSeen = camera.lastFrameAt = Date.now();
          return result;
        });
        if (!owns()) {
          peer.close();
          res.status(409).json({ message: "此视频源已停止或已被接管" });
          return;
        }
        closeCameraPeer(transportId);
        cameraPeers.set(transportId, peer);
        void peer.closed.then(() => {
          if (cameraPeers.get(transportId) === peer)
            cameraPeers.delete(transportId);
        });
        res.json({ sdp: peer.answer });
        return;
      }
      if (operation === "frame" && req.method === "POST") {
        await enqueue(transportId, async () => {
          if (
            !camera.enabled ||
            camera.managedBy !== "browser" ||
            req.headers["x-source-id"] !== camera.producerId
          ) {
            res.status(409).json({ message: "此视频源已停止或已被接管" });
            return;
          }
          if (req.is(VIDEO_CONTENT_TYPE)) {
            if (!Buffer.isBuffer(req.body)) throw new Error("需要 H.264 视频帧");
            const keyframe = await receiveVideo(
              transportId,
              parseVideoBatch(req.body),
            );
            res.json({ frames: camera.frames, keyframe });
            return;
          }
          if (
            !Buffer.isBuffer(req.body) ||
            req.body.length < 4 ||
            req.body[0] !== 255 ||
            req.body[1] !== 216
          )
            throw new Error("需要 JPEG 视频帧");
          await receiveFrame(transportId, req.body);
          res.json({ frames: camera.frames });
        });
        return;
      }
      if (operation === "heartbeat" && req.method === "POST") {
        if (camera.enabled && req.body.producerId === camera.producerId)
          camera.lastSeen = Date.now();
        res.json({ enabled: camera.enabled });
        return;
      }
      if (req.method === "POST") {
        if (!/^[a-f0-9-]{36}$/.test(String(req.body?.producerId)))
          throw new Error("视频源标识无效");
        pendingSources.delete(transportId);
      }
      const stopRequested =
        req.method === "DELETE" &&
        (!req.body?.producerId ||
          (req.body.cancelPending === true &&
            req.body.producerId === camera.producerId));
      if (stopRequested) pendingSources.delete(transportId);
      await control(transportId, async () => {
        if (req.method === "DELETE") {
          if (!stopRequested && camera.producerId !== req.body?.producerId) {
            if (req.body?.cancelPending)
              res.status(409).json({ message: "推流来源已更换，请刷新后重试" });
            else res.json({ ok: true });
            return;
          }
          await setCamera(transportId, false);
          res.json({ ok: true });
          return;
        }
        if (req.method !== "POST") {
          res.sendStatus(405);
          return;
        }
        const webcam = req.body.sourceKind === "webcam";
        const aspect = webcam ? cameraFormat(req.body.aspect).value : "3:4";
        const size = browserCameraSize(
          aspect,
          req.body.sourceWidth,
          req.body.sourceHeight,
        );
        await setCamera(transportId, true, size);
        await disposeMediaSource(transportId);
        camera.aspect = aspect;
        camera.frames = 0;
        camera.lastFrameAt = 0;
        camera.link = undefined;
        camera.preview = undefined;
        camera.managedBy = "browser";
        camera.paused = false;
        camera.error = "";
        camera.producerId = req.body.producerId;
        camera.sourceName = String(req.body.sourceName ?? "本地视频源").slice(
          0,
          200,
        );
        camera.sourceKind = webcam
          ? "webcam"
          : req.body.sourceKind === "video"
            ? "video"
            : "image";
        camera.lastSeen = Date.now();
        emit();
        res.json(
          snapshot().cameras.find((item) => item.transportId === transportId),
        );
      });
    } catch (error) {
      res.status(400).json({
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.use("/api/app-sessions", express.json({ limit: "40kb" }));
  app.all(/^\/api\/app-sessions(?:\/.*)?$/, async (req, res, next) => {
    try {
      const [id, operation, viewerId] = req.path.split("/").filter(Boolean).slice(2);
      if (id === "devices" && req.method === "GET") {
        res.json(
          (await client.getDevices(["device"])).map((item) => ({
            ...item,
            transportId: String(item.transportId),
          })),
        );
        return;
      }
      if (!id && req.method === "GET") {
        res.json(snapshot().sessions);
        return;
      }
      if (!id && req.method === "POST") {
        const transportId = await selectTransport(req.body.transportId);
        await control(transportId, async () => {
          const packageName = String(req.body.packageName ?? "");
          const userId = parseUserId(
            req.body.userId === undefined ? 0 : req.body.userId,
          );
          if (req.body.cameraTest && userId !== 0)
            throw new Error("内部相机验收仅支持主用户 Chrome");
          if (!PACKAGE_PATTERN.test(packageName))
            throw new Error("无效的应用包名");
          const existing = [...sessions.values()].find(
            (item) =>
              item.packageName === packageName &&
              item.userId === userId &&
              item.transportId === transportId,
          );
          if (existing) {
            const cameraTest = req.body.cameraTest === true;
            if (cameraTest && packageName !== "com.android.chrome")
              throw new Error("扫码验收需要 Chrome");
            if (cameraTest) existing.cameraTest = true;
            await launch(existing, await device(transportId));
            if (req.body.width !== undefined || req.body.height !== undefined)
              await resizeSession(
                existing,
                integer(req.body.width ?? existing.width, 320, 2560),
                integer(req.body.height ?? existing.height, 320, 2560),
              );
            existing.focusedAt = focusStamp();
            existing.minimized = false;
            existing.lastUsed = Date.now();
            await syncMicrophone(transportId);
            emit();
            res.json(sessionInfo(existing));
            return;
          }
          if (sessions.size + openingSessions >= 16)
            throw new Error("应用会话上限为 16，请先关闭不用的会话");
          if (req.body.cameraTest && packageName !== "com.android.chrome")
            throw new Error("扫码验收需要 Chrome");
          const session: Session = {
            id: crypto.randomUUID(),
            transportId,
            packageName,
            userId,
            displayId: 0,
            width: integer(req.body.width ?? 1080, 320, 2560),
            height: integer(req.body.height ?? 1920, 320, 2560),
            revision: 0,
            focusedAt: focusStamp(),
            minimized: false,
            nativeKeyboard: false,
            cameraTest: req.body.cameraTest === true,
            lastUsed: Date.now(),
          };
          openingSessions++;
          let current: Device | undefined;
          try {
            current = await device(transportId);
            await createDisplay(session, current);
          } catch (error) {
            if (session.reverseAddress)
              await current?.adb.reverse
                .remove(session.reverseAddress)
                .catch(() => undefined);
            await closeIdleDevice(transportId);
            throw error;
          } finally {
            openingSessions--;
          }
          sessions.set(session.id, session);
          await syncMicrophone(transportId);
          emit();
          res.status(201).json(sessionInfo(session));
        });
        return;
      }
      const session = sessions.get(id ?? "");
      if (!session) {
        res.status(404).json({ message: "应用会话不存在或已超时" });
        return;
      }
      session.lastUsed = Date.now();
      if (operation === "video-server" && req.method === "POST") {
        if (req.body?.adaptive === true) {
          const profile = req.body.relayed === true ? relayVideo : directVideo;
          const { socketName } = await startEncoder(session, profile.start, profile.sizes[0]!.side);
          res.json({ socketName });
          return;
        }
        const current = await devices.get(session.transportId);
        if (!current || sessions.get(session.id) !== session) throw new Error("应用会话已关闭");
        current.video ??= prepareVideo(current);
        res.json({ token: await current.video });
        return;
      }
      if (operation === "rtc" && viewerId && req.method === "POST") {
        const viewer = [...(viewers.get(session.id) ?? [])].find(
          (item) => item.id === viewerId,
        );
        if (!viewer) {
          res.status(404).json({ message: "视频连接已关闭" });
          return;
        }
        viewer.setActive(req.body?.active === true, req.body?.latency, req.body?.order);
        res.status(204).end();
        return;
      }
      if (operation === "rtc" && req.method === "POST") {
        const offer = offerSdp(req.body?.sdp);
        const viewer = await sendDisplay(offer, async (bitrate, maxSide) => {
          const { adb, socketName } = await startEncoder(session, bitrate, maxSide);
          return adb.createSocket(`localabstract:${socketName}`);
        }, req.body?.latency);
        if (shuttingDown || sessions.get(session.id) !== session) {
          viewer.close();
          throw new Error("应用会话已关闭");
        }
        const active = viewers.get(session.id) ?? new Set<DisplaySession>();
        viewers.set(session.id, active);
        active.add(viewer);
        void viewer.closed.then(() => {
          active.delete(viewer);
          if (!active.size && viewers.get(session.id) === active)
            viewers.delete(session.id);
        });
        res.json({ sdp: viewer.answer, id: viewer.id });
        return;
      }
      if (operation === "rtc" && req.method === "DELETE") {
        // Browsers do not always announce a closed peer; this frees the phone encoder at once.
        for (const viewer of viewers.get(session.id) ?? [])
          if (viewer.id === viewerId) viewer.close();
        res.status(204).end();
        return;
      }
      if (operation === "ping" && req.method === "GET") {
        res.status(204).end();
        return;
      }
      if (!operation && req.method === "DELETE") {
        await control(session.transportId, () => closeSession(session.id));
        res.json({ ok: true });
        return;
      }
      if (!operation && req.method === "PATCH") {
        await control(session.transportId, async () => {
          if (sessions.get(session.id) !== session)
            throw new Error("应用会话已关闭");
          const current = await device(session.transportId);
          if (req.body.width !== undefined || req.body.height !== undefined)
            await resizeSession(
              session,
              integer(req.body.width ?? session.width, 320, 2560),
              integer(req.body.height ?? session.height, 320, 2560),
            );
          if (req.body.restart) await launch(session, current);
          if (typeof req.body.minimized === "boolean")
            session.minimized = req.body.minimized;
          if (req.body.focus) {
            session.focusedAt = focusStamp();
            session.minimized = false;
          }
          await syncMicrophone(session.transportId);
          if (typeof req.body.nativeKeyboard === "boolean") {
            await current.helper.request({
              type: "imePolicy",
              displayId: session.displayId,
              local: req.body.nativeKeyboard,
            });
            session.nativeKeyboard = req.body.nativeKeyboard;
          }
          emit();
          res.json(sessionInfo(session));
        });
        return;
      }
      if (operation === "screenshot" && req.method === "GET") {
        const preview = req.query.preview === "1";
        const since = preview && typeof req.query.since === "string" && /^[0-9a-f]{1,16}$/.test(req.query.since)
          ? req.query.since : undefined;
        const revision = session.revision;
        const tiles = !!since && req.query.tiles === "1";
        const key = `${session.id}:${revision}:${since ?? ""}:${tiles}`;
        const readFrame = () => enqueue(session.transportId, async () => {
          if (sessions.get(session.id) !== session || session.revision !== revision)
            throw new Error("应用会话已变更");
          return (await device(session.transportId)).helper.request({
            type: "displayFrame",
            displayId: session.displayId,
            native: !preview,
            since,
            tiles,
          });
        });
        let jpeg = "";
        for (let attempt = 0; attempt < 20 && !jpeg; attempt++) {
          if (res.destroyed) return;
          let task = preview ? pendingPreviews.get(key) : undefined;
          if (!task) {
            task = readFrame();
            if (preview) {
              task = task.finally(() => pendingPreviews.delete(key));
              pendingPreviews.set(key, task);
            }
          }
          const frame = await task;
          if (res.destroyed) return;
          if (since && frame.unchanged) {
            res.set("Cache-Control", "no-store").status(204).end();
            return;
          }
          jpeg = typeof frame.jpeg === "string" ? frame.jpeg : "";
          if (since && jpeg && typeof frame.frame === "string")
            res.set("X-WebADB-Frame", frame.patch ? `${frame.frame},${frame.patch}` : frame.frame);
          if (!jpeg) await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (!jpeg) throw new Error("应用尚未生成可读取的画面");
        res
          .set("Cache-Control", "no-store")
          .type("image/jpeg")
          .send(Buffer.from(jpeg, "base64"));
        return;
      }
      if (operation === "elements" && req.method === "GET") {
        const result = await enqueue(session.transportId, async () => {
          if (sessions.get(session.id) !== session)
            throw new Error("应用会话已关闭");
          return (await device(session.transportId)).helper.request({
            type: "elements",
            displayId: session.displayId,
          });
        });
        if (req.query.format === "xml")
          res.type("application/xml").send(result.xml);
        else res.json({ xml: result.xml, elements: result.elements });
        return;
      }
      if (operation !== "action" || req.method !== "POST") {
        next();
        return;
      }
      await actionQueue.run(session.transportId, async () => {
        const revision = session.revision;
        const dispatch = <T>(work: (current: Device) => Promise<T>) =>
          enqueue(session.transportId, async () => {
            if (
              shuttingDown ||
              sessions.get(session.id) !== session ||
              session.revision !== revision
            )
              throw new Error("应用会话已关闭或重建");
            return work(await device(session.transportId));
          });
        await dispatch(async () => undefined);
        const latestFocus = Math.max(
          ...[...sessions.values()]
            .filter((item) => item.transportId === session.transportId)
            .map((item) => item.focusedAt),
        );
        if (session.minimized || session.focusedAt < latestFocus) {
          session.minimized = false;
          session.focusedAt = focusStamp();
          emit();
        }
        const action = req.body as Record<string, unknown>;
        const point = (x: unknown, y: unknown) =>
          [
            integer(x, 0, session.width - 1),
            integer(y, 0, session.height - 1),
          ] as const;
        const touch = (type: number, x: number, y: number) =>
          dispatch((current) =>
            current.helper.touch(session.displayId, type, x, y),
          );
        if (action.type === "touch") {
          const [x, y] = point(action.x, action.y);
          await touch(integer(action.action, 0, 3), x, y);
        } else if (action.type === "tap") {
          const [x, y] = point(action.x, action.y);
          await touch(0, x, y);
          await touch(1, x, y);
        } else if (action.type === "longPress") {
          const [x, y] = point(action.x, action.y);
          const duration = integer(action.duration ?? 600, 100, 5000);
          await touch(0, x, y);
          try {
            await new Promise((resolve) => setTimeout(resolve, duration));
          } finally {
            await touch(1, x, y);
          }
        } else if (action.type === "scroll") {
          const direction = String(action.direction ?? "");
          if (!["up", "down", "left", "right"].includes(direction)) {
            throw new Error("scroll 方向应为 up、down、left 或 right");
          }
          const duration = integer(action.duration ?? 300, 50, 3000);
          const cx = Math.floor(session.width / 2);
          const cy = Math.floor(session.height / 2);
          const dx = Math.floor(session.width * 0.32);
          const dy = Math.floor(session.height * 0.32);
          const coords: Record<string, [number, number, number, number]> = {
            up: [cx, Math.min(session.height - 1, cy + dy), cx, Math.max(0, cy - dy)],
            down: [cx, Math.max(0, cy - dy), cx, Math.min(session.height - 1, cy + dy)],
            left: [Math.min(session.width - 1, cx + dx), cy, Math.max(0, cx - dx), cy],
            right: [Math.max(0, cx - dx), cy, Math.min(session.width - 1, cx + dx), cy],
          };
          const [x, y, endX, endY] = coords[direction]!;
          await touch(0, x, y);
          try {
            for (let step = 1; step <= 12; step++) {
              await new Promise((resolve) =>
                setTimeout(resolve, duration / 12),
              );
              await touch(
                2,
                x + ((endX - x) * step) / 12,
                y + ((endY - y) * step) / 12,
              );
            }
          } finally {
            await touch(1, endX, endY);
          }
        } else if (action.type === "swipe") {
          const [x, y] = point(action.x, action.y);
          const [endX, endY] = point(action.endX, action.endY);
          const duration = integer(action.duration ?? 300, 50, 3000);
          const steps = action.fling === false ? 5 : 12;
          await touch(0, x, y);
          try {
            for (let step = 1; step <= steps; step++) {
              await new Promise((resolve) =>
                setTimeout(resolve, duration / steps),
              );
              await touch(
                2,
                x + ((endX - x) * step) / steps,
                y + ((endY - y) * step) / steps,
              );
            }
          } finally {
            await touch(action.fling === false ? 3 : 1, endX, endY);
          }
        } else if (action.type === "key") {
          await dispatch((current) =>
            current.helper.request({
              type: "key",
              displayId: session.displayId,
              keyCode: integer(action.keyCode, 0, 400),
              metaState: integer(action.metaState ?? 0, 0, 1),
            }),
          );
        } else if (
          action.type === "clickElement" ||
          action.type === "setText" ||
          action.type === "insertText"
        ) {
          const selector: Record<string, string> = {};
          for (const key of ["nodeId", "text", "resourceId", "description"]) {
            if (action[key] === undefined) continue;
            if (typeof action[key] !== "string" || action[key].length > 1000)
              throw new Error("元素定位文本无效");
            selector[key] = action[key];
          }
          if (
            Object.keys(selector).length > 1 ||
            (action.type === "clickElement" && !Object.keys(selector).length)
          )
            throw new Error("请提供一个元素定位条件");
          if (
            (action.type === "setText" || action.type === "insertText") &&
            (typeof action.value !== "string" || action.value.length > 4096)
          )
            throw new Error("输入文字须为 4096 字以内");
          await dispatch((current) =>
            current.helper.request({
              type: action.type,
              displayId: session.displayId,
              ...selector,
              ...(action.type !== "clickElement"
                ? { value: action.value }
                : {}),
            }),
          );
        } else throw new Error("不支持此操作");
        res.json({ ok: true });
      });
    } catch (error) {
      if (!res.headersSent)
        res.status(400).json({
          message: error instanceof Error ? error.message : String(error),
        });
    }
  });
  const expiration = setInterval(() => {
    for (const camera of cameras.values())
      if (
        camera.enabled &&
        camera.managedBy === "browser" &&
        Date.now() - camera.lastSeen > 10_000
      )
        void enqueue(camera.transportId, async () => {
          if (
            camera.enabled &&
            camera.managedBy === "browser" &&
            Date.now() - camera.lastSeen > 10_000
          )
            await setCamera(camera.transportId, false);
        }).catch(() => undefined);
    for (const session of sessions.values())
      if (Date.now() - session.lastUsed > 15 * 60_000)
        void enqueue(session.transportId, async () => {
          if (Date.now() - session.lastUsed > 15 * 60_000)
            await closeSession(session.id);
        }).catch(() => undefined);
  }, 2000);
  expiration.unref();
  let disposal: Promise<void> | undefined;
  const dispose = () => {
    if (disposal) return disposal;
    shuttingDown = true;
    clearInterval(expiration);
    process.removeListener("SIGINT", shutdown);
    process.removeListener("SIGTERM", shutdown);
    for (const response of listeners) response.end();
    for (const id of [...viewers.keys()]) closeViewers(id);
    for (const id of [...cameraPeers.keys()]) closeCameraPeer(id);
    listeners.clear();
    const ids = new Set([
      ...devices.keys(),
      ...sources.keys(),
      ...cameras.keys(),
      ...[...sessions.values()].map((item) => item.transportId),
    ]);
    disposal = Promise.allSettled(
      [...ids].map(async (id) => {
        await actionQueue.drain(id);
        await enqueue(id, async () => {
          try {
            await stopSource(id);
          } finally {
            for (const session of [...sessions.values()])
              if (session.transportId === id) await closeSession(session.id);
            await closeDevice(id);
          }
        });
      }),
    ).then((results) => {
      const errors = results
        .filter((result) => result.status === "rejected")
        .map((result) => result.reason);
      if (errors.length) throw new AggregateError(errors, "设备资源清理失败");
    });
    return disposal;
  };
  const shutdown = () => {
    if (shuttingDown) return;
    const deadline = setTimeout(() => {
      console.error("设备资源清理超时");
      process.exit(1);
    }, 12_000);
    void dispose().then(
      () => {
        clearTimeout(deadline);
        process.exit(0);
      },
      (error) => {
        console.error(error);
        clearTimeout(deadline);
        process.exit(1);
      },
    );
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  return { dispose, streamMicrophone, streamTouch };
}
