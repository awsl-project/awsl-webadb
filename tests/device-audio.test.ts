import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  ScrcpyAudioCodec,
  type ScrcpyAudioStreamPacket,
} from "@yume-chan/scrcpy";
import { ReadableStream } from "@yume-chan/stream-extra";
import {
  openDeviceAudioSession,
  playDeviceAudioWithFallback,
  type DeviceAudioPlayer,
  type DeviceAudioSession,
} from "../src/web/lib/device-audio";
import {
  OPUS_AUDIO_DECODER_CONFIG,
  ScrcpyAudioPlayer,
  isOpusAudioSupported,
  selectAudioCodecs,
  type ScrcpyAudioCodecOption,
} from "../src/web/lib/scrcpy-audio-player";
import type { AdbConnection, MirrorSession } from "../src/web/types";

const originalAudioDecoder = globalThis.AudioDecoder;
const originalEncodedAudioChunk = globalThis.EncodedAudioChunk;
const originalAudioContext = globalThis.AudioContext;
const originalAudioWorkletNode = globalThis.AudioWorkletNode;
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

const mockContexts: MockAudioContext[] = [];

class MockAudioContext {
  state: AudioContextState = "running";
  destination = {};
  audioWorklet = {
    addModule: mock(async () => undefined),
  };
  resume = mock(async () => {
    this.state = "running";
  });
  close = mock(async () => {
    this.state = "closed";
  });
  constructor() {
    mockContexts.push(this);
  }
}

interface PostedWorkletMessage {
  type: string;
  id: number;
  left?: Float32Array;
  right?: Float32Array;
}

class MockAudioWorkletNode {
  static instances: MockAudioWorkletNode[] = [];
  messages: PostedWorkletMessage[] = [];
  port = {
    postMessage: (data: PostedWorkletMessage) => {
      this.messages.push(data);
    },
    close: mock(() => undefined),
  };
  connect = mock(() => undefined);
  disconnect = mock(() => undefined);
  constructor() {
    MockAudioWorkletNode.instances.push(this);
  }
}

class MockEncodedAudioChunk {
  readonly type: EncodedAudioChunkType;
  readonly timestamp: number;
  readonly data: Uint8Array;
  constructor(init: {
    type: EncodedAudioChunkType;
    timestamp: number;
    data: BufferSource;
  }) {
    this.type = init.type;
    this.timestamp = init.timestamp;
    this.data =
      init.data instanceof Uint8Array
        ? init.data
        : new Uint8Array(
            ArrayBuffer.isView(init.data)
              ? init.data.buffer.slice(
                  init.data.byteOffset,
                  init.data.byteOffset + init.data.byteLength,
                )
              : init.data,
          );
  }
}

function createFakeAudioData(
  format: AudioSampleFormat,
  channels: Float32Array[],
) {
  const numberOfChannels = channels.length;
  const numberOfFrames = channels[0]?.length ?? 0;
  let closed = false;
  return {
    format,
    numberOfChannels,
    numberOfFrames,
    get closed() {
      return closed;
    },
    copyTo(dest: Float32Array, options: AudioDataCopyToOptions) {
      if (format === "f32" && !options.format) {
        for (let frame = 0; frame < numberOfFrames; frame += 1) {
          for (let ch = 0; ch < numberOfChannels; ch += 1) {
            dest[frame * numberOfChannels + ch] = channels[ch]![frame]!;
          }
        }
        return;
      }
      dest.set(channels[options.planeIndex]!);
    },
    close() {
      closed = true;
    },
  };
}

function installAudioEnvironment() {
  MockAudioWorkletNode.instances = [];
  globalThis.AudioContext = MockAudioContext as unknown as typeof AudioContext;
  globalThis.AudioWorkletNode =
    MockAudioWorkletNode as unknown as typeof AudioWorkletNode;
  globalThis.EncodedAudioChunk =
    MockEncodedAudioChunk as unknown as typeof EncodedAudioChunk;
  URL.createObjectURL = mock(() => "blob:mock-worklet");
  URL.revokeObjectURL = mock(() => undefined);
}

