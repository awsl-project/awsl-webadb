import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import express from "express";
import { WebSocketServer } from "ws";

import { RelayHub, type RelaySocket } from "../shared/mesh/relay-room";
import { createAuthController } from "../shared/mesh/auth-controller";
import type { AuthStateSnapshot } from "../shared/mesh/auth";
import { readNodesStateStrict, writeNodesState } from "./app-cache";

export interface RelayServerOptions {
  host?: string;
  port?: number;
  staticDir?: string;
}

const REACH_TTL_MS = 10 * 60 * 1000;
const MAX_REACH_ENTRIES = 256;

export function createRelayServer(options: RelayServerOptions = {}) {
  const host = options.host ?? process.env.RELAY_HOST ?? "0.0.0.0";
  const port = options.port ?? Number.parseInt(process.env.RELAY_PORT ?? "8787", 10);
  const app = express();
  const server = createServer(app);
  const hub = new RelayHub();
  const reachCodes = new Map<string, { invite: string; expiresAt: number }>();
  const isLoopbackHost =
    host === "127.0.0.1" || host === "localhost" || host === "::1";
  const auth = createAuthController(
    {
      load: () => readNodesStateStrict<AuthStateSnapshot>("relay-auth"),
      save: (next) => writeNodesState(next, "relay-auth"),
    },
    {
      setupToken: process.env.WEBADB_SETUP_TOKEN,
      requireSetupToken: !isLoopbackHost,
    },
  );

  const clientIpOf = (req: express.Request) => {
    const fwd = req.headers["x-forwarded-for"];
    if (typeof fwd === "string" && fwd.trim()) {
      return fwd.split(",")[0]!.trim();
    }
    return req.socket.remoteAddress ?? "";
  };

  const pruneReach = () => {
    const now = Date.now();
    for (const [code, entry] of reachCodes) {
      if (entry.expiresAt <= now) reachCodes.delete(code);
    }
  };

  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    }
    if (req.method === "OPTIONS") {
      res.sendStatus(204);
      return;
    }
    next();
  });

  app.use("/auth", express.raw({ type: "*/*", limit: "16kb" }), async (req, res) => {
    const proto =
      req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
    const hostHeader = req.headers.host || `${host}:${port}`;
    const fullUrl = `${proto}://${hostHeader}${req.originalUrl}`;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") headers.set(k, v);
    }
    const webReq = new Request(fullUrl, {
      method: req.method,
      headers,
      body:
        req.method === "GET" || req.method === "HEAD"
          ? undefined
          : Buffer.isBuffer(req.body)
            ? new Uint8Array(req.body)
            : undefined,
    });
    const webRes = await auth.handle(webReq);
    if (!webRes) {
      res.sendStatus(404);
      return;
    }
    res.status(webRes.status);
    webRes.headers.forEach((value, key) => {
      res.setHeader(key, value);
    });
    res.send(Buffer.from(await webRes.arrayBuffer()));
  });

  app.get("/nearby", (req, res) => {
    res.json({ nodes: hub.listNearbyNodes(clientIpOf(req)) });
  });

  app.get("/healthz", (_req, res) => {
    res.json({
      status: "ok",
      service: "awsl-webadb-relay",
      runtime: "self-hosted",
      ...hub.stats,
    });
  });

  app.post("/reach", express.json({ limit: "8kb" }), (req, res) => {
    pruneReach();
    if (reachCodes.size >= MAX_REACH_ENTRIES) {
      res.status(429).json({ message: "Too many active pairing codes" });
      return;
    }
    const code =
      typeof req.body?.code === "string"
        ? req.body.code.trim().toUpperCase()
        : "";
    const invite =
      typeof req.body?.invite === "string" ? req.body.invite.trim() : "";
    if (!/^[A-Z0-9]{6,12}$/.test(code) || !invite || invite.length > 4096) {
      res.status(400).json({ message: "Invalid reach code payload" });
      return;
    }
    reachCodes.set(code, { invite, expiresAt: Date.now() + REACH_TTL_MS });
    res.json({ ok: true, code, expiresInMs: REACH_TTL_MS });
  });

  app.get("/reach/:code", (req, res) => {
    pruneReach();
    const code = req.params.code.trim().toUpperCase();
    const entry = reachCodes.get(code);
    if (!entry) {
      res.status(404).json({ message: "Pairing code not found or expired" });
      return;
    }
    res.json({ invite: entry.invite });
  });

  if (options.staticDir && existsSync(options.staticDir)) {
    const dir = resolve(options.staticDir);
    app.use(express.static(dir));
    app.get(/^(?!\/ws|\/reach|\/healthz|\/auth|\/nearby).*/, (_req, res) => {
      res.sendFile(resolve(dir, "index.html"));
    });
  }

  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: 16 * 1024 * 1024,
  });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/ws") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const adapter: RelaySocket = {
        sendText: (data) => {
          if (ws.readyState === ws.OPEN) ws.send(data);
        },
        sendBinary: (data) => {
          if (ws.readyState === ws.OPEN) ws.send(data, { binary: true });
        },
        close: (code, reason) => {
          if (ws.readyState === ws.OPEN) ws.close(code, reason);
          else ws.terminate();
        },
      };
      const fwd = req.headers["x-forwarded-for"];
      const ip =
        typeof fwd === "string" && fwd.trim()
          ? fwd.split(",")[0]!.trim()
          : (req.socket.remoteAddress ?? "");
      hub.setSocketIp(adapter, ip);
      ws.on("message", (data, isBinary) => {
        if (!isBinary) {
          hub.handleText(adapter, data.toString("utf8"));
        } else {
          const bytes = Buffer.isBuffer(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            : Array.isArray(data)
              ? new Uint8Array(Buffer.concat(data))
              : new Uint8Array(data);
          hub.handleBinary(adapter, bytes);
        }
      });
      ws.on("close", () => hub.handleClose(adapter));
      ws.on("error", () => hub.handleClose(adapter));
    });
  });

  return {
    app,
    server,
    hub,
    listen: () =>
      new Promise<{ host: string; port: number }>((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(port, host, () => {
          const addr = server.address();
          const boundPort =
            addr && typeof addr === "object" ? addr.port : port;
          resolveListen({ host, port: boundPort });
        });
      }),
    close: () =>
      new Promise<void>((resolveClose) => {
        wss.close();
        server.close(() => resolveClose());
      }),
  };
}
