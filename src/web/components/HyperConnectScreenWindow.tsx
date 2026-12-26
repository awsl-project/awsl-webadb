import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type PointerEvent,
  type WheelEvent,
} from "react";
import { ArrowLeft, Home, Keyboard, RefreshCw, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DesktopWindow, type DesktopWindowState } from "./DesktopWindow";
import { createHyperConnectClient } from "../lib/hyperconnect";
import { ANDROID_KEYS } from "../lib/android-input";
import { DEFAULT_ICE_SERVERS } from "../../shared/mesh/protocol";
import { LOCAL_NODE_ID } from "../../shared/nodes";
import type { HyperConnectScreen } from "../../shared/hyperconnect";

export interface HyperConnectScreenWindowProps {
  nodeId: string;
  screen: HyperConnectScreen;
  zIndex: number;
  active: boolean;
  onFocus: () => void;
  onClose: () => void;
}

const MOUSE_ACTION = {
  LeftDown: 0,
  LeftUp: 1,
  RightDown: 2,
  RightUp: 3,
  LeftDoubleClick: 4,
  Move: 5,
  WheelForward: 6,
  WheelBackward: 7,
} as const;

function modifierMeta(event: KeyboardEvent): number {
  let meta = 0;
  if (event.shiftKey) meta |= 0x41;
  if (event.altKey) meta |= 0x12;
  if (event.ctrlKey) meta |= 0x3000;
  if (event.metaKey) meta |= 0x30000;
  return meta;
}

