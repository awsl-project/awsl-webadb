import { PHONE_AUDIO_FRAME_BYTES, PHONE_AUDIO_RATE } from "../../shared/phone";
import { describeMicrophoneError } from "./phone-sound";

export interface PhoneAudioEngine {
  start: () => Promise<void>;
  stop: () => void;
  recapture: () => Promise<void>;
  setMuted: (muted: boolean) => void;
  playDownlink: (pcmBuffer: ArrayBuffer) => void;
  isRunning: () => boolean;
}

function createAudioContext(): AudioContext {
  try {
    return new AudioContext({
      sampleRate: PHONE_AUDIO_RATE,
      latencyHint: "interactive",
    });
  } catch {
    return new AudioContext({ latencyHint: "interactive" });
  }
}

export function createPhoneAudioEngine(
  sendUplinkPcm: (pcm: ArrayBuffer) => void,
): PhoneAudioEngine {
  let ctx: AudioContext | null = null;
  let stream: MediaStream | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let silentGain: GainNode | null = null;
  let running = false;
  let muted = false;
  let nextPlayAt = 0;
  let captureGen = 0;

  const releaseStream = (target: MediaStream | null) => {
    target?.getTracks().forEach((track) => track.stop());
  };

  const stopCapture = () => {
    captureGen += 1;
    sourceNode?.disconnect();
    sourceNode = null;
    if (workletNode) {
      workletNode.port.onmessage = null;
      workletNode.port.close();
      workletNode.disconnect();
      workletNode = null;
    }
    silentGain?.disconnect();
    silentGain = null;
    releaseStream(stream);
    stream = null;
  };

  const startCapture = async (audioCtx: AudioContext, gen: number) => {
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) {
      throw new Error("当前浏览器不支持双向通话音频采集（请通过 HTTPS 或 localhost 访问）");
    }
    let acquired: MediaStream;
    try {
      acquired = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: { ideal: 1 },
          sampleRate: { ideal: PHONE_AUDIO_RATE },
        },
      });
    } catch (error) {
      throw new Error(describeMicrophoneError(error));
    }
    if (!running || ctx !== audioCtx || captureGen !== gen) {
      releaseStream(acquired);
      return;
    }
    stream = acquired;
    for (const track of acquired.getAudioTracks()) {
      track.enabled = !muted;
    }
    await audioCtx.audioWorklet.addModule(
      new URL("./microphone-worklet.js", import.meta.url),
    );
    if (!running || ctx !== audioCtx || captureGen !== gen || stream !== acquired) {
      releaseStream(acquired);
      if (stream === acquired) stream = null;
      return;
    }
    sourceNode = audioCtx.createMediaStreamSource(acquired);
    workletNode = new AudioWorkletNode(audioCtx, "webadb-microphone", {
      channelCount: 1,
      channelCountMode: "explicit",
      outputChannelCount: [1],
      processorOptions: {
        targetSampleRate: PHONE_AUDIO_RATE,
        packetBytes: PHONE_AUDIO_FRAME_BYTES,
      },
    });
    silentGain = audioCtx.createGain();
    silentGain.gain.value = 0;
    workletNode.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
      if (!running || muted || captureGen !== gen) return;
      if (event.data instanceof ArrayBuffer && event.data.byteLength === PHONE_AUDIO_FRAME_BYTES) {
        sendUplinkPcm(event.data);
      }
    };
    sourceNode.connect(workletNode);
    workletNode.connect(silentGain);
    silentGain.connect(audioCtx.destination);
  };

  const stop = () => {
    running = false;
    nextPlayAt = 0;
    stopCapture();
    const closing = ctx;
    ctx = null;
    if (closing && closing.state !== "closed") {
      void closing.close().catch(() => undefined);
    }
  };

  const start = async () => {
    if (running && ctx) {
      if (ctx.state === "suspended") await ctx.resume();
      return;
    }
    stop();
    running = true;
    nextPlayAt = 0;
    const gen = ++captureGen;
    const audioCtx = createAudioContext();
    ctx = audioCtx;
    try {
      if (audioCtx.state === "suspended") await audioCtx.resume();
      if (!running || ctx !== audioCtx || captureGen !== gen) {
        if (audioCtx.state !== "closed") void audioCtx.close().catch(() => undefined);
        return;
      }
      await startCapture(audioCtx, gen);
    } catch (error) {
      if (ctx === audioCtx && captureGen === gen) {
        stop();
      } else if (audioCtx.state !== "closed") {
        void audioCtx.close().catch(() => undefined);
      }
      throw error;
    }
  };

  const recapture = async () => {
    if (!running || !ctx) return;
    const audioCtx = ctx;
    stopCapture();
    const gen = captureGen;
    await startCapture(audioCtx, gen);
  };

  const setMuted = (nextMuted: boolean) => {
    muted = nextMuted;
    stream?.getAudioTracks().forEach((track) => {
      track.enabled = !nextMuted;
    });
  };

  const playDownlink = (pcmBuffer: ArrayBuffer) => {
    if (!running || !ctx || ctx.state === "closed") return;
    if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
    const sampleCount = Math.floor(pcmBuffer.byteLength / 2);
    if (sampleCount <= 0) return;

    const view = new DataView(pcmBuffer);
    const audioBuffer = ctx.createBuffer(1, sampleCount, PHONE_AUDIO_RATE);
    const channel = audioBuffer.getChannelData(0);
    for (let i = 0; i < sampleCount; i++) {
      channel[i] = view.getInt16(i * 2, true) / 32768;
    }

    const now = ctx.currentTime;
    // Bound jitter buffer between 20ms and 140ms so latency never drifts
    if (nextPlayAt < now + 0.01 || nextPlayAt > now + 0.14) {
      nextPlayAt = now + 0.03;
    }
    const src = ctx.createBufferSource();
    src.buffer = audioBuffer;
    src.connect(ctx.destination);
    src.start(nextPlayAt);
    nextPlayAt += audioBuffer.duration;
  };

  return {
    start,
    stop,
    recapture,
    setMuted,
    playDownlink,
    isRunning: () => running,
  };
}
