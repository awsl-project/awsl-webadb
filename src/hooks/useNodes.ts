import { useCallback, useEffect, useRef, useState } from "react";
import {
  type AdbEnvironmentInfo,
  NODE_UPDATE_TIMEOUT_MS,
  type AddNodeInput,
  type NodeSummary,
} from "../../shared/nodes";
import { sessionRequest } from "../lib/app-sessions";
import {
  type AccountNetworkInfo,
  addBrowserMeshInvite,
  ensureMeshTransportHydrated,
  isMeshNodeId,
  listBrowserMeshNodes,
  nodeFetch,
  removeBrowserMeshNode,
  retryBrowserMeshP2p,
  subscribeMeshTransport,
  syncAccountBoundNetwork,
} from "../lib/node-transport";
import { formatError } from "../utils";

export interface MeshStatusSummary {
  nodeId: string;
  nodeName: string;
  networkId: string;
  relays: Array<{
    url: string;
    status: "connected" | "connecting" | "offline";
    rttMs?: number;
  }>;
  clients?: Array<{
    peerId: string;
    path: "p2p" | "relayed";
    adbStreams: number;
  }>;
  members?: Array<{
    peerId: string;
    role: "owner" | "client";
    name: string;
    grantedAt: number;
    revokedAt?: number;
    revoked: boolean;
  }>;
  pendingKnocks?: Array<{
    peerId: string;
    name: string;
    sasCode: string;
    expiresAt: number;
  }>;
  inviteToken: string | null;
  connectedClients: number;
}

export type { AccountNetworkInfo } from "../lib/node-transport";

