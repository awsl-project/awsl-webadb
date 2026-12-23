import type { AppVideoMode } from "../../shared/app-video";
import { DEFAULT_ICE_SERVERS } from "../../shared/mesh/protocol";
import { nodeFetch } from "./node-transport";
import { videoStats } from "./video-stats";

// ICE and DTLS take several round trips; mobile links can need half a second for each.
const CONNECT_TIMEOUT_MS = 6_000;
/** Mobile networks can take most of a second to answer a STUN request. */
const GATHER_TIMEOUT_MS = 1_500;
const OFFER_TIMEOUT_MS = 8_000;
const REQUEST_TIMEOUT_MS = 5_000;
/** Long enough for a slow link to repair the picture with a new key frame. */
const FROZEN_MS = 5_000;
/** The first key frame is large. The caller stops waiting after 25 s and still has to try ADB. */
const FIRST_PICTURE_MS = 8_000;
const RETRY_AFTER_MS = 5 * 60_000;
const failedNodes = new Map<string, number>();

/** WebRTC needs a direct UDP path; skip nodes where it recently failed. */
export function rtcAvailable(nodeId: string) {
  return (
    typeof RTCPeerConnection !== "undefined" &&
    performance.now() >= (failedNodes.get(nodeId) ?? -Infinity)
  );
}

export function rtcFailed(nodeId: string) {
  failedNodes.set(nodeId, performance.now() + RETRY_AFTER_MS);
}

function preferH264(transceiver: RTCRtpTransceiver) {
  const codecs = (RTCRtpReceiver.getCapabilities("video")?.codecs ?? []).filter(
    (codec) =>
      codec.mimeType === "video/rtx" ||
      (codec.mimeType === "video/H264" &&
        /packetization-mode=1/.test(codec.sdpFmtpLine ?? "") &&
        /profile-level-id=42e0/i.test(codec.sdpFmtpLine ?? "")),
  );
  if (!codecs.some((codec) => codec.mimeType === "video/H264"))
    throw new Error("浏览器的 WebRTC 不支持 H.264");
  transceiver.setCodecPreferences(codecs);
}

/** Exchanges one offer and answer over the node API and waits for the media path. */
async function connect(
  pc: RTCPeerConnection,
  nodeId: string,
  path: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  answered?: (id?: string) => void,
  latency?: number,
  mode?: AppVideoMode,
) {
  await pc.setLocalDescription(await pc.createOffer());
  if (pc.iceGatheringState !== "complete")
    await new Promise<void>((resolve) => {
      // Candidates travel inside the offer and none can follow. One public address is enough.
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, GATHER_TIMEOUT_MS);
      signal.addEventListener("abort", done, { once: true });
      pc.addEventListener("icecandidate", ({ candidate }) => {
        if (candidate && / typ srflx/.test(candidate.candidate)) done();
      });
      pc.addEventListener("icegatheringstatechange", () => {
        if (pc.iceGatheringState === "complete") done();
      });
    });
  signal.throwIfAborted();
  const response = await nodeFetch(nodeId, path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ sdp: pc.localDescription!.sdp, latency, mode }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(OFFER_TIMEOUT_MS)]),
  });
  const result = (await response.json().catch(() => ({}))) as {
    sdp?: string;
    id?: string;
    message?: string;
  };
  if (!response.ok || !result.sdp)
    throw new Error(result.message || "WebRTC 协商失败");
  answered?.(result.id);
  await pc.setRemoteDescription({ type: "answer", sdp: result.sdp });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("WebRTC 直连超时")),
      CONNECT_TIMEOUT_MS,
    );
    const check = () => {
      if (pc.connectionState === "connected") resolve();
      else if (pc.connectionState === "failed" || signal.aborted)
        reject(new Error("WebRTC 直连失败"));
      else return;
      clearTimeout(timer);
    };
    pc.addEventListener("connectionstatechange", check);
    signal.addEventListener("abort", check, { once: true });
    check();
  });
}

