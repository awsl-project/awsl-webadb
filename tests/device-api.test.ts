import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import express from "express";
import type { Server } from "node:http";
import type { AdbServerClient } from "@yume-chan/adb";
import { installDeviceApi } from "../src/server/device-api";

let server: Server;
let baseUrl = "";
const executedCommands: Array<string | string[]> = [];
const pairedRequests: Array<{ address: string; code: string }> = [];

const mockClient = {
  getDevices: async () => [
    {
      transportId: 1n,
      serial: "emulator-5554",
      model: "Pixel 9",
    },
  ],
  wireless: {
    pair: async (address: string, code: string) => {
      pairedRequests.push({ address, code });
      return `Successfully paired to ${address}`;
    },
  },
  createAdb: async () => ({
    subprocess: {
      noneProtocol: {
        spawn: (cmd: string | string[]) => {
          executedCommands.push(cmd);
          const key = Array.isArray(cmd) ? cmd.join(" ") : cmd;
          return {
            wait: () => ({
              toString: () => {
                if (key === "getprop ro.product.manufacturer") return "Google\n";
                if (key === "getprop ro.product.model") return "Pixel 9\n";
                if (key === "getprop ro.build.version.release") return "16\n";
                if (key === "getprop ro.build.version.sdk") return "36\n";
                if (key === "wm size") return "Physical size: 1080x2400\n";
                if (key === "dumpsys battery")
                  return "  level: 85\n  scale: 100\n  status: 2\n";
                if (key === "echo hello") return "hello\n";
                return "";
              },
            }),
          };
        },
      },
    },
    sync: {
      readdir: async () => [
        { name: ".", type: 4, size: 0n, mtime: 0n },
        { name: "DCIM", type: 4, size: 0n, mtime: 100n },
        { name: "notes.txt", type: 8, size: 42n, mtime: 200n },
      ],
      read: () =>
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("file-body"));
            controller.close();
          },
        }),
      write: async ({ file }: { file: ReadableStream<Uint8Array> }) => {
        const reader = file.getReader();
        while (!(await reader.read()).done) {}
      },
    },
    close: async () => undefined,
  }),
} as unknown as AdbServerClient;

beforeAll(async () => {
  const app = express();
  installDeviceApi(app, mockClient);
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr !== "string") {
        baseUrl = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("Device API endpoints", () => {
  test("GET /api/device/info returns normalized device info and battery", async () => {
    const res = await fetch(`${baseUrl}/api/device/info`);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toMatchObject({
      transportId: "1",
      serial: "emulator-5554",
      manufacturer: "Google",
      model: "Pixel 9",
      androidVersion: "16",
      resolution: "1080x2400",
      batteryPercent: 85,
      batteryLevel: "85%",
      batteryStatus: "充电中",
      charging: true,
    });
  });

  test("POST /api/device/control runs whitelisted action and rejects unknown", async () => {
    const okRes = await fetch(`${baseUrl}/api/device/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "home" }),
    });
    expect(okRes.status).toBe(200);
    expect(executedCommands.at(-1)).toEqual(["input", "keyevent", "3"]);

    const badRes = await fetch(`${baseUrl}/api/device/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "rm-rf" }),
    });
    expect(badRes.status).toBe(400);
  });

  test("POST /api/device/stop-app targets specified Android user", async () => {
    const res = await fetch(`${baseUrl}/api/device/stop-app`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ packageName: "com.tencent.mm", userId: 999 }),
    });
    expect(res.status).toBe(200);
    expect(executedCommands.at(-1)).toEqual([
      "am",
      "force-stop",
      "--user",
      "999",
      "com.tencent.mm",
    ]);
  });

  test("POST /api/device/shell executes command and returns stdout", async () => {
    const res = await fetch(`${baseUrl}/api/device/shell`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ command: "echo hello" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ stdout: "hello\n" });
  });

  test("POST /api/device/pair validates 6-digit code and pairs", async () => {
    const bad = await fetch(`${baseUrl}/api/device/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ address: "192.168.1.10:37123", code: "123" }),
    });
    expect(bad.status).toBe(400);

    const ok = await fetch(`${baseUrl}/api/device/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ address: "192.168.1.10:37123", code: "123456" }),
    });
    expect(ok.status).toBe(200);
    expect(pairedRequests).toEqual([
      { address: "192.168.1.10:37123", code: "123456" },
    ]);
  });

  test("device files list, download and upload work", async () => {
    const listRes = await fetch(`${baseUrl}/api/device/files?path=/sdcard`);
    expect(listRes.status).toBe(200);
    const list = await listRes.json();
    expect(list.entries).toEqual([
      { name: "DCIM", type: "directory", size: 0, mtime: 100 },
      { name: "notes.txt", type: "file", size: 42, mtime: 200 },
    ]);

    const dlRes = await fetch(
      `${baseUrl}/api/device/files/download?path=/sdcard/notes.txt`,
    );
    expect(dlRes.status).toBe(200);
    expect(await dlRes.text()).toBe("file-body");

    const upRes = await fetch(
      `${baseUrl}/api/device/files/upload?path=/sdcard/up.txt`,
      {
        method: "POST",
        body: "uploaded-bytes",
      },
    );
    expect(upRes.status).toBe(200);
    expect(await upRes.json()).toEqual({
      ok: true,
      path: "/sdcard/up.txt",
      bytes: 14,
    });
  });
});
