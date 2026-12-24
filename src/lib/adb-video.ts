import { H264 } from "@yume-chan/media-codec";
import { BufferedReadableStream } from "@yume-chan/stream-extra";
import { directVideo, relayVideo, SizeLadder } from "../../shared/app-video";
import type { AdbConnection } from "../types";

export async function playAdbVideo(
  adb: AdbConnection, socketName: string, relayed: boolean,
  signal: AbortSignal, draw: (frame: VideoFrame) => void, received: (bytes: number) => void,
) {
  if (!/^webadb-video-[a-f0-9-]{36}$/.test(socketName)) throw new Error("视频服务标识无效");
  const socket = await adb.createSocket(`localabstract:${socketName}`);
  const stream = new BufferedReadableStream(socket.readable);
  const writer = socket.writable.getWriter();
  const stop = () => void Promise.resolve(socket.close()).catch(() => undefined);
  signal.addEventListener("abort", stop, { once: true });
  let decoder: VideoDecoder | undefined;
  try {
    signal.throwIfAborted();
    decoder = new VideoDecoder({
      output(frame) {
        try {
          if (!signal.aborted) draw(frame);
        } finally {
          frame.close();
        }
      },
      error: stop,
    });
    const command = (kind: 1 | 3, value: number) => {
      const packet = new Uint8Array(5);
      packet[0] = kind;
      new DataView(packet.buffer).setInt32(1, value);
      return writer.write(packet);
    };
    const profile = relayed ? relayVideo : directVideo;
    const ladder = new SizeLadder(profile.sizes);
    let bitrate = profile.start;
    let sample: { time: number; pts: number } | undefined;
    let stableSince = performance.now();
    let backlog = 0;
    while (!signal.aborted) {
      const header = await stream.readExactly(13);
      const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
      const key = header[0] === 1;
      const timestamp = Number(view.getBigInt64(1));
      const length = view.getUint32(9);
      if (!length || length > 8 * 1024 * 1024) throw new Error("手机端视频数据无效");
      const data = await stream.readExactly(length);
      signal.throwIfAborted();
      received(length);
      if (key) {
        decoder.configure({ codec: H264.toCodecString(H264.parseConfiguration(data)), optimizeForLatency: true });
      } else if (decoder.state === "unconfigured") continue;
      decoder.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp, data }));

      const time = performance.now();
      const pts = timestamp / 1000;
      sample ??= { time, pts };
      const elapsed = time - sample.time;
      if (elapsed < 750) continue;
      const delay = elapsed - (pts - sample.pts);
      sample = { time, pts };
      let next = bitrate;
      backlog = Math.max(0, backlog + delay);
      if (backlog > 120 || decoder.decodeQueueSize > 5) {
        backlog = 0;
        next = Math.max(300_000, Math.round(bitrate * 0.65));
        stableSince = time;
      } else if (Math.abs(delay) > 50) {
        stableSince = time;
      } else if (time - stableSince >= 3000) {
        next = Math.min(profile.max, Math.round(bitrate * 1.2));
        stableSince = time;
      }
      if (next !== bitrate) {
        await command(1, next);
        bitrate = next;
      }
      if (ladder.update(bitrate, time)) {
        await command(3, ladder.side);
        sample = undefined;
        backlog = 0;
        stableSince = time;
      }
    }
  } finally {
    signal.removeEventListener("abort", stop);
    if (decoder && decoder.state !== "closed") decoder.close();
    stop();
  }
}
