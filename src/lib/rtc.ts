import { DEFAULT_ICE_SERVERS } from "../../shared/mesh/protocol";
import { nodeFetch } from "./node-transport";

// ICE and DTLS take several round trips; mobile links can need half a second for each.
const CONNECT_TIMEOUT_MS = 10_000;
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
) {
  await pc.setLocalDescription(await pc.createOffer());
  if (pc.iceGatheringState !== "complete")
    await new Promise<void>((resolve) => {
      // Host candidates arrive at once; do not hold the picture for slow STUN servers.
      const timer = setTimeout(resolve, 300);
      pc.addEventListener("icegatheringstatechange", () => {
        if (pc.iceGatheringState !== "complete") return;
        clearTimeout(timer);
        resolve();
      });
    });
  signal.throwIfAborted();
  const response = await nodeFetch(nodeId, path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ sdp: pc.localDescription!.sdp, latency }),
    signal,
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
  private show?: (frame: VideoFrame) => void;
  private bytes = 0;
  private requests = Promise.resolve();
  closed = false;

  constructor(
    private readonly nodeId: string,
    private readonly path: string,
    private readonly latency = 0,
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
    const next = () => {
      if (this.closed) return;
      if (this.show) {
        const frame = new VideoFrame(video);
        try {
          this.show(frame);
        } catch {
          this.close();
        } finally {
          frame.close();
        }
      }
      video.requestVideoFrameCallback(next);
    };
    video.requestVideoFrameCallback(next);
    void video.play().catch(() => undefined);
  }

  /** One request at a time, so a stop can never overtake the next start. */
  private setActive(active: boolean) {
    const request = this.requests.then(() => this.requestActive(active));
    this.requests = request.catch(() => undefined);
    return request;
  }

  private async requestActive(active: boolean) {
    if (!this.viewerId || this.closed) return;
    const response = await nodeFetch(
      this.nodeId,
      `${this.path}/${this.viewerId}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ active }),
      },
    );
    if (!response.ok) throw new Error("WebRTC 连接已断开");
  }

  /** Plays until aborted. Rejects when the path is lost or stays silent. */
  async play(
    signal: AbortSignal,
    draw: (frame: VideoFrame) => void,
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
      this.show = (frame) => {
        clearInterval(silence);
        draw(frame);
      };
      await this.setActive(true);
      if (signal.aborted) return;
      stats = setInterval(() => {
        void this.pc.getStats().then((report) => {
          report.forEach((item) => {
            if (item.type !== "inbound-rtp") return;
            received(Math.max(0, item.bytesReceived - this.bytes));
            this.bytes = item.bytesReceived;
          });
        });
      }, 1000);
      // A still window sends nothing. Moving previews without any video mean this path is broken.
      const seen = changes();
      const silent = new Promise<never>((_, reject) => {
        const since = performance.now();
        silence = setInterval(() => {
          if (performance.now() - since > 2500 && changes() - seen >= 15)
            reject(new Error("WebRTC 已连接但没有画面"));
        }, 500);
      });
      const lost = this.lost.then(() => {
        if (!signal.aborted) throw new Error("WebRTC 连接已断开");
      });
      await Promise.race([lost, silent, stopped]);
    } catch (error) {
      this.close();
      throw error;
    } finally {
      clearInterval(stats);
      clearInterval(silence);
      this.show = undefined;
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
    this.video.srcObject = null;
    this.pc.close();
    this.leave();
  };
}

/** Sends the webcam over WebRTC. Resolves once connected; `lost` settles when it ends. */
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
