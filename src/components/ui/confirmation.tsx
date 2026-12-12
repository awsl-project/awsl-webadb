import { useCallback, useEffect, useRef, useState } from "react";
import { TriangleAlert } from "lucide-react";
import { Button } from "./button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./dialog";

export function useConfirmation(scope: string) {
  const [request, setRequest] = useState<{ action: string; message: string }>();
  const resolve = useRef<(accepted: boolean) => void>(undefined);
  const finish = useCallback((accepted: boolean) => {
    resolve.current?.(accepted);
    resolve.current = undefined;
    setRequest(undefined);
  }, []);

  useEffect(() => () => finish(false), [scope, finish]);
  const ask = useCallback((action: string, message: string) =>
    new Promise<boolean>(accept => {
      resolve.current?.(false);
      resolve.current = accept;
      setRequest({ action, message });
    }), []);

  const dialog = request && (
    <Dialog open onOpenChange={open => { if (!open) finish(false); }}>
      <DialogContent showCloseButton={false} className="gap-4 rounded-2xl bg-card sm:max-w-sm">
        <DialogTitle className="flex items-center gap-3 text-base">
          <TriangleAlert className="size-5 text-destructive" />{request.action}
        </DialogTitle>
        <DialogDescription className="text-sm leading-6 break-words">{request.message}</DialogDescription>
        <div className="mt-1 grid grid-cols-2 gap-3">
          <Button variant="outline" onClick={() => finish(false)}>取消</Button>
          <Button variant="destructive" onClick={() => finish(true)}>{request.action}</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
  return { ask, dialog };
}
