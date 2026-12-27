import { useEffect, useState } from "react";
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
  useEffect(() => {
    if (refreshing || !nodes.length) return;
    let cancelled = false;
    const active = nodes.filter(node => node.local || node.status === "online");
    const requests = active.flatMap(({ id: nodeId }) => {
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
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [nodes, refreshing]);

  return {
    saved: saved.filter(item => nodes.some(node => node.id === item.nodeId && (node.local || node.status === "online"))),
    loading: nodes.length > 0 && loading,
  };
}
