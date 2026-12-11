import {
  RelayHub,
  type NearbyNodeRecord,
  type RelaySocket,
} from "../shared/mesh/relay-room";
import { createAuthController } from "../shared/mesh/auth-controller";
import type { AuthStateSnapshot } from "../shared/mesh/auth";

interface CfWebSocket {
  accept(): void;
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    event: "message",
    listener: (ev: { data: string | ArrayBuffer }) => void,
  ): void;
  addEventListener(event: "close" | "error", listener: () => void): void;
}

interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

interface WorkerEnv {
  MESH_ROOM: DurableObjectNamespaceLike;
  ASSETS?: { fetch(request: Request): Promise<Response> };
  WEBADB_SETUP_TOKEN?: string;
}

declare const WebSocketPair: {
  new (): { 0: CfWebSocket; 1: CfWebSocket };
};

interface ReachEntry {
  invite: string;
  expiresAt: number;
}

const REACH_TTL_MS = 10 * 60 * 1000;
const MAX_REACH_ENTRIES = 256;
const MAX_NEARBY_ENTRIES = 1024;
const NEARBY_STORAGE_PREFIX = "nearby:";
const NEARBY_TTL_MS = 2 * 60 * 1000;
const NEARBY_HEARTBEAT_INTERVAL_MS = 30 * 1000;
const MAX_NEARBY_SYNC_RETRIES = 5;
const NEARBY_SYNC_RETRY_BASE_MS = 50;

interface StoredNearbyNodeRecord extends NearbyNodeRecord {
  expiresAt: number;
}

interface PendingNearbySyncItem {
  networkId: string;
  nodeId: string;
  record: NearbyNodeRecord | null;
  attempts: number;
}

export interface MeshRoomOptions {
  nearbyTtlMs?: number;
  nearbyHeartbeatIntervalMs?: number;
  nearbySyncRetryBaseMs?: number;
}

interface DurableObjectStateLike {
  blockConcurrencyWhile?<T>(callback: () => Promise<T>): Promise<T>;
  storage: {
    get<T = unknown>(key: string): Promise<T | undefined>;
    put(key: string, value: unknown): Promise<void>;
    delete?(key: string): Promise<boolean | void>;
    list?<T = unknown>(options?: { prefix?: string }): Promise<Map<string, T>>;
  };
}

export class MeshRoom {
  private readonly hub: RelayHub;
  private readonly reachCodes = new Map<string, ReachEntry>();
  private readonly nearbyIndex = new Map<string, StoredNearbyNodeRecord>();
  private readonly pendingNearbySync = new Map<string, PendingNearbySyncItem>();
  private readonly nearbyRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly lastNearbyHeartbeatAt = new Map<string, number>();
  private nearbySyncRunning = false;
  private readonly nearbyReady: Promise<void>;
  private readonly auth: ReturnType<typeof createAuthController>;
  private readonly env?: WorkerEnv;
  private readonly nearbyTtlMs: number;
  private readonly nearbyHeartbeatIntervalMs: number;
  private readonly nearbySyncRetryBaseMs: number;

  constructor(
    private readonly state?: DurableObjectStateLike,
    env?: WorkerEnv,
    options?: MeshRoomOptions,
  ) {
    this.env = env;
    this.nearbyTtlMs = options?.nearbyTtlMs ?? NEARBY_TTL_MS;
    this.nearbyHeartbeatIntervalMs =
      options?.nearbyHeartbeatIntervalMs ?? NEARBY_HEARTBEAT_INTERVAL_MS;
    this.nearbySyncRetryBaseMs =
      options?.nearbySyncRetryBaseMs ?? NEARBY_SYNC_RETRY_BASE_MS;
    this.hub = new RelayHub({
      onNodeRegistered: (node) => {
        this.lastNearbyHeartbeatAt.set(`${node.networkId}:${node.nodeId}`, Date.now());
        this.enqueueNearbySync(node.networkId, node.nodeId, node);
      },
      onNodeHeartbeat: (node) => {
        const key = `${node.networkId}:${node.nodeId}`;
        const now = Date.now();
        const last = this.lastNearbyHeartbeatAt.get(key) ?? 0;
        if (now - last < this.nearbyHeartbeatIntervalMs) return;
        this.lastNearbyHeartbeatAt.set(key, now);
        this.enqueueNearbySync(node.networkId, node.nodeId, node);
      },
      onNodeUnregistered: (networkId, nodeId) => {
        this.lastNearbyHeartbeatAt.delete(`${networkId}:${nodeId}`);
        this.enqueueNearbySync(networkId, nodeId, null);
      },
    });
    let memAuth: AuthStateSnapshot | null = null;
    this.auth = createAuthController(
      {
        load: async () => {
          if (this.state) {
            return (await this.state.storage.get<AuthStateSnapshot>("auth")) ?? null;
          }
          return memAuth;
        },
        save: async (next) => {
          if (this.state) {
            await this.state.storage.put("auth", next);
          }
          memAuth = next;
        },
      },
      {
        setupToken: env?.WEBADB_SETUP_TOKEN,
        requireSetupToken: true,
      },
    );
    this.nearbyReady = this.restoreNearbyIndex();
  }

