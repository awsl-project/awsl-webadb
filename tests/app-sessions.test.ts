import { expect, test } from "bun:test";
import express from "express";
import { installMcp } from "../src/server/mcp";
import { createOriginGuard } from "../src/server/request-origin";
import { installAppSessions } from "../src/server/app-sessions";
import type { AdbServerClient } from "@yume-chan/adb";
import type { CameraUrlSource } from "../src/server/camera-source";
import {
  encodeVideoBatch,
  VIDEO_CONTENT_TYPE,
  VIDEO_DELTA,
  VIDEO_KEY,
  VIDEO_PREVIEW,
} from "../src/shared/camera-formats";

async function fixture(
  prepareSource = async (_url: string) => {},
  openCameraFile = async (_path: string): Promise<CameraUrlSource> => {
    throw new Error("unused");
  },
) {
  let failures = 0,
    displayId = 0,
    closeDelay = 0;
  const closed: string[] = [];
  const disconnects: (() => void)[] = [];
  let failHelperClose = false;
  let failRestore = false;
  const commands: string[][] = [];
  const pushed: string[] = [], removed: string[] = [];
  const requests: { type: string; displayId?: number }[] = [];
  const touches: { id: string; action: number; displayId: number }[] = [];
  const cameraChanges: [boolean, number, number][] = [];
  const released: number[] = [];
  const videoUnits: { size: number; key: boolean }[] = [];
  const maybeFail = () => {
    if (failures > 0) {
      failures--;
      throw new Error("simulated helper failure");
    }
  };
  const sources: (CameraUrlSource & { closed: boolean })[] = [];
  const client = {
    getDevices: async () =>
      [1n, 2n].map((transportId) => ({
        transportId,
        serial: `DEMO-${transportId}`,
        state: "device",
      })),
    createAdb: async ({ transportId }: { transportId: bigint }) => ({
      id: String(transportId),
      sync: { write: async ({ filename }: { filename: string }) => { pushed.push(filename); } },
      rm: async (path: string) => { removed.push(path); },
      close: async () => {},
      subprocess: {
        noneProtocol: {
          spawn: (args: string[]) => ({
            wait: () => ({
              toString: async () => {
                commands.push(args.map((arg) => arg.replace(/^'|'$/g, "")));
                return args.join(" ").includes("resolve-activity")
                  ? "com.example.app/.Main"
                  : "";
              },
            }),
          }),
        },
      },
    }),
  };
  const dependencies = {
    createFileCamera: async (adb: { id: string }) => {
      maybeFail();
      let disconnect!: () => void,
        frames = 0,
        decoding = false;
      return {
        disconnected: new Promise<void>((resolve) => {
          disconnect = resolve;
          disconnects.push(resolve);
        }),
        close: async () => {
          await Bun.sleep(closeDelay);
          closed.push(adb.id);
          disconnect();
          if (failHelperClose) throw new Error("simulated helper close failure");
        },
        createDisplay: async () => ++displayId,
        releaseDisplay: async (id: number) => { released.push(id); },
        configureCamera: async (enabled: boolean, width: number, height: number) => {
          cameraChanges.push([enabled, width, height]);
          maybeFail();
          frames = 0;
        },
        request: async (command: { type: string; displayId?: number; since?: string; tiles?: boolean }) => {
          requests.push(command);
          if (failRestore && command.type === "imePolicy")
            throw new Error("simulated display restore failure");
          if (command.tiles && command.since === "a")
            return { jpeg: "/9j/2Q==", frame: "b", patch: "t,16,32,16,16,640,512,16,16" };
          if (command.since === "b") return { unchanged: true };
          return {
            jpeg: "/9j/2Q==",
            frame: command.since === "a" ? "b" : "a",
            patch: command.since === "a" ? "16,32" : undefined,
            xml: `<hierarchy display="${command.displayId}"/>`,
            elements: [],
          };
        },
        sendFrame: async () => {
          if (failRestore) throw new Error("simulated frame restore failure");
          return ++frames;
        },
        sendVideo: async (bytes: Uint8Array, key: boolean) => {
          videoUnits.push({ size: bytes.length, key });
          if (key) decoding = true;
          return decoding ? { frames: ++frames, keyframe: false } : { frames, keyframe: true };
        },
        touch: async (displayId: number, action: number) => {
          touches.push({ id: adb.id, action, displayId });
        },
      };
    },
    openCameraUrl: async (url: string, _kind: string, aspect: string) => {
      await prepareSource(url);
      let timer: ReturnType<typeof setInterval>,
        paused = false,
        pending = false;
      const source = {
        aspect,
        width: aspect === "16:9" ? 1280 : 960,
        height: aspect === "16:9" ? 720 : 1280,
        name: url,
        kind: "video",
        closed: false,
        start: (consume: (bytes: Buffer) => Promise<void>) => {
          timer = setInterval(() => {
            if (paused || pending) return;
            pending = true;
            void consume(Buffer.from([255, 216, 255, 217])).finally(() => {
              pending = false;
            });
          }, 15);
        },
        close: async () => {
          source.closed = true;
          clearInterval(timer);
        },
        pause: (value: boolean) => {
          paused = value;
        },
      } as CameraUrlSource & { closed: boolean };
      sources.push(source);
      return source;
    },
    openCameraFile,
  };
  const app = express();
  const { dispose } = installAppSessions(
    app,
    client as unknown as AdbServerClient,
    "src/web/public/camera/webadb-camera.jar",
    3000,
    dependencies as unknown as NonNullable<
      Parameters<typeof installAppSessions>[4]
    >,
  );
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const request = (path: string, method = "GET", body?: object) =>
    fetch(url + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
  const state = async () => (await request("/api/app-state")).json();
  const camera = (name: string, aspect = "3:4") =>
    request("/api/system-camera/url", "POST", {
      transportId: "1",
      url: name,
      kind: "video",
      aspect,
    });
  const open = async (id: string) =>
    (
      await request("/api/app-sessions", "POST", {
        transportId: id,
        packageName: "com.example.app",
      })
    ).json();
  const cleanup = async () => {
    await dispose();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return {
    app,
    request,
    state,
    camera,
    open,
    sources,
    touches,
    closed,
    disconnects,
    failHelperClose: () => { failHelperClose = true; },
    failRestore: () => { failRestore = true; },
    pushed,
    removed,
    commands,
    requests,
    released,
    cameraChanges,
    videoUnits,
    url,
    dispose,
    cleanup,
    fail: (count: number) => {
      failures = count;
    },
    closeDelay: (ms: number) => {
      closeDelay = ms;
    },
  };
}

test("video server is shared per device and removed when its last session closes", async () => {
  const f = await fixture();
  try {
    const a = await f.open("1");
    const b = await f.open("2");
    const prepare = async (id: string) =>
      (await f.request(`/api/app-sessions/${id}/video-server`, "POST")).json();
    expect(f.pushed).toHaveLength(0);
    const [first, second] = await Promise.all([prepare(a.id), prepare(a.id)]);
    expect(first.token).toBeString();
    expect(first.token).toBe(second.token);
    expect(f.pushed).toEqual([`/data/local/tmp/webadb-video-${first.token}.jar`]);
    expect((await prepare(b.id)).token).not.toBe(first.token);
    expect(f.pushed).toHaveLength(2);
    await f.request(`/api/app-sessions/${a.id}`, "DELETE");
    expect(f.removed).toEqual([f.pushed[0]]);
  } finally {
    await f.cleanup();
  }
  expect(f.removed).toEqual(f.pushed);
});

for (const operation of ["stop", "replace", "webcam"]) {
  test(`slow camera preparation cannot undo a later ${operation}`, async () => {
    const started = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    const f = await fixture(async (url) => {
      if (url !== "slow") return;
      started.resolve();
      await ready.promise;
    });
    try {
      const slow = f.camera("slow");
      await started.promise;
      const path = "/api/system-camera?transportId=1";
      const next =
        operation === "stop"
          ? await f.request(path, "DELETE")
          : operation === "replace"
            ? await f.camera("fast")
            : await f.request(path, "POST", {
                producerId: crypto.randomUUID(),
                sourceName: "webcam",
              });
      expect(next.ok).toBe(true);
      ready.resolve();
      expect((await slow).status).toBe(409);
      const [camera] = (await f.state()).cameras;
      expect(camera.enabled).toBe(operation !== "stop");
      expect(camera.sourceName).toBe(
        operation === "stop" ? "" : operation === "replace" ? "fast" : "webcam",
      );
      expect(f.sources.find((source) => source.name === "slow")?.closed).toBe(
        true,
      );
    } finally {
      ready.resolve();
      await f.cleanup();
    }
  });
}

test("explicit stop during helper rebuild takes effect after replacement", async () => {
  const f = await fixture();
  try {
    const old = await (await f.camera("A")).json();
    f.closeDelay(150);
    const replacing = f.camera("B", "16:9");
    const deadline = Date.now() + 1000;
    while ((await f.state()).cameras[0].width !== 1280) {
      if (Date.now() > deadline)
        throw new Error("helper rebuild did not start");
      await Bun.sleep(2);
    }
    const stop = await f.request("/api/system-camera?transportId=1", "DELETE", {
      producerId: old.producerId,
      cancelPending: true,
    });
    expect((await replacing).ok).toBe(true);
    expect(stop.ok).toBe(true);
    expect((await f.state()).cameras[0].enabled).toBe(false);
  } finally {
    await f.cleanup();
  }
});

test("a stopped file upload discards its decoder and temporary file", async () => {
  const decoding = Promise.withResolvers<string>();
  const ready = Promise.withResolvers<void>();
  let closed = false;
  const f = await fixture(undefined, async (path) => {
    decoding.resolve(path);
    await ready.promise;
    return {
      close: async () => {
        closed = true;
      },
    } as CameraUrlSource;
  });
  try {
    const upload = fetch(
      f.url + "/api/system-camera/file?transportId=1&kind=image",
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: "test",
      },
    );
    const path = await decoding.promise;
    expect(await Bun.file(path).text()).toBe("test");
    expect(
      (await f.request("/api/system-camera?transportId=1", "DELETE")).ok,
    ).toBe(true);
    ready.resolve();
    expect((await upload).status).toBe(409);
    // File removal completes asynchronously after the HTTP response is sent.
    for (let n = 0; n < 50 && (await Bun.file(path).exists()); n++)
      await Bun.sleep(5);
    expect(await Bun.file(path).exists()).toBe(false);
    expect(closed).toBe(true);
    expect((await f.state()).cameras[0].enabled).toBe(false);
  } finally {
    ready.resolve();
    await f.cleanup();
  }
});

test("camera replacement failure restores the old live source and pause control", async () => {
  const f = await fixture();
  try {
    expect((await f.camera("A")).ok).toBe(true);
    await Bun.sleep(70);
    f.fail(1);
    expect((await f.camera("B", "16:9")).status).toBe(400);
    expect(f.sources[0].closed).toBe(false);
    expect(f.sources[1].closed).toBe(true);
    const before = (await f.state()).cameras[0];
    await Bun.sleep(70);
    const after = (await f.state()).cameras[0];
    expect(after).toMatchObject({
      enabled: true,
      sourceName: "A",
      width: 960,
      height: 1280,
    });
    expect(after.lastFrameAt).toBeGreaterThan(before.lastFrameAt);
    expect(
      (
        await f.request("/api/system-camera/pause", "POST", {
          transportId: "1",
          paused: true,
        })
      ).ok,
    ).toBe(true);
  } finally {
    await f.cleanup();
  }
});

test("camera changes preserve both displays, app state and touch targets", async () => {
  const f = await fixture();
  try {
    const a = await f.open("1");
    const b = await (await f.request("/api/app-sessions", "POST", {
      transportId: "1", packageName: "com.example.app", userId: 999,
    })).json();
    const before = (await f.state()).sessions;
    const launches = f.commands.length;
    expect((await f.camera("A")).ok).toBe(true);
    expect((await f.camera("B")).ok).toBe(true);
    expect((await f.camera("C", "16:9")).ok).toBe(true);
    expect((await f.request("/api/system-camera?transportId=1", "DELETE")).ok).toBe(true);
    expect((await f.camera("D")).ok).toBe(true);
    expect(f.cameraChanges).toEqual([
      [true, 960, 1280], [true, 1280, 720], [false, 1280, 720], [true, 960, 1280],
    ]);
    expect((await f.state()).sessions).toEqual(before);
    expect(f.commands).toHaveLength(launches);
    expect(f.closed).toEqual([]);
    expect(f.released).toEqual([]);
    for (const session of [a, b]) {
      expect((await f.request(`/api/app-sessions/${session.id}/action`, "POST", {
        type: "tap", x: 20, y: 10,
      })).ok).toBe(true);
      expect(f.touches.at(-1)?.displayId).toBe(session.displayId);
    }
  } finally {
    await f.cleanup();
  }
});

test("restoring a paused camera replays its last frame without resuming it", async () => {
  const f = await fixture();
  try {
    const app = await f.open("1");
    await f.camera("A");
    for (let n = 0; n < 100 && !(await f.state()).cameras[0].frames; n++)
      await Bun.sleep(5);
    const paused = await (await f.request("/api/system-camera/pause", "POST", {
      transportId: "1", paused: true,
    })).json();
    expect(paused.frames).toBeGreaterThan(0);
    f.fail(1);
    expect((await f.camera("B", "16:9")).status).toBe(400);
    const state = await f.state();
    expect(state.cameras[0]).toMatchObject({
      producerId: paused.producerId, paused: true, frames: 1,
      enabled: true, width: 960, height: 1280,
    });
    expect(f.cameraChanges.slice(-2)).toEqual([[true, 1280, 720], [true, 960, 1280]]);
    expect(state.sessions).toEqual([app]);
    expect(f.closed).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

test("failed camera reconfiguration and rollback leave the app usable", async () => {
  const f = await fixture();
  try {
    await f.camera("A");
    const app = await f.open("1");
    f.fail(2);
    expect((await f.camera("B", "16:9")).status).toBe(400);
    const state = await f.state();
    expect(state.cameras[0].enabled).toBe(false);
    expect(state.sessions).toEqual([app]);
    expect(f.released).toEqual([]);
    expect(f.closed).toEqual([]);
    expect(f.sources.every((s) => s.closed)).toBe(true);
    expect((await f.request(`/api/app-sessions/${app.id}/screenshot`)).ok).toBe(true);
    expect((await f.camera("C")).ok).toBe(true);
    expect((await f.state()).sessions).toEqual([app]);
  } finally {
    await f.cleanup();
  }
});

test("failed camera stop restores the active source in the same display", async () => {
  const f = await fixture();
  try {
    const app = await f.open("1");
    await f.camera("A");
    f.fail(1);
    expect(
      (await f.request("/api/system-camera?transportId=1", "DELETE")).status,
    ).toBe(400);
    expect(f.sources[0].closed).toBe(false);
    expect((await f.state()).sessions).toEqual([app]);
    expect(f.released).toEqual([]);
    const before = (await f.state()).cameras[0].lastFrameAt;
    await Bun.sleep(70);
    expect((await f.state()).cameras[0].lastFrameAt).toBeGreaterThan(before);
  } finally {
    await f.cleanup();
  }
});

for (const cause of [
  "rollback", "source close", "helper close", "disconnect", "rollback and source close",
]) {
  test(`camera forgets its last preview after failed ${cause}`, async () => {
    const f = await fixture();
    const path = "/api/system-camera?transportId=1";
    const preview = () => f.request("/api/system-camera/frame?transportId=1");
    try {
      expect((await f.camera("A")).ok).toBe(true);
      for (let n = 0; n < 100 && !(await f.state()).cameras[0].frames; n++)
        await Bun.sleep(5);
      expect((await preview()).status).toBe(200);
      await f.request("/api/system-camera/pause", "POST", {
        transportId: "1", paused: true,
      });
      if (cause === "rollback") {
        f.fail(2);
        expect((await f.camera("B", "16:9")).status).toBe(400);
        expect((await f.state()).cameras[0].error).toContain("恢复失败");
      } else if (cause === "helper close") {
        f.failHelperClose();
        expect((await f.request(path, "DELETE")).status).toBe(400);
      } else {
        const close = f.sources[0].close;
        f.sources[0].close = async () => {
          await close();
          throw new Error("simulated source close failure");
        };
        if (cause === "rollback and source close") {
          const app = await f.open("1");
          f.fail(1);
          f.failRestore();
          expect((await f.camera("B", "16:9")).status).toBe(400);
          const state = await f.state();
          expect(state.cameras[0].error).toContain("恢复失败");
          // Only a surviving app may retain a helper after rollback.
          expect(f.closed.length + state.sessions.length).toBe(f.disconnects.length);
          if (state.sessions.length) {
            expect(state.sessions).toEqual([app]);
            expect((await f.request(`/api/app-sessions/${app.id}`, "DELETE")).ok).toBe(true);
          }
          expect(f.closed).toHaveLength(f.disconnects.length);
        } else if (cause === "disconnect") {
          f.disconnects[0]();
          for (let n = 0; n < 100 && !f.closed.length; n++) await Bun.sleep(5);
          expect(f.closed).toEqual(["1"]);
        } else {
          expect((await f.request(path, "DELETE")).status).toBe(400);
        }
      }
      expect(f.sources.every((source) => source.closed)).toBe(true);
      expect((await f.state()).cameras[0]).toMatchObject({
        enabled: false, paused: false, producerId: "", sourceName: "",
        sourceKind: "", frames: 0, lastFrameAt: 0,
      });
      expect((await preview()).status).toBe(204);
      expect((await f.request(path, "DELETE")).ok).toBe(true);
      expect((await preview()).status).toBe(204);
    } finally {
      await f.cleanup();
    }
  });
}

test("shutdown ends the event stream before camera cleanup emits state", async () => {
  const f = await fixture();
  try {
    await f.request("/api/system-camera?transportId=1");
    const events = await f.request("/api/app-events");
    await f.dispose();
    expect((await events.text()).match(/^data: /gm)).toHaveLength(1);
  } finally {
    await f.cleanup();
  }
});

test("incremental previews skip idle frames and never affect full screenshots", async () => {
  const f = await fixture();
  try {
    const { id } = await f.open("1");
    const path = `/api/app-sessions/${id}/screenshot`;
    const preview = (since: string) => f.request(path + "?preview=1&since=" + since);
    expect((await preview("0")).headers.get("x-webadb-frame")).toBe("a");
    expect((await preview("a")).headers.get("x-webadb-frame")).toBe("b,16,32");
    const tiled = await preview("a&tiles=1");
    expect(tiled.headers.get("x-webadb-frame")).toBe("b,t,16,32,16,16,640,512,16,16");
    expect(tiled.headers.get("content-type")).toContain("image/jpeg");
    expect((await preview("b")).status).toBe(204);
    const full = await f.request(path + "?since=b");
    expect(full.status).toBe(200);
    expect(full.headers.has("x-webadb-frame")).toBe(false);
    expect((await preview("ff")).headers.get("x-webadb-frame")).toBe("a");
  } finally {
    await f.cleanup();
  }
});

test("swipe yields to live frames, screenshots and another device without interleaving gestures", async () => {
  const f = await fixture();
  try {
    const one = await f.open("1"),
      two = await f.open("2");
    await f.camera("A");
    // Camera startup rebuilds the app display; fetch its current ID/state.
    const swipe = f.request(`/api/app-sessions/${one.id}/action`, "POST", {
      type: "swipe",
      x: 10,
      y: 10,
      endX: 100,
      endY: 100,
      duration: 1000,
    });
    while (!f.touches.some((item) => item.id === "1" && item.action === 0))
      await Bun.sleep(5);
    const before = (await f.state()).cameras[0].lastFrameAt;
    const queuedTap = f.request(`/api/app-sessions/${one.id}/action`, "POST", {
      type: "tap",
      x: 20,
      y: 20,
    });
    const started = Date.now();
    expect(
      (
        await f.request(`/api/app-sessions/${two.id}/action`, "POST", {
          type: "tap",
          x: 20,
          y: 20,
        })
      ).ok,
    ).toBe(true);
    expect((await f.request(`/api/app-sessions/${one.id}/screenshot`)).ok).toBe(
      true,
    );
    expect(Date.now() - started).toBeLessThan(500);
    await Bun.sleep(100);
    expect((await f.state()).cameras[0].lastFrameAt).toBeGreaterThan(before);
    expect((await swipe).ok).toBe(true);
    expect((await queuedTap).ok).toBe(true);
    expect(
      f.touches.filter((item) => item.id === "1").map((item) => item.action),
    ).toEqual([0, ...Array(12).fill(2), 1, 0, 1]);
  } finally {
    await f.cleanup();
  }
});

test("shutdown cleans slow devices in parallel and rejects new work", async () => {
  const f = await fixture();
  try {
    await Promise.all([f.open("1"), f.open("2")]);
    f.closeDelay(4000);
    const start = Date.now();
    const disposing = f.dispose();
    expect(
      (
        await f.request("/api/app-sessions", "POST", {
          transportId: "1",
          packageName: "com.example.app",
        })
      ).status,
    ).toBe(503);
    await disposing;
    expect(f.closed.sort()).toEqual(["1", "2"]);
    expect(Date.now() - start).toBeLessThan(6000);
  } finally {
    await f.cleanup();
  }
}, 8000);

test("same package on two users opens independent sessions and controls only its own display", async () => {
  const f = await fixture();
  const cli = async (...args: string[]) => {
    const child = Bun.spawn(
      [process.execPath, "src/cli/index.ts", ...args, "--url", f.url],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(code, err).toBe(0);
    return JSON.parse(out);
  };
  try {
    const main = await cli(
      "open",
      "com.example.app",
      "--device",
      "1",
      "--user",
      "0",
    );
    const clone = await cli(
      "open",
      "com.example.app",
      "--device",
      "1",
      "--user",
      "999",
    );
    expect(main.userId).toBe(0);
    expect(clone.userId).toBe(999);
    expect(clone.id).not.toBe(main.id);
    expect(clone.displayId).not.toBe(main.displayId);
    expect(
      (await cli("open", "com.example.app", "--device", "1", "--user", "999"))
        .id,
    ).toBe(clone.id);
    expect(
      (await cli("sessions")).map((item: { userId: number }) => item.userId),
    ).toEqual([0, 999]);
    await cli("tap", clone.id, "20", "30");
    expect(f.touches.every((item) => item.displayId === clone.displayId)).toBe(
      true,
    );
    await cli("elements", clone.id);
    expect(f.requests.at(-1)).toMatchObject({
      type: "elements",
      displayId: clone.displayId,
    });
    const xml = await f.request(
      `/api/app-sessions/${main.id}/elements?format=xml`,
    );
    expect(await xml.text()).toContain(`display="${main.displayId}"`);
    const launches = f.commands.filter(
      (args) => args[0] === "am" && args[1] === "start",
    );
    expect(launches.map((args) => args[args.indexOf("--user") + 1])).toEqual([
      "0",
      "999",
      "999",
    ]);
    expect(
      f.commands
        .filter((args) => args.includes("resolve-activity"))
        .every((args) => args.includes("--user")),
    ).toBe(true);
    await cli("close", clone.id);
    expect(
      (await f.state()).sessions.map((item: { id: string }) => item.id),
    ).toEqual([main.id]);
    for (const userId of [-1, "999;id", 21475, null]) {
      const response = await f.request("/api/app-sessions", "POST", {
        transportId: "1",
        packageName: "com.example.app",
        userId,
      });
      expect(response.status).toBe(400);
    }
  } finally {
    await f.cleanup();
  }
});

test("browser webcam negotiates its size and stale frames or cleanup cannot affect a replacement", async () => {
  const f = await fixture();
  try {
    const path = "/api/system-camera?transportId=1";
    const producerId = crypto.randomUUID();
    const start = (width: number) =>
      f.request(path, "POST", {
        producerId,
        sourceKind: "webcam",
        sourceName: "本机摄像头",
        aspect: "original",
        sourceWidth: width,
        sourceHeight: 1080,
      });
    const postFrame = () =>
      fetch(f.url + "/api/system-camera/frame?transportId=1", {
        method: "POST",
        headers: { "Content-Type": "image/jpeg", "X-Source-Id": producerId },
        body: new Uint8Array([255, 216, 255, 217]),
      });
    await f.camera("initial");
    expect((await start(0)).status).toBe(400);
    expect(f.sources[0].closed).toBe(false);
    expect(await (await start(1920)).json()).toMatchObject({
      managedBy: "browser",
      sourceKind: "webcam",
      width: 1280,
      height: 720,
      frames: 0,
    });
    expect(f.sources[0].closed).toBe(true);
    expect((await postFrame()).ok).toBe(true);
    expect((await f.state()).cameras[0].frames).toBeGreaterThan(0);
    await f.camera("replacement");
    expect((await postFrame()).status).toBe(409);
    await f.request(path, "DELETE", { producerId });
    expect((await f.state()).cameras[0]).toMatchObject({
      enabled: true,
      sourceName: "replacement",
    });
  } finally {
    await f.cleanup();
  }
});

test("browser webcam H.264 batches reach the helper in order and ask for key frames", async () => {
  const f = await fixture();
  try {
    const producerId = crypto.randomUUID();
    await f.request("/api/system-camera?transportId=1", "POST", {
      producerId,
      sourceKind: "webcam",
      sourceName: "本机摄像头",
      aspect: "16:9",
      sourceWidth: 1280,
      sourceHeight: 720,
    });
    const post = (units: { kind: number; bytes: Uint8Array }[]) =>
      fetch(f.url + "/api/system-camera/frame?transportId=1", {
        method: "POST",
        headers: { "Content-Type": VIDEO_CONTENT_TYPE, "X-Source-Id": producerId },
        body: encodeVideoBatch(units),
      });
    const delta = { kind: VIDEO_DELTA, bytes: new Uint8Array([0, 0, 1, 0x41, 1]) };
    const key = { kind: VIDEO_KEY, bytes: new Uint8Array([0, 0, 1, 0x67, 0, 0, 1, 0x68, 0, 0, 1, 0x65]) };
    const preview = { kind: VIDEO_PREVIEW, bytes: new Uint8Array([255, 216, 255, 217]) };
    // A delta before any key frame is refused and later deltas in the batch are skipped.
    expect(await (await post([delta, delta])).json()).toMatchObject({ keyframe: true, frames: 0 });
    expect(f.videoUnits).toEqual([{ size: 5, key: false }]);
    expect(await (await post([key, delta, preview])).json()).toMatchObject({ keyframe: false, frames: 2 });
    expect(f.videoUnits.slice(1)).toEqual([{ size: 12, key: true }, { size: 5, key: false }]);
    const frame = await fetch(f.url + "/api/system-camera/frame?transportId=1");
    expect(new Uint8Array(await frame.arrayBuffer())).toEqual(preview.bytes);
    // A preview alone does not make the phone look as if it still received pictures.
    const camera = async () => (await f.state()).cameras[0];
    const { lastFrameAt } = await camera();
    await Bun.sleep(5);
    expect(await (await post([preview])).json()).toMatchObject({ frames: 2 });
    expect((await camera()).lastFrameAt).toBe(lastFrameAt);
    const broken = await fetch(f.url + "/api/system-camera/frame?transportId=1", {
      method: "POST",
      headers: { "Content-Type": VIDEO_CONTENT_TYPE, "X-Source-Id": producerId },
      body: new Uint8Array([9, 0, 0, 0, 1, 0]),
    });
    expect(broken.status).toBe(400);
  } finally {
    await f.cleanup();
  }
});

test("MCP authenticates requests and controls the same windows as HTTP", async () => {
  const f = await fixture();
  const guard = createOriginGuard("127.0.0.1", Number(new URL(f.url).port), new Set());
  const close = installMcp(f.app, f.url, guard, "test-token");
  const endpoint = f.url + "/mcp";
  const authorization = "Bearer test-token";
  async function rpc(method: string, params: object) {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { authorization, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    expect(response.status).toBe(200);
    const body = await response.text();
    return JSON.parse(body.match(/^data: (.+)$/m)?.[1] ?? body).result;
  }
  const call = (name: string, args: object) => rpc("tools/call", { name, arguments: args });
  try {
    expect((await fetch(endpoint)).status).toBe(401);
    expect((await fetch(endpoint, { headers: { authorization, origin: "https://untrusted.example" } })).status).toBe(403);
    const names = (await rpc("tools/list", {})).tools.map((tool: { name: string }) => tool.name);
    for (const name of [
      "add_node", "remove_node", "update_node", "join", "approve", "reject",
      "adb_install", "adb_start", "adb_upgrade", "adb_uninstall",
    ]) expect(names).not.toContain(name);
    const app = { packageName: "com.example.app", transportId: "1" };
    const { id, displayId } = (await call("open", app)).structuredContent;
    const device = { transportId: app.transportId };
    const stream = await call("camera_start", {
      ...device,
      url: "https://example.com/live.m3u8",
      kind: "stream",
      aspect: "3:4",
    });
    expect(stream.structuredContent.enabled).toBe(true);
    expect((await f.open("1")).id).toBe(id);
    expect((await call("xml", { session: "@last" })).content[0].text).toContain(`display="${displayId}"`);
    const batch = await call("batch", {
      session: id.slice(0, 8),
      steps: [{ type: "tap", x: 10, y: 12 }, { type: "key", key: "BACK" }, { type: "screenshot" }],
    });
    expect(batch.content[1]).toMatchObject({ type: "image", mimeType: "image/jpeg", data: "/9j/2Q==" });
    expect(f.touches).toHaveLength(2);
    expect(f.requests).toContainEqual(expect.objectContaining({ type: "key", keyCode: 4, displayId }));
    expect((await call("click", { session: id })).isError).toBe(true);
    expect((await call("camera_pause", device)).structuredContent.paused).toBe(true);
    expect((await call("camera_resume", device)).structuredContent.paused).toBe(false);
    await call("close", { session: app.packageName });
    expect((await call("camera_status", device)).structuredContent.enabled).toBe(true);
    expect((await call("camera_stop", device)).structuredContent.ok).toBe(true);
    expect((await f.state()).sessions).toEqual([]);
  } finally {
    await close();
    await f.cleanup();
  }
});
