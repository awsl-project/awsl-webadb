import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import express from "express";
import type { AdbServerClient } from "@yume-chan/adb";
import type { WebSocket } from "ws";
import { installAppSessions } from "../server/app-sessions";
import type { CameraUrlSource } from "../server/camera-source";
import { MICROPHONE_PACKET_BYTES } from "../shared/microphone";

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

async function createMultiWindowFixture(shared = true) {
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
          if (command.type === "startMicrophone" || command.type === "updateMicrophone") {
            return { type: "microphone", shared };
          }
          if (command.type === "stopMicrophone") {
            return { type: "microphone" };
          }
          return {};
        },
        sendFrame: async () => 1,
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
      );
      while (!ws.sent.includes("ready")) {
        await Bun.sleep(5);
      }

      const startReq = env.requests.find((r) => r.type === "startMicrophone");
      expect(startReq).toMatchObject({
        type: "startMicrophone",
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
      );
      while (!ws.sent.includes("ready")) {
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
});