export function HyperConnectScreenWindow({
  nodeId,
  screen,
  zIndex,
  active,
  onFocus,
  onClose,
}: HyperConnectScreenWindowProps) {
  const client = useMemo(() => createHyperConnectClient(nodeId), [nodeId]);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const lastMoveRef = useRef(0);
  const resizeTimerRef = useRef<number | null>(null);
  const [rtcState, setRtcState] = useState<"connecting" | "connected" | "error">(
    "connecting",
  );
  const [rtcError, setRtcError] = useState("");
  const [audioMuted, setAudioMuted] = useState(true);
  const [textOpen, setTextOpen] = useState(false);
  const [textDraft, setTextDraft] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [dropNotice, setDropNotice] = useState("");
  const [winState, setWinState] = useState<DesktopWindowState>(() => {
    const aspect =
      screen.width > 0 && screen.height > 0
        ? screen.width / screen.height
        : 9 / 20;
    const height = Math.min(720, Math.max(420, window.innerHeight - 140));
    const width = Math.round(
      Math.min(920, Math.max(320, (height - 92) * aspect + 2)),
    );
    return {
      id: `hc-${screen.streamId}`,
      open: true,
      minimized: false,
      maximized: false,
      x: Math.max(24, Math.round((window.innerWidth - width) / 2)),
      y: 68,
      width,
      height,
      zIndex,
    };
  });

  useEffect(() => {
    setWinState((prev) => (prev.zIndex === zIndex ? prev : { ...prev, zIndex }));
  }, [zIndex]);

  // WebRTC H.264 video session
  useEffect(() => {
    let disposed = false;
    const pc = new RTCPeerConnection({ iceServers: DEFAULT_ICE_SERVERS });
    const transceiver = pc.addTransceiver("video", { direction: "recvonly" });
    const caps = RTCRtpReceiver.getCapabilities?.("video")?.codecs ?? [];
    const h264 = caps.filter(
      (c) => c.mimeType === "video/H264" || c.mimeType === "video/rtx",
    );
    if (h264.some((c) => c.mimeType === "video/H264")) {
      transceiver.setCodecPreferences?.(h264);
    }

    pc.addEventListener("track", (event) => {
      const video = videoRef.current;
      if (!video) return;
      const stream = event.streams[0] ?? new MediaStream([event.track]);
      video.srcObject = stream;
      void video.play().catch(() => undefined);
    });

    pc.addEventListener("connectionstatechange", () => {
      if (disposed) return;
      if (pc.connectionState === "connected") {
        setRtcState("connected");
        setRtcError("");
      } else if (
        pc.connectionState === "failed" ||
        pc.connectionState === "closed"
      ) {
        setRtcState("error");
        setRtcError("WebRTC 视频流已断开");
      }
    });

    const start = async () => {
      try {
        setRtcState("connecting");
        await pc.setLocalDescription(await pc.createOffer());
        if (pc.iceGatheringState !== "complete") {
          await new Promise<void>((resolve) => {
            const timer = window.setTimeout(resolve, 1200);
            const onChange = () => {
              if (pc.iceGatheringState === "complete") {
                window.clearTimeout(timer);
                pc.removeEventListener("icegatheringstatechange", onChange);
                resolve();
              }
            };
            pc.addEventListener("icegatheringstatechange", onChange);
          });
        }
        if (disposed || !pc.localDescription?.sdp) return;
        const answer = await client.negotiateWebRtc(
          screen.deviceId,
          screen.streamId,
          pc.localDescription.sdp,
        );
        if (disposed) return;
        await pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
      } catch (err) {
        if (!disposed) {
          setRtcState("error");
          setRtcError(err instanceof Error ? err.message : String(err));
        }
      }
    };
    void start();

    return () => {
      disposed = true;
      pc.close();
    };
  }, [client, screen.deviceId, screen.streamId]);

  // Optional AAC audio over media WebSocket when unmuted (local & remote LAN nodes)
  useEffect(() => {
    if (audioMuted || typeof AudioDecoder === "undefined") {
      return;
    }
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const mediaPath =
      nodeId === LOCAL_NODE_ID
        ? `/ws/hyperconnect/media/${encodeURIComponent(screen.streamId)}`
        : `/ws/nodes/${encodeURIComponent(nodeId)}/hyperconnect-media/${encodeURIComponent(screen.streamId)}`;
    const ws = new WebSocket(`${proto}//${window.location.host}${mediaPath}`);
    ws.binaryType = "arraybuffer";
    const ctx = new AudioContext({ sampleRate: 48000 });
    let nextTime = ctx.currentTime;
    const decoder = new AudioDecoder({
      output: (audioData) => {
        const frames = audioData.numberOfFrames;
        const channels = audioData.numberOfChannels;
        const buffer = ctx.createBuffer(channels, frames, audioData.sampleRate);
        for (let ch = 0; ch < channels; ch++) {
          const out = new Float32Array(frames);
          audioData.copyTo(out, { planeIndex: ch, format: "f32-planar" });
          buffer.copyToChannel(out, ch);
        }
        const src = ctx.createBufferSource();
        src.buffer = buffer;
        src.connect(ctx.destination);
        const now = ctx.currentTime;
        if (nextTime < now) nextTime = now + 0.02;
        src.start(nextTime);
        nextTime += buffer.duration;
        audioData.close();
      },
      error: () => undefined,
    });
    decoder.configure({
      codec: "mp4a.40.2",
      sampleRate: 48000,
      numberOfChannels: 2,
    });
    let ts = 0;
    ws.onmessage = (event) => {
      const buf = new Uint8Array(event.data as ArrayBuffer);
      if (buf.length < 8 || buf[0] !== 0x02) return;
      const adts = buf.subarray(1);
      // Preserve ADTS framing because AudioDecoder is configured without an AudioSpecificConfig description.
      if (adts.length <= 7) return;
      try {
        decoder.decode(
          new EncodedAudioChunk({
            type: "key",
            timestamp: ts,
            data: adts,
          }),
        );
        ts += 21333;
      } catch {
        // ignore malformed frame
      }
    };
    return () => {
      ws.close();
      try {
        decoder.close();
      } catch {}
      void ctx.close().catch(() => undefined);
    };
  }, [audioMuted, nodeId, screen.streamId]);

  const toPhoneCoords = useCallback(
    (event: { clientX: number; clientY: number }) => {
      const video = videoRef.current;
      if (!video) return null;
      const rect = video.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const vw = video.videoWidth || screen.width || 1080;
      const vh = video.videoHeight || screen.height || 2400;
      // Account for object-contain letterboxing inside the video element box
      const scale = Math.min(rect.width / vw, rect.height / vh);
      const renderedW = vw * scale;
      const renderedH = vh * scale;
      const offsetX = (rect.width - renderedW) / 2;
      const offsetY = (rect.height - renderedH) / 2;
      const rx = Math.max(
        0,
        Math.min(1, (event.clientX - rect.left - offsetX) / renderedW),
      );
      const ry = Math.max(
        0,
        Math.min(1, (event.clientY - rect.top - offsetY) / renderedH),
      );
      return {
        x: Math.round(rx * vw),
        y: Math.round(ry * vh),
      };
    },
    [screen.height, screen.width],
  );

  const handlePointerDown = (event: PointerEvent<HTMLVideoElement>) => {
    onFocus();
    event.currentTarget.setPointerCapture(event.pointerId);
    const pt = toPhoneCoords(event);
    if (!pt) return;
    const action =
      event.button === 2 ? MOUSE_ACTION.RightDown : MOUSE_ACTION.LeftDown;
    void client
      .sendMouse(screen.deviceId, screen.streamId, { action, x: pt.x, y: pt.y })
      .catch(() => undefined);
  };

  const handlePointerMove = (event: PointerEvent<HTMLVideoElement>) => {
    if (event.buttons === 0) return;
    const now = performance.now();
    if (now - lastMoveRef.current < 16) return;
    lastMoveRef.current = now;
    const pt = toPhoneCoords(event);
    if (!pt) return;
    void client
      .sendMouse(screen.deviceId, screen.streamId, {
        action: MOUSE_ACTION.Move,
        x: pt.x,
        y: pt.y,
        state: event.buttons,
      })
      .catch(() => undefined);
  };

  const handlePointerUp = (event: PointerEvent<HTMLVideoElement>) => {
    const pt = toPhoneCoords(event);
    if (!pt) return;
    const action =
      event.button === 2 ? MOUSE_ACTION.RightUp : MOUSE_ACTION.LeftUp;
    void client
      .sendMouse(screen.deviceId, screen.streamId, { action, x: pt.x, y: pt.y })
      .catch(() => undefined);
  };

  const handleWheel = (event: WheelEvent<HTMLVideoElement>) => {
    const pt = toPhoneCoords(event);
    if (!pt) return;
    const action =
      event.deltaY < 0
        ? MOUSE_ACTION.WheelForward
        : MOUSE_ACTION.WheelBackward;
    void client
      .sendMouse(screen.deviceId, screen.streamId, {
        action,
        x: pt.x,
        y: pt.y,
        scroll: Math.round(Math.abs(event.deltaY)),
      })
      .catch(() => undefined);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (textOpen) return;
    const code = ANDROID_KEYS[event.code];
    if (!code) return;
    event.preventDefault();
    void client
      .sendKey(screen.deviceId, screen.streamId, {
        code,
        down: true,
        meta: modifierMeta(event),
      })
      .catch(() => undefined);
  };

  const handleKeyUp = (event: KeyboardEvent<HTMLDivElement>) => {
    if (textOpen) return;
    const code = ANDROID_KEYS[event.code];
    if (!code) return;
    event.preventDefault();
    void client
      .sendKey(screen.deviceId, screen.streamId, {
        code,
        down: false,
        meta: modifierMeta(event),
      })
      .catch(() => undefined);
  };

  const sendNavKey = (code: number) => {
    void client
      .sendKey(screen.deviceId, screen.streamId, { code, down: true })
      .then(() =>
        client.sendKey(screen.deviceId, screen.streamId, { code, down: false }),
      )
      .catch(() => undefined);
  };

  const handleResize = (width: number, height: number) => {
    setWinState((prev) => ({ ...prev, width, height }));
    if (screen.kind !== "app") return;
    if (resizeTimerRef.current !== null) {
      window.clearTimeout(resizeTimerRef.current);
    }
    resizeTimerRef.current = window.setTimeout(() => {
      const contentW = Math.max(320, Math.round(width - 2));
      const contentH = Math.max(320, Math.round(height - 92));
      void client
        .resizeScreen(screen.deviceId, screen.streamId, contentW, contentH)
        .catch(() => undefined);
    }, 250);
  };

  const handleSendText = () => {
    const value = textDraft.trim();
    if (!value) return;
    setTextDraft("");
    void client
      .sendText(screen.deviceId, screen.streamId, value)
      .catch(() => undefined);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (event.dataTransfer.types.includes("Files")) {
      event.preventDefault();
      setDragOver(true);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragOver(false);
    const files = Array.from(event.dataTransfer.files);
    if (files.length === 0) return;
    const pt = toPhoneCoords(event) ?? {
      x: Math.round((screen.width || 1080) / 2),
      y: Math.round((screen.height || 2400) / 2),
    };
    void (async () => {
      for (const file of files) {
        try {
          setDropNotice(`正在投递 ${file.name}…`);
          const bytes = new Uint8Array(await file.arrayBuffer());
          let binary = "";
          for (let i = 0; i < bytes.length; i += 0x8000) {
            binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          }
          const contentBase64 = btoa(binary);
          try {
            await client.dropFileToScreen(screen.deviceId, screen.streamId, {
              fileName: file.name,
              contentBase64,
              x: pt.x,
              y: pt.y,
            });
            setDropNotice(`已原生拖放投递 ${file.name}`);
          } catch {
            await client.sendMiShareFile(
              screen.deviceId,
              file.name,
              contentBase64,
            );
            setDropNotice(`已通过 MiShare 发送 ${file.name}`);
          }
        } catch (err) {
          setDropNotice(
            err instanceof Error ? err.message : `发送 ${file.name} 失败`,
          );
        }
      }
      window.setTimeout(() => setDropNotice(""), 2500);
    })();
  };

  const title =
    screen.kind === "desktop"
      ? "澎湃互联 · 屏幕镜像"
      : `${screen.appName || screen.packageName || "独立应用"} (澎湃互联)`;

  return (
    <DesktopWindow
      state={winState}
      title={title}
      icon={screen.kind === "desktop" ? "smartphone" : "apps"}
      active={active}
      onFocus={onFocus}
      onMove={(x, y) => setWinState((prev) => ({ ...prev, x, y }))}
      onMinimize={() =>
        setWinState((prev) => ({ ...prev, minimized: !prev.minimized }))
      }
      onMaximize={() =>
        setWinState((prev) => ({ ...prev, maximized: !prev.maximized }))
      }
      onResize={handleResize}
      onClose={onClose}
      audioAvailable={typeof AudioDecoder !== "undefined"}
      audioMuted={audioMuted}
      onToggleAudio={() => setAudioMuted((prev) => !prev)}
    >
      <div
        className="flex h-full w-full flex-col bg-black outline-none"
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onKeyUp={handleKeyUp}
        onDragOver={handleDragOver}
        onDragLeave={() => setDragOver(false)}
        onDrop={handleDrop}
      >
        <div className="relative flex flex-1 items-center justify-center overflow-hidden">
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            className="h-full w-full select-none object-contain"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onWheel={handleWheel}
            onContextMenu={(e) => e.preventDefault()}
          />
          {dragOver ? (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center border-2 border-dashed border-sky-400 bg-sky-500/20 text-xs font-medium text-white">
              释放以通过 MiShare 发送文件到设备
            </div>
          ) : null}
          {dropNotice ? (
            <div className="pointer-events-none absolute bottom-3 rounded bg-black/80 px-2.5 py-1 text-xs text-white">
              {dropNotice}
            </div>
          ) : null}
          {rtcState !== "connected" ? (
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/70 text-xs text-white">
              <span>
                {rtcState === "connecting"
                  ? "正在建立澎湃互联 WebRTC 画面…"
                  : rtcError || "画面连接失败"}
              </span>
            </div>
          ) : null}
        </div>

        {textOpen ? (
          <div className="flex items-center gap-1.5 border-t border-white/10 bg-zinc-900 px-2 py-1.5">
            <Input
              value={textDraft}
              onChange={(e) => setTextDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleSendText();
              }}
              placeholder="输入文本并回车发送到手机…"
              className="h-7 bg-zinc-800 text-xs text-white"
            />
            <Button size="xs" onClick={handleSendText} type="button">
              发送
            </Button>
          </div>
        ) : null}

        <div className="flex h-10 items-center justify-between border-t border-white/10 bg-zinc-950 px-2 text-zinc-300">
          <div className="flex items-center gap-1">
            <Button
              size="icon"
              variant="ghost"
              className="size-7 text-zinc-300"
              onClick={() => sendNavKey(4)}
              title="返回"
              type="button"
            >
              <ArrowLeft className="size-4" />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              className="size-7 text-zinc-300"
              onClick={() => sendNavKey(3)}
              title="主页"
              type="button"
            >
              <Home className="size-4" />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              className="size-7 text-zinc-300"
              onClick={() => sendNavKey(187)}
              title="多任务"
              type="button"
            >
              <Square className="size-3.5" />
            </Button>
          </div>
          <div className="flex items-center gap-1">
            <Button
              size="icon"
              variant={textOpen ? "default" : "ghost"}
              className="size-7 text-zinc-300"
              onClick={() => setTextOpen((v) => !v)}
              title="发送中文 / IME 文本"
              type="button"
            >
              <Keyboard className="size-4" />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              className="size-7 text-zinc-300"
              onClick={() =>
                void client
                  .requestKeyframe(screen.deviceId, screen.streamId)
                  .catch(() => undefined)
              }
              title="刷新画面关键帧"
              type="button"
            >
              <RefreshCw className="size-3.5" />
            </Button>
          </div>
        </div>
      </div>
    </DesktopWindow>
  );
}
