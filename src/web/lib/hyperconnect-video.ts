import { H264 } from "@yume-chan/media-codec";
import { LOCAL_NODE_ID } from "../../shared/nodes";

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

export function playHyperConnectVideo(
  ws: WebSocket,
  canvas: HTMLCanvasElement,
  onReady: () => void,
  onError: (message: string) => void,
) {
  const context = canvas.getContext("2d");
  let waiting = true;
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
  const decoder = new VideoDecoder({
    output(frame) {
      try {
        if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
          canvas.width = frame.displayWidth;
          canvas.height = frame.displayHeight;
        }
        context?.drawImage(frame, 0, 0);
        if (waiting) {
          waiting = false;
          window.clearTimeout(timer);
          onReady();
        }
      } finally {
        frame.close();
      }
    },
    error: () => fail("无法解码手机画面"),
  });
  ws.onclose = () => fail("手机视频流已断开");
  ws.onmessage = event => {
    const packet = new Uint8Array(event.data as ArrayBuffer);
    if (packet.length <= 14 || packet[0] !== 1) return;
    const header = new DataView(packet.buffer);
    const data = packet.subarray(14);
    if (header.getUint32(10) !== data.length) return;
    const key = packet[1] === 1;
    if (decoder.state === "unconfigured") {
      if (!key) return;
      try {
        decoder.configure({ codec: H264.toCodecString(H264.parseConfiguration(data)), optimizeForLatency: true });
      } catch {
        return;
      }
    }
    const timestamp = Number(header.getBigInt64(2));
    try {
      decoder.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp, data }));
    } catch {
      fail("手机视频帧无效");
    }
  };
  return stop;
}
