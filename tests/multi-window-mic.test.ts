import { afterEach, describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import express from "express";
import type { AdbServerClient } from "@yume-chan/adb";
import type { WebSocket } from "ws";
import { installAppSessions } from "../src/server/app-sessions";
import type { CameraUrlSource } from "../src/server/camera-source";
import { MICROPHONE_PACKET_BYTES } from "../src/shared/microphone";
import { streamBrowserMicrophone } from "../src/web/lib/browser-microphone";

class FakeMicWebSocket extends EventEmitter {
  readyState = 1;
  sent: string[] = [];
  closedCode?: number;
  closedReason?: string;
  send(data: string) {
    this.sent.push(data);
  }
  close(code?: number, reason?: string) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closedCode = code;
    this.closedReason = reason;
    this.emit("close", code, reason);
  }
  terminate() {
    this.close(1006, "terminated");
  }
}

async function createMultiWindowFixture(
  shared = true,
  failUpdateMessage = "",
) {
  let displayId = 0;
  const requests: Record<string, unknown>[] = [];
  const audioChunks: Uint8Array[] = [];

  const client = {
    getDevices: async () => [
      { transportId: 1n, serial: "DEMO-1", state: "device" },
    ],
    createAdb: async () => ({
      close: async () => {},
      createSocket: async () => {
        let resolveClosed!: () => void;
        const closed = new Promise<void>((resolve) => {
          resolveClosed = resolve;
        });
        return {
          closed,
          writable: {
            getWriter: () => ({
              write: async (bytes: Uint8Array) => {
                audioChunks.push(new Uint8Array(bytes));
              },
            }),
          },
          close: async () => {
            resolveClosed();
          },
        };
      },
      subprocess: {
        noneProtocol: {
          spawn: (args: string[]) => ({
            wait: () => ({
              toString: async () =>
                args.join(" ").includes("resolve-activity")
                  ? `${args.at(-1)?.replace(/^'|'$/g, "")}/.Main`
                  : "",
            }),
          }),
        },
      },
    }),
  };

  const dependencies = {
    createFileCamera: async () => {
      let disconnect!: () => void;
      return {
        disconnected: new Promise<void>((resolve) => {
          disconnect = resolve;
        }),
        displayId: 1,
        camera: false,
        close: async () => disconnect(),
        createDisplay: async () => ++displayId,
        releaseDisplay: async () => {},
        displayFrame: async () => "",
        request: async (command: Record<string, unknown>) => {
          requests.push(command);
          if (command.type === "updateMicrophone" && failUpdateMessage) {
            throw new Error(failUpdateMessage);
          }
          if (command.type === "startMicrophone" || command.type === "updateMicrophone") {
            return { type: "microphone", shared };
          }
          if (command.type === "stopMicrophone") {
            return { type: "microphone" };
          }
          return {};
        },
        sendFrame: async () => 1,
        sendVideo: async () => ({ frames: 1, keyframe: false }),
        touch: async () => {},
      };
    },
    openCameraUrl: async (): Promise<CameraUrlSource> => {
      throw new Error("unused");
    },
    openCameraFile: async (): Promise<CameraUrlSource> => {
      throw new Error("unused");
    },
  };

  const app = express();
  const { dispose, streamMicrophone } = installAppSessions(
    app,
    client as unknown as AdbServerClient,
    import.meta.path,
    3000,
    dependencies as never,
  );
  const server = app.listen(0, "127.0.0.1");
  const { port } = server.address() as { port: number };
  const base = `http://127.0.0.1:${port}`;
  const req = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(base + path, {
      method,
      ...(body !== undefined
        ? {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }
        : {}),
    });
    return {
      status: response.status,
      body: await response.json().catch(() => undefined),
    };
  };

  return {
    req,
    requests,
    audioChunks,
    streamMicrophone,
    async close() {
      await dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("multi-window shared virtual microphone", () => {
  test("shares mic across open windows, syncs UIDs dynamically, and stops only when last visible window closes", async () => {
    const env = await createMultiWindowFixture(true);
    try {
      const win1 = await env.req("/api/app-sessions", "POST", {
        transportId: "1",
        packageName: "com.example.one",
      });
      expect(win1.status).toBe(201);

      const ws = new FakeMicWebSocket();
      const streaming = env.streamMicrophone(
        ws as unknown as WebSocket,
        win1.body.id,
        true,
      );
      while (!ws.sent.includes("ready:shared")) {
        await Bun.sleep(5);
      }

      const startReq = env.requests.find((r) => r.type === "startMicrophone");
      expect(startReq).toMatchObject({
        type: "startMicrophone",
        shared: true,
        packages: [{ packageName: "com.example.one", userId: 0 }],
      });

      // Opening window 2 dynamically updates the active mic packages without dropping the socket
      const win2 = await env.req("/api/app-sessions", "POST", {
        transportId: "1",
        packageName: "com.example.two",
        userId: 10,
      });
      expect(win2.status).toBe(201);
      expect(ws.readyState).toBe(1);
      const afterOpen = env.requests
        .filter((r) => r.type === "updateMicrophone")
        .at(-1);
      expect(afterOpen).toMatchObject({
        type: "updateMicrophone",
        packages: [
          { packageName: "com.example.one", userId: 0 },
          { packageName: "com.example.two", userId: 10 },
        ],
      });

      // Closing originating window 1 while window 2 is still visible keeps mic streaming
      await env.req(`/api/app-sessions/${win1.body.id}`, "DELETE");
      expect(ws.readyState).toBe(1);
      const afterClose1 = env.requests
        .filter((r) => r.type === "updateMicrophone")
        .at(-1);
      expect(afterClose1).toMatchObject({
        type: "updateMicrophone",
        packages: [{ packageName: "com.example.two", userId: 10 }],
      });

      // Audio packets still flow after originating window closed
      ws.emit("message", Buffer.alloc(MICROPHONE_PACKET_BYTES, 7), true);
      await Bun.sleep(10);
      expect(env.audioChunks).toHaveLength(1);

      // Minimizing the last visible window stops the shared microphone
      await env.req(`/api/app-sessions/${win2.body.id}`, "PATCH", {
        minimized: true,
      });
      await streaming;
      expect(ws.closedCode).toBe(1001);
      expect(env.requests.some((r) => r.type === "stopMicrophone")).toBe(true);
    } finally {
      await env.close();
    }
  });

  test("falls back to single-window lifecycle when device reports shared=false", async () => {
    const env = await createMultiWindowFixture(false);
    try {
      const win1 = await env.req("/api/app-sessions", "POST", {
        transportId: "1",
        packageName: "com.example.one",
      });
      const win2 = await env.req("/api/app-sessions", "POST", {
        transportId: "1",
        packageName: "com.example.two",
      });
      expect(win1.status).toBe(201);
      expect(win2.status).toBe(201);

      const ws = new FakeMicWebSocket();
      const streaming = env.streamMicrophone(
        ws as unknown as WebSocket,
        win1.body.id,
        true,
      );
      while (!ws.sent.includes("ready:single")) {
        await Bun.sleep(5);
      }

      // Closing originating window 1 immediately stops legacy single-window mic even though win2 is open
      await env.req(`/api/app-sessions/${win1.body.id}`, "DELETE");
      await streaming;
      expect(ws.closedCode).toBe(1001);
      expect(env.requests.some((r) => r.type === "stopMicrophone")).toBe(true);
    } finally {
      await env.close();
    }
  });

  test("closes microphone socket with error reason when Android routing update fails", async () => {
    const env = await createMultiWindowFixture(true, "注册虚拟麦克风音频策略失败");
    try {
      const win1 = await env.req("/api/app-sessions", "POST", {
        transportId: "1",
        packageName: "com.example.one",
      });
      expect(win1.status).toBe(201);

      const ws = new FakeMicWebSocket();
      const streaming = env.streamMicrophone(
        ws as unknown as WebSocket,
        win1.body.id,
        true,
      );
      while (!ws.sent.includes("ready:shared")) {
        await Bun.sleep(5);
      }

      // Opening a second window triggers updateMicrophone which fails on Android
      const win2 = await env.req("/api/app-sessions", "POST", {
        transportId: "1",
        packageName: "com.example.two",
      });
      expect(win2.status).toBe(201);
      await streaming;
      expect(ws.closedCode).toBe(1011);
      expect(ws.closedReason).toContain("注册虚拟麦克风音频策略失败");
      expect(env.requests.some((r) => r.type === "stopMicrophone")).toBe(true);
    } finally {
      await env.close();
    }
  });

  test("preserves bare ready handshake and single-window lifecycle for legacy web clients", async () => {
    const env = await createMultiWindowFixture(true);
    try {
      const win1 = await env.req("/api/app-sessions", "POST", {
        transportId: "1",
        packageName: "com.example.one",
      });
      const win2 = await env.req("/api/app-sessions", "POST", {
        transportId: "1",
        packageName: "com.example.two",
      });
      expect(win1.status).toBe(201);
      expect(win2.status).toBe(201);

      const ws = new FakeMicWebSocket();
      // Legacy client does not pass shared=1 (supportsSharedHandshake defaults to false)
      const streaming = env.streamMicrophone(
        ws as unknown as WebSocket,
        win1.body.id,
      );
      while (!ws.sent.length) {
        await Bun.sleep(5);
      }
      expect(ws.sent).toEqual(["ready"]);
      const startReq = env.requests.find((r) => r.type === "startMicrophone");
      expect(startReq).toMatchObject({
        type: "startMicrophone",
        displayId: win1.body.displayId,
        shared: false,
        packages: [{ packageName: "com.example.one", userId: 0 }],
      });

      // Closing originating window closes legacy client cleanly instead of leaving UI desynced
      await env.req(`/api/app-sessions/${win1.body.id}`, "DELETE");
      await streaming;
      expect(ws.closedCode).toBe(1001);
      expect(env.requests.some((r) => r.type === "stopMicrophone")).toBe(true);
    } finally {
      await env.close();
    }
  });
});

describe("browser microphone shared mode handshake", () => {
  const originalAudioContext = globalThis.AudioContext;
  const originalAudioWorkletNode = globalThis.AudioWorkletNode;
  const originalWebSocket = globalThis.WebSocket;
  const originalWindow = globalThis.window;
  const originalLocation = globalThis.location;

  afterEach(() => {
    Reflect.deleteProperty(navigator, "mediaDevices");
    globalThis.AudioContext = originalAudioContext;
    globalThis.AudioWorkletNode = originalAudioWorkletNode;
    globalThis.WebSocket = originalWebSocket;
    globalThis.window = originalWindow;
    globalThis.location = originalLocation;
  });

  test("reports shared=true for ready:shared and shared=false for ready:single", async () => {
    for (const [handshake, expectedShared] of [
      ["ready:shared", true],
      ["ready:single", false],
      ["ready", false],
    ] as const) {
      const track = Object.assign(new EventTarget(), {
        readyState: "live",
        stop: mock(() => {}),
      });
      const stream = {
        getTracks: () => [track],
        getAudioTracks: () => [track],
      };
      class MockAudioContext {
        sampleRate = 48_000;
        state: AudioContextState = "running";
        destination = {};
        audioWorklet = { addModule: mock(async () => undefined) };
        resume = mock(async () => undefined);
        createMediaStreamSource = mock(() => ({ connect: (n: unknown) => n }));
        close = mock(async () => {
          this.state = "closed";
        });
      }
      class MockWorkletNode {
        port = { onmessage: null, close: mock(() => {}) };
        connect = mock(() => {});
      }
      let socket: FakeClientWebSocket | undefined;
      class FakeClientWebSocket {
        static OPEN = 1;
        static CLOSING = 2;
        readyState = 1;
        bufferedAmount = 0;
        onclose: ((event: { reason?: string }) => void) | null = null;
        onmessage: ((event: { data: string }) => void) | null = null;
        constructor(public url: URL) {
          socket = this;
        }
        close(_code?: number, reason = "") {
          this.readyState = 3;
          this.onclose?.({ reason });
        }
      }

      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: { getUserMedia: async () => stream },
      });
      globalThis.AudioContext = MockAudioContext as unknown as typeof AudioContext;
      globalThis.AudioWorkletNode = MockWorkletNode as unknown as typeof AudioWorkletNode;
      globalThis.WebSocket = FakeClientWebSocket as unknown as typeof globalThis.WebSocket;
      globalThis.window = { AudioWorkletNode: MockWorkletNode } as unknown as Window &
        typeof globalThis;
      globalThis.location = new URL("https://adb.example/") as unknown as Location;

      const modes: boolean[] = [];
      const controller = new AbortController();
      const running = streamBrowserMicrophone("s1", controller.signal, (shared) =>
        modes.push(shared),
      );
      while (!socket) {
        await Promise.resolve();
      }
      expect(socket.url.searchParams.get("shared")).toBe("1");
      socket.onmessage?.({ data: handshake });
      expect(modes).toEqual([expectedShared]);
      controller.abort();
      await running;
    }
  });
});
