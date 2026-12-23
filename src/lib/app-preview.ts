import type { AppVideoMode } from "../../shared/app-video";
import { LOCAL_NODE_ID } from "../../shared/nodes";
import { touchPacket } from "../../shared/touch";
import { toWebSocketUrl } from "./adb-server-websocket";
import { isMeshNodeRelayed, nodeFetch } from "./node-transport";
import { RtcViewer, rtcAvailable } from "./rtc";
import { videoStats, type VideoStats } from "./video-stats";

export class AppPreview {
  private readonly controller = new AbortController();
  private readonly stats: VideoStats;
  private readonly path: string;
  private frame = "0";
  private reading = false;
  private idle = 0;
  private next = 0;
  private video?: AbortController;
  private viewer?: RtcViewer;
  private playing = false;
  private retryAt = 0;
  private input?: WebSocket;
  private inputReady = false;
  /** The connection that has the finger down; another one knows nothing about this gesture. */
  private gestureInput?: WebSocket;
  private inputTimer = 0;
  private warmUntil = 0;
  private samples: { time: number; size: number }[] = [];

  constructor(
    readonly canvas: HTMLCanvasElement,
    readonly revision: number,
    private nodeId: string,
    private transportId: string,
    readonly displayId: number,
    private id: string,
    readonly videoMode: AppVideoMode = "auto",
  ) {
    this.path = `/api/app-sessions/${id}`;
    this.stats = videoStats(canvas);
    this.connectInput();
  }

  stop() {
    this.controller.abort();
    this.video?.abort();
    this.viewer?.close();
    this.stats.h264 = false;
    clearTimeout(this.inputTimer);
    this.input?.close();
  }

  /** Touches have their own connection; remote nodes keep using one request per touch. */
  private connectInput() {
    if (this.nodeId !== LOCAL_NODE_ID) return;
    const input = new WebSocket(toWebSocketUrl(`/ws/touch?sessionId=${this.id}`));
    this.input = input;
    input.onmessage = () => {
      this.inputReady = true;
    };
    input.onclose = () => {
      this.inputReady = false;
      if (!this.controller.signal.aborted)
        this.inputTimer = window.setTimeout(() => this.connectInput(), 3000);
    };
  }

  /** Returns false when the caller has to send this touch as a request. */
  touch(action: number, x: number, y: number, time: number) {
    // A finger that moves is about to move the picture. Far away, waiting for proof costs seconds.
    if (action === 2 || (action === 0 && (this.stats.latency ?? 0) > 60)) this.expectMotion();
    const { input } = this;
    if (action === 0) this.gestureInput = input;
    if (!input || input !== this.gestureInput || !this.inputReady || input.readyState !== WebSocket.OPEN)
      return false;
    this.wake();
    // On a stalled link newer positions replace the ones that could not leave.
    if (action !== 2 || input.bufferedAmount < 1000) input.send(touchPacket(action, time, x, y));
    return true;
  }

  /** Starts video before the picture moves. */
  expectMotion() {
    if (this.video || !this.displayId || !window.VideoDecoder || this.controller.signal.aborted ||
        performance.now() < this.retryAt) return;
    void this.startVideo();
  }

  wake() {
    if (this.playing) return;
    this.idle = 0;
    this.next = 0;
  }

  private draw(image: ImageBitmap | VideoFrame, patch: string[] = []) {
    const width = "width" in image ? image.width : image.displayWidth;
    const height = "height" in image ? image.height : image.displayHeight;
    const canvas = this.canvas;
    const context = canvas.getContext("2d", { alpha: false });
    if (!context || context.isContextLost?.()) throw new Error("画布不可用");
    if (patch.length && this.frame === "0") throw new Error("缺少画面基准帧");
    if (patch[0] === "t") {
      const blocks: [number, number, number, number, number][] = [];
      let row = 0;
      for (let i = 1; i < patch.length; i += 4) {
        const x = +patch[i], y = +patch[i + 1], w = +patch[i + 2], h = +patch[i + 3];
        if (!w || !h || w > width || h > 64 || x + w > canvas.width || y + h > canvas.height)
          throw new Error("画面分块无效");
        blocks.push([row, x, y, w, h]);
        row += (h + 15) & ~15;
      }
      if (width > 64 || row !== height) throw new Error("画面分块尺寸无效");
      for (const [offset, x, y, w, h] of blocks)
        context.drawImage(image, 0, offset, w, h, x, y, w, h);
    } else if (patch.length) {
      const [x, y] = patch.map(Number);
      if (x + width > canvas.width || y + height > canvas.height) throw new Error("画面区域无效");
      context.drawImage(image, x, y);
    } else {
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      context.drawImage(image, 0, 0);
    }
    this.stats.tiles = patch[0] === "t" ? (patch.length - 1) / 4 : 0;
    this.stats.frames++;
  }

  /** Connects ahead of time, so video starts as soon as the picture moves. */
  private prepare() {
    if (this.viewer && !this.viewer.closed) return;
    this.viewer = undefined;
    if (!this.displayId || !window.VideoDecoder || this.controller.signal.aborted || !rtcAvailable(this.nodeId)) return;
    this.viewer = new RtcViewer(this.nodeId, this.path + "/rtc", this.canvas, this.stats.latency, this.videoMode);
  }

