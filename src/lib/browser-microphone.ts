import { MICROPHONE_PACKET_BYTES, MICROPHONE_RATE } from "../../shared/microphone";
import { LOCAL_NODE_ID, normalizeNodeId } from "../../shared/nodes";
import { isMeshNodeId } from "./node-transport";

export const MICROPHONE_AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  channelCount: { ideal: 1 },
  sampleRate: { ideal: MICROPHONE_RATE },
};

function createMicrophoneAudioContext() {
  try {
    return new AudioContext({
      sampleRate: MICROPHONE_RATE,
      latencyHint: "interactive",
    });
  } catch {
    return new AudioContext({ latencyHint: "interactive" });
  }
}

export async function streamBrowserMicrophone(
  sessionId: string,
  signal: AbortSignal,
  onReady: (shared: boolean) => void,
  nodeId = LOCAL_NODE_ID,
) {
  const targetNodeId = normalizeNodeId(nodeId);
  if (isMeshNodeId(targetNodeId)) {
    throw new Error("当前 Mesh 隧道暂不支持远端实时麦克风推流，请使用局域网直连或 HTTP 远端节点");
  }
  if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode)
    throw new Error("麦克风需要支持音频采集的浏览器，请通过 HTTPS 或 localhost 打开");
  signal.throwIfAborted();
  const context = createMicrophoneAudioContext();
  let stream: MediaStream | undefined;
  let socket: WebSocket | undefined;
  let worklet: AudioWorkletNode | undefined;
  const stop = () => {
    const activeStream = stream;
    stream = undefined;
    activeStream?.getTracks().forEach((track) => track.stop());
    const activeWorklet = worklet;
    worklet = undefined;
    activeWorklet?.port.close();
    const activeSocket = socket;
    socket = undefined;
    if (activeSocket && activeSocket.readyState < WebSocket.CLOSING)
      activeSocket.close();
    if (context.state !== "closed") void context.close().catch(() => undefined);
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const resumed = context.resume();
    void resumed.catch(() => undefined);
    const acquire = navigator.mediaDevices
      .getUserMedia({ audio: MICROPHONE_AUDIO_CONSTRAINTS })
      .then((media) => {
        if (signal.aborted) {
          media.getTracks().forEach((track) => track.stop());
        }
        return media;
      });
    stream = await Promise.race([
      acquire,
      new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        }),
      ),
    ]);
    signal.throwIfAborted();
    await resumed;
    await context.audioWorklet.addModule(new URL("./microphone-worklet.js", import.meta.url));
    signal.throwIfAborted();
    const track = stream.getAudioTracks()[0];
    if (track?.readyState !== "live") throw new Error("浏览器麦克风已断开");
    const source = context.createMediaStreamSource(stream);
    const processor = new AudioWorkletNode(context, "webadb-microphone", {
      channelCount: 1,
      channelCountMode: "explicit",
      outputChannelCount: [1],
      processorOptions: {
        targetSampleRate: MICROPHONE_RATE,
        packetBytes: MICROPHONE_PACKET_BYTES,
      },
    });
    worklet = processor;
    const wsPath =
      targetNodeId === LOCAL_NODE_ID
        ? "/ws/microphone"
        : `/ws/nodes/${encodeURIComponent(targetNodeId)}/microphone`;
    const url = new URL(wsPath, location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("sessionId", sessionId);
    url.searchParams.set("shared", "1");
    const channel = new WebSocket(url);
    socket = channel;
    track.addEventListener("ended", () => channel.close(4000, "浏览器麦克风已断开"), { once: true });
    processor.onprocessorerror = () => channel.close(4000, "浏览器麦克风处理失败");
    processor.port.onmessage = ({ data }) => {
      if (channel.readyState === WebSocket.OPEN && channel.bufferedAmount < MICROPHONE_PACKET_BYTES * 3)
        channel.send(data);
    };
    const timeout = setTimeout(() => channel.close(4000, "连接手机麦克风超时"), 15_000);
    try {
      await new Promise<void>((resolve, reject) => {
        channel.onclose = ({ reason }) => {
          if (signal.aborted) resolve();
          else reject(new Error(reason || "麦克风连接已断开"));
        };
        channel.onmessage = ({ data }) => {
          if (
            signal.aborted ||
            (data !== "ready" && data !== "ready:shared" && data !== "ready:single")
          )
            return;
          channel.onmessage = null;
          clearTimeout(timeout);
          source.connect(processor).connect(context.destination);
          onReady(data === "ready:shared");
        };
      });
    } finally {
      clearTimeout(timeout);
    }
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotAllowedError")
      throw new Error("请允许此网页使用麦克风");
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
  }
}
