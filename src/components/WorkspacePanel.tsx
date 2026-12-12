import { useRef, useState, type ReactNode } from "react";
import { ArrowLeft, X } from "lucide-react";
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
  const { title } = tools[active];
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent
        showCloseButton={false}
        data-app={active}
        onEscapeKeyDown={event => {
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
        <header className="phone-sheet-header"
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
          {onBack && <button type="button" aria-label="返回上一级" onClick={onBack}><ArrowLeft size={20} /></button>}
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="sr-only">{deviceName || "尚未连接设备"}</DialogDescription>
          <button type="button" aria-label={`关闭${title}`} onClick={onClose}>
            <X size={19} />
          </button>
        </header>
        <div key={active} className="desk-panel-main">{children}</div>
      </DialogContent>
    </Dialog>
  );
}
