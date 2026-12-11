import { MICROPHONE_PACKET_BYTES, MICROPHONE_RATE } from "../../shared/microphone";

export async function streamBrowserMicrophone(
  sessionId: string,
  signal: AbortSignal,
  onReady: (shared: boolean) => void,
) {
  if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode)
    throw new Error("麦克风需要支持音频采集的浏览器，请通过 HTTPS 或 localhost 打开");
  signal.throwIfAborted();
  const context = new AudioContext({ sampleRate: MICROPHONE_RATE });
  let stream: MediaStream | undefined;
  let socket: WebSocket | undefined;
  let worklet: AudioWorkletNode | undefined;
  const stop = () => {
    stream?.getTracks().forEach((track) => track.stop());
    worklet?.port.close();
    if (socket && socket.readyState < WebSocket.CLOSING) socket.close();
    if (context.state !== "closed") void context.close().catch(() => undefined);
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const resumed = context.resume();
    void resumed.catch(() => undefined);
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    signal.throwIfAborted();
    await resumed;
    if (context.sampleRate !== MICROPHONE_RATE)
      throw new Error("浏览器不支持 48 kHz 麦克风采集");
    await context.audioWorklet.addModule(new URL("./microphone-worklet.js", import.meta.url));
    signal.throwIfAborted();
    const track = stream.getAudioTracks()[0];
    if (track?.readyState !== "live") throw new Error("浏览器麦克风已断开");
    const source = context.createMediaStreamSource(stream);
    const processor = new AudioWorkletNode(context, "webadb-microphone", {
      channelCount: 1,
      channelCountMode: "explicit",
      outputChannelCount: [1],
    });
    worklet = processor;
    const url = new URL("/ws/microphone", location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("sessionId", sessionId);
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
