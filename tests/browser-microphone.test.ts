import { afterEach, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  MICROPHONE_AUDIO_CONSTRAINTS,
  streamBrowserMicrophone,
} from "../src/web/lib/browser-microphone";
import { MICROPHONE_PACKET_BYTES, MICROPHONE_RATE } from "../src/shared/microphone";

const WORKLET_CODE = readFileSync(
  new URL("../src/web/lib/microphone-worklet.js", import.meta.url),
  "utf8",
);

function instantiateWorklet(inputSampleRate: number, targetSampleRate = MICROPHONE_RATE) {
  const packets: ArrayBuffer[] = [];
  let registeredName = "";
  let ProcessorClass: (new (options?: unknown) => {
    process(inputs: Float32Array[][]): boolean;
  }) | null = null;

  class BaseAudioWorkletProcessor {
    port = {
      postMessage: (buffer: ArrayBuffer) => {
        packets.push(buffer);
      },
    };
  }

  const registerProcessor = (name: string, ctor: typeof ProcessorClass) => {
    registeredName = name;
    ProcessorClass = ctor;
  };

  new Function("AudioWorkletProcessor", "registerProcessor", "sampleRate", WORKLET_CODE)(
    BaseAudioWorkletProcessor,
    registerProcessor,
    inputSampleRate,
  );

  expect(registeredName).toBe("webadb-microphone");
  const instance = new ProcessorClass!({
    processorOptions: {
      targetSampleRate,
      packetBytes: MICROPHONE_PACKET_BYTES,
    },
  });
  return { instance, packets };
}

describe("microphone worklet PCM encoding and resampling", () => {
  test("48 kHz fast path emits exact 3840-byte packets and clamps full-scale samples", () => {
    const { instance, packets } = instantiateWorklet(48_000);
    const totalSamples = MICROPHONE_PACKET_BYTES / 2;
    for (let offset = 0; offset < totalSamples; offset += 128) {
      const block = new Float32Array(Math.min(128, totalSamples - offset));
      if (offset === 0) {
        block[0] = -2;
        block[1] = -1;
        block[2] = 0;
        block[3] = 0.5;
        block[4] = 1;
        block[5] = 2;
      }
      instance.process([[block]]);
    }

    expect(packets).toHaveLength(1);
    expect(packets[0]!.byteLength).toBe(MICROPHONE_PACKET_BYTES);
    const pcm = new Int16Array(packets[0]!);
    expect(Array.from(pcm.subarray(0, 6))).toEqual([
      -32768, -32768, 0, 16384, 32767, 32767,
    ]);
  });

  test("44.1 kHz and 16 kHz inputs resample seamlessly to 48 kHz packets across 128-sample blocks", () => {
    for (const sourceRate of [44_100, 16_000]) {
      const { instance, packets } = instantiateWorklet(sourceRate, 48_000);
      const freqHz = 1000;
      const durationSec = 0.2;
      const totalInput = Math.ceil(sourceRate * durationSec);
      let idx = 0;
      while (idx < totalInput) {
        const len = Math.min(128, totalInput - idx);
        const block = new Float32Array(len);
        for (let i = 0; i < len; i += 1) {
          block[i] = 0.5 * Math.sin((2 * Math.PI * freqHz * (idx + i)) / sourceRate);
        }
        idx += len;
        instance.process([[block]]);
      }

      expect(packets.length).toBeGreaterThanOrEqual(4);
      for (const packet of packets) {
        expect(packet.byteLength).toBe(MICROPHONE_PACKET_BYTES);
      }

      // Inspect the 3rd packet (steady state) for frequency and RMS continuity
      const pcm = new Int16Array(packets[2]!);
      let sumSq = 0;
      let zeroCrossings = 0;
      for (let i = 0; i < pcm.length; i += 1) {
        sumSq += pcm[i]! * pcm[i]!;
        if (
          i > 0 &&
          ((pcm[i - 1]! < 0 && pcm[i]! >= 0) || (pcm[i - 1]! >= 0 && pcm[i]! < 0))
        ) {
          zeroCrossings += 1;
        }
      }
      const rms = Math.sqrt(sumSq / pcm.length);
      const estFreqHz = (zeroCrossings / 2) * (48_000 / pcm.length);
      expect(rms).toBeGreaterThan(10_000);
      expect(rms).toBeLessThan(12_500);
      expect(Math.abs(estFreqHz - freqHz)).toBeLessThan(35);
    }
  });
});

