import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { DeliveryWatch, startBrowserCamera } from "../src/lib/browser-camera";
import { RtcViewer } from "../src/lib/rtc";

/** Connects at once and never delivers media. */
class FakePeer extends EventTarget {
  static candidateAfter?: number;
  static made: FakePeer[] = [];
  iceGatheringState = "complete";
  connectionState = "new";
  localDescription?: { sdp: string };
  constructor() {
    super();
    FakePeer.made.push(this);
  }
  addTransceiver() {
    return {
      setCodecPreferences() {},
      receiver: { track: new EventTarget() },
    };
  }
  async createOffer() {
    return { sdp: "host" };
  }
  async setLocalDescription(description: { sdp: string }) {
    this.localDescription = description;
    if (FakePeer.candidateAfter === undefined) return;
    this.iceGatheringState = "gathering";
    setTimeout(() => {
      this.localDescription = { sdp: "host+public" };
      this.dispatchEvent(
        Object.assign(new Event("icecandidate"), {
          candidate: { candidate: "candidate:1 1 udp 1 203.0.113.7 5000 typ srflx" },
        }),
      );
    }, FakePeer.candidateAfter);
  }
  async setRemoteDescription() {
    this.connectionState = "connected";
    this.dispatchEvent(new Event("connectionstatechange"));
  }
  async getStats() {
    return new Map();
  }
  close() {
    this.connectionState = "closed";
  }
}

const h264 = {
  mimeType: "video/H264",
  sdpFmtpLine: "packetization-mode=1;profile-level-id=42e01f",
};
const define = (target: object, name: string, value: unknown) => {
  const old = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, { configurable: true, writable: true, value });
  restore.push(() =>
    old ? Object.defineProperty(target, name, old) : Reflect.deleteProperty(target, name),
  );
};
let restore: (() => void)[] = [];
afterEach(() => {
  for (const undo of restore.reverse()) undo();
  restore = [];
  FakePeer.candidateAfter = undefined;
  FakePeer.made = [];
});

function browser(fetching: (url: string, init: RequestInit) => Promise<Response>) {
  const requests = spyOn(globalThis, "fetch").mockImplementation(
    ((url: string, init: RequestInit) => fetching(String(url), init)) as never,
  );
  restore.push(() => requests.mockRestore());
  define(globalThis, "RTCPeerConnection", FakePeer);
  define(globalThis, "RTCRtpReceiver", { getCapabilities: () => ({ codecs: [h264] }) });
  define(globalThis, "window", Object.assign(new EventTarget(), {
    MediaStreamTrackProcessor: class {
      readable = new ReadableStream();
    },
  }));
  define(globalThis, "document", {
    createElement: (tag: string) =>
      tag === "video"
        ? { videoWidth: 640, videoHeight: 480, play: async () => {}, style: {} }
        : {
            getContext: () => ({ fillRect() {}, drawImage() {} }),
            toBlob: (done: (blob: Blob) => void) => done(new Blob([new Uint8Array(8)])),
          },
  });
}

/** Resolves only when its request is aborted. */
const held = (init: RequestInit) =>
  new Promise<Response>((_, reject) =>
    init.signal!.addEventListener("abort", () => reject(init.signal!.reason)),
  );

const viewer = (node: string) => new RtcViewer(node, "/rtc", {} as HTMLCanvasElement);
const play = (target: RtcViewer, signal: AbortSignal) =>
  target.play(signal, () => {}, () => {}, () => 0);

test("aborting playback ends a held activation at once and the next playback can start", async () => {
  const bodies: { active: boolean; order: number }[] = [];
  let hold = true;
  browser(async (url, init) => {
    if (!url.endsWith("/viewer")) return Response.json({ sdp: "answer", id: "viewer" });
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    if (body.active && hold) return held(init);
    return new Response(null, { status: 204 });
  });
  const target = viewer("a");
  const first = new AbortController();
  const playing = play(target, first.signal);
  await Bun.sleep(30);
  expect(bodies).toHaveLength(1);
  const start = performance.now();
  first.abort();
  await playing;
  expect(performance.now() - start).toBeLessThan(100);
  hold = false;
  const second = new AbortController();
  const again = play(target, second.signal);
  await Bun.sleep(30);
  expect(bodies.map(({ active }) => active)).toEqual([true, false, true]);
  expect(bodies.map(({ order }) => order)).toEqual([1, 2, 3]);
  second.abort();
  await again;
  target.close();
});

