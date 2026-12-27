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
import { MirrorNavigation } from "./MirrorView";
import { VideoStatsOverlay } from "./VideoStatsOverlay";
import { Button } from "@/components/ui/button";
import { WindowMenuItem, WindowTextDialog } from "./AppWindowTools";
import { windowBorder, windowChrome } from "../lib/window-frame";
import { DesktopWindow, type DesktopWindowState } from "./DesktopWindow";
import { createHyperConnectClient } from "../lib/hyperconnect";
import { defaultAppCompact, displaySize, initialSize } from "../lib/hyperconnect-display";
import { ANDROID_KEYS } from "../lib/android-input";
import { DEFAULT_ICE_SERVERS } from "../../shared/mesh/protocol";
import { mediaSocket, monitorHyperConnectVideo, playHyperConnectVideo } from "../lib/hyperconnect-video";
import type { HyperConnectScreen } from "../../shared/hyperconnect";

export interface HyperConnectScreenWindowProps {
  nodeId: string;
  screen: HyperConnectScreen;
  name: string;
  iconUrl?: string;
  mobile: boolean;
  minimized: boolean;
  onMinimize: () => void;
  zIndex: number;
  active: boolean;
  debugVideo: boolean;
  onDebugVideo: (enabled: boolean) => void;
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
  screen, name, iconUrl, mobile, minimized, onMinimize,
  zIndex,
  active,
  debugVideo, onDebugVideo,
  onFocus,
  onClose,
}: HyperConnectScreenWindowProps) {
  const client = useMemo(() => createHyperConnectClient(nodeId), [nodeId]);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [fallback, setFallback] = useState(false);
  const lastKeyframe = useRef(-Infinity);
  const requestKeyframe = useCallback(() => {
    const now = performance.now();
    if (document.hidden || !videoRef.current?.clientWidth || now - lastKeyframe.current < 1200) return;
    lastKeyframe.current = now;
    void client.requestKeyframe(screen.deviceId, screen.streamId).catch(() => {});
  }, [client, screen.deviceId, screen.streamId]);
  const lastMoveRef = useRef(0);
  const resizeQueue = useRef(Promise.resolve());
  const resizeSequence = useRef(0);
  const [resizeAttempt, setResizeAttempt] = useState(0);
  const [resizeError, setResizeError] = useState("");
  const [rtcState, setRtcState] = useState<"connecting" | "connected" | "error">(
    "connecting",
  );
  const [rtcError, setRtcError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [audioMuted, setAudioMuted] = useState(true);
  const [textOpen, setTextOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");
  const [textDraft, setTextDraft] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [dropNotice, setDropNotice] = useState("");
  const isApp = screen.kind === "app";
  const resizable = isApp && Boolean(screen.packageName);
  const [compact, setCompact] = useState(resizable && defaultAppCompact);
  const [fill, setFill] = useState(false);
  const filled = resizable && !mobile && fill;
  const w = screen.width || screen.realWidth || 9;
  const h = screen.height || screen.realHeight || 18;
  const sourceAspect = screen.landscape && h > w ? h / w : w / h;
  const [frameAspect, setFrameAspect] = useState(0);
  const aspect = frameAspect || sourceAspect;
  const [winState, setWinState] = useState<DesktopWindowState>(() => {
    const { width, height } = initialSize(resizable, sourceAspect);
    return {
      id: `hyperconnect-${screen.streamId}`,
      open: true,
      minimized: false,
      maximized: false,
      x: Math.max(0, Math.round((window.innerWidth - width) / 2)),
      y: 68,
      width,
      height,
      zIndex,
    };
  });

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !resizable || minimized) return;
    let timer = 0;
    let disposed = false;
    let target = "";
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (!width || !height) {
        window.clearTimeout(timer);
        target = "";
        return;
      }
      const size = displaySize(width, height, compact);
      const key = `${size.width}x${size.height}@${size.density}`;
      if (target === key) return;
      target = key;
      const sequence = ++resizeSequence.current;
      window.clearTimeout(timer);
      setResizeError("");
      timer = window.setTimeout(() => {
        resizeQueue.current = resizeQueue.current.then(async () => {
          const current = () => !disposed && target === key && resizeSequence.current === sequence;
          if (!current()) return;
          try {
            await client.resizeScreen(screen.deviceId, screen.streamId, { ...size, sequence });
            if (current()) setResizeError("");
          } catch {
            if (current()) setResizeError("窗口尺寸调整失败");
          }
        });
      }, 250);
    });
    observer.observe(video);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      observer.disconnect();
    };
  }, [client, compact, minimized, resizable, resizeAttempt, screen.deviceId, screen.streamId]);

  const playbackFailed = rtcState === "error";

  useEffect(() => {
    const video = videoRef.current;
    if (!video || minimized || playbackFailed) return;
    const resume = () => {
      if (document.hidden) return;
      if (video.srcObject && video.paused) void video.play().catch(() => {});
      requestKeyframe();
    };
    resume();
    document.addEventListener("visibilitychange", resume);
    video.addEventListener("waiting", requestKeyframe);
    video.addEventListener("stalled", requestKeyframe);
    return () => {
      document.removeEventListener("visibilitychange", resume);
      video.removeEventListener("waiting", requestKeyframe);
      video.removeEventListener("stalled", requestKeyframe);
    };
  }, [minimized, requestKeyframe, playbackFailed]);

  useEffect(() => {
    if (minimized || rtcState !== "connecting") return;
    const timer = window.setTimeout(requestKeyframe, 2500);
    return () => window.clearTimeout(timer);
  }, [minimized, requestKeyframe, rtcState, fallback]);

  // WebRTC H.264 video session
  useEffect(() => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) return;
    const ready = () => {
      setRtcState("connected");
      setRtcError("");
    };
    const error = (message: string) => {
      setRtcState("error");
      setRtcError(message);
    };
    const trackAspect = (width: number, height: number) => {
      if (width && height) setFrameAspect(width / height);
    };
    if (fallback) {
      const stop = playHyperConnectVideo(
        mediaSocket(nodeId, screen.streamId), canvas, ready, error, requestKeyframe, trackAspect,
      );
      const unwatch = monitorHyperConnectVideo(video, canvas, undefined, requestKeyframe);
      return () => {
        unwatch();
        stop();
        canvas.width = canvas.height = 0;
      };
    }
    const switchStream = (message: string) => {
      if (!window.VideoDecoder) return error(message);
      setRtcState("connecting");
      setFallback(true);
    };
    if (!window.RTCPeerConnection) return switchStream("浏览器不支持视频接收");
    let disposed = false;
    const timeout = window.setTimeout(() => switchStream("等待 WebRTC 首帧超时"), 6000);
    const playing = () => {
      window.clearTimeout(timeout);
      ready();
    };
    const resized = () => trackAspect(video.videoWidth, video.videoHeight);
    video.addEventListener("resize", resized);
    video.addEventListener("playing", playing);
    const pc = new RTCPeerConnection({ iceServers: DEFAULT_ICE_SERVERS });
    const unwatch = monitorHyperConnectVideo(video, canvas, pc, requestKeyframe);
    const transceiver = pc.addTransceiver("video", { direction: "recvonly" });
    const caps = RTCRtpReceiver.getCapabilities?.("video")?.codecs ?? [];
    const h264 = caps.filter(
      (c) => c.mimeType === "video/H264" || c.mimeType === "video/rtx",
    );
    if (h264.some((c) => c.mimeType === "video/H264")) {
      transceiver.setCodecPreferences?.(h264);
    }

    pc.addEventListener("track", (event) => {
      if (disposed) return;
      const stream = event.streams[0] ?? new MediaStream([event.track]);
      video.srcObject = stream;
      void video.play().catch(() => undefined);
    });

    pc.addEventListener("connectionstatechange", () => {
      if (disposed) return;
      if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        switchStream("WebRTC 视频流已断开");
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
          switchStream(err instanceof Error ? err.message : String(err));
        }
      }
    };
    void start();

    return () => {
      disposed = true;
      unwatch();
      window.clearTimeout(timeout);
      video.removeEventListener("resize", resized);
      video.removeEventListener("playing", playing);
      video.srcObject = null;
      pc.close();
    };
  }, [attempt, client, fallback, nodeId, requestKeyframe, screen.deviceId, screen.streamId]);

  // Optional AAC audio over media WebSocket when unmuted (local & remote LAN nodes)
  useEffect(() => {
    if (audioMuted || typeof AudioDecoder === "undefined") {
      return;
    }
    const ws = mediaSocket(nodeId, screen.streamId);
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
      const vw = (fallback ? canvasRef.current?.width : video.videoWidth) || screen.width || 1080;
      const vh = (fallback ? canvasRef.current?.height : video.videoHeight) || screen.height || 2400;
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
    [fallback, screen.height, screen.width],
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

  const windowAspect = resizable
    ? (winState.width - windowBorder) / (winState.height - windowChrome)
    : aspect;
  const landscape = windowAspect > 1;
  const rotate = () => {
    const size = initialSize(true, landscape ? 9 / 16 : 3 / 2);
    setWinState(prev => ({
      ...prev, ...size, fitPosition: undefined,
      x: Math.max(0, Math.min(prev.x + (prev.width - size.width) / 2, window.innerWidth - size.width)),
    }));
  };

  const handleSendText = async () => {
    if (!textDraft || sending) return;
    setSending(true);
    setSendError("");
    try {
      await client.sendText(screen.deviceId, screen.streamId, textDraft);
      setTextDraft("");
      setTextOpen(false);
    } catch {
      setSendError("文字发送失败，请重试");
    } finally {
      setSending(false);
    }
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
      ? "手机镜像"
      : screen.appName || name || screen.packageName || "独立应用";

  return (
    <DesktopWindow
      state={{ ...winState, zIndex, minimized }}
      showResizeGrip={false}
      className={isApp ? "android-app-stream-window" : "mirror-manager-window"}
      contentAspect={mobile ? undefined : windowAspect}
      maximizeLabel="等比最大化"
      filled={filled}
      onFill={resizable && !mobile ? () => {
        setWinState(prev => ({ ...prev, maximized: false, fitPosition: undefined }));
        setFill(!filled);
      } : undefined}
      iconUrl={isApp ? iconUrl : undefined}
      appControls={{
        onBack: isApp ? () => sendNavKey(4) : undefined,
        navigation: !isApp && <MirrorNavigation
          onBack={() => sendNavKey(4)}
          onHome={() => sendNavKey(3)}
          onRecent={() => sendNavKey(187)}
        />,
        onInput: () => setTextOpen(true),
        debugVideo,
        onDebugVideo,
        tools: isApp && <>
          {resizable && (
            <WindowMenuItem icon="high_quality" onSelect={() => setCompact(value => !value)}>
              {compact ? "恢复标准显示" : "紧凑显示"}
            </WindowMenuItem>
          )}
          <WindowMenuItem icon="home" onSelect={() => sendNavKey(3)}>主页</WindowMenuItem>
          <WindowMenuItem icon="crop_square" onSelect={() => sendNavKey(187)}>多任务</WindowMenuItem>
        </>,
      }}
      canMaximize={!mobile}
      title={title}
      icon={isApp ? "apps" : "phone_android"}
      active={active}
      onFocus={onFocus}
      onMove={(x, y) => setWinState(prev => prev.maximized
        ? { ...prev, fitPosition: { x, y } } : { ...prev, x, y })}
      onMinimize={onMinimize}
      rotateLabel={landscape ? "旋转为竖屏" : "旋转为横屏"}
      onRotate={resizable && !mobile && !filled ? rotate : undefined}
      onMaximize={() => {
        setFill(false);
        setWinState(prev => ({ ...prev, maximized: !prev.maximized, fitPosition: undefined }));
      }}
      onResize={mobile || winState.maximized || filled ? undefined : (width, height, byWidth) => {
        if (!resizable) {
          const target = byWidth ? (width - windowBorder) / aspect + windowChrome : height;
          height = Math.round(Math.min(window.innerHeight, Math.max(180 + windowChrome, 190 / aspect + windowChrome, target)));
        }
        setWinState(prev => ({ ...prev, width, height }));
      }}
      onClose={onClose}
      audioAvailable={typeof AudioDecoder !== "undefined"}
      audioMuted={audioMuted}
      onToggleAudio={() => setAudioMuted((prev) => !prev)}
    >
      <div className={isApp ? "app-stream-layout" : "mirror-window-layout"}>
        <div
          className="hyperconnect-display relative flex h-full min-h-0 min-w-0 items-center justify-center overflow-hidden bg-black outline-none"
          tabIndex={0}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          onDragOver={handleDragOver}
          onDragLeave={() => setDragOver(false)}
          onDrop={handleDrop}
        >
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            className="h-full w-full touch-none select-none object-contain"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onWheel={handleWheel}
            onContextMenu={(e) => e.preventDefault()}
          />
          <canvas ref={canvasRef} width={0} height={0}
            className="pointer-events-none absolute inset-0 h-full w-full object-contain" />
          {debugVideo && !minimized && <VideoStatsOverlay canvasRef={canvasRef} hyperConnectNode={nodeId} />}
          {dragOver ? (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center border-2 border-dashed border-sky-400 bg-sky-500/20 text-xs font-medium text-white">
              释放以通过 MiShare 发送文件到设备
            </div>
          ) : null}
          {dropNotice || resizeError ? (
            <div className="pointer-events-none absolute bottom-3 rounded bg-black/80 px-2.5 py-1 text-xs text-white">
              {dropNotice || resizeError}
              {!dropNotice && resizeError && (
                <button type="button" className="pointer-events-auto ml-2 underline" aria-label="重试调整窗口尺寸"
                  onClick={() => setResizeAttempt(value => value + 1)}>重试</button>
              )}
            </div>
          ) : null}
          {rtcState !== "connected" ? (
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/70 text-xs text-white">
              <span>
                {rtcState === "connecting"
                  ? "正在连接手机画面…"
                  : rtcError || "画面连接失败"}
              </span>
              {playbackFailed && (
                <Button size="sm" className="pointer-events-auto" onClick={() => {
                  setRtcState("connecting");
                  setFallback(false);
                  setAttempt(value => value + 1);
                }}>重试画面</Button>
              )}
            </div>
          ) : null}
        </div>

        <WindowTextDialog
          title={title} open={textOpen && !minimized}
          onOpenChange={open => { setTextOpen(open); setSendError(""); }}
          value={textDraft} onChange={setTextDraft}
          pending={sending} onSend={handleSendText} onEnter={() => sendNavKey(66)} error={sendError}
        />
      </div>
    </DesktopWindow>
  );
}
