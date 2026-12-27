import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { Icon } from "@/components/Icon";
import { Button } from "@/components/ui/button";
import {
  useEffect,
  useRef,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
} from "react";
import { AppWindowMenu, WindowMenuItem, type AppControls } from "./AppWindowTools";
import { mirrorSidebarWidth, windowChrome } from "../lib/window-frame";
import { AppIconImage } from "./AppIconImage";

export interface DesktopWindowState {
  id: string;
  open: boolean;
  minimized: boolean;
  maximized: boolean;
  fitPosition?: { x: number; y: number };
  x: number;
  y: number;
  width: number;
  height: number;
  zIndex: number;
}

interface DesktopWindowProps {
  state: DesktopWindowState;
  title: string;
  icon: string;
  active: boolean;
  children: ReactNode;
  onFocus: () => void;
  onMove: (x: number, y: number) => void;
  onMinimize: () => void;
  onMaximize: () => void;
  filled?: boolean;
  onFill?: () => void;
  onClose: () => void;
  className?: string;
  canMaximize?: boolean;
  contentAspect?: number;
  iconUrl?: string;
  onResize?: (width: number, height: number, byWidth?: boolean) => void;
  showResizeGrip?: boolean;
  onRotate?: () => void;
  rotateLabel?: string;
  maximizeLabel?: string;
  maximizeIcon?: string;
  audioAvailable?: boolean;
  audioMuted?: boolean;
  onToggleAudio?: () => void;
  appControls?: AppControls;
}

