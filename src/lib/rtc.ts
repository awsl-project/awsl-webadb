import { DEFAULT_ICE_SERVERS } from "../../shared/mesh/protocol";
import { nodeFetch } from "./node-transport";

const CONNECT_TIMEOUT_MS = 4_000;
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
    body: JSON.stringify({ sdp: pc.localDescription!.sdp }),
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

/** Plays an app window over WebRTC until aborted. Rejects when the path is lost. */
export async function streamRtcVideo(
  nodeId: string,
  path: string,
  signal: AbortSignal,
  draw: (frame: VideoFrame) => void,
  received: (bytes: number) => void,
  changes: () => number,
) {
  const pc = new RTCPeerConnection({ iceServers: DEFAULT_ICE_SERVERS });
  let viewerId: string | undefined;
  const leave = () => {
    pc.close();
    if (!viewerId) return;
    void nodeFetch(nodeId, `${path}/${viewerId}`, {
      method: "DELETE",
      keepalive: true,
    }).catch(() => undefined);
    viewerId = undefined;
  };
  window.addEventListener("pagehide", leave);
  const video = document.createElement("video");
  let stats: ReturnType<typeof setInterval> | undefined;
  let silence: ReturnType<typeof setInterval> | undefined;
  try {
    const transceiver = pc.addTransceiver("video", { direction: "recvonly" });
    preferH264(transceiver);
    const receiver = transceiver.receiver as RTCRtpReceiver & {
      jitterBufferTarget?: number | null;
      playoutDelayHint?: number;
    };
    // Interactive picture: show frames as soon as they are complete.
    if ("jitterBufferTarget" in receiver) receiver.jitterBufferTarget = 0;
    if ("playoutDelayHint" in receiver) receiver.playoutDelayHint = 0;
    await connect(pc, nodeId, path, {}, signal, (id) => {
      viewerId = id;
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
    const show = (frame: VideoFrame) => {
      clearInterval(silence);
      draw(frame);
    };
    const ended = Promise.race([untilClosed(pc, signal), silent]);
    const { track } = receiver;
    let bytes = 0;
    stats = setInterval(() => {
      void receiver.getStats().then((report) => {
        report.forEach((item) => {
          if (item.type !== "inbound-rtp") return;
          received(Math.max(0, item.bytesReceived - bytes));
          bytes = item.bytesReceived;
        });
      });
    }, 1000);
    const Processor = (
      window as {
        MediaStreamTrackProcessor?: new (init: {
          track: MediaStreamTrack;
          maxBufferSize?: number;
        }) => TrackProcessor;
      }
    ).MediaStreamTrackProcessor;
    if (Processor) {
      const reader = new Processor({ track, maxBufferSize: 2 }).readable.getReader();
      const frames = (async () => {
        while (!signal.aborted) {
          const { value, done } = await reader.read();
          if (done) return;
          try {
            show(value);
          } finally {
            value.close();
          }
        }
      })();
      try {
        await Promise.race([ended, frames]);
      } finally {
        void reader.cancel().catch(() => undefined);
      }
    } else {
      video.muted = true;
      video.playsInline = true;
      video.srcObject = new MediaStream([track]);
      const next = () => {
        if (signal.aborted || !video.srcObject) return;
        const frame = new VideoFrame(video);
        try {
          show(frame);
        } finally {
          frame.close();
        }
        video.requestVideoFrameCallback(next);
      };
      video.requestVideoFrameCallback(next);
      await video.play();
      await ended;
    }
  } finally {
    clearInterval(stats);
    clearInterval(silence);
    window.removeEventListener("pagehide", leave);
    video.srcObject = null;
    leave();
  }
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
    return { pc, lost: untilClosed(pc, signal) };
  } catch (error) {
    pc.close();
    throw error;
  }
}
