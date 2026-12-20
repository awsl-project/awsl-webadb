import { nodeFetch } from "./node-transport";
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
  private playing = false;
  private retryAt = 0;
  private warmUntil = 0;
  private samples: { time: number; size: number }[] = [];

  constructor(
    readonly canvas: HTMLCanvasElement,
    readonly revision: number,
    private nodeId: string,
    private transportId: string,
    readonly displayId: number,
    id: string,
  ) {
    this.path = `/api/app-sessions/${id}`;
    this.stats = videoStats(canvas);
  }

  stop() {
    this.controller.abort();
    this.video?.abort();
    this.stats.h264 = false;
  }

  wake() {
    if (this.playing) return;
    this.idle = 0;
    this.next = 0;
  }

  private draw(image: ImageBitmap | VideoFrame, x?: number, y?: number) {
    const width = "width" in image ? image.width : image.displayWidth;
    const height = "height" in image ? image.height : image.displayHeight;
    const canvas = this.canvas;
    if (x === undefined || y === undefined) {
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
    } else if (this.frame === "0" || x + width > canvas.width || y + height > canvas.height) {
      throw new Error("画面区域无效");
    }
    const context = canvas.getContext("2d", { alpha: false });
    if (!context || context.isContextLost()) throw new Error("画布不可用");
    context.drawImage(image, x ?? 0, y ?? 0);
    this.stats.frames++;
  }

  private async startVideo() {
    const controller = new AbortController();
    this.video = controller;
    this.samples = [];
    let motion = performance.now();
    let rendered = 0;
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
      if (now - motion < 10_000) return;
      if (!this.playing) this.retryAt = now + 60_000;
      controller.abort();
    }, 1000);
    try {
      const { streamAppVideo } = await import("./app-video");
      await streamAppVideo(this.nodeId, this.transportId, this.displayId, this.path, controller.signal, frame => {
        this.draw(frame);
        rendered++;
        if (!this.playing) {
          motion = performance.now();
          this.playing = true;
          this.stats.h264 = true;
          this.next = 0;
        }
      }, size => {
        this.stats.bytes += size;
      });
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
    if (last && time - last.time > 500) this.samples = [];
    this.samples.push({ time, size });
    while (time - this.samples[0]!.time > 2000) this.samples.shift();
    const warm = time < this.warmUntil;
    if (this.samples.length < (warm ? 5 : 8)) return;
    const bytes = this.samples.reduce((total, sample) => total + sample.size, 0);
    if (bytes >= (warm ? 180_000 : 260_000)) void this.startVideo();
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
      const response = await nodeFetch(this.nodeId, this.path + "/screenshot?preview=1&since=" + since,
        { cache: "no-store", signal });
      if (!response.ok) throw new Error((await response.json()).message || "画面读取失败");
      if (response.status === 204) {
        if (signal.aborted || this.playing || this.frame !== since) return;
        this.stats.latency = performance.now() - start;
        this.next = start + Math.min(750, 125 * Math.floor(++this.idle / 3));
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
        if (!/^[0-9a-f]{1,16}(,\d{1,4},\d{1,4})?$/.test(header))
          throw new Error("画面帧信息无效");
        const [frame, x, y] = header.split(",");
        this.draw(bitmap, x === undefined ? undefined : +x, y === undefined ? undefined : +y);
        this.frame = frame;
        this.idle = 0;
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
