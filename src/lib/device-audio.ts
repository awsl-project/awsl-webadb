import { AdbScrcpyOptionsLatest } from "@yume-chan/adb-scrcpy";
import {
  ScrcpyInstanceId,
  type ScrcpyAudioStreamPacket,
} from "@yume-chan/scrcpy";
import type { ReadableStream } from "@yume-chan/stream-extra";
import { scrcpyServerVersion, startScrcpyServer } from "./scrcpy-server";
import {
  ScrcpyAudioPlayer,
  selectAudioCodecs,
  type ScrcpyAudioCodecOption,
} from "./scrcpy-audio-player";
import type { AdbConnection, MirrorSession } from "../types";

export interface DeviceAudioPlayer {
  readonly codec: ScrcpyAudioCodecOption;
  resume(): Promise<void>;
  waitReady(): Promise<void>;
  throwIfFailed(): void;
  play(
    stream: ReadableStream<ScrcpyAudioStreamPacket>,
    signal: AbortSignal,
  ): Promise<void>;
  dispose(): void;
}

export interface DeviceAudioSession {
  client: MirrorSession["client"];
  player: DeviceAudioPlayer;
  stream: ReadableStream<ScrcpyAudioStreamPacket>;
  codec: ScrcpyAudioCodecOption;
}

export interface DeviceAudioDependencies {
  selectAudioCodecs: () => Promise<ScrcpyAudioCodecOption[]>;
  startServer: typeof startScrcpyServer;
  createPlayer: (
    muted: boolean,
    codec: ScrcpyAudioCodecOption,
  ) => DeviceAudioPlayer;
}

const defaultDependencies: DeviceAudioDependencies = {
  selectAudioCodecs,
  startServer: startScrcpyServer,
  createPlayer: (muted, codec) => new ScrcpyAudioPlayer(muted, codec),
};

export function createAudioScrcpyOptions(codec: ScrcpyAudioCodecOption, audioSource: "playback" | "output") {
  return new AdbScrcpyOptionsLatest(
    {
      video: false,
      videoCodec: "h264",
      audio: true,
      audioCodec: codec,
      audioSource,
      control: false,
      tunnelForward: true,
      cleanup: true,
      sendDeviceMeta: false,
      scid: ScrcpyInstanceId.random(),
    },
    { version: scrcpyServerVersion },
  );
}

export async function openDeviceAudioSession(
  adb: AdbConnection,
  assertCurrent: () => void,
  overrides: Partial<DeviceAudioDependencies> = {},
): Promise<DeviceAudioSession> {
  const deps: DeviceAudioDependencies = {
    ...defaultDependencies,
    ...overrides,
  };
  const [codecs, sdk] = await Promise.all([
    deps.selectAudioCodecs(),
    adb.getProp("ro.build.version.sdk").catch(() => ""),
  ]);
  const sources = Number(sdk) >= 33 ? ["playback", "output"] as const : ["output"] as const;
  const attempts = sources.flatMap(source => codecs.map(codec => ({ source, codec })));
  assertCurrent();

  for (let index = 0; index < attempts.length; index += 1) {
    const { source, codec: requestedCodec } = attempts[index]!;
    let client: MirrorSession["client"] | undefined;
    let player: DeviceAudioPlayer | undefined;
    let rawStream: ReadableStream<ScrcpyAudioStreamPacket> | undefined;

    try {
      assertCurrent();
      player = deps.createPlayer(false, requestedCodec);
      await player.resume();
      await player.waitReady();
      assertCurrent();
      player.throwIfFailed();

      client = await deps.startServer(
        adb,
        createAudioScrcpyOptions(requestedCodec, source),
        assertCurrent,
      );
      const audioStream = await client.audioStream;
      assertCurrent();
      if (!audioStream || audioStream.type !== "success") {
        throw new Error("手机没有返回音频流");
      }
      rawStream = audioStream.stream;
      const actualCodec =
        audioStream.codec.optionValue === "opus"
          ? "opus"
          : audioStream.codec.optionValue === "raw"
            ? "raw"
            : undefined;
      if (!actualCodec) {
        throw new Error(`不支持的音频编码格式: ${audioStream.codec.optionValue}`);
      }
      if (actualCodec !== requestedCodec) {
        player.dispose();
        player = deps.createPlayer(false, actualCodec);
        await player.resume();
        await player.waitReady();
        assertCurrent();
      }
      player.throwIfFailed();

      return {
        client,
        player,
        stream: rawStream,
        codec: actualCodec,
      };
    } catch (error) {
      player?.dispose();
      await Promise.allSettled([
        rawStream?.cancel(),
        client?.close(),
      ]);
      assertCurrent();
      if (index < attempts.length - 1) {
        continue;
      }
      throw error;
    }
  }

  throw new Error("无法启动手机音频流");
}

export async function playDeviceAudioWithFallback(
  adb: AdbConnection,
  initial: DeviceAudioSession,
  signal: AbortSignal,
  isCurrent: () => boolean,
  onReplace: (next: DeviceAudioSession) => void,
  overrides: Partial<DeviceAudioDependencies> = {},
): Promise<void> {
  try {
    await initial.player.play(initial.stream, signal);
    return;
  } catch (error) {
    if (initial.codec !== "opus" || signal.aborted || !isCurrent()) {
      throw error;
    }
    initial.player.dispose();
    await Promise.allSettled([
      initial.stream.cancel(),
      initial.client.close(),
    ]);
    if (signal.aborted || !isCurrent()) {
      return;
    }
    const fallback = await openDeviceAudioSession(
      adb,
      () => {
        if (signal.aborted || !isCurrent()) {
          throw new Error("音频启动已取消");
        }
      },
      {
        ...overrides,
        selectAudioCodecs: async () => ["raw"],
      },
    );
    if (signal.aborted || !isCurrent()) {
      fallback.player.dispose();
      await Promise.allSettled([
        fallback.stream.cancel(),
        fallback.client.close(),
      ]);
      return;
    }
    onReplace(fallback);
    await fallback.player.play(fallback.stream, signal);
  }
}
