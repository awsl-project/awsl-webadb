import { WindowMenuItem, WindowSubmenu } from "./AppWindowTools";
import { VideoStatsOverlay } from "./VideoStatsOverlay";
import { Icon } from "@/components/Icon";
import { Spinner } from "./ui/loading";
import { Button } from "@/components/ui/button";
import {
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from "@/components/ui/dropdown-menu";
import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";

import type { MirrorViewport, MirrorQuality } from "../types";
import { MIRROR_QUALITY_CONFIG } from "../types";
import type { PointerEvent as ReactPointerEvent } from "react";

export function MirrorNavigation({ onBack, onHome, onRecent, disabled }: {
  onBack: () => void;
  onHome: () => void;
  onRecent: () => void;
  disabled?: boolean;
}) {
  return (
    <>
      <WindowMenuItem icon="arrow_back" onSelect={onBack} disabled={disabled}>返回 (Esc)</WindowMenuItem>
      <WindowMenuItem icon="home" onSelect={onHome} disabled={disabled}>主页 (Home)</WindowMenuItem>
      <WindowMenuItem icon="apps" onSelect={onRecent} disabled={disabled}>最近任务</WindowMenuItem>
      <div className="mx-2 my-1 border-t" />
    </>
  );
}

const deviceCommands = [
  { label: "音量减", icon: "volume_down", command: ["input", "keyevent", "25"] },
  { label: "静音", icon: "volume_off", command: ["input", "keyevent", "164"] },
  { label: "音量加", icon: "volume_up", command: ["input", "keyevent", "24"] },
  { label: "电源键", icon: "power_settings_new", command: ["input", "keyevent", "26"] },
  { label: "通知栏", icon: "notifications", command: ["cmd", "statusbar", "expand-notifications"] },
  { label: "快捷设置", icon: "instant_mix", command: ["cmd", "statusbar", "expand-settings"] },
];

export function MirrorTools({
  onEnterFullscreen, mirrorPending, mirrorRunning, mirrorQuality, pendingAction, onRequestStart,
  onStop, onUpdateQuality, controlPending, onControlCommand, onScreenshot,
}: {
  onEnterFullscreen: () => void;
  mirrorPending: string;
  mirrorRunning: boolean;
  mirrorQuality: MirrorQuality;
  pendingAction: string;
  onRequestStart: () => void;
  onStop: () => void;
  onUpdateQuality: (quality: MirrorQuality) => void;
  controlPending: string;
  onControlCommand: (label: string, command: readonly string[]) => void;
  onScreenshot: () => void;
}) {
  const quality = MIRROR_QUALITY_CONFIG[mirrorQuality];
  return (
    <>
      <WindowMenuItem icon="open_in_full" onSelect={onEnterFullscreen}>全屏镜像</WindowMenuItem>
      <WindowSubmenu icon={quality.icon} label={`画质 · ${quality.label}`} disabled={Boolean(mirrorPending)}>
        <DropdownMenuRadioGroup value={mirrorQuality} onValueChange={value => onUpdateQuality(value as MirrorQuality)}>
          {Object.entries(MIRROR_QUALITY_CONFIG).map(([value, config]) => (
            <DropdownMenuRadioItem key={value} value={value}>
              <Icon name={config.icon} />
              <span>{config.label}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </WindowSubmenu>
      <WindowMenuItem icon="screenshot_monitor" onSelect={onScreenshot} disabled={Boolean(controlPending)}>设备截图</WindowMenuItem>
      <WindowSubmenu icon="tune" label="设备控制" disabled={Boolean(controlPending)}>
        {deviceCommands.map(({ label, icon, command }) => (
          <WindowMenuItem key={label} icon={icon} onSelect={() => onControlCommand(label, command)}>{label}</WindowMenuItem>
        ))}
      </WindowSubmenu>
      <div className="mx-2 my-1 border-t" />
      <WindowMenuItem icon="play_arrow" onSelect={onRequestStart} disabled={Boolean(mirrorPending || pendingAction)}>
        {mirrorRunning ? "重新连接镜像" : "开始镜像"}
      </WindowMenuItem>
      <WindowMenuItem icon="stop" onSelect={onStop} disabled={!mirrorRunning && !mirrorPending}>停止镜像</WindowMenuItem>
    </>
  );
}

interface MirrorDisplayProps {
  debugVideo?: boolean;
  mirrorNode?: string;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  activeMirrorViewport: MirrorViewport;
  mirrorRunning: boolean;
  mirrorPending: string;
  message: string;
  onPointerDown: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
  onWheel?: (event: WheelEvent) => void;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLCanvasElement>) => void;
  onPaste?: (event: ReactClipboardEvent<HTMLCanvasElement>) => void;
  onStart?: () => void;
  onRetry?: () => void;
  onExitFullscreen?: () => void;
  pendingLabel?: string;
  emptyLabel?: string;
  connectedMessage?: string;
}

export function MirrorDisplay({
  debugVideo,
  mirrorNode,
  canvasRef,
  activeMirrorViewport,
  mirrorRunning,
  mirrorPending,
  message,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onWheel,
  onKeyDown,
  onPaste,
  onStart,
  onRetry,
  onExitFullscreen,
  pendingLabel = "正在启动手机镜像",
  emptyLabel = "镜像尚未启动",
  connectedMessage = "Screen Mirror 已连接。",
}: MirrorDisplayProps) {
  const displayRef = useRef<HTMLDivElement | null>(null);
  const [containerSize, setContainerSize] = useState<{
    width: number;
    height: number;
  } | null>(null);

  const mirrorNotice = mirrorPending
    ? pendingLabel
    : mirrorRunning && message === connectedMessage
      ? ""
      : message;

  const wheelRef = useRef(onWheel);
  wheelRef.current = onWheel;
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !mirrorRunning) return;
    const handleWheel = (event: WheelEvent) => {
      if (event.ctrlKey || !wheelRef.current) return;
      event.preventDefault();
      wheelRef.current(event);
    };
    canvas.addEventListener("wheel", handleWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", handleWheel);
  }, [canvasRef, mirrorRunning]);

  // Track container size
  useEffect(() => {
    const element = displayRef.current;
    if (!element) {
      return;
    }

    const observer = new ResizeObserver(([entry]) => {
      setContainerSize({
        width: entry.contentRect.width,
        height: entry.contentRect.height,
      });
    });
    observer.observe(element);

    return () => observer.disconnect();
  }, []);

  // Prevent gesture zoom
  useEffect(() => {
    const element = displayRef.current;
    if (!element) {
      return;
    }

    let lastTouchEnd = 0;

    const preventGestureZoom = (event: Event) => event.preventDefault();

    const preventMultiTouchZoom = (event: TouchEvent) => {
      if (event.touches.length > 1) {
        event.preventDefault();
      }
    };

    const preventDoubleTapZoom = (event: TouchEvent) => {
      const now = Date.now();
      if (now - lastTouchEnd < 300) {
        event.preventDefault();
      }
      lastTouchEnd = now;
    };

    element.addEventListener("gesturestart", preventGestureZoom, {
      passive: false,
    });
    element.addEventListener("gesturechange", preventGestureZoom, {
      passive: false,
    });
    element.addEventListener("gestureend", preventGestureZoom, {
      passive: false,
    });
    element.addEventListener("touchmove", preventMultiTouchZoom, {
      passive: false,
    });
    element.addEventListener("touchend", preventDoubleTapZoom, {
      passive: false,
    });

    return () => {
      element.removeEventListener("gesturestart", preventGestureZoom);
      element.removeEventListener("gesturechange", preventGestureZoom);
      element.removeEventListener("gestureend", preventGestureZoom);
      element.removeEventListener("touchmove", preventMultiTouchZoom);
      element.removeEventListener("touchend", preventDoubleTapZoom);
    };
  }, []);

  const mirrorCanvasStyle =
    containerSize &&
    activeMirrorViewport.width > 0 &&
    activeMirrorViewport.height > 0 &&
    containerSize.width > 0 &&
    containerSize.height > 0
      ? (() => {
          const scale = Math.min(
            containerSize.width / activeMirrorViewport.width,
            containerSize.height / activeMirrorViewport.height,
          );
          const width = Math.floor(activeMirrorViewport.width * scale);
          const height = Math.floor(activeMirrorViewport.height * scale);
          return {
            width: `${width}px`,
            height: `${height}px`,
          };
        })()
      : undefined;

  return (
    <div ref={displayRef} className="mirror-display">
      {debugVideo && mirrorRunning && <VideoStatsOverlay canvasRef={canvasRef} mirrorNode={mirrorNode} />}
      <canvas
        ref={canvasRef}
        width={activeMirrorViewport.width}
        height={activeMirrorViewport.height}
        tabIndex={0}
        aria-label="Android 交互画面"
        className={`mirror-canvas ${mirrorRunning ? "live" : ""}`}
        style={mirrorCanvasStyle}
        onPointerDown={(event) => {
          event.currentTarget.focus();
          void onPointerDown(event);
        }}
        onPointerMove={(event) => {
          void onPointerMove(event);
        }}
        onPointerUp={(event) => {
          void onPointerUp(event);
        }}
        onLostPointerCapture={onPointerUp}
        onPointerCancel={(event) => {
          void onPointerUp(event);
        }}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
      />
      {onExitFullscreen ? (
        <Button
          variant="ghost"
          size="icon"
          className="absolute top-2 right-2 z-10 size-10 rounded-full border border-white/15 bg-black/50 text-white shadow-sm backdrop-blur-sm hover:bg-black/70 hover:text-white max-[900px]:size-11"
          onClick={onExitFullscreen}
          aria-label="退出全屏"
          title="退出全屏 (Esc)"
          type="button"
        >
          <Icon aria-hidden="true" name="close_fullscreen" />
        </Button>
      ) : null}
      {mirrorNotice && (mirrorPending || mirrorRunning) ? (
        <div className={`mirror-status ${mirrorRunning ? "inline" : "empty"}`}>
          <span role={onRetry && !mirrorPending ? "alert" : "status"}>
            {mirrorPending && <Spinner />}{mirrorNotice}
          </span>
          {onRetry && !mirrorPending ? (
            <Button variant="outline" size="sm" onClick={onRetry} type="button">
              重试
            </Button>
          ) : null}
        </div>
      ) : null}
      {!mirrorRunning && !mirrorPending ? (
        <div className="mirror-empty">
          {onStart && <Icon aria-hidden="true" className="ui-icon mirror-symbol" name="phone_android" />}
          <strong>{emptyLabel}</strong>
          {onStart && (
            <Button onClick={onStart} type="button">
              <Icon name="play_arrow" />启动手机镜像
            </Button>
          )}
          {onRetry ? (
            <Button variant="outline" onClick={onRetry} type="button">
              <Icon aria-hidden="true" className="ui-icon" name="refresh" />
              重新启动
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
