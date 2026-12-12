import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AdbServerClient } from "@yume-chan/adb";
import { appDataDirectory, writeState, removeState } from "./app-cache";
import { createTaskQueue } from "./task-queue";
import { parseDeviceAddress } from "../shared/address";
import type {
  RememberedDevice,
  ConnectionAction,
} from "../shared/remembered-devices";

type Entry = RememberedDevice & {
  failures: number;
  pausedTransport?: string | null;
  timer?: ReturnType<typeof setTimeout>;
};
type WirelessClient = Pick<AdbServerClient, "getDevices"> & {
  wireless: Pick<AdbServerClient["wireless"], "connect" | "disconnect">;
};

export function rememberedDevices(client: WirelessClient, pollMs = 5000) {
  const entries = new Map<string, Entry>();
  const queue = createTaskQueue();
  let stopped = false;
  const save = (
    address: string,
    paused: boolean,
    pausedTransport?: string | null,
  ) => writeState("connections", address, { address, paused, pausedTransport });
  const listDevices = () => client.getDevices(["device", "offline", "unauthorized"]);
  let polling: ReturnType<typeof listDevices> | undefined;
  let expires = 0;
  const transport = async (address: string, poll = false) => {
    if (poll && (!polling || Date.now() >= expires)) {
      expires = Date.now() + Math.min(250, pollMs);
      polling = listDevices();
    }
    return (await (poll && polling ? polling : listDevices())).find(
      (device) => device.serial === address,
    );
  };
  const status = async (address: string) => (await transport(address))?.state;
  const failureState = async (address: string, error: unknown) => {
    if (!(error instanceof Error && error.name === "UnauthorizedError"))
      return "offline";
    // ADB also returns "failed to connect" for peers that close during the handshake.
    if (/authenticate/i.test(error.message)) return "unauthorized";
    return (await status(address).catch(() => undefined)) === "unauthorized"
      ? "unauthorized"
      : "offline";
  };
  const connect = async (address: string) => {
    try {
      await client.wireless.connect(address);
    } catch (error) {
      if (!(error instanceof Error && error.name === "AlreadyConnectedError"))
        throw error;
    }
  };
  const schedule = (entry: Entry, delay: number) => {
    clearTimeout(entry.timer);
    if (stopped || entries.get(entry.address) !== entry) return;
    const timer = setTimeout(() => {
      void queue.run(entry.address, async () => {
        if (
          stopped ||
          entry.timer !== timer ||
          entries.get(entry.address) !== entry
        )
          return;
        try {
          const device = await transport(entry.address, true);
          let state = device?.state;
          if (entry.paused) {
            const id = device?.transportId.toString() ?? null;
            if (
              entry.pausedTransport === undefined ||
              (!device && entry.pausedTransport !== null)
            ) {
              await save(entry.address, true, id);
              entry.pausedTransport = id;
            }
            if (state !== "device" || entry.pausedTransport === id) return;
            await save(entry.address, false);
            entry.paused = false;
          }
          if (state !== "device" && state !== "unauthorized") {
            entry.state = "connecting";
            if (state === "offline")
              await client.wireless.disconnect(entry.address);
            await connect(entry.address);
            state = await status(entry.address);
          }
          if (state === "device") entry.state = "online";
          else if (state === "unauthorized") entry.state = "unauthorized";
          else entry.state = "offline";
        } catch (error) {
          if (!entry.paused)
            entry.state = await failureState(entry.address, error);
        } finally {
          entry.failures =
            !entry.paused &&
            (entry.state === "offline" || entry.state === "unauthorized")
              ? Math.min(6, entry.failures + 1)
              : 0;
          schedule(
            entry,
            Math.min(120_000, pollMs * 2 ** Math.max(0, entry.failures - 1)),
          );
        }
      });
    }, delay);
    entry.timer = timer;
    timer.unref();
  };
  const ready = (async () => {
    const dir = join(appDataDirectory(), "connections");
    let files: string[];
    try {
      files = await readdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const file of files.filter((name) => name.endsWith(".json"))) {
      let record;
      try {
        record = JSON.parse(await readFile(join(dir, file), "utf8"));
      } catch (error) {
        console.error("读取设备记录失败", file, error);
        continue;
      }
      if (
        !record ||
        typeof record.address !== "string" ||
        !parseDeviceAddress(record.address) ||
        typeof record.paused !== "boolean"
      )
        continue;
      const entry: Entry = {
        address: record.address,
        paused: record.paused,
        pausedTransport: record.pausedTransport,
        state: record.paused ? "paused" : "offline",
        failures: 0,
      };
      entries.set(entry.address, entry);
      schedule(entry, 0);
    }
  })();
  void ready.catch((error) => console.error("读取已记住的设备失败", error));
  return {
    async list(): Promise<RememberedDevice[]> {
      await ready;
      return [...entries.values()].map(({ address, paused, state }) => ({
        address,
        paused,
        state,
      }));
    },
    async change(action: ConnectionAction, value: unknown) {
      const parsed = typeof value === "string" && parseDeviceAddress(value);
      if (!parsed) throw new Error("请指定无线调试的主机和连接端口");
      const address = parsed.address;
      await ready;
      return queue.run(address, async () => {
        const entry = entries.get(address);
        if (action === "forget") {
          await removeState("connections", address);
          clearTimeout(entry?.timer);
          entries.delete(address);
          return;
        }
        if (action === "disconnect") {
          if (entry) {
            const pausedTransport = await transport(address)
              .then((device) => device?.transportId.toString() ?? null)
              .catch(() => undefined);
            await save(address, true, pausedTransport);
            entry.pausedTransport = pausedTransport;
            clearTimeout(entry.timer);
            entry.paused = true;
            entry.state = "paused";
          }
          try {
            await client.wireless.disconnect(address);
          } finally {
            polling = undefined;
            if (entry) schedule(entry, pollMs);
          }
          return;
        }
        if (action === "connect") {
          try {
            await connect(address);
            polling = undefined;
          } catch (error) {
            if (entry && !entry.paused)
              entry.state = await failureState(address, error);
            throw error;
          }
          if (!entry) return;
          if (entry.paused) await save(address, false);
          entry.paused = false;
          entry.failures = 0;
          entry.state = "connecting";
          schedule(entry, 0);
          return;
        }
        if (action !== "remember") throw new Error("未知设备操作");
        if ((await status(address)) !== "device")
          throw new Error("仅可记住已连接并授权的无线设备");
        await save(address, false);
        const next: Entry = {
          address,
          paused: false,
          state: "online",
          failures: 0,
        };
        clearTimeout(entry?.timer);
        entries.set(address, next);
        schedule(next, pollMs);
      });
    },
    close() {
      stopped = true;
      for (const entry of entries.values()) clearTimeout(entry.timer);
    },
  };
}
