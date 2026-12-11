import {
  decodeInviteToken,
  type InvitePayload,
} from "../../shared/mesh/crypto";
import {
  LOCAL_NODE_ID,
  nodeApiPath,
  normalizeNodeId,
  type AdbEnvironmentInfo,
  type NodeChannelLatency,
  type NodeSummary,
} from "../../shared/nodes";
import { MeshTunnelClient } from "./mesh/client";

const MESH_INVITES_STORAGE = "webadb.mesh.invites.v1";
export const MESH_NODE_PREFIX = "mesh:";

export function isMeshNodeId(nodeId?: string) {
  return Boolean(nodeId && nodeId.startsWith(MESH_NODE_PREFIX));
}

export function toMeshNodeId(networkId: string, peerId: string) {
  return `${MESH_NODE_PREFIX}${networkId}:${peerId}`;
}

export function parseMeshNodeId(nodeId: string): {
  networkId: string;
  peerId: string;
} | null {
  if (!nodeId.startsWith(MESH_NODE_PREFIX)) return null;
  const rest = nodeId.slice(MESH_NODE_PREFIX.length);
  const idx = rest.indexOf(":");
  if (idx <= 0 || idx >= rest.length - 1) return null;
  return {
    networkId: rest.slice(0, idx),
    peerId: rest.slice(idx + 1),
  };
}

interface ActiveMeshNetwork {
  inviteToken: string;
  invite: InvitePayload;
  client: MeshTunnelClient;
  connected: boolean;
  error?: string;
  retryTimer?: ReturnType<typeof setTimeout>;
  retryAttempt: number;
}

const networks = new Map<string, ActiveMeshNetwork>();
const hiddenMeshNodes = new Set<string>();
const p2pRetryAfter = new Map<string, number>();
const listeners = new Set<() => void>();

function scheduleP2pUpgrade(
  networkId: string,
  client: MeshTunnelClient,
  peerId: string,
) {
  const key = `${networkId}:${peerId}`;
  const metrics = client.getChannelMetrics(peerId);
  if (metrics?.activePath === "p2p") return;
  const now = Date.now();
  if ((p2pRetryAfter.get(key) ?? 0) > now) return;
  p2pRetryAfter.set(key, now + 20_000);
  void client
    .pingTunnel(peerId, "relayed")
    .catch(() => undefined)
    .finally(() => {
      void client
        .upgradeToP2P(peerId, 12_000)
        .catch(() => false)
        .finally(() => emitChange());
    });
}

function emitChange() {
  for (const fn of listeners) fn();
}

