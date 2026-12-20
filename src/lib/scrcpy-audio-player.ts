import type { ScrcpyAudioStreamPacket } from "@yume-chan/scrcpy";
import type { ReadableStream } from "@yume-chan/stream-extra";

export type ScrcpyAudioCodecOption = "opus" | "raw";

const SAMPLE_RATE = 48_000;
const CHANNELS = 2;
const BYTES_PER_FRAME = CHANNELS * 2;
const PROCESSOR_NAME = "scrcpy-pcm-player";
const MAX_DECODE_QUEUE_SIZE = 32;
const DEFAULT_OPUS_FRAME_DURATION_US = 20_000;

export const OPUS_AUDIO_DECODER_CONFIG: AudioDecoderConfig = {
  codec: "opus",
  sampleRate: SAMPLE_RATE,
  numberOfChannels: CHANNELS,
};

export async function isOpusAudioSupported(): Promise<boolean> {
  if (
    typeof AudioDecoder === "undefined"
    || typeof EncodedAudioChunk === "undefined"
    || typeof AudioDecoder.isConfigSupported !== "function"
  ) {
    return false;
  }
  try {
    const result = await AudioDecoder.isConfigSupported(OPUS_AUDIO_DECODER_CONFIG);
    return Boolean(result?.supported);
  } catch {
    return false;
  }
}

export async function selectAudioCodecs(): Promise<ScrcpyAudioCodecOption[]> {
  return (await isOpusAudioSupported()) ? ["opus", "raw"] : ["raw"];
}

const WORKLET_SOURCE = `
class ScrcpyPcmPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.streams = new Map();
    this.left = new Float32Array(128);
    this.right = new Float32Array(128);
    this.port.onmessage = ({ data }) => {
      if (data.type === "remove") {
        this.streams.delete(data.id);
        return;
      }
      let stream = this.streams.get(data.id);
      if (!stream) {
        stream = {
          queue: [],
          offset: 0,
          bufferedFrames: 0,
          started: false,
          fadeIn: false,
        };
        this.streams.set(data.id, stream);
      }
      if (data.type === "reset") {
        stream.queue = [];
        stream.offset = 0;
        stream.bufferedFrames = 0;
        stream.started = false;
        stream.fadeIn = false;
        return;
      }
      stream.queue.push(data);
      stream.bufferedFrames += data.left.length;
      while (stream.bufferedFrames > sampleRate * 1.5 && stream.queue.length > 1) {
        const dropped = stream.queue.shift();
        stream.bufferedFrames -= dropped.left.length - stream.offset;
        stream.offset = 0;
      }
    };
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    const outputLeft = output[0];
    const outputRight = output[1];
    outputLeft.fill(0);
    outputRight.fill(0);
    if (this.left.length !== outputLeft.length) {
      this.left = new Float32Array(outputLeft.length);
      this.right = new Float32Array(outputRight.length);
    }

    for (const stream of this.streams.values()) {
      this.left.fill(0);
      this.right.fill(0);
      if (!stream.started) {
        if (stream.bufferedFrames < sampleRate * 0.2) {
          continue;
        }
        stream.started = true;
        stream.fadeIn = true;
      }

      let outputOffset = 0;
      while (outputOffset < this.left.length && stream.queue.length) {
        const chunk = stream.queue[0];
        const available = chunk.left.length - stream.offset;
        const length = Math.min(this.left.length - outputOffset, available);
        this.left.set(chunk.left.subarray(stream.offset, stream.offset + length), outputOffset);
        this.right.set(chunk.right.subarray(stream.offset, stream.offset + length), outputOffset);
        stream.offset += length;
        outputOffset += length;
        stream.bufferedFrames -= length;
        if (stream.offset === chunk.left.length) {
          stream.queue.shift();
          stream.offset = 0;
        }
      }
      if (stream.fadeIn) {
        const fadeLength = Math.min(128, outputOffset);
        for (let i = 0; i < fadeLength; i += 1) {
          const gain = (i + 1) / fadeLength;
          this.left[i] *= gain;
          this.right[i] *= gain;
        }
        stream.fadeIn = false;
      }
      if (!stream.queue.length) {
        const fadeLength = Math.min(128, outputOffset);
        for (let i = 0; i < fadeLength; i += 1) {
          const index = outputOffset - fadeLength + i;
          const gain = 1 - (i + 1) / fadeLength;
          this.left[index] *= gain;
          this.right[index] *= gain;
        }
        stream.started = false;
      }
      for (let i = 0; i < outputLeft.length; i += 1) {
        outputLeft[i] += this.left[i];
        outputRight[i] += this.right[i];
      }
    }
    for (let i = 0; i < outputLeft.length; i += 1) {
      outputLeft[i] = Math.max(-1, Math.min(1, outputLeft[i]));
      outputRight[i] = Math.max(-1, Math.min(1, outputRight[i]));
    }
    return true;
  }
}
registerProcessor("${PROCESSOR_NAME}", ScrcpyPcmPlayer);
`;