  private async startVideo() {
    const controller = new AbortController();
    this.video = controller;
    this.samples = [];
    this.prepare();
    let motion = performance.now();
    let rendered = 0;
    const previews = this.stats.frames;
    const resume = () => {
      if (!this.playing || this.controller.signal.aborted) return;
      this.playing = false;
      this.stats.h264 = false;
      this.frame = "0";
      this.warmUntil = performance.now() + 60_000;
      this.wake();
    };
    controller.signal.addEventListener("abort", resume, { once: true });
    const timeout = window.setInterval(() => {
      const now = performance.now();
      if (rendered >= 4) motion = now;
      rendered = 0;
      // Before the first picture, leave time to give up on WebRTC and then connect over ADB.
      if (now - motion < (this.playing ? 10_000 : 25_000)) return;
      // Video that never came although the window kept moving; a window that went still is fine.
      if (!this.playing && this.stats.frames - previews >= 15) this.retryAt = now + 60_000;
      controller.abort();
    }, 1000);
    try {
      const { streamAppVideo } = await import("./app-video");
      await streamAppVideo(this.nodeId, this.transportId, this.displayId, this.path, controller.signal, frame => {
        // Without a frame, the video element is already showing the picture.
        if (frame) this.draw(frame);
        else {
          this.stats.tiles = 0;
          this.stats.frames++;
        }
        rendered++;
        this.stats.transport = this.viewer && !this.viewer.closed ? "WebRTC" : "ADB";
        if (!this.playing) {
          motion = performance.now();
          this.playing = true;
          this.stats.h264 = true;
          this.next = 0;
        }
      }, size => {
        this.stats.bytes += size;
      }, () => this.stats.frames, this.viewer, this.videoMode);
    } catch {
      if (!controller.signal.aborted) this.retryAt = performance.now() + 60_000;
    } finally {
      clearInterval(timeout);
      resume();
      this.video = undefined;
    }
  }

  private sample(time: number, size: number) {
    if (this.video || !this.displayId || !window.VideoDecoder || time < this.retryAt) return;
    const last = this.samples.at(-1);
    // Each picture waits for a round trip, so a distant phone gives few samples however fast it moves.
    const latency = this.stats.latency ?? 0;
    if (last && time - last.time > Math.max(500, latency * 2)) this.samples = [];
    this.samples.push({ time, size });
    while (time - this.samples[0]!.time > Math.max(2000, latency * 6)) this.samples.shift();
    const warm = time < this.warmUntil;
    const bytes = this.samples.reduce((total, sample) => total + sample.size, 0);
    // Back-to-back large updates are motion: switch within half a second.
    const recent = this.samples.filter(sample => time - sample.time <= 500);
    const burst = recent.length >= 4 &&
      recent.reduce((total, sample) => total + sample.size, 0) >= (warm ? 45_000 : 65_000);
    const sustained = this.samples.length >= 12 && bytes >= 160_000;
    const heavy = this.samples.length >= (warm ? 5 : 8) && bytes >= (warm ? 180_000 : 260_000);
    // Three changes in a row, each fetched as soon as the last arrived.
    const distant = latency > 100 && this.samples.length >= 3 &&
      this.samples.slice(-3).reduce((total, sample) => total + sample.size, 0) >= 30_000;
    if (burst || sustained || heavy || distant) void this.startVideo();
  }

  async read() {
    const start = performance.now();
    if (this.reading || (start < this.next && !(this.playing && this.stats.debug && this.next - start > 5000))) return;
    const signal = this.playing ? this.video!.signal : this.controller.signal;
    this.reading = true;
    try {
      if (this.playing) {
        this.next = start + (this.stats.debug ? 5000 : 60_000);
        const response = await nodeFetch(this.nodeId, this.path + "/ping", { cache: "no-store", signal });
        if (!response.ok) this.video?.abort();
        this.stats.latency = performance.now() - start;
        return;
      }
      const since = this.frame;
      const response = await nodeFetch(this.nodeId, this.path + "/screenshot?preview=1&tiles=1&since=" + since,
        { cache: "no-store", signal });
      if (!response.ok) throw new Error((await response.json()).message || "画面读取失败");
      if (response.status === 204) {
        if (signal.aborted || this.playing || this.frame !== since) return;
        this.stats.latency = performance.now() - start;
        // An unchanged poll is a tiny 204, so direct links keep reacting quickly.
        this.next = start + Math.min(isMeshNodeRelayed(this.nodeId) ? 750 : 250, 125 * Math.floor(++this.idle / 3));
        return;
      }
      const blob = await response.blob();
      this.stats.bytes += blob.size;
      this.stats.latency = performance.now() - start;
      if (signal.aborted || this.playing) return;
      const bitmap = await createImageBitmap(blob);
      try {
        if (signal.aborted || this.playing || this.frame !== since || !this.canvas.isConnected) return;
        const header = response.headers.get("x-webadb-frame") ?? "0";
        if (!/^[0-9a-f]{1,16}(?:,\d{1,4},\d{1,4}|,t(?:(?:,\d{1,4}){4}){1,64})?$/.test(header))
          throw new Error("画面帧信息无效");
        const [frame, ...patch] = header.split(",");
        this.draw(bitmap, patch);
        this.frame = frame;
        this.idle = 0;
        this.prepare();
      } finally {
        bitmap.close();
      }
      this.sample(start, blob.size);
      return true;
    } catch (error) {
      if (signal.aborted || this.playing) return;
      this.frame = "0";
      throw error;
    } finally {
      this.reading = false;
    }
  }
}