function untilClosed(pc: RTCPeerConnection, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
    let timer: ReturnType<typeof setTimeout>;
    pc.addEventListener("connectionstatechange", () => {
      clearTimeout(timer);
      if (pc.connectionState === "failed" || pc.connectionState === "closed")
        reject(new Error("WebRTC 连接已断开"));
      else if (pc.connectionState === "disconnected")
        timer = setTimeout(() => reject(new Error("WebRTC 连接已断开")), 3000);
    });
  });
}

/**
 * Lays a video exactly over a canvas, so the browser shows each frame itself. Copying frames from a
 * video element into the canvas would show them one screen refresh later.
 */
function coverCanvas(video: HTMLVideoElement, canvas: HTMLCanvasElement) {
  Object.assign(video.style, {
    position: "absolute",
    margin: "0",
    maxWidth: "none",
    maxHeight: "none",
    objectFit: "contain",
    pointerEvents: "none",
    opacity: "0",
  });
  video.ariaHidden = "true";
  canvas.after(video);
  const stats = videoStats(canvas);
  stats.video = video;
  const place = () => {
    const parent = canvas.offsetParent;
    let left = canvas.offsetLeft;
    let top = canvas.offsetTop;
    if (parent) {
      const outer = parent.getBoundingClientRect();
      const inner = canvas.getBoundingClientRect();
      // Offsets are whole pixels; the exact place keeps text from jumping when the picture switches.
      // An animated window is scaled for a moment, and then only the offsets are right.
      const x = inner.left - outer.left - parent.clientLeft;
      const y = inner.top - outer.top - parent.clientTop;
      if (Math.abs(x - left) <= 1 && Math.abs(y - top) <= 1) [left, top] = [x, y];
    }
    video.style.left = `${left}px`;
    video.style.top = `${top}px`;
    video.style.width = `${canvas.offsetWidth}px`;
    video.style.height = `${canvas.offsetHeight}px`;
  };
  place();
  const observer = new ResizeObserver(place);
  observer.observe(canvas);
  if (canvas.parentElement) observer.observe(canvas.parentElement);
  return () => {
    observer.disconnect();
    stats.video = undefined;
    video.remove();
  };
}

interface TrackProcessor {
  readable: ReadableStream<VideoFrame>;
}

/**
 * One WebRTC connection for an app window. It is set up ahead of time, so when the picture starts
 * moving only the phone encoder has to start.
 */
export class RtcViewer {
  private readonly controller = new AbortController();
  private readonly pc = new RTCPeerConnection({
    iceServers: DEFAULT_ICE_SERVERS,
  });
  private readonly video = document.createElement("video");
  private readonly connected: Promise<void>;
  private readonly lost: Promise<void>;
  private viewerId?: string;
  private show?: (frame?: VideoFrame) => void;
  private uncover?: () => void;
  private bytes = 0;
  private requests = Promise.resolve();
  private order = 0;
  closed = false;

  constructor(
    private readonly nodeId: string,
    private readonly path: string,
    private readonly canvas: HTMLCanvasElement,
    private readonly latency = 0,
    private readonly mode: AppVideoMode = "auto",
  ) {
    window.addEventListener("pagehide", this.close);
    this.lost = untilClosed(this.pc, this.controller.signal);
    this.connected = this.connect();
    this.lost.catch(this.close);
    this.connected.catch((error) => {
      if (!this.closed) {
        console.warn("WebRTC 应用画面不可用，改用 ADB 视频流", error);
        rtcFailed(this.nodeId);
      }
      this.close();
    });
  }

