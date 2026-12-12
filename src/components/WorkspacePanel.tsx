import { Suspense, useRef, useState, type ReactNode } from "react";
import { Camera, Folder, Grid2X2, MonitorSmartphone, Settings, SlidersHorizontal, Smartphone, X } from "lucide-react";
import type { PanelView } from "../types";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import { Loading } from "./ui/loading";

export type WorkspaceTool = PanelView | "camera";
export type Panel = Exclude<WorkspaceTool, "mirror" | "files">;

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
        style={mobile && offset ? { transform: `translateY(${offset}px)`, transition: "none" } : undefined}
        className={mobile ? "desk-panel phone-sheet-mobile" : "desk-panel"}
      >
        {!mobile && (
          <nav className="desk-navigation" aria-label="工作台导航">
            <div><img src="/brand-mark.svg" width="28" height="28" alt="" />WebADB Desk</div>
            {(Object.keys(tools) as WorkspaceTool[]).map(id => {
              const { icon: ToolIcon, title } = tools[id];
              return (
                <button key={id} type="button" aria-current={id === active ? "page" : undefined}
                  onClick={() => onOpen(id)}>
                  <ToolIcon size={18} aria-hidden="true" />{title}
                </button>
              );
            })}
          </nav>
        )}
        <div className="desk-panel-main">
          {mobile && (
            <div className="phone-sheet-grabber-zone"
              onPointerDown={event => {
                if (!event.isPrimary) return;
                start.current = event.clientY;
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={event => {
                if (event.currentTarget.hasPointerCapture(event.pointerId))
                  setOffset(Math.max(0, event.clientY - start.current));
              }}
              onPointerUp={event => {
                if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                if (event.clientY - start.current > 85) onClose();
                setOffset(0);
              }}
              onLostPointerCapture={() => setOffset(0)}
            >
              <span className="phone-sheet-grabber" />
            </div>
          )}
          <header className="phone-sheet-header">
            {mobile && <PanelIcon size={20} aria-hidden="true" />}
            <DialogTitle className="text-lg font-semibold">{title}</DialogTitle>
            <DialogDescription className="ml-auto truncate text-xs">
              {deviceName || "尚未连接设备"}
            </DialogDescription>
            <button className="phone-sheet-close" aria-label={`关闭${title}`} onClick={onClose}>
              <X size={18} />
            </button>
          </header>
          <Suspense key={active} fallback={<Loading label={`正在打开${title}`} />}>
            {children}
          </Suspense>
        </div>
      </DialogContent>
    </Dialog>
  );
}
