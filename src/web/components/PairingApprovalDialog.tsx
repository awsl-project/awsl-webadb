import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";

export interface PendingKnockItem {
  peerId: string;
  name: string;
  sasCode: string;
  expiresAt: number;
}

export function PairingApprovalDialog({
  knocks,
  busy,
  onApprove,
  onReject,
}: {
  knocks: PendingKnockItem[];
  busy: boolean;
  onApprove: (peerId: string, sasCode: string) => Promise<unknown>;
  onReject: (peerId: string) => Promise<unknown>;
}) {
  const current = knocks[0];
  if (!current) return null;

  return (
    <Dialog open onOpenChange={(open) => !open && void onReject(current.peerId)}>
      <DialogContent className="max-w-sm">
        <DialogTitle>新设备请求加入网络</DialogTitle>
        <DialogDescription>
          请确认对方终端或屏幕上显示的 6 位验证码与下方完全一致：
        </DialogDescription>
        <div className="grid gap-3 py-2 text-center">
          <div className="text-sm font-medium break-all">
            {current.name}{" "}
            <span className="font-mono text-xs text-muted-foreground">
              ({current.peerId})
            </span>
          </div>
          <div className="rounded-xl border border-border bg-muted/50 py-3 font-mono text-3xl font-bold tracking-[0.25em]">
            {current.sasCode.slice(0, 3)} {current.sasCode.slice(3)}
          </div>
          {knocks.length > 1 ? (
            <p className="text-xs text-muted-foreground">
              还有 {knocks.length - 1} 个待确认请求
            </p>
          ) : null}
        </div>
        <div className="flex justify-end gap-2">
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => void onReject(current.peerId)}
            type="button"
          >
            拒绝
          </Button>
          <Button
            variant="default"
            disabled={busy}
            onClick={() => void onApprove(current.peerId, current.sasCode)}
            type="button"
          >
            批准加入
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