export function subscribeMeshTransport(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function loadSavedInvites(): string[] {
  try {
    const raw = localStorage.getItem(MESH_INVITES_STORAGE);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

function persistSavedInvites() {
  try {
    const tokens = [...networks.values()].map((n) => n.inviteToken);
    localStorage.setItem(MESH_INVITES_STORAGE, JSON.stringify(tokens));
  } catch {}
}

function scheduleInitialConnectRetry(entry: ActiveMeshNetwork) {
  if (networks.get(entry.invite.networkId) !== entry) return;
  if (entry.retryTimer) {
    clearTimeout(entry.retryTimer);
    entry.retryTimer = undefined;
  }
  const delay = Math.min(30_000, 1_000 * 2 ** Math.min(entry.retryAttempt, 5));
  entry.retryAttempt++;
  entry.retryTimer = setTimeout(() => {
    entry.retryTimer = undefined;
    if (networks.get(entry.invite.networkId) !== entry || entry.connected) {
      return;
    }
    void entry.client
      .connect(10_000)
      .then(() => {
        if (networks.get(entry.invite.networkId) !== entry) {
          entry.client.close();
          return;
        }
        entry.connected = true;
        entry.error = undefined;
        entry.retryAttempt = 0;
        emitChange();
        for (const peer of entry.client.listOnlineNodes()) {
          scheduleP2pUpgrade(entry.invite.networkId, entry.client, peer.peerId);
        }
      })
      .catch((error) => {
        if (networks.get(entry.invite.networkId) !== entry) return;
        entry.connected = false;
        entry.error = error instanceof Error ? error.message : String(error);
        emitChange();
        scheduleInitialConnectRetry(entry);
      });
  }, delay);
}

async function connectNetwork(inviteToken: string, invite: InvitePayload) {
  const existing = networks.get(invite.networkId);
  if (existing) {
    if (existing.retryTimer) {
      clearTimeout(existing.retryTimer);
      existing.retryTimer = undefined;
    }
    existing.client.close();
  }
  const client = new MeshTunnelClient({
    invite,
    onPeersChange: (peers) => {
      emitChange();
      for (const peer of peers) {
        scheduleP2pUpgrade(invite.networkId, client, peer.peerId);
      }
    },
  });
  const entry: ActiveMeshNetwork = {
    inviteToken,
    invite,
    client,
    connected: false,
    retryAttempt: 0,
  };
  networks.set(invite.networkId, entry);
  try {
    await client.connect(10_000);
    if (networks.get(invite.networkId) !== entry) {
      client.close();
      return entry;
    }
    entry.connected = true;
    entry.error = undefined;
    entry.retryAttempt = 0;
    emitChange();
    for (const peer of client.listOnlineNodes()) {
      scheduleP2pUpgrade(invite.networkId, client, peer.peerId);
    }
  } catch (error) {
    if (networks.get(invite.networkId) !== entry) return entry;
    entry.connected = false;
    entry.error = error instanceof Error ? error.message : String(error);
    emitChange();
    scheduleInitialConnectRetry(entry);
  }
  return entry;
}

let hydrated = false;
export function ensureMeshTransportHydrated() {
  if (hydrated || typeof localStorage === "undefined") return;
  hydrated = true;
  for (const token of loadSavedInvites()) {
    const invite = decodeInviteToken(token);
    if (invite) {
      void connectNetwork(token, invite);
    }
  }
}

let accountSyncPromise: Promise<void> | null = null;
let disconnectEpoch = 0;
export async function syncAccountBoundNetwork(): Promise<void> {
  if (accountSyncPromise) return accountSyncPromise;
  const startEpoch = disconnectEpoch;
  accountSyncPromise = (async () => {
    try {
      const res = await fetch("/auth/network", {
        cache: "no-store",
        credentials: "include",
      });
      if (!res.ok || disconnectEpoch !== startEpoch) return;
      const data = (await res.json()) as {
        networkId?: string;
        inviteToken?: string | null;
      };
      if (disconnectEpoch !== startEpoch) return;
      if (!data.inviteToken || !data.networkId) return;
      const existing = networks.get(data.networkId);
      if (existing && existing.inviteToken === data.inviteToken) return;
      const invite = decodeInviteToken(data.inviteToken);
      if (!invite || disconnectEpoch !== startEpoch) return;
      await connectNetwork(data.inviteToken, invite);
    } catch {}
  })();
  try {
    await accountSyncPromise;
  } finally {
    accountSyncPromise = null;
  }
}

export async function addBrowserMeshInvite(rawToken: string) {
  const trimmed = rawToken.trim();
  const invite = decodeInviteToken(trimmed);
  if (!invite) {
    throw new Error("无效的 webadb-invite 邀请码");
  }
  // Clear previously hidden nodes in this network when the user explicitly re-adds it
  const prefix = `${MESH_NODE_PREFIX}${invite.networkId}:`;
  for (const hiddenId of [...hiddenMeshNodes]) {
    if (hiddenId.startsWith(prefix)) hiddenMeshNodes.delete(hiddenId);
  }
  const entry = await connectNetwork(trimmed, invite);
  persistSavedInvites();
  // Persist to account when Console Auth is active and surface binding status explicitly
  let accountBound: boolean | null = null;
  let accountBindError: string | undefined;
  try {
    const res = await fetch("/auth/network", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ invite: trimmed }),
    });
    if (res.status === 404) {
      accountBound = null;
    } else if (res.ok) {
      accountBound = true;
    } else {
      accountBound = false;
      const errData = (await res.json().catch(() => ({}))) as { message?: string };
      accountBindError = errData.message || `账号绑定失败 (${res.status})`;
    }
  } catch (err) {
    accountBound = false;
    accountBindError = err instanceof Error ? err.message : String(err);
  }
  return { entry, accountBound, accountBindError };
}

export function disconnectAllBrowserMeshNetworks() {
  disconnectEpoch++;
  for (const net of networks.values()) {
    if (net.retryTimer) {
      clearTimeout(net.retryTimer);
      net.retryTimer = undefined;
    }
    net.client.close();
  }
  networks.clear();
  emitChange();
}

export function removeBrowserMeshNode(nodeId: string): boolean {
  const parsed = parseMeshNodeId(nodeId);
  if (!parsed) return false;
  hiddenMeshNodes.add(nodeId);
  const net = networks.get(parsed.networkId);
  if (net) {
    const remaining = net.client
      .listOnlineNodes()
      .filter((p) => !hiddenMeshNodes.has(toMeshNodeId(parsed.networkId, p.peerId)));
    if (remaining.length === 0) {
      if (net.retryTimer) {
        clearTimeout(net.retryTimer);
        net.retryTimer = undefined;
      }
      net.client.close();
      networks.delete(parsed.networkId);
      persistSavedInvites();
    }
  }
  emitChange();
  return true;
}

export function getMeshClientForNode(nodeId: string): {
  client: MeshTunnelClient;
  peerId: string;
} | null {
  const parsed = parseMeshNodeId(nodeId);
  if (!parsed) return null;
  const net = networks.get(parsed.networkId);
  if (!net || !net.connected) return null;
  return { client: net.client, peerId: parsed.peerId };
}

export async function retryBrowserMeshP2p(nodeId: string): Promise<boolean> {
  const parsed = parseMeshNodeId(nodeId);
  if (!parsed) return false;
  const net = networks.get(parsed.networkId);
  if (!net || !net.connected) return false;
  p2pRetryAfter.delete(`${parsed.networkId}:${parsed.peerId}`);
  const ok = await net.client
    .upgradeToP2P(parsed.peerId, 12_000)
    .catch(() => false);
  emitChange();
  return ok;
}