  private async connect() {
    const transceiver = this.pc.addTransceiver("video", {
      direction: "recvonly",
    });
    preferH264(transceiver);
    const receiver = transceiver.receiver as RTCRtpReceiver & {
      jitterBufferTarget?: number | null;
      playoutDelayHint?: number;
    };
    // Interactive picture: show frames as soon as they are complete.
    if ("jitterBufferTarget" in receiver) receiver.jitterBufferTarget = 0;
    if ("playoutDelayHint" in receiver) receiver.playoutDelayHint = 0;
    await connect(
      this.pc,
      this.nodeId,
      this.path,
      {},
      this.controller.signal,
      (id) => {
        this.viewerId = id;
        // Closed while the answer was on its way.
        if (this.closed) this.leave();
      },
      this.latency,
      this.mode,
    );
    this.watchFrames(receiver.track);
  }

  private watchFrames(track: MediaStreamTrack) {
    const Processor = (
      window as {
        MediaStreamTrackProcessor?: new (init: {
          track: MediaStreamTrack;
          maxBufferSize?: number;
        }) => TrackProcessor;
      }
    ).MediaStreamTrackProcessor;
    if (Processor) {
      const reader = new Processor({
        track,
        maxBufferSize: 2,
      }).readable.getReader();
      void (async () => {
        while (!this.closed) {
          const { value, done } = await reader.read();
          if (done) return;
          try {
            this.show?.(value);
          } finally {
            value.close();
          }
        }
      })().catch(this.close);
      return;
    }
    const { video } = this;
    video.muted = true;
    video.playsInline = true;
    video.srcObject = new MediaStream([track]);
    this.uncover = coverCanvas(video, this.canvas);
    const next = () => {
      if (this.closed) return;
      if (this.show) {
        video.style.opacity = "1";
        this.show();
      }
      video.requestVideoFrameCallback(next);
    };
    video.requestVideoFrameCallback(next);
    const play = () => {
      if (!this.closed) void video.play().catch(() => undefined);
    };
    // Browsers may pause a video that was covered or in the background.
    video.addEventListener("pause", play);
    play();
  }

  /** Leaves the last picture on the canvas and hides the video above it. */
  private freeze() {
    const { video, canvas } = this;
    if (video.style.opacity !== "1") return;
    if (video.videoWidth) {
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      canvas.getContext("2d", { alpha: false })?.drawImage(video, 0, 0);
    }
    video.style.opacity = "0";
  }

  /** One request at a time, so a stop can never overtake the next start. */
  private setActive(active: boolean, signal?: AbortSignal) {
    const request = this.requests.then(() => this.requestActive(active, signal));
    this.requests = request.catch(() => undefined);
    return request;
  }

