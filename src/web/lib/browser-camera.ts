import {
  browserCameraSize,
  encodeVideoBatch,
  VIDEO_CONTENT_TYPE,
  VIDEO_DELTA,
  VIDEO_KEY,
  VIDEO_PREVIEW,
  type CameraAspect,
} from "../../shared/camera-formats";
import { LOCAL_NODE_ID } from "../../shared/nodes";
import { sessionRequest } from "./app-sessions";
import { nodeFetch } from "./node-transport";
import { roundTrip, rtcAvailable, rtcFailed, sendRtcCamera } from "./rtc";

/** Round trip measured by this browser for the webcam it is sending. */
export const webcamLatency: {
  producerId?: string;
  milliseconds?: number;
  /** HTTP replies arrive after the phone confirmed the frame; WebRTC only covers the network. */
  includesPhone?: boolean;
} = {};

export const cameraStopRequested = Symbol("camera stop requested");

// H.264 follows the camera's own frames up to this rate, which matches the
// virtual camera. JPEG costs more per frame, so its timer stays at 30 fps.
const maxFps = 60;
const jpegFps = 30;

interface TrackProcessor {
  readable: ReadableStream<VideoFrame>;
}
type TrackProcessorConstructor = new (init: {
  track: MediaStreamTrack;
  maxBufferSize?: number;
}) => TrackProcessor;

/** Picks a low-latency H.264 encoder config, or undefined to fall back to JPEG. */
async function h264Config(width: number, height: number, fps: number) {
  if (typeof VideoEncoder === "undefined" || typeof VideoFrame === "undefined")
    return undefined;
  const bitrate = Math.min(
    fps > 30 ? 10_000_000 : 6_000_000,
    Math.max(1_500_000, Math.round(width * height * fps * 0.1)),
  );
  // Level 4.0 covers up to 1280 x 1280 at 30 fps, 4.2 at 60. Baseline first: no B-frames.
  const level = fps > 30 ? "2A" : "28";
  for (const profile of ["42E0", "4D00", "6400"])
    for (const hardwareAcceleration of [
      "prefer-hardware",
      "no-preference",
    ] as const) {
      const config: VideoEncoderConfig = {
        codec: `avc1.${profile}${level}`,
        width,
        height,
        bitrate,
        framerate: fps,
        latencyMode: "realtime",
        hardwareAcceleration,
        avc: { format: "annexb" },
      };
      try {
        if ((await VideoEncoder.isConfigSupported(config)).supported)
          return config;
      } catch {
        // Try the next profile.
      }
    }
  return undefined;
}

const STALL_MS = 5_000;

/** Notices that the phone stopped receiving pictures although the webcam still produces them. */
export class DeliveryWatch {
  private frames?: number;
  private sourceTime?: number;
  private since = performance.now();

  /** `frames` counts pictures on the phone, `sourceTime` is the playback time of the webcam. */
  stalled(
    frames: number | undefined,
    sourceTime: number | undefined,
    now = performance.now(),
  ) {
    const idle = sourceTime !== undefined && sourceTime === this.sourceTime;
    if (frames === undefined || frames !== this.frames || idle) this.since = now;
    this.frames = frames;
    this.sourceTime = sourceTime;
    return now - this.since >= STALL_MS;
  }
}