afterEach(() => {
  for (const ctx of mockContexts) {
    ctx.state = "closed";
  }
  mockContexts.length = 0;
  MockAudioWorkletNode.instances = [];
  globalThis.AudioDecoder = originalAudioDecoder;
  globalThis.EncodedAudioChunk = originalEncodedAudioChunk;
  globalThis.AudioContext = originalAudioContext;
  globalThis.AudioWorkletNode = originalAudioWorkletNode;
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
});

describe("Opus codec detection", () => {
  test("selects opus with raw fallback when WebCodecs AudioDecoder supports 48kHz stereo opus", async () => {
    const configs: AudioDecoderConfig[] = [];
    globalThis.EncodedAudioChunk =
      MockEncodedAudioChunk as unknown as typeof EncodedAudioChunk;
    globalThis.AudioDecoder = {
      isConfigSupported: async (config: AudioDecoderConfig) => {
        configs.push(config);
        return { supported: true, config };
      },
    } as unknown as typeof AudioDecoder;

    expect(await isOpusAudioSupported()).toBe(true);
    expect(await selectAudioCodecs()).toEqual(["opus", "raw"]);
    expect(configs[0]).toEqual(OPUS_AUDIO_DECODER_CONFIG);
  });

  test("falls back to raw when AudioDecoder is absent, unsupported, or throws", async () => {
    globalThis.AudioDecoder = undefined as unknown as typeof AudioDecoder;
    expect(await selectAudioCodecs()).toEqual(["raw"]);

    globalThis.EncodedAudioChunk =
      MockEncodedAudioChunk as unknown as typeof EncodedAudioChunk;
    globalThis.AudioDecoder = {
      isConfigSupported: async () => ({ supported: false }),
    } as unknown as typeof AudioDecoder;
    expect(await selectAudioCodecs()).toEqual(["raw"]);

    globalThis.AudioDecoder = {
      isConfigSupported: async () => {
        throw new Error("probe failed");
      },
    } as unknown as typeof AudioDecoder;
    expect(await selectAudioCodecs()).toEqual(["raw"]);
  });
});

