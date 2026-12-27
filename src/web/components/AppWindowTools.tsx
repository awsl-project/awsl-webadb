import type { ReactNode } from "react";
import { DropdownMenu as Menu } from "radix-ui";
import { Check, Ellipsis } from "lucide-react";
import { Icon } from "./Icon";
import { Button } from "./ui/button";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "./ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Input } from "./ui/input";

export interface AppControls {
  onBack?: () => void;
  onInput?: () => void;
  navigation?: ReactNode;
  debugVideo: boolean;
  onDebugVideo: (enabled: boolean) => void;
  microphoneActive?: boolean;
  tools?: ReactNode;
}

export function WindowMenuItem({ icon, children, onSelect, disabled, title }: {
  icon: string;
  children: ReactNode;
  onSelect: () => void;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <Menu.Item className="choice-option data-disabled:opacity-50" onSelect={onSelect} disabled={disabled} title={title}>
      <Icon name={icon} />
      {children}
    </Menu.Item>
  );
}

export function WindowSubmenu({ icon, label, children, disabled }: {
  icon: string;
  label: string;
  children: ReactNode;
  disabled?: boolean;
}) {
  return (
    <Menu.Sub>
      <Menu.SubTrigger className="choice-option data-disabled:opacity-50" disabled={disabled}>
        <Icon name={icon} />
        {label}
        <Icon name="chevron_right" className="ml-auto" />
      </Menu.SubTrigger>
      <Menu.Portal>
        <Menu.SubContent className="choice-menu app-window-menu" sideOffset={4} collisionPadding={8} aria-label={label}>
          {children}
        </Menu.SubContent>
      </Menu.Portal>
    </Menu.Sub>
  );
}

export function AppWindowMenu({ controls, children }: { controls: AppControls; children: ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" className="window-action size-8 max-[900px]:size-11" aria-label="更多操作" title="更多操作">
          <Ellipsis />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={4} collisionPadding={8} aria-label="窗口操作"
        className="app-window-menu"
        onCloseAutoFocus={event => {
          if (document.querySelector('[role="dialog"][data-state="open"]')) event.preventDefault();
        }}
      >
        {controls.navigation}
        {controls.onInput && <WindowMenuItem icon="edit_note" onSelect={controls.onInput}>输入文字</WindowMenuItem>}
        {children}
        <Menu.CheckboxItem className="choice-option" checked={controls.debugVideo} onCheckedChange={controls.onDebugVideo}>
          <Icon name="speed" />
          视频调试信息
          <Menu.ItemIndicator className="ml-auto"><Check className="size-4" /></Menu.ItemIndicator>
        </Menu.CheckboxItem>
        {controls.tools}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function WindowTextDialog({ open, onOpenChange, title, value, onChange, pending, onSend, onEnter, error }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  value: string;
  onChange: (value: string) => void;
  pending: boolean;
  onSend: () => void;
  onEnter?: () => void;
  error?: string;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false} aria-describedby={undefined}
        className="top-[calc(var(--app-viewport-height,100dvh)/2)] max-h-[var(--app-viewport-height,100dvh)] overflow-y-auto bg-card sm:max-w-sm"
      >
        <DialogTitle className="truncate leading-normal">向{title}输入文字</DialogTitle>
        <Input autoFocus aria-label="输入文字" placeholder="输入后回车发送" maxLength={4096}
          readOnly={pending} value={value} onChange={event => onChange(event.currentTarget.value)}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            if (pending) return;
            if (value) onSend();
            else onEnter?.();
          }}
        />
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <div className="flex justify-end gap-2">
          <DialogClose asChild><Button variant="ghost">取消</Button></DialogClose>
          <Button loading={pending} disabled={!value} onClick={onSend}>发送</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
