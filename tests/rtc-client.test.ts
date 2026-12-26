import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { DeliveryWatch, startBrowserCamera } from "../src/web/lib/browser-camera";
import { AppPreview } from "../src/web/lib/app-preview";
import { RtcViewer } from "../src/web/lib/rtc";
import { TouchGesture } from "../src/web/lib/touch-gesture";

/** Connects at once and never delivers media. */
class FakePeer extends EventTarget {
  static candidateAfter?: number;
  static made: FakePeer[] = [];
  bytes = 0;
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
    return new Map([["in", { type: "inbound-rtp", bytesReceived: this.bytes }]]);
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
      readable = new ReadableStream({ start: (controller) => void (video = controller) });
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

function webcam() {
  define(navigator, "mediaDevices", {
    getUserMedia: async () => {
      const track = Object.assign(new EventTarget(), {
        stop: mock(() => {}),
        getSettings: () => ({ width: 640, height: 480, frameRate: 30 }),
      });
      return { getTracks: () => [track], getVideoTracks: () => [track] };
    },
  });
}

let video: ReadableStreamDefaultController;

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

// These wait for real time limits, so they run side by side.
test("silent requests and frozen video fail in time, and a still picture does not", async () => {
  const abortedOffers: string[] = [];
  browser(async (url, init) => {
    if (url.includes("no-answer")) {
      init.signal!.addEventListener("abort", () => abortedOffers.push(url));
      return held(init);
    }
    if (!url.endsWith("/viewer")) return Response.json({ sdp: "answer", id: "viewer" });
    return url.includes("no-activation") && init.method === "POST"
      ? held(init)
      : new Response(null, { status: 204 });
  });
  const unanswered = async (node: string) => {
    const target = viewer(node);
    const failed = await play(target, new AbortController().signal).then(
      () => false,
      () => true,
    );
    return failed && target.closed;
  };
  const watched = async (node: string, bytesPerSecond: number, first = 0) => {
    const target = viewer(node);
    const peer = FakePeer.made.at(-1)!;
    const stop = new AbortController();
    const playing = play(target, stop.signal).then(
      () => false,
      () => true,
    );
    await Bun.sleep(30);
    peer.bytes += first;
    video.enqueue({ close() {} });
    const feed = setInterval(() => (peer.bytes += bytesPerSecond / 10), 100);
    await Bun.sleep(8500);
    clearInterval(feed);
    stop.abort();
    const failed = await playing;
    target.close();
    return failed;
  };
  const offer = unanswered("no-answer");
  const activation = unanswered("no-activation");
  const frozen = watched("frozen", 50_000);
  await Bun.sleep(60);
  const still = watched("still", 100);
  await Bun.sleep(60);
  // One large picture was shown, then the window went still.
  const large = watched("large", 0, 50_000);
  expect(await Promise.all([offer, activation, frozen, still, large])).toEqual([
    true, true, true, false, false,
  ]);
  expect(abortedOffers).toHaveLength(1);
}, 12_000);

test("video that arrives without a first picture switches to ADB, and an idle window does not", async () => {
  const adb: string[] = [];
  browser(async (url, init) => {
    if (url.endsWith("/video-server")) {
      adb.push(url.includes("moving") ? "moving" : "idle");
      return held(init);
    }
    return url.endsWith("/viewer")
      ? new Response(null, { status: 204 })
      : Response.json({ sdp: "answer", id: "viewer" });
  });
  Object.assign(window, {
    VideoDecoder: class {}, setInterval, setTimeout, location: new URL("http://localhost/"),
  });
  const start = (node: string, bytesPerSecond: number) => {
    const canvas = { style: {} } as HTMLCanvasElement;
    const preview = new AppPreview(canvas, 1, node, "1", 7, node);
    const internals = preview as unknown as {
      startVideo(): Promise<void>;
      viewer: RtcViewer;
      stats: { frames: number };
    };
    void internals.startVideo();
    const peer = FakePeer.made.at(-1)!;
    const feed = setInterval(() => (peer.bytes += bytesPerSecond / 10), 100);
    // A slow window: too few previews to call the path silent.
    const moves = setInterval(() => internals.stats.frames++, 2500);
    return () => {
      const closed = internals.viewer.closed;
      clearInterval(feed);
      clearInterval(moves);
      preview.stop();
      return closed;
    };
  };
  const moving = start("moving", 50_000);
  const idle = start("idle", 100);
  await Bun.sleep(12_000);
  expect(adb).toEqual(["moving"]);
  expect([moving(), idle()]).toEqual([true, false]);
}, 15_000);

test("a finger held through a reconnect starts again when it moves", async () => {
  const sockets: FakeSocket[] = [];
  class FakeSocket {
    static OPEN = 1;
    readyState = 1;
    bufferedAmount = 0;
    sent = 0;
    onmessage?: () => void;
    onclose?: () => void;
    constructor() {
      sockets.push(this);
    }
    send() {
      this.sent++;
    }
    close() {}
  }
  browser(async () => Response.json({}));
  define(globalThis, "WebSocket", FakeSocket);
  define(globalThis, "location", new URL("http://localhost/"));
  Object.assign(window, { location, setTimeout: (work: () => void) => setTimeout(work, 5) });
  const preview = new AppPreview({} as HTMLCanvasElement, 1, "local", "1", 0, "session");
  sockets[0]!.onmessage!();
  const requests: number[] = [];
  const gesture = new TouchGesture(
    10, 10, 0,
    (...touch) => preview.touch(...touch),
    (action) => void requests.push(action),
  );
  expect(sockets[0]!.sent).toBe(1);
  sockets[0]!.readyState = 3;
  sockets[0]!.onclose!();
  await Bun.sleep(20);
  sockets[1]!.onmessage!();
  gesture.move(10, 100, 1);
  gesture.move(10, 200, 2);
  gesture.end(false, 10, 200, 3);
  expect(requests).toEqual([0, 2, 1]);
  expect(sockets[1]!.sent).toBe(0);
  // The next gesture uses the new connection.
  new TouchGesture(1, 1, 4, (...touch) => preview.touch(...touch), () => {});
  expect(sockets[1]!.sent).toBe(1);
  preview.stop();
});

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
    if (!url.includes("/frame"))
      return Response.json(init.method === "POST" ? {} : { frames: 0 });
    if (producer === "failing" && new Headers(init.headers).get("Content-Type") !== "image/jpeg")
      throw new TypeError("preview failed");
    const jpeg = new Headers(init.headers).get("Content-Type") === "image/jpeg";
    const counts = jpeg ? jpegs : previews;
    counts[producer] = (counts[producer] ?? 0) + 1;
    return Response.json({ frames: producer.startsWith("healthy") ? ++frames : 0 });
  });
  webcam();
  const controllers = Object.fromEntries(
    ["stalled", "healthy", "stopped", "failing"].map((name) => [name, new AbortController()]),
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
  expect(jpegs.failing).toBeGreaterThan(5);
  expect(jpegs.healthy).toBeUndefined();
  expect(previews.healthy).toBeGreaterThan(5);
  expect(jpegs.stopped).toBeUndefined();
  expect(previews.stopped).toBe(stoppedAt!);
  expect(peers.filter((peer) => peer.connectionState === "closed")).toHaveLength(3);
  expect(FakePeer.made).toHaveLength(4);
  expect(errors).toEqual([]);
  for (const controller of Object.values(controllers)) controller.abort();
}, 12_000);