let sharedContext: AudioContext | null = null;
let sharedUsers = 0;
let meter: AnalyserNode | undefined;
const samples = new Float32Array(2048);

export function audioOutputLevel() {
  if (!sharedUsers || !meter) return "";
  if (sharedContext?.state !== "running") return "音频已暂停";
  meter.getFloatTimeDomainData(samples);
  let peak = 0;
  for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
  return peak < 0.0001 ? "无声" : `${Math.round(20 * Math.log10(peak))} dBFS`;
}

function audioOutput(context: AudioContext) {
  if (!context.createAnalyser) return context.destination;
  if (!meter) {
    meter = context.createAnalyser();
    meter.connect(context.destination);
  }
  return meter;
}

let closeTimer: ReturnType<typeof setTimeout> | undefined;
let workletContext: AudioContext | null = null;
let workletNode: AudioWorkletNode | null = null;
let workletSetup: Promise<AudioWorkletNode> | null = null;
let nextStreamId = 1;

function getAudioContext() {
  if (sharedContext && sharedContext.state !== "closed") {
    return sharedContext;
  }
  sharedContext = new AudioContext({ latencyHint: "interactive", sampleRate: SAMPLE_RATE });
  return sharedContext;
}

function acquireAudioContext() {
  if (closeTimer !== undefined) {
    globalThis.clearTimeout(closeTimer);
    closeTimer = undefined;
  }
  sharedUsers += 1;
  return getAudioContext();
}

function prepareAudioWorklet(context: AudioContext) {
  if (workletContext === context && workletSetup) {
    return workletSetup;
  }
  workletContext = context;
  const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], {
    type: "text/javascript",
  }));
  workletSetup = context.audioWorklet.addModule(url).then(() => {
    const node = new AudioWorkletNode(context, PROCESSOR_NAME, {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [CHANNELS],
    });
    node.connect(audioOutput(context));
    workletNode = node;
    return node;
  }).catch((error) => {
    if (workletContext === context) {
      workletContext = null;
      workletSetup = null;
    }
    throw error;
  }).finally(() => URL.revokeObjectURL(url));
  return workletSetup;
}

function releaseAudioContext(context: AudioContext) {
  sharedUsers = Math.max(sharedUsers - 1, 0);
  if (sharedUsers) {
    return;
  }
  closeTimer = globalThis.setTimeout(() => {
    closeTimer = undefined;
    if (sharedUsers || sharedContext !== context) {
      return;
    }
    sharedContext = null;
    meter?.disconnect();
    meter = undefined;
    workletContext = null;
    workletNode?.port.close();
    workletNode?.disconnect();
    workletNode = null;
    workletSetup = null;
    void context.close();
  }, 60_000);
  if (typeof closeTimer === "object" && closeTimer !== null && "unref" in closeTimer) {
    (closeTimer as { unref?: () => void }).unref?.();
  }
}

export function resumeScrcpyAudio() {
  const context = sharedContext;
  if (context?.state === "suspended") {
    void context.resume().catch(() => undefined);
  }
}

export class ScrcpyAudioPlayer {
  readonly codec: ScrcpyAudioCodecOption;
  private readonly context = acquireAudioContext();
  private readonly id = nextStreamId++;
  private readonly ready?: Promise<AudioWorkletNode>;
  private node?: AudioWorkletNode;
  private readonly scheduled = new Set<AudioBufferSourceNode>();
  private nextStart = 0;
  private decoder?: AudioDecoder;
  private decoderError?: Error;
  private cancelActiveRead?: () => void;
  private remainder = new Uint8Array(0);
  private fallbackTimestamp = 0;
  private muted: boolean;
  private disposed = false;

