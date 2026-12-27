import { useEffect, useRef, useState } from "react";
import type { NodeSummary } from "../../shared/nodes";
import type { RememberedDevice } from "../../shared/remembered-devices";
import { sessionRequest } from "../lib/app-sessions";
import { createHyperConnectClient } from "../lib/hyperconnect";

export interface SavedConnection extends RememberedDevice {
  nodeId: string;
  name: string;
  accountId?: string;
}

export function useSavedConnections(nodes: NodeSummary[], refreshing = false) {
  const [saved, setSaved] = useState<SavedConnection[]>([]);
  const [loading, setLoading] = useState(true);
  const refresh = useRef<() => void>(() => {});
  const active = nodes.filter(node => node.local || node.status === "online").map(node => node.id);
  const nodeKey = JSON.stringify(active.sort());

  useEffect(() => {
    const ids: string[] = JSON.parse(nodeKey);
    let cancelled = false;
    let pending = false;
    let queued = false;
    setLoading(ids.length > 0);
    setSaved(previous => previous.filter(item => ids.includes(item.nodeId)));
    refresh.current = () => {
      if (!ids.length || cancelled) return;
      if (pending) {
        queued = true;
        return;
      }
      pending = true;
      queued = false;
      const requests = ids.flatMap(nodeId => {
        const update = (phones: boolean, items: SavedConnection[]) => {
          if (cancelled) return;
          setSaved(previous => [
            ...previous.filter(item => item.nodeId !== nodeId || Boolean(item.accountId) !== phones),
            ...items,
          ]);
        };
        return [
          createHyperConnectClient(nodeId).listAccounts().then(accounts =>
            update(true, accounts.flatMap(account => (account.rememberedDevices ?? []).map(phone => ({
              nodeId, accountId: account.id, address: phone.ip, name: phone.name || phone.ip,
              paused: phone.paused, state: phone.paused ? "paused" as const : "offline" as const,
            }))))),
          sessionRequest<RememberedDevice[]>("/api/connections", "GET", undefined, nodeId)
            .then(items => update(false, items.map(item => ({ ...item, nodeId, name: item.address })))),
        ];
      });
      void Promise.allSettled(requests).then(() => {
        if (cancelled) return;
        pending = false;
        setLoading(false);
        if (queued) refresh.current();
      });
    };
    return () => { cancelled = true; };
  }, [nodeKey]);

  useEffect(() => {
    if (!refreshing) refresh.current();
  }, [nodeKey, refreshing]);

  return { saved: saved.filter(item => active.includes(item.nodeId)), loading };
}