export function isMeshNodeRelayed(nodeId?: string): boolean {
  if (!nodeId || !isMeshNodeId(nodeId)) return false;
  const found = getMeshClientForNode(nodeId);
  if (!found) return false;
  const metrics = found.client.getChannelMetrics(found.peerId);
  return metrics ? metrics.activePath === "relayed" : true;
}

export async function listBrowserMeshNodes(): Promise<NodeSummary[]> {
  ensureMeshTransportHydrated();
  const tasks: Array<Promise<NodeSummary>> = [];

  for (const [networkId, net] of networks) {
    if (!net.connected) continue;
    for (const peer of net.client.listOnlineNodes()) {
      const nodeId = toMeshNodeId(networkId, peer.peerId);
      if (hiddenMeshNodes.has(nodeId)) continue;
      scheduleP2pUpgrade(networkId, net.client, peer.peerId);

      tasks.push(
        (async (): Promise<NodeSummary> => {
          const started = Date.now();
          let healthData: {
            status?: string;
            adbServer?: string;
            versionHex?: string;
            deviceCount?: number;
            adb?: AdbEnvironmentInfo;
            message?: string;
          } | null = null;
          let httpLatencyMs: number | undefined;
          let errMsg: string | undefined;

          try {
            const res = await net.client.request(peer.peerId, "/api/health");
            httpLatencyMs = Date.now() - started;
            healthData = res.json();
            if (res.status >= 500 && !healthData) {
              errMsg = `HTTP ${res.status}`;
            } else if (healthData?.status !== "ok") {
              errMsg = healthData?.message;
            }
          } catch (error) {
            errMsg = error instanceof Error ? error.message : String(error);
          }

          const metrics = net.client.getChannelMetrics(peer.peerId);
          const channels: NodeChannelLatency[] = [];
          if (metrics?.activePath === "p2p") {
            channels.push({
              id: "p2p",
              kind: "p2p",
              label: "WebRTC P2P",
              status: "online",
              latencyMs: metrics.p2pRttMs,
            });
          }
          if (metrics) {
            channels.push({
              id: "relay",
              kind: "relay",
              label: "Relay 通道",
              status: "online",
              latencyMs: metrics.relayRttMs,
            });
          }
          channels.push({
            id: "adb",
            kind: "adb",
            label: "ADB 通道",
            status: healthData?.status === "ok" ? "online" : "offline",
            latencyMs: httpLatencyMs,
            error: healthData?.status === "ok" ? undefined : errMsg,
          });

          return {
            id: nodeId,
            name: peer.name,
            url:
              metrics?.activePath === "p2p"
                ? "WebRTC P2P 直连"
                : metrics?.relayUrl,
            local: false,
            status: healthData?.status === "ok" ? "online" : "offline",
            adbServer: healthData?.adbServer,
            versionHex: healthData?.versionHex,
            deviceCount: healthData?.deviceCount,
            latencyMs:
              metrics?.activePath === "p2p"
                ? (metrics.p2pRttMs ?? httpLatencyMs)
                : (metrics?.relayRttMs ?? httpLatencyMs),
            channels,
            adb: healthData?.adb,
            p2pDiag: metrics?.p2pDiag,
            error: errMsg,
          };
        })(),
      );
    }
  }
  return Promise.all(tasks);
}

export async function nodeFetch(
  nodeId: string | undefined,
  apiPath: string,
  init?: RequestInit & { timeoutMs?: number },
): Promise<Response> {
  const id = normalizeNodeId(nodeId);
  if (isMeshNodeId(id)) {
    const found = getMeshClientForNode(id);
    if (!found) {
      throw new Error("Mesh 物理机节点未连接");
    }
    const headers: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((v, k) => {
        headers[k] = v;
      });
    }
    let body: Uint8Array | string | undefined;
    if (typeof init?.body === "string") {
      body = init.body;
    } else if (init?.body instanceof Uint8Array) {
      body = init.body;
    } else if (init?.body instanceof ArrayBuffer) {
      body = new Uint8Array(init.body);
    } else if (typeof Blob !== "undefined" && init?.body instanceof Blob) {
      body = new Uint8Array(await init.body.arrayBuffer());
    }
    const res = await found.client.request(found.peerId, apiPath, {
      method: init?.method ?? "GET",
      headers,
      body,
      timeoutMs: init?.timeoutMs,
      signal: init?.signal ?? undefined,
    });
    const isNullBodyStatus =
      res.status === 204 || res.status === 205 || res.status === 304;
    if (isNullBodyStatus) {
      return new Response(null, {
        status: res.status,
        headers: res.headers,
      });
    }
    const bodyCopy = new Uint8Array(new ArrayBuffer(res.body.byteLength));
    bodyCopy.set(res.body);
    return new Response(bodyCopy, {
      status: res.status,
      headers: res.headers,
    });
  }
  return fetch(nodeApiPath(id === LOCAL_NODE_ID ? undefined : id, apiPath), init);
}
