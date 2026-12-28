import { WindowBar, WindowTitle } from "./ui/window";
import { Suspense, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, X } from "lucide-react";
import { Loading } from "./ui/loading";
import { tools, type Panel } from "./Launcher";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";

export function WorkspacePanel({ active, mobile, deviceName, onBack, onClose, children }: {
  active: Panel;
  mobile: boolean;
  deviceName?: string;
  onBack?: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const [offset, setOffset] = useState(0);
  const start = useRef(0);
  const pull = useRef<{ x: number; y: number } | null>(null);
  const drawer = active === "apps";
  const { title, icon: ToolIcon } = tools[active];
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent
        showCloseButton={false}
        data-app={active}
        onEscapeKeyDown={event => {
          if (drawer && event.target instanceof HTMLInputElement && event.target.value) {
            event.preventDefault();
            return;
          }
          if (!onBack || event.defaultPrevented) return;
          event.preventDefault();
          onBack();
        }}
        onOpenAutoFocus={event => {
          if (!mobile) return;
          event.preventDefault();
          (event.currentTarget as HTMLElement).focus();
        }}
        style={mobile && offset ? { transform: `translateY(${offset}px)`, transition: "none" } : undefined}
        className={mobile ? "desk-panel phone-sheet-mobile" : "desk-panel"}
      >
        <WindowBar className={drawer ? "drawer-handle" : "phone-sheet-header"}
          onPointerDown={event => {
            if (!mobile || !event.isPrimary || (event.target as Element).closest("button")) return;
            start.current = event.clientY;
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={event => {
            if (mobile && event.currentTarget.hasPointerCapture(event.pointerId))
              setOffset(Math.max(0, event.clientY - start.current));
          }}
          onPointerUp={event => {
            if (!mobile || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
            if (event.clientY - start.current > 85) onClose();
            setOffset(0);
          }}
          onLostPointerCapture={() => setOffset(0)}
        >
          {!drawer && (
            <button type="button" className={onBack ? "panel-back" : "panel-close"}
              aria-label={onBack ? "返回上一级" : `关闭${title}`}
              title={onBack ? "返回上一级" : "返回桌面"} onClick={onBack ?? onClose}>
              <ArrowLeft className="panel-arrow" size={22} />
              {!onBack && <X className="panel-x" size={14} />}
            </button>
          )}
          {drawer ? <DialogTitle className="sr-only">{title}</DialogTitle> : (
            <DialogTitle asChild>
              <WindowTitle icon={<span className="builtin-icon" data-tool={active}><ToolIcon /></span>}>
                {title}
              </WindowTitle>
            </DialogTitle>
          )}
          <DialogDescription className="sr-only">{deviceName || "尚未连接设备"}</DialogDescription>
          {!drawer && onBack && <button type="button" className="panel-close" aria-label={`关闭${title}`} onClick={onClose}>
            <X size={19} />
          </button>}
        </WindowBar>
        <div key={active} className="desk-panel-main"
          onTouchStart={event => {
            if (!mobile || !drawer) return;
            if (event.touches.length !== 1) {
              pull.current = null;
              setOffset(0);
              return;
            }
            const list = (event.target as Element).closest(".drawer-scroll");
            const touch = event.touches[0];
            pull.current = list && list.scrollTop <= 0
              ? { x: touch.clientX, y: touch.clientY } : null;
          }}
          onTouchMove={event => {
            if (!pull.current) return;
            const touch = event.touches[0];
            const dy = touch.clientY - pull.current.y;
            if (dy < 0 || Math.abs(touch.clientX - pull.current.x) > dy) {
              pull.current = null;
              setOffset(0);
              return;
            }
            setOffset(dy);
          }}
          onTouchEnd={() => {
            if (!pull.current) return;
            pull.current = null;
            if (offset > 85) onClose();
            setOffset(0);
          }}
          onTouchCancel={() => {
            pull.current = null;
            setOffset(0);
          }}
        >
          <Suspense fallback={<Loading label={`正在打开${title}`} />}>{children}</Suspense>
        </div>
      </DialogContent>
    </Dialog>
  );
}
