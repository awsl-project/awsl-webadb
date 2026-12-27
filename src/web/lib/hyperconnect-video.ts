import { H264 } from "@yume-chan/media-codec";
import { LOCAL_NODE_ID } from "../../shared/nodes";
import { videoStats } from "./video-stats";

export function mediaSocket(nodeId: string, streamId: string) {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const id = encodeURIComponent(streamId);
  const path = nodeId === LOCAL_NODE_ID
    ? `/ws/hyperconnect/media/${id}`
    : `/ws/nodes/${encodeURIComponent(nodeId)}/hyperconnect-media/${id}`;
  const ws = new WebSocket(`${proto}//${location.host}${path}`);
  ws.binaryType = "arraybuffer";
  return ws;
}

export function monitorHyperConnectVideo(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  pc: RTCPeerConnection | undefined,
  requestKeyframe: () => void,
) {
  const stats = videoStats(canvas);
  stats.h264 = true;
  stats.transport = pc ? "WebRTC" : "WebSocket";
  stats.video = pc ? video : undefined;
  stats.latency = undefined;
  let disposed = false;
  let sampling = false;
  let bytes = stats.bytes;
  let frames = stats.frames;
  let received = 0;
  let stalled = 0;
  let frameCallback: number | undefined;
  const presented = () => {
    stats.frames++;
    frameCallback = video.requestVideoFrameCallback(presented);
  };
  if (pc && video.requestVideoFrameCallback) frameCallback = video.requestVideoFrameCallback(presented);
  const sample = async () => {
    if (sampling || document.hidden || !video.clientWidth) return;
    if (pc) {
      sampling = true;
      try {
        const report = await pc.getStats();
        if (disposed) return;
        report.forEach(item => {
          if (item.type !== "inbound-rtp" || item.kind === "audio" || item.bytesReceived == null) return;
          stats.bytes += Math.max(0, item.bytesReceived - received);
          received = item.bytesReceived;
          if (frameCallback === undefined) stats.frames = item.framesDecoded ?? video.getVideoPlaybackQuality().totalVideoFrames;
        });
      } catch {
        return;
      } finally {
        sampling = false;
      }
    }
    if (frames !== stats.frames || bytes === stats.bytes) stalled = 0;
    else if (++stalled >= 3) {
      requestKeyframe();
      stalled = 0;
    }
    bytes = stats.bytes;
    frames = stats.frames;
  };
  const timer = window.setInterval(sample, 1000);
  return () => {
    disposed = true;
    if (frameCallback !== undefined) video.cancelVideoFrameCallback(frameCallback);
    window.clearInterval(timer);
  };
}

export function playHyperConnectVideo(
  ws: WebSocket,
  canvas: HTMLCanvasElement,
  onReady: () => void,
  onError: (message: string) => void,
  requestKeyframe: () => void,
  onResize: (width: number, height: number) => void,
) {
  const context = canvas.getContext("2d");
  const stats = videoStats(canvas);
  let waiting = true;
  let failures = 0;
  const timer = window.setTimeout(() => fail("等待手机画面超时，请检查手机投屏授权"), 10000);
  const stop = () => {
    window.clearTimeout(timer);
    ws.onclose = ws.onmessage = null;
    ws.close();
    if (decoder.state !== "closed") decoder.close();
  };
  const fail = (message: string) => {
    stop();
    onError(message);
  };
  const recover = () => {
    if (++failures > 2) return fail("无法解码手机画面");
    if (decoder.state !== "closed") decoder.close();
    decoder = createDecoder();
    requestKeyframe();
  };
  const createDecoder = (): VideoDecoder => new VideoDecoder({
    output(frame) {
      try {
        if (waiting || canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
          canvas.width = frame.displayWidth;
          canvas.height = frame.displayHeight;
          onResize(canvas.width, canvas.height);
        }
        context?.drawImage(frame, 0, 0);
        stats.frames++;
        failures = 0;
        if (waiting) {
          waiting = false;
          window.clearTimeout(timer);
          onReady();
        }
      } finally {
        frame.close();
      }
    },
    error: recover,
  });
  let decoder = createDecoder();
  ws.onclose = () => fail("手机视频流已断开");
  ws.onmessage = event => {
    const packet = new Uint8Array(event.data as ArrayBuffer);
    if (packet.length <= 14 || packet[0] !== 1) return;
    const header = new DataView(packet.buffer);
    const data = packet.subarray(14);
    if (header.getUint32(10) !== data.length) return;
    stats.bytes += data.length;
    const key = packet[1] === 1;
    if (decoder.state === "unconfigured") {
      if (!key) return requestKeyframe();
      try {
        decoder.configure({ codec: H264.toCodecString(H264.parseConfiguration(data)), optimizeForLatency: true });
      } catch {
        return requestKeyframe();
      }
    }
    const timestamp = Number(header.getBigInt64(2));
    try {
      decoder.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp, data }));
    } catch {
      recover();
    }
  };
  return stop;
}