describe("openDeviceAudioSession codec selection and fallback", () => {
  const adb = { getProp: async () => "32" } as unknown as AdbConnection;

  function fakePlayer(codec: ScrcpyAudioCodecOption) {
    return {
      codec,
      resume: mock(async () => undefined),
      waitReady: mock(async () => undefined),
      throwIfFailed: mock(() => undefined),
      play: mock(async () => undefined),
      dispose: mock(() => undefined),
    } satisfies DeviceAudioPlayer;
  }

  function makePacketStream(onCancel?: () => void) {
    return new ReadableStream<ScrcpyAudioStreamPacket>({
      cancel() {
        onCancel?.();
      },
    });
  }

  test("prefers opus when supported", async () => {
    const requested: string[] = [];
    const client = {
      audioStream: Promise.resolve({
        type: "success" as const,
        codec: ScrcpyAudioCodec.Opus,
        stream: makePacketStream(),
      }),
      close: mock(async () => undefined),
    } as unknown as MirrorSession["client"];

    const session = await openDeviceAudioSession(adb, () => undefined, {
      selectAudioCodecs: async () => ["opus", "raw"],
      createPlayer: (_muted, codec) => fakePlayer(codec),
      startServer: async (_adb, options) => {
        expect(options.value.audioSource).toBe("output");
        requested.push(String(options.value.audioCodec));
        return client;
      },
    });

    expect(requested).toEqual(["opus"]);
    expect(session.codec).toBe("opus");
    expect(session.player.codec).toBe("opus");
  });

  test("Android 13+ tries playback before falling back to device output", async () => {
    const sources: string[] = [];
    const phone = { getProp: async () => "33" } as unknown as AdbConnection;
    const session = await openDeviceAudioSession(phone, () => undefined, {
      selectAudioCodecs: async () => ["opus"],
      createPlayer: (_muted, codec) => fakePlayer(codec),
      startServer: async (_adb, options) => {
        sources.push(options.value.audioSource);
        if (options.value.audioSource === "playback") throw new Error("unavailable");
        return {
          audioStream: Promise.resolve({
            type: "success", codec: ScrcpyAudioCodec.Opus, stream: makePacketStream(),
          }),
          close: mock(async () => undefined),
        } as unknown as MirrorSession["client"];
      },
    });
    expect(sources).toEqual(["playback", "output"]);
    expect(session.codec).toBe("opus");
  });

  test("uses raw directly when opus is unsupported", async () => {
    const requested: string[] = [];
    const client = {
      audioStream: Promise.resolve({
        type: "success" as const,
        codec: ScrcpyAudioCodec.Raw,
        stream: makePacketStream(),
      }),
      close: mock(async () => undefined),
    } as unknown as MirrorSession["client"];

    const session = await openDeviceAudioSession(adb, () => undefined, {
      selectAudioCodecs: async () => ["raw"],
      createPlayer: (_muted, codec) => fakePlayer(codec),
      startServer: async (_adb, options) => {
        requested.push(String(options.value.audioCodec));
        return client;
      },
    });

    expect(requested).toEqual(["raw"]);
    expect(session.codec).toBe("raw");
  });

  test("falls back to raw without starting opus server if Opus player initialization fails", async () => {
    const requested: string[] = [];
    const client = {
      audioStream: Promise.resolve({
        type: "success" as const,
        codec: ScrcpyAudioCodec.Raw,
        stream: makePacketStream(),
      }),
      close: mock(async () => undefined),
    } as unknown as MirrorSession["client"];

    const session = await openDeviceAudioSession(adb, () => undefined, {
      selectAudioCodecs: async () => ["opus", "raw"],
      createPlayer: (_muted, codec) => {
        if (codec === "opus") throw new Error("AudioDecoder configure failed");
        return fakePlayer(codec);
      },
      startServer: async (_adb, options) => {
        requested.push(String(options.value.audioCodec));
        return client;
      },
    });

    expect(requested).toEqual(["raw"]);
    expect(session.codec).toBe("raw");
    expect(session.player.codec).toBe("raw");
  });

  test("falls back to raw and cleans up failed opus client/player when opus audio stream fails", async () => {
    const requested: string[] = [];
    const players: ReturnType<typeof fakePlayer>[] = [];
    const opusClose = mock(async () => undefined);
    const rawClose = mock(async () => undefined);

    const session = await openDeviceAudioSession(adb, () => undefined, {
      selectAudioCodecs: async () => ["opus", "raw"],
      createPlayer: (_muted, codec) => {
        const player = fakePlayer(codec);
        players.push(player);
        return player;
      },
      startServer: async (_adb, options) => {
        const codec = String(options.value.audioCodec);
        requested.push(codec);
        if (codec === "opus") {
          return {
            audioStream: Promise.resolve({ type: "errored" as const }),
            close: opusClose,
          } as unknown as MirrorSession["client"];
        }
        return {
          audioStream: Promise.resolve({
            type: "success" as const,
            codec: ScrcpyAudioCodec.Raw,
            stream: makePacketStream(),
          }),
          close: rawClose,
        } as unknown as MirrorSession["client"];
      },
    });

    expect(requested).toEqual(["opus", "raw"]);
    expect(players[0]!.dispose).toHaveBeenCalledTimes(1);
    expect(opusClose).toHaveBeenCalledTimes(1);
    expect(rawClose).toHaveBeenCalledTimes(0);
    expect(session.codec).toBe("raw");
    expect(session.player.codec).toBe("raw");
  });

  test("does not fall back to raw when cancelled during opus startup", async () => {
    let cancelled = false;
    const requested: string[] = [];
    const opusPlayer = fakePlayer("opus");
    const opusClose = mock(async () => undefined);

    await expect(
      openDeviceAudioSession(
        adb,
        () => {
          if (cancelled) throw new Error("音频启动已取消");
        },
        {
          selectAudioCodecs: async () => ["opus", "raw"],
          createPlayer: () => opusPlayer,
          startServer: async (_adb, options) => {
            requested.push(String(options.value.audioCodec));
            cancelled = true;
            return {
              audioStream: Promise.resolve({
                type: "success" as const,
                codec: ScrcpyAudioCodec.Opus,
                stream: makePacketStream(),
              }),
              close: opusClose,
            } as unknown as MirrorSession["client"];
          },
        },
      ),
    ).rejects.toThrow("音频启动已取消");

    expect(requested).toEqual(["opus"]);
    expect(opusPlayer.dispose).toHaveBeenCalledTimes(1);
    expect(opusClose).toHaveBeenCalledTimes(1);
  });

  test("playDeviceAudioWithFallback retries raw once when opus fails during playback", async () => {
    const opusClose = mock(async () => undefined);
    const rawClose = mock(async () => undefined);
    const opusPlayer = fakePlayer("opus");
    opusPlayer.play = mock(async () => {
      throw new Error("first opus frame decode failed");
    });
    const rawPlayer = fakePlayer("raw");
    const replaced: DeviceAudioSession[] = [];
    const requested: string[] = [];

    const initial: DeviceAudioSession = {
      codec: "opus",
      client: { close: opusClose } as unknown as MirrorSession["client"],
      player: opusPlayer,
      stream: makePacketStream(),
    };

    await playDeviceAudioWithFallback(
      adb,
      initial,
      new AbortController().signal,
      () => true,
      (next) => replaced.push(next),
      {
        createPlayer: (_muted, codec) => {
          expect(codec).toBe("raw");
          return rawPlayer;
        },
        startServer: async (_adb, options) => {
          requested.push(String(options.value.audioCodec));
          return {
            audioStream: Promise.resolve({
              type: "success" as const,
              codec: ScrcpyAudioCodec.Raw,
              stream: makePacketStream(),
            }),
            close: rawClose,
          } as unknown as MirrorSession["client"];
        },
      },
    );

    expect(opusPlayer.dispose).toHaveBeenCalledTimes(1);
    expect(opusClose).toHaveBeenCalledTimes(1);
    expect(requested).toEqual(["raw"]);
    expect(replaced).toHaveLength(1);
    expect(replaced[0]!.codec).toBe("raw");
    expect(rawPlayer.play).toHaveBeenCalledTimes(1);
  });

  test("playDeviceAudioWithFallback does not retry when stopped or switched, and propagates raw failure", async () => {
    const opusPlayer = fakePlayer("opus");
    opusPlayer.play = mock(async () => {
      throw new Error("opus decode failed");
    });
    const startServer = mock(async () => {
      throw new Error("raw server failed");
    });

    const initial: DeviceAudioSession = {
      codec: "opus",
      client: { close: mock(async () => undefined) } as unknown as MirrorSession["client"],
      player: opusPlayer,
      stream: makePacketStream(),
    };

    // Inactive session must not trigger raw fallback
    await expect(
      playDeviceAudioWithFallback(
        adb,
        initial,
        new AbortController().signal,
        () => false,
        () => {},
        { startServer: startServer as never },
      ),
    ).rejects.toThrow("opus decode failed");
    expect(startServer).toHaveBeenCalledTimes(0);

    // Active session retries raw once and propagates error if raw also fails
    await expect(
      playDeviceAudioWithFallback(
        adb,
        initial,
        new AbortController().signal,
        () => true,
        () => {},
        {
          createPlayer: (_muted, codec) => fakePlayer(codec),
          startServer: startServer as never,
        },
      ),
    ).rejects.toThrow("raw server failed");
    expect(startServer).toHaveBeenCalledTimes(1);
  });
});