test("an activation that never answers fails, so playback can use another path", async () => {
  browser(async (url, init) =>
    url.endsWith("/viewer") && init.method === "POST"
      ? held(init)
      : Response.json({ sdp: "answer", id: "viewer" }),
  );
  const target = viewer("b");
  await expect(play(target, new AbortController().signal)).rejects.toThrow();
  expect(target.closed).toBe(true);
}, 8000);

test("losing the connection ends a held activation", async () => {
  browser(async (url, init) =>
    url.endsWith("/viewer") && init.method === "POST"
      ? held(init)
      : Response.json({ sdp: "answer", id: "viewer" }),
  );
  const target = viewer("c");
  const playing = play(target, new AbortController().signal);
  await Bun.sleep(30);
  const [peer] = FakePeer.made;
  peer!.connectionState = "failed";
  peer!.dispatchEvent(new Event("connectionstatechange"));
  await expect(playing).rejects.toThrow("WebRTC");
});

test("the offer waits for a public address that arrives late", async () => {
  FakePeer.candidateAfter = 500;
  const offers: string[] = [];
  browser(async (_url, init) => {
    if (init.method === "POST") offers.push(JSON.parse(String(init.body)).sdp);
    return Response.json({ sdp: "answer", id: "viewer" });
  });
  const target = viewer("d");
  await Bun.sleep(700);
  expect(offers).toEqual(["host+public"]);
  target.close();
});

test("only missing pictures from a running webcam count as a stall", () => {
  const watch = new DeliveryWatch();
  expect(watch.stalled(0, 1, 0)).toBe(false);
  expect(watch.stalled(0, 4, 4000)).toBe(false);
  expect(watch.stalled(0, 5, 5000)).toBe(true);
  expect(watch.stalled(9, 6, 6000)).toBe(false);
  // The webcam itself paused, then resumed.
  expect(watch.stalled(9, 6, 20_000)).toBe(false);
  expect(watch.stalled(9, 7, 21_000)).toBe(false);
  // Older nodes do not report a count.
  expect(watch.stalled(undefined, 40, 60_000)).toBe(false);
});

test("a webcam that stops arriving on a live connection switches to HTTP once", async () => {
  const jpegs: Record<string, number> = {};
  const previews: Record<string, number> = {};
  let frames = 0;
  browser(async (url, init) => {
    const producer = new Headers(init.headers).get("X-Source-Id") ?? "";
    if (url.includes("/rtc")) return Response.json({ sdp: "answer" });
    if (!url.includes("/frame")) return Response.json({});
    const jpeg = new Headers(init.headers).get("Content-Type") === "image/jpeg";
    const counts = jpeg ? jpegs : previews;
    counts[producer] = (counts[producer] ?? 0) + 1;
    return Response.json({ frames: producer.startsWith("healthy") ? ++frames : 0 });
  });
  define(navigator, "mediaDevices", {
    getUserMedia: async () => {
      const track = Object.assign(new EventTarget(), {
        stop: mock(() => {}),
        getSettings: () => ({ width: 640, height: 480, frameRate: 30 }),
      });
      return { getTracks: () => [track], getVideoTracks: () => [track] };
    },
  });
  const controllers = Object.fromEntries(
    ["stalled", "healthy", "stopped"].map((name) => [name, new AbortController()]),
  );
  const errors: unknown[] = [];
  await Promise.all(
    Object.entries(controllers).map(([name, controller]) =>
      startBrowserCamera("1", name, "original", "", controller, (error) => errors.push(error)),
    ),
  );
  const peers = [...FakePeer.made];
  await Bun.sleep(3000);
  controllers.stopped!.abort();
  const stoppedAt = previews.stopped;
  await Bun.sleep(4500);
  expect(jpegs.stalled).toBeGreaterThan(5);
  expect(previews.stalled).toBeLessThan(8);
  expect(jpegs.healthy).toBeUndefined();
  expect(previews.healthy).toBeGreaterThan(5);
  expect(jpegs.stopped).toBeUndefined();
  expect(previews.stopped).toBe(stoppedAt!);
  expect(peers.filter((peer) => peer.connectionState === "closed")).toHaveLength(2);
  expect(FakePeer.made).toHaveLength(3);
  expect(errors).toEqual([]);
  for (const controller of Object.values(controllers)) controller.abort();
}, 12_000);