export function useNodes(onMessage: (msg: string) => void) {
  const [nodes, setNodes] = useState<NodeSummary[]>([]);
  const [hasLocalBackend, setHasLocalBackend] = useState(true);
  const [accountNetwork, setAccountNetwork] =
    useState<AccountNetworkInfo | null>(null);
  const [meshStatus, setMeshStatus] = useState<MeshStatusSummary | null>(null);
  const [nodesBusy, setNodesBusy] = useState(false);
  const mountedRef = useRef(false);
  const backendCheckedRef = useRef<boolean | null>(null);

  const refreshing = useRef<Promise<NodeSummary[]> | null>(null);
  const queued = useRef(false);
  const loadNodes = useCallback(async () => {
    if (!mountedRef.current) return [];
    const shouldCheckLocal = backendCheckedRef.current !== false;
    const [netData, localResult] = await Promise.all([
      syncAccountBoundNetwork().catch(() => undefined),
      shouldCheckLocal
        ? fetch("/api/nodes", {
            cache: "no-store",
            signal: AbortSignal.timeout(8_000),
          })
            .then(async (res) => {
              if (res.status === 404 || (res.ok && res.headers.get("content-type")?.includes("text/html"))) {
                return {
                  supported: false as boolean | null,
                  available: false,
                  nodes: [] as NodeSummary[],
                  mesh: null as MeshStatusSummary | null,
                };
              }
              if (!res.ok) {
                return {
                  supported: null as boolean | null,
                  available: false,
                  nodes: [] as NodeSummary[],
                  mesh: null as MeshStatusSummary | null,
                };
              }
              const list = (await res.json().catch(() => null)) as NodeSummary[] | null;
              if (!Array.isArray(list)) {
                return {
                  supported: null as boolean | null,
                  available: false,
                  nodes: [] as NodeSummary[],
                  mesh: null as MeshStatusSummary | null,
                };
              }
              const mesh = await fetch("/api/mesh/status", {
                signal: AbortSignal.timeout(3500),
                cache: "no-store",
              }).then(res => res.ok ? res.json() as Promise<MeshStatusSummary> : null)
                .catch(() => null);
              return {
                supported: true as boolean | null,
                available: true,
                nodes: list,
                mesh,
              };
            })
            .catch(() => ({
              supported: null as boolean | null,
              available: false,
              nodes: [] as NodeSummary[],
              mesh: null as MeshStatusSummary | null,
            }))
        : Promise.resolve({
            supported: false as boolean | null,
            available: false,
            nodes: [] as NodeSummary[],
            mesh: null as MeshStatusSummary | null,
          }),
    ]);

    if (!mountedRef.current) return [];
    if (netData !== undefined) {
      setAccountNetwork(netData);
    }
    if (localResult.supported !== null) {
      backendCheckedRef.current = localResult.supported;
    }
    if (localResult.mesh) {
      setMeshStatus(localResult.mesh);
    }

    const meshNodes = await listBrowserMeshNodes().catch(
      () => [] as NodeSummary[],
    );
    const combined = [...localResult.nodes, ...meshNodes];

    if (mountedRef.current) {
      setHasLocalBackend(localResult.available);
      setNodes(combined);
    }
    return combined;
  }, []);

  const refreshNodes = useCallback(() => {
    if (refreshing.current) {
      queued.current = true;
      return refreshing.current;
    }
    const run = async () => {
      try {
        let result;
        do {
          queued.current = false;
          result = await loadNodes();
        } while (queued.current && mountedRef.current);
        return result;
      } finally {
        refreshing.current = null;
      }
    };
    refreshing.current = run();
    return refreshing.current;
  }, [loadNodes]);

  const addNode = useCallback(
    async (input: AddNodeInput) => {
      if (nodesBusy) return null;
      setNodesBusy(true);
      try {
        const added = await sessionRequest<NodeSummary>(
          "/api/nodes",
          "POST",
          input,
        );
        await refreshNodes();
        onMessage(
          added.status === "online"
            ? `已添加物理机 ${added.name}`
            : `已添加 ${added.name}（当前离线：${added.error || "不可达"}）`,
        );
        return added;
      } catch (error) {
        onMessage(formatError(error));
        return null;
      } finally {
        if (mountedRef.current) setNodesBusy(false);
      }
    },
    [nodesBusy, onMessage, refreshNodes],
  );

  const addBrowserInvite = useCallback(
    async (inviteToken: string) => {
      if (nodesBusy) return null;
      setNodesBusy(true);
      try {
        const { entry, accountBound, accountBindError } =
          await addBrowserMeshInvite(inviteToken);
        await refreshNodes();
        if (!entry.connected) {
          onMessage(`连接 Relay 失败：${entry.error || "不可达"}`);
        } else if (accountBound === false) {
          onMessage(
            `浏览器已接入网络 ${entry.invite.networkId}，但账号绑定失败（${accountBindError || "请重试"}），其他设备暂不会自动同步`,
          );
        } else {
          onMessage(
            `已通过 Relay 接入网络 ${entry.invite.networkId}（正在自动尝试 WebRTC P2P）`,
          );
        }
        return entry;
      } catch (error) {
        onMessage(formatError(error));
        return null;
      } finally {
        if (mountedRef.current) setNodesBusy(false);
      }
    },
    [nodesBusy, onMessage, refreshNodes],
  );

  const removeNode = useCallback(
    async (nodeId: string) => {
      if (nodesBusy) return false;
      setNodesBusy(true);
      try {
        if (isMeshNodeId(nodeId)) {
          removeBrowserMeshNode(nodeId);
        } else {
          await sessionRequest(
            `/api/nodes/${encodeURIComponent(nodeId)}`,
            "DELETE",
          );
        }
        await refreshNodes();
        onMessage(isMeshNodeId(nodeId) ? "已在本页隐藏，刷新后恢复" : "已移除物理机节点");
        return true;
      } catch (error) {
        onMessage(formatError(error));
        return false;
      } finally {
        if (mountedRef.current) setNodesBusy(false);
      }
    },
    [nodesBusy, onMessage, refreshNodes],
  );

  const restoreLocalNode = useCallback(async () => {
    if (nodesBusy) return false;
    setNodesBusy(true);
    try {
      await sessionRequest("/api/nodes/local/restore", "POST");
      await refreshNodes();
      onMessage("已恢复本机节点");
      return true;
    } catch (error) {
      onMessage(formatError(error));
      return false;
    } finally {
      if (mountedRef.current) setNodesBusy(false);
    }
  }, [nodesBusy, onMessage, refreshNodes]);

  const saveMeshRelays = useCallback(
    async (relays: string[]) => {
      if (nodesBusy) return null;
      setNodesBusy(true);
      try {
        const next = await sessionRequest<MeshStatusSummary>(
          "/api/mesh/relays",
          "POST",
          { relays },
        );
        if (mountedRef.current) setMeshStatus(next);
        onMessage(
          next.relays.length > 0
            ? `已更新 ${next.relays.length} 个 Relay 地址`
            : "已清除 Relay 配置",
        );
        return next;
      } catch (error) {
        onMessage(formatError(error));
        return null;
      } finally {
        if (mountedRef.current) setNodesBusy(false);
      }
    },
    [nodesBusy, onMessage],
  );

  const joinMeshNetwork = useCallback(
    async (invite: string) => {
      if (nodesBusy) return null;
      setNodesBusy(true);
      try {
        const next = await sessionRequest<MeshStatusSummary>(
          "/api/mesh/join",
          "POST",
          { invite },
        );
        if (mountedRef.current) setMeshStatus(next);
        onMessage(`已加入互联网络 ${next.networkId}`);
        return next;
      } catch (error) {
        onMessage(formatError(error));
        return null;
      } finally {
        if (mountedRef.current) setNodesBusy(false);
      }
    },
    [nodesBusy, onMessage],
  );

  const respondMeshKnock = useCallback(
    async (peerId: string, action: "approve" | "reject", sasCode?: string) => {
      if (nodesBusy) return null;
      setNodesBusy(true);
      try {
        const next = await sessionRequest<MeshStatusSummary>(
          `/api/mesh/knocks/${encodeURIComponent(peerId)}/${action}`,
          "POST",
          action === "approve" && sasCode ? { sasCode } : undefined,
        );
        if (mountedRef.current) setMeshStatus(next);
        onMessage(action === "approve" ? "已批准设备配对" : "已拒绝配对请求");
        return next;
      } catch (error) {
        onMessage(formatError(error));
        return null;
      } finally {
        if (mountedRef.current) setNodesBusy(false);
      }
    },
    [nodesBusy, onMessage],
  );

  const revokeMeshMember = useCallback(
    async (peerId: string) => {
      if (nodesBusy) return null;
      setNodesBusy(true);
      try {
        const next = await sessionRequest<MeshStatusSummary>(
          `/api/mesh/members/${encodeURIComponent(peerId)}/revoke`,
          "POST",
        );
        if (mountedRef.current) setMeshStatus(next);
        onMessage(`已吊销设备 ${peerId} 的访问权限`);
        return next;
      } catch (error) {
        onMessage(formatError(error));
        return null;
      } finally {
        if (mountedRef.current) setNodesBusy(false);
      }
    },
    [nodesBusy, onMessage],
  );

  const manageNodeAdb = useCallback(
    async (
      nodeId: string,
      action: "install" | "start" | "upgrade" | "uninstall",
    ) => {
      if (nodesBusy) return null;
      setNodesBusy(true);
      const labels = {
        install: "安装 ADB",
        start: "启动 ADB",
        upgrade: "升级 ADB",
        uninstall: "卸载 ADB",
      } as const;
      try {
        const res = await nodeFetch(nodeId, `/api/adb/${action}`, {
          method: "POST",
          timeoutMs: 180_000,
          signal: AbortSignal.timeout(180_000),
        });
        const data = (await res.json().catch(() => ({}))) as Partial<AdbEnvironmentInfo> & {
          message?: string;
        };
        if (!res.ok) {
          throw new Error(data.message || `${labels[action]}失败 (${res.status})`);
        }
        await refreshNodes();
        onMessage(
          action === "uninstall"
            ? "已卸载 ADB"
            : `${labels[action]}完成${data.version ? ` (v${data.version})` : ""}`,
        );
        return data as AdbEnvironmentInfo;
      } catch (error) {
        onMessage(formatError(error));
        return null;
      } finally {
        if (mountedRef.current) setNodesBusy(false);
      }
    },
    [nodesBusy, onMessage, refreshNodes],
  );

  useEffect(() => {
    mountedRef.current = true;
    ensureMeshTransportHydrated();
    void refreshNodes();
    const unsub = subscribeMeshTransport(() => {
      void refreshNodes();
    });
    const update = () => {
      if (!document.hidden) void refreshNodes();
    };
    const timer = window.setInterval(update, 15_000);
    window.addEventListener("online", update);
    return () => {
      mountedRef.current = false;
      unsub();
      window.clearInterval(timer);
      window.removeEventListener("online", update);
    };
  }, [refreshNodes]);

  return {
    nodes,
    hasLocalBackend,
    accountNetwork,
    meshStatus,
    nodesBusy,
    refreshNodes,
    addNode,
    addBrowserInvite,
    removeNode,
    restoreLocalNode,
    saveMeshRelays,
    joinMeshNetwork,
    respondMeshKnock,
    revokeMeshMember,
    retryNodeP2p: async (nodeId: string) => {
      const ok = await retryBrowserMeshP2p(nodeId);
      await refreshNodes();
      onMessage(ok ? "已升级为 WebRTC P2P 直连" : "P2P 直连未成功，请展开 P2P 诊断查看原因");
      return ok;
    },
    updateNodeSelf: async (nodeId: string) => {
      if (nodesBusy) return false;
      setNodesBusy(true);
      try {
        onMessage("正在远程更新物理机节点…");
        const res = await nodeFetch(nodeId, "/api/node/update", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ restart: true }),
          timeoutMs: NODE_UPDATE_TIMEOUT_MS,
          signal: AbortSignal.timeout(NODE_UPDATE_TIMEOUT_MS),
        });
        const data = (await res.json().catch(() => ({}))) as {
          message?: string;
          restarting?: boolean;
          currentCommit?: string;
        };
        if (!res.ok) {
          throw new Error(data.message || `更新失败 (${res.status})`);
        }
        onMessage(
          data.restarting
            ? `节点更新完成${data.currentCommit ? ` (${data.currentCommit})` : ""}，正在自动重启…`
            : `节点更新完成${data.currentCommit ? ` (${data.currentCommit})` : ""}，请手动重启节点进程以加载新版本`,
        );
        setTimeout(() => void refreshNodes(), 4000);
        return true;
      } catch (error) {
        onMessage(formatError(error));
        return false;
      } finally {
        if (mountedRef.current) setNodesBusy(false);
      }
    },
    manageNodeAdb,
  };
}
