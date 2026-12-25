import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { Adb, AdbNoneProtocolProcess, AdbServerClient } from "@yume-chan/adb";
import { ReadableStream as AdbReadableStream } from "@yume-chan/stream-extra";
import type { WebSocket } from "ws";
import { PHONE_AUDIO_FRAME_BYTES, type PhoneStatus } from "../shared/phone";

const FRAME_JSON = 1;
const FRAME_PCM = 2;
const MAX_JSON_FRAME = 1024 * 1024;
const IDLE_CLOSE_MS = 60_000;

function encodeFrame(type: number, payload: Uint8Array): Uint8Array {
  const buf = new Uint8Array(5 + payload.byteLength);
  buf[0] = type;
  const view = new DataView(buf.buffer);
  view.setUint32(1, payload.byteLength, false);
  buf.set(payload, 5);
  return buf;
}

function encodeJsonFrame(obj: object): Uint8Array {
  return encodeFrame(FRAME_JSON, new TextEncoder().encode(JSON.stringify(obj)));
}

interface PendingRpc {
  resolve: (data: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface AttachedClient {
  ws: WebSocket;
  audio: boolean;
}

export interface PhoneBridgeSession {
  transportId: string;
  serial: string;
  connected: boolean;
  request: (op: string, args?: Record<string, unknown>, timeoutMs?: number) => Promise<Record<string, unknown>>;
  sendPcm: (pcm: Uint8Array) => void;
  attachClient: (ws: WebSocket) => void;
  close: () => Promise<void>;
}

export interface PhoneBridgeManager {
  getIfLive: (transportId: string) => Promise<PhoneBridgeSession | null>;
  ensure: (transportId: string) => Promise<PhoneBridgeSession>;
  handleWebSocket: (ws: WebSocket, transportId: string) => Promise<void>;
  closeAll: () => Promise<void>;
}

export function createPhoneBridgeManager(
  adbClient: AdbServerClient,
  helperJarPath: string,
): PhoneBridgeManager {
  const sessions = new Map<string, Promise<PhoneBridgeSession>>();

  const selectDevice = async (transportId: string) => {
    const raw = transportId.trim();
    const devices = await adbClient.getDevices(["device"]);
    if (!raw) {
      if (devices.length !== 1) {
        throw new Error(
          devices.length === 0
            ? "未检测到已授权的 Android 设备"
            : "检测到多台设备，请指定 transport ID",
        );
      }
      return devices[0]!;
    }
    const found = devices.find((d) => String(d.transportId) === raw);
    if (!found) throw new Error(`未找到 transport ID 为 ${raw} 的在线设备`);
    return found;
  };

  const createSession = async (transportId: string): Promise<PhoneBridgeSession> => {
    if (!existsSync(helperJarPath)) {
      throw new Error("未找到 webadb-phone.jar");
    }
    const target = await selectDevice(transportId);
    const key = String(target.transportId);
    const adb = await adbClient.createAdb({ transportId: target.transportId });
    const socketName = `webadb-phone-${crypto.randomUUID()}`;
    const remotePath = `/data/local/tmp/${socketName}.jar`;

    let proc: AdbNoneProtocolProcess | undefined;
    let socket: Adb.Socket | undefined;
    let writer: ReturnType<Adb.Socket["writable"]["getWriter"]> | undefined;
    let reader: ReturnType<Adb.Socket["readable"]["getReader"]> | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    let switchingProfile = false;
    let clockOffsetMs: number | null = null;
    let writeChain: Promise<void> = Promise.resolve();

    const pending = new Map<string, PendingRpc>();
    const clients = new Set<AttachedClient>();

    const cleanup = async () => {
      if (closed) return;
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      if (idleTimer) clearTimeout(idleTimer);
      sessions.delete(key);
      for (const [, rpc] of pending) {
        clearTimeout(rpc.timer);
        rpc.reject(new Error("电话桥接已断开"));
      }
      pending.clear();
      for (const client of clients) {
        if (client.ws.readyState === client.ws.OPEN) {
          client.ws.send(JSON.stringify({ t: "bridge", connected: false, reason: "disconnected" }));
        }
      }
      clients.clear();
      await Promise.allSettled([
        reader?.cancel(),
        writer?.abort(),
        socket?.close(),
        proc ? Promise.resolve(proc.kill()) : Promise.resolve(),
      ]);
      await Promise.allSettled([
        adb.rm(remotePath, { force: true }),
        adb.close(),
      ]);
    };

    const enqueueWrite = (frame: Uint8Array) => {
      if (closed || !writer) return;
      const targetWriter = writer;
      writeChain = writeChain
        .then(() => targetWriter.write(frame))
        .catch(() => {
          void cleanup();
        });
    };

    try {
      // 1. Push webadb-phone.jar via ADB sync
      const jarBytes = new Uint8Array(await readFile(helperJarPath));
      await adb.sync.write({
        filename: remotePath,
        file: new AdbReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(jarBytes);
            controller.close();
          },
        }),
        permission: 0o644,
      });

      // 2. Launch PhoneBridge via app_process
      proc = await adb.subprocess.noneProtocol.spawn(
        `CLASSPATH=${remotePath} app_process /system/bin com.webadb.phone.PhoneBridge ${socketName}`,
      );

      // 3. Wait for WEBADB_PHONE_LISTENING on stdout
      await new Promise<void>((resolve, reject) => {
        const procReader = proc!.output.getReader();
        const decoder = new TextDecoder();
        let collected = "";
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            reject(new Error(`电话桥接启动超时${collected ? `: ${collected.slice(0, 200)}` : ""}`));
          }
        }, 12_000);