describe("streamBrowserMicrophone lifecycle", () => {
  const originalAudioContext = globalThis.AudioContext;
  const originalAudioWorkletNode = globalThis.AudioWorkletNode;
  const originalWebSocket = globalThis.WebSocket;
  const originalWindow = globalThis.window;
  const originalLocation = globalThis.location;

  afterEach(() => {
    Reflect.deleteProperty(navigator, "mediaDevices");
    globalThis.AudioContext = originalAudioContext;
    globalThis.AudioWorkletNode = originalAudioWorkletNode;
    globalThis.WebSocket = originalWebSocket;
    globalThis.window = originalWindow;
    globalThis.location = originalLocation;
  });

  test("enables AEC/NS/AGC, falls back on non-48 kHz AudioContext, enforces backpressure and cleans up on abort", async () => {
    const mediaCalls: MediaStreamConstraints[] = [];
    const track = Object.assign(new EventTarget(), {
      readyState: "live",
      stop: mock(() => {}),
    });
    const stream = {
      getTracks: () => [track],
      getAudioTracks: () => [track],
    };

    let contextConstructorCalls = 0;
    let contextClosed = false;
    const sourceConnect = mock((node: unknown) => node);
    class Fallback44kAudioContext {
      sampleRate = 44_100;
      state: AudioContextState = "running";
      destination = { kind: "destination" };
      audioWorklet = { addModule: mock(async () => undefined) };
      constructor(options?: AudioContextOptions) {
        contextConstructorCalls += 1;
        if (options?.sampleRate === MICROPHONE_RATE) {
          throw new DOMException("unsupported sample rate", "NotSupportedError");
        }
      }
      resume = mock(async () => undefined);
      createMediaStreamSource = mock(() => ({ connect: sourceConnect }));
      close = mock(async () => {
        contextClosed = true;
        this.state = "closed";
      });
    }

    let createdWorklet: FakeAudioWorkletNode | undefined;
    let workletOptions: AudioWorkletNodeOptions | undefined;
    class FakeAudioWorkletNode {
      port = {
        onmessage: null as ((event: { data: ArrayBuffer }) => void) | null,
        close: mock(() => {}),
      };
      onprocessorerror: (() => void) | null = null;
      connect = mock(() => {});
      constructor(_ctx: unknown, _name: string, options?: AudioWorkletNodeOptions) {
        workletOptions = options;
        createdWorklet = this;
      }
    }

    let createdSocket: FakeWebSocket | undefined;
    class FakeWebSocket {
      static OPEN = 1;
      static CLOSING = 2;
      readyState = 1;
      bufferedAmount = 0;
      sent: ArrayBuffer[] = [];
      onclose: ((event: { reason?: string }) => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      constructor(public url: URL) {
        createdSocket = this;
      }
      send(data: ArrayBuffer) {
        this.sent.push(data);
      }
      close(_code?: number, reason = "") {
        this.readyState = 3;
        this.onclose?.({ reason });
      }
    }

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async (constraints: MediaStreamConstraints) => {
          mediaCalls.push(constraints);
          return stream;
        },
      },
    });
    globalThis.AudioContext = Fallback44kAudioContext as unknown as typeof AudioContext;
    globalThis.AudioWorkletNode = FakeAudioWorkletNode as unknown as typeof AudioWorkletNode;
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    globalThis.window = { AudioWorkletNode: FakeAudioWorkletNode } as unknown as Window &
      typeof globalThis;
    globalThis.location = new URL("https://adb.example/app") as unknown as Location;

    const controller = new AbortController();
    const onReady = mock(() => {});
    const running = streamBrowserMicrophone("session-1", controller.signal, onReady);

    while (!createdSocket) {
      await Promise.resolve();
    }
    expect(contextConstructorCalls).toBe(2);
    expect(mediaCalls).toEqual([{ audio: MICROPHONE_AUDIO_CONSTRAINTS }]);
    expect(workletOptions?.processorOptions).toEqual({
      targetSampleRate: MICROPHONE_RATE,
      packetBytes: MICROPHONE_PACKET_BYTES,
    });
    expect(createdSocket.url.href).toBe(
      "wss://adb.example/ws/microphone?sessionId=session-1&shared=1",
    );

    createdSocket.onmessage?.({ data: "ready" });
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(sourceConnect).toHaveBeenCalledTimes(1);
    expect(createdWorklet!.connect).toHaveBeenCalledTimes(1);

    // Send one packet when below backpressure threshold, drop one when above
    const packet = new ArrayBuffer(MICROPHONE_PACKET_BYTES);
    createdWorklet!.port.onmessage?.({ data: packet });
    expect(createdSocket.sent).toHaveLength(1);
    createdSocket.bufferedAmount = MICROPHONE_PACKET_BYTES * 3;
    createdWorklet!.port.onmessage?.({ data: packet });
    expect(createdSocket.sent).toHaveLength(1);

    controller.abort();
    await running;
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(createdWorklet!.port.close).toHaveBeenCalledTimes(1);
    expect(contextClosed).toBe(true);
  });

  test("maps NotAllowedError to permission error and closes AudioContext", async () => {
    let contextClosed = false;
    class MockAudioContext {
      sampleRate = 48_000;
      state: AudioContextState = "running";
      resume = mock(async () => undefined);
      close = mock(async () => {
        contextClosed = true;
        this.state = "closed";
      });
    }
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => {
          throw new DOMException("denied", "NotAllowedError");
        },
      },
    });
    globalThis.AudioContext = MockAudioContext as unknown as typeof AudioContext;
    globalThis.window = { AudioWorkletNode: class {} } as unknown as Window & typeof globalThis;

    await expect(
      streamBrowserMicrophone("s1", new AbortController().signal, () => {}),
    ).rejects.toThrow("请允许此网页使用麦克风");
    expect(contextClosed).toBe(true);
  });

  test("stops late-arriving MediaStream tracks when aborted while getUserMedia is pending", async () => {
    let contextClosed = false;
    class MockAudioContext {
      sampleRate = 48_000;
      state: AudioContextState = "running";
      resume = mock(async () => undefined);
      close = mock(async () => {
        contextClosed = true;
        this.state = "closed";
      });
    }
    const track = Object.assign(new EventTarget(), {
      readyState: "live",
      stop: mock(() => {}),
    });
    const lateStream = {
      getTracks: () => [track],
      getAudioTracks: () => [track],
    };
    let resolveMedia!: (value: typeof lateStream) => void;
    const pendingMedia = new Promise<typeof lateStream>((resolve) => {
      resolveMedia = resolve;
    });

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: () => pendingMedia,
      },
    });
    globalThis.AudioContext = MockAudioContext as unknown as typeof AudioContext;
    globalThis.window = { AudioWorkletNode: class {} } as unknown as Window &
      typeof globalThis;

    const controller = new AbortController();
    const running = streamBrowserMicrophone("s1", controller.signal, () => {});
    await Promise.resolve();
    controller.abort();
    await expect(running).rejects.toThrow();
    expect(contextClosed).toBe(true);
    expect(track.stop).toHaveBeenCalledTimes(0);

    // Late permission grant resolves after cancellation — tracks must be stopped immediately
    resolveMedia(lateStream);
    await pendingMedia;
    await Promise.resolve();
    expect(track.stop).toHaveBeenCalledTimes(1);
  });
});
