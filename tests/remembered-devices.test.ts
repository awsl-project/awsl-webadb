import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rememberedDevices } from "../src/server/remembered-devices";

test("restore waits for ADB, isolates retries and persists pause and removal", async () => {
  const previous = process.env.WEBADB_DATA_DIR;
  const dir = await mkdtemp(join(tmpdir(), "webadb-connections-"));
  process.env.WEBADB_DATA_DIR = dir;
  const a = "192.0.2.1:5555",
    b = "192.0.2.2:5555";
  const online = new Set([a, b]);
  const attempts: string[] = [];
  let keepStaleTransport = false;
  let transportId = 1n;
  let ready = true;
  let firstReachable = false;
  const client = {
    async getDevices() {
      if (!ready) throw new Error("server starting");
      return [...online].map((serial) => ({
        serial,
        state: "device" as const,
        transportId: serial === a ? transportId : 2n,
        authenticating: false,
      }));
    },
    wireless: {
      async connect(address: string) {
        attempts.push(address);
        if (address === a && !firstReachable) throw new Error("offline");
        online.add(address);
      },
      async disconnect(address: string) {
        if (!keepStaleTransport) online.delete(address);
      },
    },
  };
  let service = rememberedDevices(client, 10);
  async function waitFor(check: () => boolean | Promise<boolean>) {
    const until = Date.now() + 2000;
    while (!(await check()) && Date.now() < until) await Bun.sleep(5);
    expect(await check()).toBe(true);
  }
  try {
    for (const address of [a, b]) await service.change("remember", address);
    service.close();
    online.clear();
    ready = false;
    service = rememberedDevices(client, 10);
    expect(await service.list()).toHaveLength(2);
    await Bun.sleep(35);
    expect(attempts).toEqual([]);
    ready = true;
    await waitFor(() => online.has(b) && attempts.includes(a));
    expect(online.has(a)).toBe(false);
    firstReachable = true;
    await waitFor(() => online.has(a));
    await service.change("disconnect", a);
    await service.change("forget", b);
    service.close();
    online.clear();
    attempts.length = 0;
    service = rememberedDevices(client, 10);
    expect(await service.list()).toEqual([
      { address: a, state: "paused", paused: true },
    ]);
    await Bun.sleep(40);
    expect(attempts).toEqual([]);
    await expect(service.change("remember", b)).rejects.toThrow("已连接并授权");
    await service.change("connect", a);
    await waitFor(() => online.has(a));
    expect((await service.list())[0]?.paused).toBe(false);
    keepStaleTransport = true;
    await service.change("disconnect", a);
    service.close();
    service = rememberedDevices(client, 10);
    await service.list();
    await Bun.sleep(40);
    expect((await service.list())[0]?.state).toBe("paused");
    // An external adb connect gives this device a new transport.
    transportId = 3n;
    await waitFor(async () => (await service.list())[0]?.state === "online");
  } finally {
    service.close();
    if (previous === undefined) delete process.env.WEBADB_DATA_DIR;
    else process.env.WEBADB_DATA_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