        const pump = async () => {
          try {
            while (true) {
              const { value, done } = await procReader.read();
              if (done) break;
              const text = decoder.decode(value, { stream: true });
              if (!settled) {
                collected += text;
                if (collected.includes("WEBADB_PHONE_LISTENING")) {
                  settled = true;
                  clearTimeout(timer);
                  resolve();
                }
              }
            }
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              reject(new Error(`电话桥接提前退出: ${collected.slice(0, 240)}`));
            } else {
              void cleanup();
            }
          } catch (err) {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              reject(err instanceof Error ? err : new Error(String(err)));
            } else {
              void cleanup();
            }
          }
        };
        void pump();
      });

      // 4. Connect to localabstract:<socketName>
      socket = await adb.createSocket(`localabstract:${socketName}`);
      writer = socket.writable.getWriter();
      reader = socket.readable.getReader();

      // 5. Frame reader loop
      let stash = new Uint8Array(0);
      const appendStash = (chunk: Uint8Array) => {
        const next = new Uint8Array(stash.byteLength + chunk.byteLength);
        next.set(stash, 0);
        next.set(chunk, stash.byteLength);
        stash = next;
      };

      const dispatchFrame = (type: number, payload: Uint8Array) => {
        if (type === FRAME_PCM) {
          for (const client of clients) {
            if (
              client.audio &&
              client.ws.readyState === client.ws.OPEN &&
              client.ws.bufferedAmount < PHONE_AUDIO_FRAME_BYTES * 10
            ) {
              client.ws.send(payload);
            }
          }
          return;
        }
        if (type === FRAME_JSON) {
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(new TextDecoder().decode(payload)) as Record<string, unknown>;
          } catch {
            return;
          }
          if (msg.t === "response" && typeof msg.id === "string") {
            const rpc = pending.get(msg.id);
            if (rpc) {
              pending.delete(msg.id);
              clearTimeout(rpc.timer);
              if (msg.ok) {
                rpc.resolve((msg.data as Record<string, unknown>) ?? {});
              } else {
                rpc.reject(new Error(String(msg.error ?? "操作失败")));
              }
            }
            return;
          }
          if (msg.t === "event") {
            if (msg.event === "ready") {
              const readyData = msg.data as Record<string, unknown> | undefined;
              if (typeof readyData?.deviceNowMs === "number") {
                clockOffsetMs = readyData.deviceNowMs - Date.now();
              }
            }
            const serialized = JSON.stringify(msg);
            for (const client of clients) {
              if (client.ws.readyState === client.ws.OPEN) {
                client.ws.send(serialized);
              }
            }
          }
        }
      };

      void (async () => {
        try {
          while (!closed && reader) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) appendStash(value);
            while (stash.byteLength >= 5) {
              const type = stash[0]!;
              const len = new DataView(stash.buffer, stash.byteOffset, 5).getUint32(1, false);
              if (len > MAX_JSON_FRAME) throw new Error(`Invalid frame length: ${len}`);
              if (stash.byteLength < 5 + len) break;
              const payload = stash.slice(5, 5 + len);
              stash = stash.slice(5 + len);
              dispatchFrame(type, payload);
            }
          }
        } catch {
          // Trigger cleanup below
        } finally {
          void cleanup();
        }
      })();

      const request = (
        op: string,
        args: Record<string, unknown> = {},
        timeoutMs = 15_000,
      ): Promise<Record<string, unknown>> => {
        if (closed) return Promise.reject(new Error("电话桥接已断开"));
        if (
          switchingProfile &&
          op !== "ping" &&
          op !== "status" &&
          op !== "history" &&
          op !== "calls"
        ) {
          return Promise.reject(new Error("当前设备正在切换 eSIM，请等待切卡完成后再操作"));
        }
        const id = crypto.randomUUID();
        const isSwitch = op === "switch_profile";
        const needsDeadline = op === "send" || op === "dial" || op === "answer";
        if (needsDeadline && clockOffsetMs === null) {
          return Promise.reject(new Error("设备时钟尚未完成校准，已取消请求"));
        }
        if (isSwitch) switchingProfile = true;
        const sentAt = Date.now();
        const wireArgs = needsDeadline
          ? { ...args, expiresAt: Math.round(sentAt + clockOffsetMs! + timeoutMs) }
          : args;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            pending.delete(id);
            if (isSwitch) switchingProfile = false;
            reject(new Error(`电话桥接请求超时 (${op})`));
          }, timeoutMs);
          pending.set(id, {
            resolve: (data) => {
              if (isSwitch) switchingProfile = false;
              if (op === "ping" && typeof data.deviceNowMs === "number") {
                const midpoint = Math.round((sentAt + Date.now()) / 2);
                clockOffsetMs = data.deviceNowMs - midpoint;
              }
              resolve(data);
            },
            reject: (err) => {
              if (isSwitch) switchingProfile = false;
              reject(err);
            },
            timer,
          });
          enqueueWrite(encodeJsonFrame({ id, op, args: wireArgs }));
        });
      };

      const sendPcm = (pcm: Uint8Array) => {
        if (closed || pcm.byteLength !== PHONE_AUDIO_FRAME_BYTES) return;
        enqueueWrite(encodeFrame(FRAME_PCM, pcm));
      };

      const scheduleIdleCheck = () => {
        if (idleTimer) clearTimeout(idleTimer);
        if (clients.size === 0) {
          idleTimer = setTimeout(() => {
            if (clients.size === 0) void cleanup();
          }, IDLE_CLOSE_MS);
        }
      };

      const attachClient = (ws: WebSocket) => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        }
        const entry: AttachedClient = { ws, audio: false };
        clients.add(entry);

        const safeSend = (data: object) => {
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(data));
        };

        safeSend({ t: "bridge", connected: true, transportId: key, serial: target.serial });
        void request("status")
          .then((data) => {
            safeSend({ t: "status", data: formatBridgeStatus(key, target.serial, data) });
          })
          .catch(() => undefined);

        ws.on("message", (raw, isBinary) => {
          if (isBinary) {
            const bytes =
              raw instanceof Buffer
                ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
                : raw instanceof ArrayBuffer
                  ? new Uint8Array(raw)
                  : null;
            if (entry.audio && bytes && bytes.byteLength === PHONE_AUDIO_FRAME_BYTES) {
              sendPcm(bytes);
            }
            return;
          }
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(raw.toString()) as Record<string, unknown>;
          } catch {
            return;
          }
          if (msg.t === "ping") {
            safeSend({ t: "pong" });
          } else if (msg.t === "media_start") {
            entry.audio = true;
            void request("media_prepare", {})
              .then(() => safeSend({ t: "event", event: "media", data: { active: true } }))
              .catch((err) => {
                entry.audio = false;
                safeSend({
                  t: "event",
                  event: "media",
                  data: { active: false, error: err instanceof Error ? err.message : String(err) },
                });
              });
          } else if (msg.t === "media_stop") {
            entry.audio = false;
            const anyAudio = [...clients].some((c) => c.audio);
            if (!anyAudio) {
              void request("media_stop", {}).catch(() => undefined);
            }
          }
        });

        ws.on("close", () => {
          const hadAudio = entry.audio;
          clients.delete(entry);
          if (hadAudio && ![...clients].some((c) => c.audio)) {
            void request("media_stop", {}).catch(() => undefined);
          }
          scheduleIdleCheck();
        });
      };

      // Calibrate device clock offset before exposing the session so expiresAt is always populated
      await request("ping", {}, 5000);

      heartbeat = setInterval(() => {
        // Pause ping heartbeats while any RPC (e.g. long-running switch_profile) is in flight,
        // since PhoneBridge.serve() handles requests sequentially on the same LocalSocket.
        if (pending.size > 0) return;
        void request("ping", {}, 5000).catch(() => {
          void cleanup();
        });
      }, 20_000);

      const session: PhoneBridgeSession = {
        transportId: key,
        serial: target.serial,
        get connected() {
          return !closed;
        },
        request,
        sendPcm,
        attachClient,
        close: cleanup,
      };
      return session;
    } catch (error) {
      await cleanup();
      throw error;
    }
  };

  const ensure = async (transportId: string): Promise<PhoneBridgeSession> => {
    const target = await selectDevice(transportId);
    const key = String(target.transportId);
    const existing = sessions.get(key);
    if (existing) {
      try {
        const s = await existing;
        if (s.connected) return s;
      } catch {
        // Retry below
      }
      sessions.delete(key);
    }
    const created = createSession(key);
    sessions.set(key, created);
    try {
      return await created;
    } catch (error) {
      if (sessions.get(key) === created) sessions.delete(key);
      throw error;
    }
  };

  const getIfLive = async (transportId: string): Promise<PhoneBridgeSession | null> => {
    const raw = transportId.trim();
    const key = raw || (sessions.size === 1 ? [...sessions.keys()][0]! : "");
    if (!key) return null;
    const existing = sessions.get(key);
    if (!existing) return null;
    try {
      const s = await existing;
      return s.connected ? s : null;
    } catch {
      return null;
    }
  };

  const handleWebSocket = async (ws: WebSocket, transportId: string) => {
    try {
      const session = await ensure(transportId);
      if (ws.readyState !== ws.OPEN) return;
      session.attachClient(ws);
    } catch (error) {
      if (ws.readyState === ws.OPEN) {
        ws.send(
          JSON.stringify({
            t: "bridge",
            connected: false,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        ws.close(1011, "bridge unavailable");
      }
    }
  };

  const closeAll = async () => {
    const all = [...sessions.values()];
    sessions.clear();
    await Promise.allSettled(
      all.map((p) => p.then((s) => s.close()).catch(() => undefined)),
    );
  };

  return { getIfLive, ensure, handleWebSocket, closeAll };
}

export function formatBridgeStatus(
  transportId: string,
  serial: string,
  raw: Record<string, unknown>,
): PhoneStatus {
  const battery = (raw.battery as Record<string, unknown> | null) ?? null;
  const rawCall = (raw.call as Record<string, unknown> | null) ?? {};
  const sims = Array.isArray(raw.sims) ? (raw.sims as PhoneStatus["sims"]) : [];

  const callSubId =
    typeof rawCall.subscriptionId === "number" ? rawCall.subscriptionId : null;
  const matchedSim =
    callSubId !== null ? sims.find((s) => s.id === callSubId) : undefined;
  const simSlot =
    typeof rawCall.simSlot === "number"
      ? rawCall.simSlot
      : matchedSim && matchedSim.slot >= 0
        ? matchedSim.slot
        : null;

  return {
    transportId,
    serial,
    manufacturer: String(raw.manufacturer ?? "—"),
    model: String(raw.model ?? "Android 设备"),
    androidVersion: String(raw.androidVersion ?? "—"),
    sdkVersion: Number(raw.sdkVersion ?? 0),
    batteryLevel: typeof battery?.level === "number" ? battery.level : null,
    batteryCharging: Boolean(battery?.charging || battery?.full),
    batteryTemperatureC:
      typeof battery?.temperatureC === "number" ? battery.temperatureC : null,
    call: {
      state: (rawCall.state as PhoneStatus["call"]["state"]) ?? "unknown",
      number: String(rawCall.number ?? ""),
      callId: typeof rawCall.callId === "string" ? rawCall.callId : undefined,
      simSlot,
      subscriptionId: callSubId,
      at: typeof rawCall.at === "number" ? rawCall.at : Date.now(),
      phase: rawCall.phase as PhoneStatus["call"]["phase"],
      precise: Boolean(rawCall.precise),
      foreground: typeof rawCall.foreground === "string" ? rawCall.foreground : undefined,
      background: typeof rawCall.background === "string" ? rawCall.background : undefined,
      ringing: typeof rawCall.ringing === "string" ? rawCall.ringing : undefined,
      disconnectCause:
        typeof rawCall.disconnectCause === "number" ? rawCall.disconnectCause : null,
      preciseDisconnectCause:
        typeof rawCall.preciseDisconnectCause === "number"
          ? rawCall.preciseDisconnectCause
          : null,
      imsDisconnectCause:
        (rawCall.imsDisconnectCause as PhoneStatus["call"]["imsDisconnectCause"]) ?? null,
    },
    sims,
    simsUnavailable: !Array.isArray(raw.sims),
    defaultVoiceSubId:
      typeof raw.defaultVoiceSubId === "number" ? raw.defaultVoiceSubId : null,
    defaultSmsSubId:
      typeof raw.defaultSmsSubId === "number" ? raw.defaultSmsSubId : null,
    bridgeMode: "live",
    mediaActive: Boolean(raw.mediaActive),
    switchCapability:
      (raw.switchCapability as PhoneStatus["switchCapability"]) ?? undefined,
    updatedAt: Date.now(),
  };
}