describe("ScrcpyAudioPlayer decoding and cleanup", () => {
  test("decodes opus packets via WebCodecs AudioDecoder and posts planar stereo frames to AudioWorklet", async () => {
    installAudioEnvironment();

    const configured: AudioDecoderConfig[] = [];
    const decodedChunks: MockEncodedAudioChunk[] = [];
    const emittedFrames: ReturnType<typeof createFakeAudioData>[] = [];
    let flushCalls = 0;
    let closeCalls = 0;

    class MockOpusAudioDecoder {
      state: CodecState = "unconfigured";
      decodeQueueSize = 0;
      private readonly output: AudioDataOutputCallback;
      constructor(init: AudioDecoderInit) {
        this.output = init.output;
      }
      configure(config: AudioDecoderConfig) {
        configured.push(config);
        this.state = "configured";
      }
      decode(chunk: MockEncodedAudioChunk) {
        decodedChunks.push(chunk);
        const frame =
          decodedChunks.length === 1
            ? createFakeAudioData("f32-planar", [
                new Float32Array([0.25, -0.5]),
                new Float32Array([0.75, -0.25]),
              ])
            : createFakeAudioData("f32", [
                new Float32Array([0.125, -0.125]),
                new Float32Array([0.5, -0.5]),
              ]);
        emittedFrames.push(frame);
        this.output(frame as unknown as AudioData);
      }
      async flush() {
        flushCalls += 1;
      }
      close() {
        closeCalls += 1;
        this.state = "closed";
      }
    }

    globalThis.AudioDecoder =
      MockOpusAudioDecoder as unknown as typeof AudioDecoder;

    const player = new ScrcpyAudioPlayer(false, "opus");
    const packets: ScrcpyAudioStreamPacket[] = [
      { type: "configuration", data: new Uint8Array([0x41, 0x4f, 0x50, 0x55]) },
      { type: "data", pts: 1000n, data: new Uint8Array(0) },
      { type: "data", pts: 20_000n, data: new Uint8Array([1, 2, 3]) },
      { type: "data", pts: 40_000n, data: new Uint8Array([4, 5, 6]) },
    ];
    const stream = new ReadableStream<ScrcpyAudioStreamPacket>({
      start(controller) {
        for (const packet of packets) controller.enqueue(packet);
        controller.close();
      },
    });

    await player.play(stream, new AbortController().signal);

    expect(configured).toEqual([OPUS_AUDIO_DECODER_CONFIG]);
    expect(decodedChunks).toHaveLength(2);
    expect(decodedChunks[0]).toMatchObject({ type: "key", timestamp: 20_000 });
    expect(decodedChunks[1]).toMatchObject({ type: "key", timestamp: 40_000 });

    const node = MockAudioWorkletNode.instances[0]!;
    const dataMessages = node.messages.filter((m) => m.type === "data");
    expect(dataMessages).toHaveLength(2);
    expect(Array.from(dataMessages[0]!.left!)).toEqual([0.25, -0.5]);
    expect(Array.from(dataMessages[0]!.right!)).toEqual([0.75, -0.25]);
    expect(Array.from(dataMessages[1]!.left!)).toEqual([0.125, -0.125]);
    expect(Array.from(dataMessages[1]!.right!)).toEqual([0.5, -0.5]);
    expect(emittedFrames.every((frame) => frame.closed)).toBe(true);
    expect(flushCalls).toBe(1);

    player.dispose();
    player.dispose();
    expect(closeCalls).toBe(1);
    expect(node.messages.filter((m) => m.type === "remove")).toHaveLength(1);
  });

  test("decodes raw 16-bit stereo PCM across split packet boundaries", async () => {
    installAudioEnvironment();

    const pcm = new ArrayBuffer(8);
    const view = new DataView(pcm);
    view.setInt16(0, 16_384, true);
    view.setInt16(2, -16_384, true);
    view.setInt16(4, 8_192, true);
    view.setInt16(6, -8_192, true);
    const bytes = new Uint8Array(pcm);

    const player = new ScrcpyAudioPlayer(false, "raw");
    const stream = new ReadableStream<ScrcpyAudioStreamPacket>({
      start(controller) {
        controller.enqueue({ type: "data", data: bytes.subarray(0, 3) });
        controller.enqueue({ type: "data", data: bytes.subarray(3) });
        controller.close();
      },
    });

    await player.play(stream, new AbortController().signal);

    const node = MockAudioWorkletNode.instances[0]!;
    const dataMessages = node.messages.filter((m) => m.type === "data");
    expect(dataMessages).toHaveLength(1);
    expect(Array.from(dataMessages[0]!.left!)).toEqual([0.5, 0.25]);
    expect(Array.from(dataMessages[0]!.right!)).toEqual([-0.5, -0.25]);

    player.dispose();
  });

  test("closes decoder and cancels active stream when disposed or when decoder errors", async () => {
    installAudioEnvironment();

    let triggerError: ((error: DOMException) => void) | undefined;
    let decoderClosed = 0;

    class FailingOpusAudioDecoder {
      state: CodecState = "unconfigured";
      decodeQueueSize = 0;
      constructor(init: AudioDecoderInit) {
        triggerError = init.error;
      }
      configure() {
        this.state = "configured";
      }
      decode() {
        this.state = "closed";
        triggerError?.(new DOMException("corrupt opus frame", "EncodingError"));
      }
      close() {
        decoderClosed += 1;
        this.state = "closed";
      }
    }

    globalThis.AudioDecoder =
      FailingOpusAudioDecoder as unknown as typeof AudioDecoder;

    let cancelled = false;
    const player = new ScrcpyAudioPlayer(false, "opus");
    const stream = new ReadableStream<ScrcpyAudioStreamPacket>({
      start(controller) {
        controller.enqueue({
          type: "data",
          pts: 0n,
          data: new Uint8Array([0xff]),
        });
      },
      cancel() {
        cancelled = true;
      },
    });

    await expect(
      player.play(stream, new AbortController().signal),
    ).rejects.toThrow("corrupt opus frame");
    expect(cancelled).toBe(true);
    player.dispose();
    expect(decoderClosed).toBe(0);
  });

  test("aborting playback cancels the audio stream and closes Opus decoder on dispose", async () => {
    installAudioEnvironment();

    let decoderClosed = 0;
    class IdleOpusAudioDecoder {
      state: CodecState = "unconfigured";
      decodeQueueSize = 0;
      configure() {
        this.state = "configured";
      }
      decode() {}
      close() {
        decoderClosed += 1;
        this.state = "closed";
      }
    }

    globalThis.AudioDecoder =
      IdleOpusAudioDecoder as unknown as typeof AudioDecoder;

    let cancelled = false;
    const stream = new ReadableStream<ScrcpyAudioStreamPacket>({
      cancel() {
        cancelled = true;
      },
    });
    const abort = new AbortController();
    const player = new ScrcpyAudioPlayer(false, "opus");
    const playing = player.play(stream, abort.signal);
    await player.waitReady();
    while (!stream.locked) {
      await Promise.resolve();
    }
    expect(stream.locked).toBe(true);
    abort.abort();
    await playing;

    expect(cancelled).toBe(true);
    player.dispose();
    expect(decoderClosed).toBe(1);
  });

  test("rolls back decoder when configure throws during player initialization", () => {
    installAudioEnvironment();

    let decoderClosed = 0;
    class BrokenConfigAudioDecoder {
      state: CodecState = "unconfigured";
      configure() {
        throw new Error("unsupported opus config");
      }
      close() {
        decoderClosed += 1;
        this.state = "closed";
      }
    }

    globalThis.AudioDecoder =
      BrokenConfigAudioDecoder as unknown as typeof AudioDecoder;

    expect(() => new ScrcpyAudioPlayer(false, "opus")).toThrow(
      "unsupported opus config",
    );
    expect(decoderClosed).toBe(1);
  });
});