  private async requestActive(active: boolean, signal?: AbortSignal) {
    if (!this.viewerId || this.closed || signal?.aborted) return;
    // A cancelled request may still reach the server after the next one.
    const order = ++this.order;
    const latency = active ? await roundTrip(this.pc) : undefined;
    const response = await nodeFetch(
      this.nodeId,
      `${this.path}/${this.viewerId}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ active, latency, order }),
        signal: AbortSignal.any([
          this.controller.signal,
          AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          ...(signal ? [signal] : []),
        ]),
      },
    );
    if (!response.ok) throw new Error("WebRTC 连接已断开");
  }

  /** Plays until aborted. Rejects when the path is lost or stays silent. */
  async play(
    signal: AbortSignal,
    draw: (frame?: VideoFrame) => void,
    received: (bytes: number) => void,
    changes: () => number,
  ) {
    let stats: ReturnType<typeof setInterval> | undefined;
    let silence: ReturnType<typeof setInterval> | undefined;
    const stopped = new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    try {
      await Promise.race([this.connected, stopped]);
      if (signal.aborted) return;
      let shown = 0;
      this.show = (frame) => {
        clearInterval(silence);
        shown++;
        draw(frame);
      };
      const lost = this.lost.then(() => {
        if (!signal.aborted) throw new Error("WebRTC 连接已断开");
      });
      await Promise.race([this.setActive(true, signal), lost, stopped]);
      if (signal.aborted) return;
      // Previews stop while video plays, so only video that arrives without being shown tells a
      // broken picture from a still one.
      const frozen = new Promise<never>((_, reject) => {
        let counted = -1;
        let undrawn = 0;
        let since: number | undefined;
        stats = setInterval(() => {
          // Bytes up to a poll that follows a new picture may belong to that picture.
          const fresh = shown !== counted;
          counted = shown;
          void this.pc
            .getStats()
            .then((report) => {
              report.forEach((item) => {
                if (item.type !== "inbound-rtp") return;
                const bytes = Math.max(0, item.bytesReceived - this.bytes);
                this.bytes = item.bytesReceived;
                undrawn += bytes;
                received(bytes);
              });
              if (fresh || shown !== counted) undrawn = 0;
              if (undrawn <= 20_000) {
                since = undefined;
                return;
              }
              // Timed from the data, not the last picture: a still window may just start to move.
              since ??= performance.now();
              if (performance.now() - since >= (shown ? FROZEN_MS : FIRST_PICTURE_MS))
                reject(new Error("WebRTC 视频画面已停住"));
            })
            .catch(() => undefined);
        }, 1000);
      });
      // A still window sends nothing. Moving previews without any video mean this path is broken.
      const seen = changes();
      const silent = new Promise<never>((_, reject) => {
        const since = performance.now();
        silence = setInterval(() => {
          if (performance.now() - since > 2500 && changes() - seen >= 15)
            reject(new Error("WebRTC 已连接但没有画面"));
        }, 500);
      });
      await Promise.race([lost, silent, frozen, stopped]);
    } catch (error) {
      if (signal.aborted) return;
      this.close();
      throw error;
    } finally {
      clearInterval(stats);
      clearInterval(silence);
      this.show = undefined;
      this.freeze();
      void this.setActive(false).catch(this.close);
    }
  }

  private leave() {
    if (!this.viewerId) return;
    void nodeFetch(this.nodeId, `${this.path}/${this.viewerId}`, {
      method: "DELETE",
      keepalive: true,
    }).catch(() => undefined);
    this.viewerId = undefined;
  }

  close = () => {
    if (this.closed) return;
    this.closed = true;
    window.removeEventListener("pagehide", this.close);
    this.controller.abort();
    this.freeze();
    this.uncover?.();
    this.video.srcObject = null;
    this.pc.close();
    this.leave();
  };
}

/** Network round trip of the path in use, in milliseconds. */
export async function roundTrip(pc: RTCPeerConnection) {
  let time: number | undefined;
  (await pc.getStats()).forEach((report) => {
    if (
      report.type === "candidate-pair" &&
      report.nominated &&
      report.state === "succeeded" &&
      report.currentRoundTripTime !== undefined
    )
      time = report.currentRoundTripTime * 1000;
  });
  return time;
}

/** Sends the webcam over WebRTC. Resolves once connected; `lost` settles when it ends. */
export async function sendRtcCamera(
  nodeId: string,
  path: string,
  producerId: string,
  track: MediaStreamTrack,
  signal: AbortSignal,
) {
  const pc = new RTCPeerConnection({ iceServers: DEFAULT_ICE_SERVERS });
  signal.addEventListener("abort", () => pc.close(), { once: true });
  try {
    const { width = 1280, height = 720 } = track.getSettings();
    const transceiver = pc.addTransceiver(track, {
      direction: "sendonly",
      sendEncodings: [
        {
          maxBitrate: 10_000_000,
          maxFramerate: 60,
          scaleResolutionDownBy: Math.max(1, Math.max(width, height) / 1280),
        },
      ],
    });
    preferH264(transceiver);
    await connect(pc, nodeId, path, { "X-Source-Id": producerId }, signal);
    const lost = untilClosed(pc, signal);
    // A path that recovers later must not send next to the HTTP stream.
    lost.catch(() => pc.close());
    return { pc, lost };
  } catch (error) {
    pc.close();
    throw error;
  }
}
