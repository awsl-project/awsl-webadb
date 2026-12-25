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

  const stopCapture = () => {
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
    stream?.getTracks().forEach((track) => track.stop());
    stream = null;
  };

  const startCapture = async (audioCtx: AudioContext) => {
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) {
      throw new Error("当前浏览器不支持双向通话音频采集（请通过 HTTPS 或 localhost 访问）");
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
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
    if (!running) {
      stopCapture();
      return;
    }
    for (const track of stream.getAudioTracks()) {
      track.enabled = !muted;
    }
    await audioCtx.audioWorklet.addModule(
      new URL("./microphone-worklet.js", import.meta.url),
    );
    if (!running || !stream) {
      stopCapture();
      return;
    }
    sourceNode = audioCtx.createMediaStreamSource(stream);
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
      if (!running || muted) return;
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
    if (ctx && ctx.state !== "closed") {
      void ctx.close().catch(() => undefined);
    }
    ctx = null;
  };

  const start = async () => {
    if (running && ctx) {
      if (ctx.state === "suspended") await ctx.resume();
      return;
    }
    running = true;
    nextPlayAt = 0;
    try {
      ctx = createAudioContext();
      if (ctx.state === "suspended") await ctx.resume();
      await startCapture(ctx);
    } catch (error) {
      stop();
      throw error;
    }
  };

  const recapture = async () => {
    if (!running || !ctx) return;
    stopCapture();
    await startCapture(ctx);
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