  private enqueueNearbySync(
    networkId: string,
    nodeId: string,
    record: NearbyNodeRecord | null,
  ): void {
    if (!this.env?.MESH_ROOM) return;
    const key = `${networkId}:${nodeId}`;
    const existingTimer = this.nearbyRetryTimers.get(key);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.nearbyRetryTimers.delete(key);
    }
    this.pendingNearbySync.set(key, {
      networkId,
      nodeId,
      record,
      attempts: 0,
    });
    if (!this.nearbySyncRunning) {
      this.nearbySyncRunning = true;
      void this.drainNearbySync();
    }
  }

  private scheduleNearbyRetry(key: string, item: PendingNearbySyncItem): void {
    if (item.attempts >= MAX_NEARBY_SYNC_RETRIES) return;
    if (this.pendingNearbySync.has(key)) return;
    const existingTimer = this.nearbyRetryTimers.get(key);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }
    const delayMs = Math.min(2000, this.nearbySyncRetryBaseMs * 2 ** item.attempts);
    const nextItem: PendingNearbySyncItem = {
      ...item,
      attempts: item.attempts + 1,
    };
    const timer = setTimeout(() => {
      this.nearbyRetryTimers.delete(key);
      if (this.pendingNearbySync.has(key) || !this.env?.MESH_ROOM) return;
      this.pendingNearbySync.set(key, nextItem);
      if (!this.nearbySyncRunning) {
        this.nearbySyncRunning = true;
        void this.drainNearbySync();
      }
    }, delayMs);
    this.nearbyRetryTimers.set(key, timer);
  }

  private async drainNearbySync(): Promise<void> {
    try {
      while (this.pendingNearbySync.size > 0 && this.env?.MESH_ROOM) {
        const next = this.pendingNearbySync.entries().next().value as
          | [string, PendingNearbySyncItem]
          | undefined;
        if (!next) break;
        const [key, item] = next;
        this.pendingNearbySync.delete(key);
        const globalRoom = this.env.MESH_ROOM.get(
          this.env.MESH_ROOM.idFromName("global:reach"),
        );
        let ok = false;
        try {
          const res = item.record
            ? await globalRoom.fetch(
                new Request("https://internal/_nearby/register", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify(item.record),
                }),
              )
            : await globalRoom.fetch(
                new Request("https://internal/_nearby/unregister", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    networkId: item.networkId,
                    nodeId: item.nodeId,
                  }),
                }),
              );
          ok = res.ok;
        } catch {
          ok = false;
        }
        if (!ok) {
          this.scheduleNearbyRetry(key, item);
        }
      }
    } finally {
      this.nearbySyncRunning = false;
      if (this.pendingNearbySync.size > 0 && this.env?.MESH_ROOM) {
        this.nearbySyncRunning = true;
        void this.drainNearbySync();
      }
    }
  }

  private async pruneExpiredNearby(now = Date.now()): Promise<void> {
    const expiredKeys: string[] = [];
    for (const [key, item] of this.nearbyIndex.entries()) {
      if (item.expiresAt <= now) {
        expiredKeys.push(key);
      }
    }
    for (const key of expiredKeys) {
      this.nearbyIndex.delete(key);
      if (this.state?.storage.delete) {
        await this.state.storage.delete(`${NEARBY_STORAGE_PREFIX}${key}`);
      }
    }
  }

  private restoreNearbyIndex(): Promise<void> {
    if (!this.state?.storage.list) {
      return Promise.resolve();
    }
    const load = async () => {
      const now = Date.now();
      const stored = await this.state!.storage.list<StoredNearbyNodeRecord>({
        prefix: NEARBY_STORAGE_PREFIX,
      });
      for (const [storageKey, record] of stored) {
        const key = storageKey.slice(NEARBY_STORAGE_PREFIX.length);
        if (
          record &&
          typeof record.networkId === "string" &&
          typeof record.nodeId === "string" &&
          typeof record.name === "string" &&
          typeof record.clientIp === "string" &&
          typeof record.expiresAt === "number" &&
          record.expiresAt > now &&
          record.pubKey &&
          typeof record.pubKey === "object"
        ) {
          this.nearbyIndex.set(key, record);
        } else if (this.state?.storage.delete) {
          await this.state.storage.delete(storageKey);
        }
      }
    };
    if (this.state.blockConcurrencyWhile) {
      return this.state.blockConcurrencyWhile(load);
    }
    return load();
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/auth/")) {
      const authRes = await this.auth.handle(request);
      if (authRes) return authRes;
    }

    if (url.pathname === "/_nearby/register" && request.method === "POST") {
      await this.nearbyReady;
      const body = (await request.json().catch(() => null)) as Partial<NearbyNodeRecord> | null;
      if (
        !body ||
        typeof body.networkId !== "string" ||
        typeof body.nodeId !== "string" ||
        typeof body.name !== "string" ||
        typeof body.clientIp !== "string" ||
        !body.pubKey ||
        typeof body.pubKey !== "object"
      ) {
        return Response.json({ message: "Invalid nearby record" }, { status: 400 });
      }
      const key = `${body.networkId}:${body.nodeId}`;
      const now = Date.now();
      await this.pruneExpiredNearby(now);
      if (!this.nearbyIndex.has(key) && this.nearbyIndex.size >= MAX_NEARBY_ENTRIES) {
        const oldestKey = this.nearbyIndex.keys().next().value;
        if (oldestKey !== undefined) {
          this.nearbyIndex.delete(oldestKey);
          if (this.state?.storage.delete) {
            await this.state.storage.delete(`${NEARBY_STORAGE_PREFIX}${oldestKey}`);
          }
        }
      }
      const record: StoredNearbyNodeRecord = {
        networkId: body.networkId,
        nodeId: body.nodeId,
        name: body.name,
        pubKey: body.pubKey,
        clientIp: body.clientIp,
        expiresAt: now + this.nearbyTtlMs,
      };
      this.nearbyIndex.set(key, record);
      if (this.state?.storage) {
        await this.state.storage.put(`${NEARBY_STORAGE_PREFIX}${key}`, record);
      }
      return Response.json({ ok: true });
    }

    if (url.pathname === "/_nearby/unregister" && request.method === "POST") {
      await this.nearbyReady;
      const body = (await request.json().catch(() => null)) as {
        networkId?: unknown;
        nodeId?: unknown;
      } | null;
      if (typeof body?.networkId === "string" && typeof body?.nodeId === "string") {
        const key = `${body.networkId}:${body.nodeId}`;
        this.nearbyIndex.delete(key);
        if (this.state?.storage.delete) {
          await this.state.storage.delete(`${NEARBY_STORAGE_PREFIX}${key}`);
        }
      }
      return Response.json({ ok: true });
    }

    if (url.pathname === "/nearby" && request.method === "GET") {
      await this.nearbyReady;
      await this.pruneExpiredNearby();
      const ip =
        request.headers.get("CF-Connecting-IP") ||
        request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
        "";
      const seen = new Set<string>();
      const nodes: Array<{
        networkId: string;
        nodeId: string;
        name: string;
        pubKey: JsonWebKey;
      }> = [];
      if (ip) {
        for (const item of this.nearbyIndex.values()) {
          if (item.clientIp !== ip) continue;
          const key = `${item.networkId}:${item.nodeId}`;
          if (seen.has(key)) continue;
          seen.add(key);
          nodes.push({
            networkId: item.networkId,
            nodeId: item.nodeId,
            name: item.name,
            pubKey: item.pubKey,
          });
        }
        for (const item of this.hub.listNearbyNodes(ip)) {
          const key = `${item.networkId}:${item.nodeId}`;
          if (seen.has(key)) continue;
          seen.add(key);
          nodes.push(item);
        }
      }
      return Response.json({ nodes });
    }

    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("Expected WebSocket upgrade", { status: 426 });
      }
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      server.accept();

      const adapter: RelaySocket = {
        sendText: (data) => server.send(data),
        sendBinary: (data) => server.send(data),
        close: (code, reason) => server.close(code, reason),
      };
      const ip =
        request.headers.get("CF-Connecting-IP") ||
        request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
        "";
      this.hub.setSocketIp(adapter, ip);

      server.addEventListener("message", (event) => {
        if (typeof event.data === "string") {
          this.hub.handleText(adapter, event.data);
        } else {
          this.hub.handleBinary(adapter, new Uint8Array(event.data));
        }
      });
      server.addEventListener("close", () => this.hub.handleClose(adapter));
      server.addEventListener("error", () => this.hub.handleClose(adapter));

      return new Response(null, {
        status: 101,
        webSocket: client,
      } as ResponseInit);
    }

    if (url.pathname === "/reach" && request.method === "POST") {
      const body = (await request.json().catch(() => null)) as {
        code?: unknown;
        invite?: unknown;
      } | null;
      this.pruneReach();
      const code = typeof body?.code === "string" ? body.code.trim().toUpperCase() : "";
      const invite = typeof body?.invite === "string" ? body.invite.trim() : "";
      if (!/^[A-Z0-9]{6,12}$/.test(code) || !invite || invite.length > 4096) {
        return Response.json({ message: "Invalid reach code payload" }, { status: 400 });
      }
      if (this.reachCodes.has(code)) {
        return Response.json({ message: "Pairing code already in use" }, { status: 409 });
      }
      if (this.reachCodes.size >= MAX_REACH_ENTRIES) {
        return Response.json({ message: "Too many active pairing codes" }, { status: 429 });
      }
      this.reachCodes.set(code, { invite, expiresAt: Date.now() + REACH_TTL_MS });
      return Response.json({ ok: true, code, expiresInMs: REACH_TTL_MS });
    }

    if (url.pathname.startsWith("/reach/") && request.method === "GET") {
      this.pruneReach();
      let code: string;
      try {
        code = decodeURIComponent(url.pathname.slice(7)).trim().toUpperCase();
      } catch {
        return Response.json({ message: "Invalid pairing code encoding" }, { status: 400 });
      }
      const entry = this.reachCodes.get(code);
      if (!entry) {
        return Response.json({ message: "Pairing code not found or expired" }, { status: 404 });
      }
      return Response.json({ invite: entry.invite });
    }

    return Response.json({ status: "ok", ...this.hub.stats });
  }

  private pruneReach() {
    const now = Date.now();
    for (const [code, entry] of this.reachCodes) {
      if (entry.expiresAt <= now) this.reachCodes.delete(code);
    }
  }
}

function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("Origin");
  if (!origin) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    if (url.pathname === "/healthz") {
      return Response.json(
        { status: "ok", service: "awsl-webadb-relay", runtime: "cloudflare-worker" },
        { headers: corsHeaders(request) },
      );
    }

    if (url.pathname === "/ws") {
      const network = url.searchParams.get("network")?.trim() || "default";
      const room = env.MESH_ROOM.get(env.MESH_ROOM.idFromName(`net:${network}`));
      return room.fetch(request);
    }

    if (
      url.pathname === "/reach" ||
      url.pathname.startsWith("/reach/") ||
      url.pathname === "/nearby" ||
      url.pathname.startsWith("/auth/")
    ) {
      const roomName = url.pathname.startsWith("/auth/")
        ? "global:auth"
        : "global:reach";
      const room = env.MESH_ROOM.get(env.MESH_ROOM.idFromName(roomName));
      const response = await room.fetch(request);
      const headers = new Headers(response.headers);
      for (const [k, v] of Object.entries(corsHeaders(request))) {
        headers.set(k, v);
      }
      return new Response(response.body, { status: response.status, headers });
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response("awsl-webadb relay ready", { status: 200 });
  },
};