test("webcam H.264 over HTTP falls back to JPEG when the encoder or the phone refuses it", async () => {
  const jpegs: Record<string, number> = {};
  const batches: Record<string, number> = {};
  browser(async (url, init) => {
    const headers = new Headers(init.headers);
    const producer = headers.get("X-Source-Id") ?? "";
    if (!url.includes("/frame")) return Response.json({});
    const jpeg = headers.get("Content-Type") === "image/jpeg";
    const counts = jpeg ? jpegs : batches;
    const count = (counts[producer] = (counts[producer] ?? 0) + 1);
    if (jpeg) return Response.json({ frames: count });
    // "refused" never takes a picture; "recovering" loses some but always resumes.
    return Response.json(
      producer === "refused"
        ? { frames: 3, keyframe: true }
        : { frames: Math.floor(count / 4), keyframe: count % 4 !== 0 },
    );
  });
  define(globalThis, "RTCPeerConnection", undefined);
  Object.assign(window, { MediaStreamTrackProcessor: undefined });
  webcam();
  define(globalThis, "VideoFrame", class {
    close() {}
  });
  let broken = false;
  define(globalThis, "VideoEncoder", class {
    static isConfigSupported = async (config: object) => ({ supported: true, config });
    state = "unconfigured";
    encodeQueueSize = 0;
    constructor(private init: { output: (chunk: object) => void }) {}
    configure() {
      if (broken) throw new TypeError("no encoder");
      this.state = "configured";
    }
    encode(_frame: object, { keyFrame }: { keyFrame: boolean }) {
      this.init.output({ type: keyFrame ? "key" : "delta", byteLength: 4, copyTo() {} });
    }
    close() {
      this.state = "closed";
    }
  });
  const errors: unknown[] = [];
  const open = async (name: string) => {
    const controller = new AbortController();
    await startBrowserCamera("1", name, "original", "", controller, (error) => errors.push(error));
    return controller;
  };
  const working = [await open("refused"), await open("recovering")];
  broken = true;
  const controllers = [...working, await open("broken")];
  await Bun.sleep(500);
  expect(jpegs.broken).toBeGreaterThan(5);
  expect(batches.broken).toBeUndefined();
  expect(jpegs.refused).toBeUndefined();
  await Bun.sleep(6500);
  expect(jpegs.refused).toBeGreaterThan(5);
  expect(jpegs.recovering).toBeUndefined();
  expect(batches.recovering).toBeGreaterThan(20);
  expect(controllers.map(({ signal }) => signal.aborted)).toEqual([false, false, false]);
  expect(errors).toEqual([]);
  for (const controller of controllers) controller.abort();
  const sent = jpegs.broken;
  await Bun.sleep(100);
  expect(jpegs.broken).toBe(sent!);
}, 12_000);
