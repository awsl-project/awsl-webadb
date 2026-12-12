import { useRef, useState, type ReactNode } from "react";
import { Camera, Folder, Grid2X2, MonitorSmartphone, Settings, SlidersHorizontal, Smartphone, X } from "lucide-react";
import type { PanelView } from "../types";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";

export type WorkspaceTool = PanelView | "camera";
export type Panel = Exclude<WorkspaceTool, "mirror" | "files">;

export const dockTools = ["apps", "mirror", "files", "controls", "camera"] as const;

export const tools = {
  connect: { title: "设备连接", icon: MonitorSmartphone },
  apps: { title: "全部应用", icon: Grid2X2 },
  mirror: { title: "手机镜像", icon: Smartphone },
  files: { title: "文件管理", icon: Folder },
  controls: { title: "设备控制", icon: SlidersHorizontal },
  camera: { title: "系统摄像头", icon: Camera },
  settings: { title: "桌面设置", icon: Settings },
};

export function WorkspacePanel({ active, mobile, deviceName, onOpen, onClose, children }: {
  active: Panel;
  mobile: boolean;
  deviceName?: string;
  onOpen: (tool: WorkspaceTool) => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const [offset, setOffset] = useState(0);
  const start = useRef(0);
  const { title, icon: PanelIcon } = tools[active];
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent
        showCloseButton={false}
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
          <PanelIcon size={20} aria-hidden="true" />
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="sr-only">{deviceName || "尚未连接设备"}</DialogDescription>
          <div className="panel-actions">
            <button type="button" onClick={() => onOpen("connect")} aria-label="设备连接"
              aria-current={active === "connect" ? "page" : undefined} title="设备连接">
              <MonitorSmartphone size={17} />
              <span>{deviceName || "未连接设备"}</span>
            </button>
            <button type="button" aria-label="桌面设置" title="桌面设置"
              aria-current={active === "settings" ? "page" : undefined} onClick={() => onOpen("settings")}>
              <Settings size={18} />
            </button>
            <button type="button" aria-label={`关闭${title}`} onClick={onClose}>
              <X size={19} />
            </button>
          </div>
        </header>
        <div key={active} className="desk-panel-main">{children}</div>
        <nav className="desk-navigation" aria-label="工作台导航">
          {dockTools.map(id => {
            const { icon: ToolIcon, title } = tools[id];
            return (
              <button key={id} type="button" aria-current={id === active ? "page" : undefined}
                onClick={() => onOpen(id)}>
                <ToolIcon size={18} aria-hidden="true" />{id === "camera" ? "摄像头" : title}
              </button>
            );
          })}
        </nav>
      </DialogContent>
    </Dialog>
  );
}
