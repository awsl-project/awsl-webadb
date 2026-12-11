import { RelayHub, type RelaySocket } from "../shared/mesh/relay-room";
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

interface DurableObjectStateLike {
  storage: {
    get<T = unknown>(key: string): Promise<T | undefined>;
    put(key: string, value: unknown): Promise<void>;
  };
}

export class MeshRoom {
  private readonly hub = new RelayHub();
  private readonly reachCodes = new Map<string, ReachEntry>();
  private readonly auth: ReturnType<typeof createAuthController>;

  constructor(
    private readonly state?: DurableObjectStateLike,
    env?: WorkerEnv,
  ) {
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
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/auth/")) {
      const authRes = await this.auth.handle(request);
      if (authRes) return authRes;
    }

    if (url.pathname === "/nearby" && request.method === "GET") {
      const ip =
        request.headers.get("CF-Connecting-IP") ||
        request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
        "";
      return Response.json({ nodes: this.hub.listNearbyNodes(ip) });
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
      this.pruneReach();
      if (this.reachCodes.size >= MAX_REACH_ENTRIES) {
        return Response.json({ message: "Too many active pairing codes" }, { status: 429 });
      }
      const body = (await request.json().catch(() => null)) as {
        code?: string;
        invite?: string;
      } | null;
      const code = body?.code?.trim().toUpperCase() ?? "";
      const invite = body?.invite?.trim() ?? "";
      if (!/^[A-Z0-9]{6,12}$/.test(code) || !invite || invite.length > 4096) {
        return Response.json({ message: "Invalid reach code payload" }, { status: 400 });
      }
      this.reachCodes.set(code, { invite, expiresAt: Date.now() + REACH_TTL_MS });
      return Response.json({ ok: true, code, expiresInMs: REACH_TTL_MS });
    }

    if (url.pathname.startsWith("/reach/") && request.method === "GET") {
      this.pruneReach();
      const code = decodeURIComponent(url.pathname.slice(7)).trim().toUpperCase();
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
