import { AdbScrcpyClient, AdbScrcpyOptionsLatest } from "@yume-chan/adb-scrcpy";
import { ScrcpyInstanceId, type ScrcpyVideoStreamPacket } from "@yume-chan/scrcpy";
import { CanvasVideoFrameRenderer, WebCodecsVideoDecoder } from "@yume-chan/scrcpy-decoder-webcodecs";
import { InspectStream } from "@yume-chan/stream-extra";
import { videoServerPath } from "../../shared/sessions";
import { getAdbClient } from "./adb-client";
import { isMeshNodeRelayed, nodeFetch } from "./node-transport";
import { rtcAvailable, rtcFailed, streamRtcVideo } from "./rtc";
import { scrcpyServerVersion, startScrcpyServer } from "./scrcpy-server";

export async function streamAppVideo(
  nodeId: string, transportId: string, displayId: number, path: string, signal: AbortSignal,
  draw: (frame: VideoFrame) => void, received: (bytes: number) => void,
  changes: () => number,
) {
  signal.throwIfAborted();
  if (rtcAvailable(nodeId)) {
    // WebRTC adapts to the network and drops late frames instead of queueing them.
    try {
      await streamRtcVideo(nodeId, path + "/rtc", signal, draw, received, changes);
    } catch (error) {
      if (!signal.aborted) {
        console.warn("WebRTC 应用画面不可用，改用 ADB 视频流", error);
        rtcFailed(nodeId);
      }
    }
    if (signal.aborted) return;
  }
  const response = await nodeFetch(nodeId, path + "/video-server", { method: "POST", signal });
  const token = response.ok ? (await response.json()).token : undefined;
  const cached = typeof token === "string" ? videoServerPath(token) : undefined;
  signal.throwIfAborted();
  const adb = await getAdbClient(nodeId).createAdb({ transportId: BigInt(transportId) });
  const relayed = isMeshNodeRelayed(nodeId);
  const options = new AdbScrcpyOptionsLatest({
    displayId, scid: ScrcpyInstanceId.random(),
    // Direct links follow the display refresh rate; relayed links keep the conservative caps.
    video: true, videoCodec: "h264", maxFps: relayed ? 24 : 0, maxSize: relayed ? 720 : 1080,
    videoBitRate: relayed ? 550_000 : 8_000_000,
    audio: false, control: false, powerOn: false, sendDeviceMeta: false,
    tunnelForward: true, cleanup: !cached,
  }, { version: scrcpyServerVersion });
  const check = () => signal.throwIfAborted();
  let client, decoder;
  try {
    check();
    client = cached
      ? await AdbScrcpyClient.start(adb, cached, options)
      : await startScrcpyServer(adb, options, check);
    check();
    const video = await client.videoStream;
    if (!video) throw new Error("未收到应用视频");
    check();
    class AppRenderer extends CanvasVideoFrameRenderer {
      get type() { return "software" as const; }
    }
    decoder = new WebCodecsVideoDecoder({
      codec: video.metadata.codec,
      renderer: new AppRenderer(frame => {
        if (!signal.aborted) draw(frame);
        return undefined;
      }, { canvasSize: "external" }),
    });
    await video.stream.pipeThrough(new InspectStream<ScrcpyVideoStreamPacket>(packet => {
      if (packet.type !== "session") received(packet.data.byteLength);
      return undefined;
    })).pipeTo(decoder.writable, { signal });
  } finally {
    decoder?.dispose();
    await client?.close().catch(() => undefined);
    await adb.close().catch(() => undefined);
  }
}