  constructor(muted = false, codec: ScrcpyAudioCodecOption = "raw") {
    this.muted = muted;
    this.codec = codec;
    if (codec === "opus") {
      try {
        this.decoder = this.createOpusDecoder();
      } catch (error) {
        this.dispose();
        throw error;
      }
    }
    void this.resume();
    if (!this.context.audioWorklet) return;
    this.ready = prepareAudioWorklet(this.context).then((node) => {
      this.node = node;
      if (this.disposed) {
        node.port.postMessage({ type: "remove", id: this.id });
      }
      return node;
    });
  }

  async resume() {
    if (!this.disposed && this.context.state === "suspended") {
      await this.context.resume().catch(() => undefined);
    }
  }

  async waitReady() {
    await this.ready;
  }

  throwIfFailed() {
    if (this.decoderError) {
      throw this.decoderError;
    }
    if (this.codec === "opus" && (!this.decoder || this.decoder.state === "closed")) {
      throw new Error("Opus 音频解码器已关闭");
    }
  }

  setMuted(muted: boolean) {
    if (this.disposed || this.muted === muted) {
      return;
    }
    this.muted = muted;
    this.clearBuffers();
    this.node?.port.postMessage({ type: "reset", id: this.id });
    void this.resume();
  }

  async play(stream: ReadableStream<ScrcpyAudioStreamPacket>, signal: AbortSignal) {
    await this.ready;
    if (this.disposed || signal.aborted) {
      await stream.cancel().catch(() => undefined);
      return;
    }
    this.throwIfFailed();
    const reader = stream.getReader();
    const cancel = () => {
      void reader.cancel().catch(() => undefined);
    };
    this.cancelActiveRead = cancel;
    signal.addEventListener("abort", cancel, { once: true });
    let finished = false;
    try {
      while (!this.disposed && !signal.aborted && !this.decoderError) {
        const { done, value } = await reader.read();
        if (done) {
          finished = true;
          break;
        }
        if (this.disposed || signal.aborted || this.decoderError) {
          break;
        }
        if (value.type === "data") {
          if (this.codec === "opus") {
            this.enqueueOpus(value.data, value.pts);
          } else {
            this.enqueuePcm(value.data);
          }
        }
      }
      if (this.decoderError && !this.disposed && !signal.aborted) {
        throw this.decoderError;
      }
      if (
        finished
        && !this.disposed
        && !signal.aborted
        && !this.decoderError
        && this.codec === "opus"
        && this.decoder?.state === "configured"
        && typeof this.decoder.flush === "function"
      ) {
        await this.decoder.flush();
      }
    } finally {
      if (this.cancelActiveRead === cancel) {
        this.cancelActiveRead = undefined;
      }
      signal.removeEventListener("abort", cancel);
      if (!finished) {
        await reader.cancel().catch(() => undefined);
      }
      reader.releaseLock();
    }
  }

  dispose() {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    const cancel = this.cancelActiveRead;
    this.cancelActiveRead = undefined;
    cancel?.();
    const decoder = this.decoder;
    this.decoder = undefined;
    if (decoder && decoder.state !== "closed") {
      try {
        decoder.close();
      } catch {
        // Ignore close races during teardown.
      }
    }
    void this.ready?.catch(() => undefined);
    this.node?.port.postMessage({ type: "remove", id: this.id });
    this.clearBuffers();
    releaseAudioContext(this.context);
  }

  private clearBuffers() {
    this.remainder = new Uint8Array(0);
    for (const source of this.scheduled) source.stop();
    this.scheduled.clear();
    this.nextStart = 0;
  }

  private createOpusDecoder(): AudioDecoder {
    if (
      typeof AudioDecoder === "undefined"
      || typeof EncodedAudioChunk === "undefined"
    ) {
      throw new Error("浏览器不支持 Opus 音频解码");
    }
    const decoder = new AudioDecoder({
      output: (audioData) => this.enqueueAudioData(audioData),
      error: (error) => this.handleDecoderError(error),
    });
    try {
      decoder.configure(OPUS_AUDIO_DECODER_CONFIG);
      if (decoder.state !== "configured") {
        throw new Error("Opus 音频解码器初始化失败");
      }
      return decoder;
    } catch (error) {
      if (decoder.state !== "closed") {
        try {
          decoder.close();
        } catch {
          // Ignore close failure on rollback.
        }
      }
      throw error;
    }
  }

  private handleDecoderError(error: DOMException) {
    if (this.disposed) {
      return;
    }
    this.decoderError = error instanceof Error ? error : new Error(String(error));
    this.cancelActiveRead?.();
  }

