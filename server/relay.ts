import { serveVersionedAssets } from "./static-assets";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { isIP } from "node:net";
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
  /**
   * Explicit list of trusted reverse proxy IPs or CIDRs (e.g. `127.0.0.1`, `::1`, `10.0.0.0/8`).
   * Defaults to `RELAY_TRUSTED_PROXIES` env var (comma-separated) or empty (direct connections only).
   * When deploying behind a reverse proxy, configure the proxy to strip/overwrite incoming
   * `X-Forwarded-For` (or append the real peer IP) and list only your trusted proxy hops here.
   */
  trustedProxies?: string[];
}

const REACH_TTL_MS = 10 * 60 * 1000;
const MAX_REACH_ENTRIES = 256;

interface ParsedCidr {
  family: 4 | 6;
  network: bigint;
  mask: bigint;
}

function parseIpv4ToBigInt(ip: string): bigint {
  const parts = ip.split(".");
  return (
    (BigInt(Number(parts[0])) << 24n) |
    (BigInt(Number(parts[1])) << 16n) |
    (BigInt(Number(parts[2])) << 8n) |
    BigInt(Number(parts[3]))
  );
}

function parseIpv6ToBigInt(ip: string): bigint {
  let normalized = ip.toLowerCase();
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon >= 0 && normalized.slice(lastColon + 1).includes(".")) {
    const v4Bits = parseIpv4ToBigInt(normalized.slice(lastColon + 1));
    const hi = ((v4Bits >> 16n) & 0xffffn).toString(16);
    const lo = (v4Bits & 0xffffn).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right =
    halves.length === 2 && halves[1]
      ? halves[1].split(":").filter(Boolean)
      : [];
  const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  let result = 0n;
  for (const group of groups) {
    result = (result << 16n) | BigInt(Number.parseInt(group, 16));
  }
  return result;
}

function formatCanonicalIpv6(bits: bigint): string {
  const groups: number[] = [];
  for (let i = 7; i >= 0; i--) {
    groups.push(Number((bits >> BigInt(i * 16)) & 0xffffn));
  }
  let bestStart = -1;
  let bestLen = 1;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen++;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestStart === -1) {
    return groups.map((g) => g.toString(16)).join(":");
  }
  const head = groups.slice(0, bestStart).map((g) => g.toString(16)).join(":");
  const tail = groups
    .slice(bestStart + bestLen)
    .map((g) => g.toString(16))
    .join(":");
  return `${head}::${tail}`;
}

export function normalizeClientIp(raw: string | undefined): string {
  if (!raw) return "";
  let value = raw.trim();
  if (!value) return "";
  const zoneIdx = value.indexOf("%");
  if (zoneIdx >= 0) value = value.slice(0, zoneIdx);
  if (value.startsWith("[") && value.endsWith("]")) {
    value = value.slice(1, -1);
  }
  const lower = value.toLowerCase();
  if (lower.startsWith("::ffff:")) {
    const v4 = lower.slice(7);
    if (isIP(v4) === 4) return v4;
  }
  const family = isIP(lower);
  if (family === 4) return lower;
  if (family === 6) return formatCanonicalIpv6(parseIpv6ToBigInt(lower));
  return "";
}

function parseIpWithFamily(
  raw: string,
): { family: 4 | 6; bits: bigint } | null {
  const normalized = normalizeClientIp(raw);
  if (!normalized) return null;
  const family = isIP(normalized);
  if (family === 4) {
    return { family: 4, bits: parseIpv4ToBigInt(normalized) };
  }
  if (family === 6) {
    return { family: 6, bits: parseIpv6ToBigInt(normalized) };
  }
  return null;
}

function parseCidrEntry(entry: string): ParsedCidr {
  const trimmed = entry.trim();
  const slashIdx = trimmed.indexOf("/");
  const ipPart = slashIdx >= 0 ? trimmed.slice(0, slashIdx) : trimmed;
  const parsed = parseIpWithFamily(ipPart);
  if (!parsed) {
    throw new Error(`Invalid trusted proxy IP/CIDR: ${entry}`);
  }
  const totalBits = parsed.family === 4 ? 32 : 128;
  let prefix = totalBits;
  if (slashIdx >= 0) {
    const prefixRaw = trimmed.slice(slashIdx + 1);
    if (!/^\d+$/.test(prefixRaw)) {
      throw new Error(`Invalid trusted proxy CIDR prefix: ${entry}`);
    }
    prefix = Number.parseInt(prefixRaw, 10);
    if (prefix < 0 || prefix > totalBits) {
      throw new Error(`Trusted proxy CIDR prefix out of range: ${entry}`);
    }
  }
  const mask =
    prefix === 0
      ? 0n
      : ((1n << BigInt(prefix)) - 1n) << BigInt(totalBits - prefix);
  return {
    family: parsed.family,
    network: parsed.bits & mask,
    mask,
  };
}

export function parseTrustedProxies(
  input?: string | readonly string[],
): string[] {
  if (!input) return [];
  const list = typeof input === "string" ? input.split(",") : input;
  return list.map((item) => item.trim()).filter(Boolean);
}

export function createClientIpResolver(trustedProxies?: readonly string[]) {
  const cidrs = (trustedProxies ?? []).map(parseCidrEntry);

  const isTrustedProxy = (ip: string): boolean => {
    if (cidrs.length === 0) return false;
    const parsed = parseIpWithFamily(ip);
    if (!parsed) return false;
    return cidrs.some(
      (cidr) =>
        cidr.family === parsed.family &&
        (parsed.bits & cidr.mask) === cidr.network,
    );
  };

  const resolveClientIp = (
    req: Pick<IncomingMessage, "headers"> & {
      socket?: { remoteAddress?: string | undefined };
    },
  ): string => {
    const directIp = normalizeClientIp(req.socket?.remoteAddress);
    if (!directIp) return "";
    if (!isTrustedProxy(directIp)) return directIp;

    const rawHeader = req.headers["x-forwarded-for"];
    const headerValues = Array.isArray(rawHeader)
      ? rawHeader
      : typeof rawHeader === "string"
        ? [rawHeader]
        : [];
    if (headerValues.every((v) => !v.trim())) return directIp;

    const hops = headerValues.flatMap((v) => v.split(",")).map((v) => v.trim());
    let lastTrusted = directIp;
    for (let i = hops.length - 1; i >= 0; i--) {
      const hopIp = normalizeClientIp(hops[i]);
      if (!hopIp) {
        // Stop on invalid/empty hop so an attacker-controlled leftmost prefix is never trusted.
        return lastTrusted;
      }
      if (!isTrustedProxy(hopIp)) {
        return hopIp;
      }
      lastTrusted = hopIp;
    }
    return lastTrusted;
  };

  return { isTrustedProxy, resolveClientIp };
}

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

  const trustedProxies =
    options.trustedProxies !== undefined
      ? parseTrustedProxies(options.trustedProxies)
      : parseTrustedProxies(process.env.RELAY_TRUSTED_PROXIES);
  const { isTrustedProxy, resolveClientIp } =
    createClientIpResolver(trustedProxies);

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
    const directIp = normalizeClientIp(req.socket.remoteAddress);
    const proto =
      isTrustedProxy(directIp) && req.headers["x-forwarded-proto"] === "https"
        ? "https"
        : "http";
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
    res.json({ nodes: hub.listNearbyNodes(resolveClientIp(req)) });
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
    serveVersionedAssets(app, dir);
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
      hub.setSocketIp(adapter, resolveClientIp(req));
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
