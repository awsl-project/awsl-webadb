import { AdbScrcpyClient, AdbScrcpyOptionsLatest } from "@yume-chan/adb-scrcpy";
import { ScrcpyInstanceId, type ScrcpyVideoStreamPacket } from "@yume-chan/scrcpy";
import { CanvasVideoFrameRenderer, WebCodecsVideoDecoder } from "@yume-chan/scrcpy-decoder-webcodecs";
import { InspectStream } from "@yume-chan/stream-extra";
import { videoProfile, type AppVideoMode } from "../../shared/app-video";
import { playAdbVideo } from "./adb-video";
import { videoServerPath } from "../../shared/sessions";
import { getAdbClient } from "./adb-client";
import { isMeshNodeRelayed, nodeFetch } from "./node-transport";
import { rtcFailed, type RtcViewer } from "./rtc";
import { scrcpyServerVersion, startScrcpyServer } from "./scrcpy-server";

export async function streamAppVideo(
  nodeId: string, transportId: string, displayId: number, path: string, signal: AbortSignal,
  draw: (frame?: VideoFrame) => void, received: (bytes: number) => void,
  changes: () => number, viewer?: RtcViewer, mode: AppVideoMode = "auto",
) {
  signal.throwIfAborted();
  if (viewer && !viewer.closed) {
    // WebRTC adapts to the network and drops late frames instead of queueing them.
    try {
      await viewer.play(signal, draw, received, changes);
    } catch (error) {
      if (!signal.aborted) {
        console.warn("WebRTC 应用画面不可用，改用 ADB 视频流", error);
        rtcFailed(nodeId);
      }
    }
    if (signal.aborted) return;
  }
  const relayed = isMeshNodeRelayed(nodeId);
  const profile = videoProfile(mode, relayed);
  const response = await nodeFetch(nodeId, path + "/video-server", {
    method: "POST", signal, headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ adaptive: true, mode, relayed }),
  });
  const { socketName, token } = response.ok ? await response.json() : {};
  const cached = typeof token === "string" ? videoServerPath(token) : undefined;
  signal.throwIfAborted();
  const adb = await getAdbClient(nodeId).createAdb({ transportId: BigInt(transportId) });
  const check = () => signal.throwIfAborted();
  let client, decoder;
  try {
    check();
    if (socketName) {
      try {
        await playAdbVideo(adb, socketName, profile, signal, draw, received);
        return;
      } catch (error) {
        if (signal.aborted) return;
        console.warn("自适应 ADB 视频不可用，改用 scrcpy", error);
      }
    }
    const options = new AdbScrcpyOptionsLatest({
      displayId, scid: ScrcpyInstanceId.random(),
      video: true, videoCodec: "h264", maxFps: relayed ? 24 : 0,
      maxSize: relayed ? profile.side : { speed: 854, auto: 1080, quality: 1920 }[mode],
      videoBitRate: !relayed && mode === "auto" ? 8_000_000 : profile.start,
      audio: false, control: false, powerOn: false, sendDeviceMeta: false,
      tunnelForward: true, cleanup: !cached,
    }, { version: scrcpyServerVersion });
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