  private isPlaybackActive() {
    return (
      !this.muted
      && (typeof document === "undefined" || document.visibilityState !== "hidden")
      && this.context.state === "running"
    );
  }

  private postStereoFrames(left: Float32Array, right: Float32Array) {
    if (this.node) {
      this.node.port.postMessage(
        { type: "data", id: this.id, left, right },
        [left.buffer, right.buffer],
      );
      return;
    }
    const now = this.context.currentTime;
    if (this.nextStart > now + 0.5) return;
    if (this.nextStart <= now) this.nextStart = now + 0.1;
    const buffer = this.context.createBuffer(CHANNELS, left.length, SAMPLE_RATE);
    buffer.getChannelData(0).set(left);
    buffer.getChannelData(1).set(right);
    const source = this.context.createBufferSource();
    source.buffer = buffer;
    source.connect(audioOutput(this.context));
    this.scheduled.add(source);
    source.onended = () => this.scheduled.delete(source);
    source.start(this.nextStart);
    this.nextStart += buffer.duration;
  }

  private enqueueOpus(data: Uint8Array, pts?: bigint) {
    if (this.disposed || !data.byteLength || !this.isPlaybackActive()) {
      return;
    }
    const decoder = this.decoder;
    if (!decoder || decoder.state !== "configured") {
      return;
    }
    if (decoder.decodeQueueSize > MAX_DECODE_QUEUE_SIZE) {
      return;
    }
    const timestamp = pts !== undefined ? Number(pts) : this.fallbackTimestamp;
    this.fallbackTimestamp = timestamp + DEFAULT_OPUS_FRAME_DURATION_US;
    decoder.decode(
      new EncodedAudioChunk({
        type: "key",
        timestamp,
        data,
      }),
    );
  }

  private enqueueAudioData(audioData: AudioData) {
    try {
      if (this.disposed || !this.isPlaybackActive()) {
        return;
      }
      const frames = audioData.numberOfFrames;
      const channels = audioData.numberOfChannels;
      if (!frames || !channels) {
        return;
      }
      const left = new Float32Array(frames);
      const right = new Float32Array(frames);
      const format = audioData.format;
      if (format === "f32-planar") {
        audioData.copyTo(left, { planeIndex: 0 });
        if (channels > 1) {
          audioData.copyTo(right, { planeIndex: 1 });
        } else {
          right.set(left);
        }
      } else if (format === "f32") {
        const interleaved = new Float32Array(frames * channels);
        audioData.copyTo(interleaved, { planeIndex: 0 });
        const rightOffset = channels > 1 ? 1 : 0;
        for (let frame = 0; frame < frames; frame += 1) {
          const base = frame * channels;
          left[frame] = interleaved[base]!;
          right[frame] = interleaved[base + rightOffset]!;
        }
      } else {
        audioData.copyTo(left, { planeIndex: 0, format: "f32-planar" });
        if (channels > 1) {
          audioData.copyTo(right, { planeIndex: 1, format: "f32-planar" });
        } else {
          right.set(left);
        }
      }
      this.postStereoFrames(left, right);
    } finally {
      audioData.close();
    }
  }

  private enqueuePcm(data: Uint8Array) {
    if (!this.isPlaybackActive()) {
      this.remainder = new Uint8Array(0);
      return;
    }
    let joined = data;
    if (this.remainder.byteLength) {
      joined = new Uint8Array(this.remainder.byteLength + data.byteLength);
      joined.set(this.remainder);
      joined.set(data, this.remainder.byteLength);
    }
    const frames = Math.floor(joined.byteLength / BYTES_PER_FRAME);
    if (!frames || this.disposed) {
      this.remainder = new Uint8Array(joined);
      return;
    }
    const consumed = frames * BYTES_PER_FRAME;
    this.remainder = consumed === joined.byteLength
      ? new Uint8Array(0)
      : new Uint8Array(joined.slice(consumed));

    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    const samples = new DataView(joined.buffer, joined.byteOffset, consumed);
    for (let frame = 0; frame < frames; frame += 1) {
      left[frame] = samples.getInt16(frame * BYTES_PER_FRAME, true) / 32_768;
      right[frame] = samples.getInt16(frame * BYTES_PER_FRAME + 2, true) / 32_768;
    }

    this.postStereoFrames(left, right);
  }
}

export { ScrcpyAudioPlayer as ScrcpyPcmAudioPlayer };