export async function startBrowserCamera(
  transportId: string,
  producerId: string,
  aspect: CameraAspect,
  facingMode: string,
  controller: AbortController,
  report: (error: unknown) => void,
  nodeId = LOCAL_NODE_ID,
) {
  if (!navigator.mediaDevices?.getUserMedia)
    throw new Error("请通过 HTTPS 或本机 localhost 打开支持摄像头的浏览器");
  const { signal } = controller;
  const query = "?transportId=" + encodeURIComponent(transportId);
  const path = "/api/system-camera";
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  let stream: MediaStream | undefined;
  let registered = false;
  let timer: ReturnType<typeof setTimeout>;
  const release = () => {
    if (!registered) return;
    registered = false;
    void nodeFetch(nodeId, path + query, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ producerId }),
      keepalive: true,
    }).catch(() => {});
  };
  signal.addEventListener(
    "abort",
    () => {
      clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
      video.srcObject = null;
      if (signal.reason !== cameraStopRequested) release();
    },
    { once: true },
  );

  try {
    const acquire = navigator.mediaDevices
      .getUserMedia({
        video: {
          // Both dimensions, so a camera never trades resolution for 60 fps.
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: maxFps },
          ...(facingMode && { facingMode: { ideal: facingMode } }),
        },
        audio: false,
      })
      .then((media) => {
        if (signal.aborted) media.getTracks().forEach((track) => track.stop());
        return media;
      });
    stream = await Promise.race([
      acquire,
      new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        }),
      ),
    ]);
    signal.throwIfAborted();
    stream.getVideoTracks()[0].addEventListener(
      "ended",
      () => {
        report(new Error("本机摄像头已断开"));
        controller.abort();
      },
      { once: true },
    );
    video.srcObject = stream;
    await video.play();
    signal.throwIfAborted();
    const sourceWidth = video.videoWidth;
    const sourceHeight = video.videoHeight;
    const canvas = document.createElement("canvas");
    Object.assign(canvas, browserCameraSize(aspect, sourceWidth, sourceHeight));
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) throw new Error("浏览器无法生成摄像头画面");

    try {
      await sessionRequest(
        path + query,
        "POST",
        {
          producerId,
          sourceKind: "webcam",
          sourceName: "本机摄像头",
          aspect,
          sourceWidth,
          sourceHeight,
        },
        nodeId,
      );
    } finally {
      // A missing response can still mean the server accepted this producer.
      registered = true;
      if (signal.aborted) release();
    }
    if (signal.aborted) return;

    const fail = (error: unknown) => {
      if (!signal.aborted) report(error);
      controller.abort();
    };
    const schedule = (work: () => Promise<void>, startedAt: number) => {
      if (!signal.aborted)
        timer = setTimeout(
          () => void work().catch(fail),
          Math.max(0, 1000 / jpegFps - (performance.now() - startedAt)),
        );
    };
    const draw = (frame?: VideoFrame) => {
      // A frame whose size differs from the element is rotated or changing size.
      const source =
        frame?.displayWidth === video.videoWidth &&
        frame.displayHeight === video.videoHeight
          ? frame
          : video;
      const scale = Math.min(
        canvas.width / video.videoWidth,
        canvas.height / video.videoHeight,
      );
      const w = video.videoWidth * scale;
      const h = video.videoHeight * scale;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(
        source,
        (canvas.width - w) / 2,
        (canvas.height - h) / 2,
        w,
        h,
      );
    };
    const jpeg = (quality: number) =>
      new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (blob) =>
            blob ? resolve(blob) : reject(new Error("摄像头帧编码失败")),
          "image/jpeg",
          quality,
        );
      });
    const measure = (milliseconds?: number, includesPhone = false) =>
      Object.assign(webcamLatency, { producerId, milliseconds, includesPhone });
    measure();
    const post = async (body: Blob, type: string, previewOnly = false) => {
      const startedAt = performance.now();
      const response = await nodeFetch(nodeId, path + "/frame" + query, {
        method: "POST",
        headers: { "Content-Type": type, "X-Source-Id": producerId },
        body,
        redirect: "error",
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(previewOnly ? 5_000 : 15_000),
        ]),
      });
      if (response.status === 409) {
        controller.abort();
        return undefined;
      }
      const result = (await response.json()) as {
        message?: string;
        keyframe?: boolean;
        frames?: number;
      };
      if (!response.ok) throw new Error(result.message || "摄像头推流失败");
      // The phone does not see a preview, so it says nothing about the delay.
      if (!previewOnly) measure(performance.now() - startedAt, true);
      return result;
    };

    let overRtc = false;
    // Fallback: one JPEG per frame, sent one at a time.
    const sendJpeg = async () => {
      const startedAt = performance.now();
      draw();
      const frame = await jpeg(0.8);
      signal.throwIfAborted();
      if (!(await post(frame, "image/jpeg"))) return;
      schedule(sendJpeg, startedAt);
    };

    const track = stream.getVideoTracks()[0];
    if (rtcAvailable(nodeId)) {
      let previews: ReturnType<typeof setInterval> | undefined;
      try {
        const { pc, lost } = await sendRtcCamera(
          nodeId,
          path + "/rtc" + query,
          producerId,
          track,
          signal,
        );
        overRtc = true;
        let busy = false;
        const fallBack = (error: unknown) => {
          if (signal.aborted || !overRtc) return;
          console.warn("WebRTC 摄像头推流中断，改用 HTTP", error);
          clearInterval(previews);
          overRtc = false;
          pc.close();
          rtcFailed(nodeId);
          return sendOverHttp();
        };
        const progress = new DeliveryWatch();
        // The panel still shows a small JPEG; a 409 also tells us another source took over.
        previews = setInterval(() => {
          void roundTrip(pc)
            .then((time) => {
              if (overRtc && !signal.aborted) measure(time);
            })
            .catch(() => undefined);
          if (busy) return;
          busy = true;
          draw();
          void jpeg(0.6)
            .then((blob) => blob.arrayBuffer())
            .then((buffer) =>
              post(
                new Blob([
                  encodeVideoBatch([
                    { kind: VIDEO_PREVIEW, bytes: new Uint8Array(buffer) },
                  ]),
                ]),
                VIDEO_CONTENT_TYPE,
                true,
              ),
            )
            // A failing preview says nothing about the video, so ask for the count alone.
            .catch(async () => {
              const state = await nodeFetch(nodeId, path + query, {
                cache: "no-store",
                signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
              });
              if (!state.ok) throw new Error("无法读取摄像头状态");
              return (await state.json()) as { frames?: number };
            })
            .then((result) => {
              // The connection can stay up while no complete picture gets through.
              if (result && progress.stalled(result.frames, video.currentTime))
                return fallBack(new Error("手机没有收到画面"))?.catch(fail);
            })
            .catch(() => undefined)
            .finally(() => {
              busy = false;
            });
        }, 1000);
        signal.addEventListener("abort", () => clearInterval(previews), {
          once: true,
        });
        void lost
          .catch(fallBack)
          .catch(fail);
        return;
      } catch (error) {
        clearInterval(previews);
        overRtc = false;
        if (signal.aborted) return;
        console.warn("WebRTC 摄像头推流不可用，改用 HTTP", error);
        rtcFailed(nodeId);
      }
    }
    await sendOverHttp();

    // Hoisted: also the way back when a WebRTC connection is lost later.
    async function sendOverHttp() {
      const fps = Math.min(
        maxFps,
        Math.max(15, Math.round(track.getSettings().frameRate || jpegFps)),
      );
      const config = await h264Config(canvas.width, canvas.height, fps);
      signal.throwIfAborted();
      if (!config) {
        await sendJpeg();
        return;
      }

      // Preferred: hardware H.264 through WebCodecs. Encoding never waits for the
      // network; chunks queue up and go out in ordered batches.
      let fallenBack = false;
      const pending: { kind: number; bytes: Uint8Array }[] = [];
      let preview: { kind: number; bytes: Uint8Array } | undefined;
      let sending = false;
      let needKey = true;
      let waitingKey = false;
      let keyAt = -Infinity;
      let encodedAt = -Infinity;
      let heartbeat: ReturnType<typeof setInterval>;
      let previewAt = -Infinity;
      let refused = new DeliveryWatch();
      const fallback = (error: unknown) => {
        if (fallenBack || signal.aborted) return;
        fallenBack = true;
        console.warn("H.264 摄像头推流不可用，改用 JPEG", error);
        clearTimeout(timer);
        clearInterval(heartbeat);
        if (encoder.state !== "closed") encoder.close();
        pending.length = 0;
        void sendJpeg().catch(fail);
      };
      const flush = async () => {
        if (sending || fallenBack || signal.aborted || !pending.length) return;
        sending = true;
        try {
          if (pending.length > Math.max(8, fps / 4)) {
            // The link is slower than the encoder: drop the backlog and restart
            // from a key frame instead of building latency.
            pending.length = 0;
            needKey = waitingKey = true;
            return;
          }
          const units = pending.splice(0);
          if (preview) units.push(preview);
          preview = undefined;
          const result = await post(
            new Blob([encodeVideoBatch(units)]),
            VIDEO_CONTENT_TYPE,
          );
          if (result?.keyframe) {
            needKey = waitingKey = true;
            // One new key frame normally helps; a decoder that takes none never recovers.
            if (refused.stalled(result.frames, undefined))
              throw new Error("手机无法解码 H.264 画面");
          } else refused = new DeliveryWatch();
        } catch (error) {
          fallback(error);
        } finally {
          sending = false;
          if (pending.length) void flush();
        }
      };
      const encoder = new VideoEncoder({
        output: (chunk) => {
          const key = chunk.type === "key";
          if (waitingKey && !key) return;
          if (key) waitingKey = false;
          const bytes = new Uint8Array(chunk.byteLength);
          chunk.copyTo(bytes);
          pending.push({ kind: key ? VIDEO_KEY : VIDEO_DELTA, bytes });
          void flush();
        },
        error: fallback,
      });
      signal.addEventListener(
        "abort",
        () => {
          clearInterval(heartbeat);
          if (encoder.state !== "closed") encoder.close();
        },
        { once: true },
      );
      try {
        encoder.configure(config);
      } catch (error) {
        // Supported on paper, but the browser could not set the encoder up.
        fallback(error);
        return;
      }
      const encode = (source?: VideoFrame) => {
        if (fallenBack || signal.aborted || encoder.encodeQueueSize > 2) return;
        const now = performance.now();
        encodedAt = now;
        draw(source);
        const frame = new VideoFrame(canvas, {
          timestamp: Math.round(now * 1000),
        });
        const keyFrame = needKey || now - keyAt >= 2000;
        if (keyFrame) keyAt = now;
        needKey = false;
        try {
          encoder.encode(frame, { keyFrame });
        } finally {
          frame.close();
        }
        if (now - previewAt < 1000) return;
        previewAt = now;
        void jpeg(0.6)
          .then((blob) => blob.arrayBuffer())
          .then((buffer) => {
            preview = { kind: VIDEO_PREVIEW, bytes: new Uint8Array(buffer) };
          })
          .catch(() => undefined);
      };
      // Encode once per real camera frame. The track processor also keeps running
      // in a background tab, where video frame callbacks stop.
      const followVideo = () => {
        if (fallenBack || signal.aborted) return;
        if (!("requestVideoFrameCallback" in video)) {
          timer = setInterval(encodeSafely, 1000 / fps);
          return;
        }
        const next = () => {
          if (fallenBack || signal.aborted) return;
          encodeSafely();
          video.requestVideoFrameCallback(next);
        };
        video.requestVideoFrameCallback(next);
      };
      const followTrack = async (Processor: TrackProcessorConstructor) => {
        const reader = new Processor({ track, maxBufferSize: 1 }).readable.getReader();
        try {
          while (!fallenBack && !signal.aborted) {
            const { value, done } = await reader.read();
            if (done) return;
            try {
              encodeSafely(value);
            } finally {
              value.close();
            }
          }
        } finally {
          void reader.cancel().catch(() => undefined);
        }
      };
      const encodeSafely = (source?: VideoFrame) => {
        try {
          encode(source);
        } catch (error) {
          fallback(error);
        }
      };
      encodeSafely();
      // A camera that stops delivering frames still has to keep the source alive.
      heartbeat = setInterval(() => {
        if (performance.now() - encodedAt >= 1000) encodeSafely();
      }, 500);
      const Processor = (
        window as { MediaStreamTrackProcessor?: TrackProcessorConstructor }
      ).MediaStreamTrackProcessor;
      if (Processor) void followTrack(Processor).catch(followVideo);
      else followVideo();
    }
  } catch (error) {
    if (signal.aborted) return;
    controller.abort();
    if (error instanceof DOMException) {
      if (error.name === "NotAllowedError")
        throw new Error("摄像头访问被拒绝，请检查网站的摄像头权限");
      if (error.name === "NotFoundError")
        throw new Error("未找到可用的本机摄像头");
      if (error.name === "NotReadableError")
        throw new Error("无法读取本机摄像头，请检查设备连接和占用情况");
    }
    throw error;
  }
}