export function DesktopWindow({
  state,
  title,
  icon,
  active,
  children,
  onFocus,
  onMove,
  onMinimize,
  onMaximize,
  filled = false,
  onFill,
  onClose,
  className = "",
  canMaximize = true,
  contentAspect,
  iconUrl,
  onResize,
  showResizeGrip = true,
  onRotate,
  rotateLabel = "旋转",
  maximizeLabel = "最大化",
  maximizeIcon = "crop_square",
  audioAvailable,
  audioMuted,
  onToggleAudio,
  appControls,
}: DesktopWindowProps) {
  const windowRef = useRef<HTMLElement | null>(null);
  const observeResize = Boolean(onResize && (!contentAspect || filled));
  const expanded = state.maximized || filled;
  const visibleGrip = showResizeGrip && !appControls;
  const resizeRef = useRef(onResize);
  resizeRef.current = onResize;
  const resizeDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origW: number;
    origH: number;
  } | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    offsetX: number;
    offsetY: number;
  } | null>(null);

  useEffect(() => {
    const element = windowRef.current;
    if (!element || !observeResize) {
      return;
    }
    const observer = new ResizeObserver(([entry]) => {
      const size = entry.borderBoxSize[0];
      const width = size?.inlineSize ?? element.getBoundingClientRect().width;
      const height = size?.blockSize ?? element.getBoundingClientRect().height;
      if (width > 0 && height > 0)
        resizeRef.current?.(Math.round(width), Math.round(height));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [state.open, state.minimized, observeResize]);

  if (!state.open) {
    return null;
  }

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || filled || (state.maximized && !contentAspect)) {
      return;
    }
    if (!event.currentTarget.contains(event.target as Node) || (event.target as HTMLElement).closest("button")) {
      return;
    }

    const bounds = windowRef.current?.getBoundingClientRect();
    if (!bounds) return;
    dragRef.current = {
      pointerId: event.pointerId,
      offsetX: event.clientX - bounds.left,
      offsetY: event.clientY - bounds.top,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }

    const width = windowRef.current?.offsetWidth ?? state.width ?? 240;
    const minX = -Math.max(0, width - 120);
    const maxX = Math.max(window.innerWidth - 120, 0);
    const maxY = Math.max(window.innerHeight - 56, 8);
    onMove(
      Math.min(Math.max(event.clientX - drag.offsetX, minX), maxX),
      Math.min(Math.max(event.clientY - drag.offsetY, 8), maxY),
    );
  };

  const handleResizeDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || expanded || !onResize) return;
    event.stopPropagation();
    onFocus();
    resizeDragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origW: windowRef.current?.offsetWidth ?? state.width,
      origH: windowRef.current?.offsetHeight ?? state.height,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handleResizeMove = (event: PointerEvent<HTMLDivElement>) => {
    const r = resizeDragRef.current;
    if (!r || r.pointerId !== event.pointerId || !onResize) return;
    const dx = event.clientX - r.startX;
    const dy = event.clientY - r.startY;
    const nextW = Math.max(260, Math.round(r.origW + dx));
    const nextH = Math.max(260, Math.round(r.origH + dy));
    onResize(nextW, nextH, Math.abs(dx) > Math.abs(dy));
  };

  const handleResizeUp = (event: PointerEvent<HTMLDivElement>) => {
    if (resizeDragRef.current?.pointerId !== event.pointerId) return;
    resizeDragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const stopDragging = (event: PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) {
      return;
    }

    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const audioLabel =
    audioAvailable === false ? "恢复" : audioMuted ? "开启" : "静音";
  const actions = [
    {
      label: `${audioLabel}${title}声音`,
      hint: `${audioLabel}声音`,
      icon:
        audioAvailable === false
          ? "sync_problem"
          : audioMuted
            ? "volume_off"
            : "volume_up",
      action: onToggleAudio,
      menu: Boolean(appControls),
      show: Boolean(onToggleAudio),
    },
    {
      label: `最小化${title}`,
      hint: "最小化",
      icon: "remove",
      action: onMinimize,
      show: true,
    },
    {
      label: `${rotateLabel}${title}`,
      hint: rotateLabel,
      icon: "screen_rotation",
      action: onRotate,
      menu: Boolean(appControls),
      show: Boolean(onRotate),
    },
    {
      label: `${state.maximized ? "还原" : maximizeLabel}${title}`,
      hint: state.maximized ? "还原" : maximizeLabel,
      icon: state.maximized ? "filter_none" : maximizeIcon,
      action: onMaximize,
      show: canMaximize,
    },
    {
      label: `${filled ? "还原" : "铺满工作区"}${title}`,
      hint: filled ? "还原" : "铺满工作区",
      icon: filled ? "close_fullscreen" : "open_in_full",
      action: onFill,
      menu: Boolean(appControls),
      show: Boolean(onFill),
    },
    {
      label: `关闭${title}窗口`,
      hint: "关闭窗口",
      icon: "close",
      action: onClose,
      show: true,
      tone: "close",
    },
  ];

  return (
    <section
      ref={windowRef}
      className={`desktop-window ${contentAspect ? "aspect-window" : ""} ${appControls ? "app-window" : ""} ${className} ${active ? "active" : ""} ${expanded ? "maximized" : ""} ${filled ? "filled" : ""}`}
      style={
        {
          display: state.minimized ? "none" : undefined,
          resize: visibleGrip ? undefined : "none",
          left: contentAspect
            ? `clamp(0px, ${state.x}px, 100% - var(--fitted-width))`
            : Math.max(
                -Math.max(0, state.width - 120),
                Math.min(state.x, window.innerWidth - 120),
              ),
          width: contentAspect ? undefined : state.width,
          height: contentAspect ? undefined : state.height,
          zIndex: state.zIndex,
          "--mirror-sidebar-width": mirrorSidebarWidth + "px",
          "--chrome-height": windowChrome + "px",
          "--content-aspect": contentAspect,
          "--fit-x": state.fitPosition && `${state.fitPosition.x}px`,
          "--fit-y": state.fitPosition && `${state.fitPosition.y}px`,
          "--window-y": `${state.y}px`,
          "--window-height": `${state.height}px`,
        } as CSSProperties
      }
      onPointerDown={onFocus}
      onFocus={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null))
          onFocus();
      }}
      aria-label={title}
    >
      <div
        className="window-titlebar"
        onDoubleClick={(event) => {
          if (canMaximize && event.currentTarget.contains(event.target as Node) && !(event.target as HTMLElement).closest("button"))
            filled ? onFill?.() : onMaximize();
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={stopDragging}
        onPointerCancel={stopDragging}
      >
        {appControls && (
          <Button variant="ghost" size="icon" className="window-action size-8 max-[900px]:size-11" aria-label="返回" title="返回" onClick={appControls.onBack}>
            <Icon name="arrow_back" />
          </Button>
        )}
        <div className="window-title" title={title}>
          <span className="window-title-icon">
            <Icon aria-hidden="true" className="ui-icon" name={icon} />
            <AppIconImage src={iconUrl} />
          </span>
          <span>{title}</span>
        </div>
        <div className="window-actions">
          {appControls?.microphoneActive && <Icon name="mic" className="text-green-500" title="正在使用本机麦克风" />}
          {appControls && (
            <AppWindowMenu controls={appControls}>
              {actions.map(action => action.menu && action.show && action.action && (
                <WindowMenuItem key={action.label} icon={action.icon} onSelect={action.action}>
                  {action.hint}
                </WindowMenuItem>
              ))}
            </AppWindowMenu>
          )}
          {actions
            .filter((action) => action.show && !action.menu)
            .map((action) => (
              <Tooltip key={action.label}>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className={`window-action size-8 max-[900px]:size-11 ${action.tone || ""}`}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={action.action}
                    aria-label={action.label}
                  >
                    <Icon name={action.icon} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{action.hint}</TooltipContent>
              </Tooltip>
            ))}
        </div>
      </div>
      <div className="window-body">{children}</div>
      {!expanded && onResize ? (
        <div
          aria-hidden="true"
          className="absolute right-0 bottom-0 z-20 size-5 cursor-nwse-resize"
          onPointerDown={handleResizeDown}
          onPointerMove={handleResizeMove}
          onPointerUp={handleResizeUp}
          onPointerCancel={handleResizeUp}
        >
          {visibleGrip && <span className="pointer-events-none absolute right-1 bottom-1 block size-2.5 rounded-br border-r-2 border-b-2 border-muted-foreground/60" />}
        </div>
      ) : null}
    </section>
  );
}
