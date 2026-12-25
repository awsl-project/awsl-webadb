import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { hostname } from "node:os";
import type { IncomingHttpHeaders } from "node:http";
import type express from "express";
import WebSocket from "ws";

import {
  LOCAL_NODE_ID,
  isValidNodeId,
  normalizeNodeUrl,
  type AdbEnvironmentInfo,
  type AddNodeInput,
  type NodeChannelLatency,
  type NodeSummary,
} from "../shared/nodes";
import { readNodesStateStrict, writeNodesState } from "./app-cache";

export interface StoredNode {
  id: string;
  name: string;
  url: string;
  token?: string;
}

export interface LocalHealthInfo {
  status: "ok" | "error";
  adbServer: string;
  versionHex?: string;
  deviceCount?: number;
  updateMethod?: NodeSummary["updateMethod"];
  adb?: AdbEnvironmentInfo;
  message?: string;
}

const MAX_NODES = 32;
const MAX_WS_BUFFERED_BYTES = 16 * 1024 * 1024;
const HEALTH_TIMEOUT_MS = 3_500;

export function matchesNodeToken(
  headers: IncomingHttpHeaders,
  expectedToken: string,
) {
  if (!expectedToken) return false;
  const auth = headers.authorization;
  if (!auth || !auth.startsWith("Bearer ")) return false;
  const provided = Buffer.from(auth.slice(7).trim());
  const expected = Buffer.from(expectedToken);
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

function buildNodeId(name: string, existingIds: Set<string>) {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const prefix = base && base !== LOCAL_NODE_ID && /^[a-z0-9]/.test(base)
    ? base
    : "node";
  if (!existingIds.has(prefix) && isValidNodeId(prefix)) {
    return prefix;
  }
  for (let i = 0; i < 10; i++) {
    const candidate = `${prefix.slice(0, 36)}-${randomBytes(3).toString("hex")}`;
    if (!existingIds.has(candidate) && isValidNodeId(candidate)) {
      return candidate;
    }
  }
  return `node-${randomBytes(6).toString("hex")}`;
}

export function toUpstreamWsUrl(
  baseUrl: string,
  wsPath: string,
  search?: string,
) {
  const url = new URL(baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const basePath = url.pathname.replace(/\/+$/, "");
  url.pathname = `${basePath}${wsPath}`;
  if (search) {
    url.search = search.startsWith("?") ? search : `?${search}`;
  } else {
    url.search = "";
  }
  return url.toString();
}

function buildUpstreamHeaders(node: StoredNode, extra?: Record<string, string>) {
  const origin = new URL(node.url).origin;
  const headers: Record<string, string> = {
    Origin: origin,
    ...extra,
  };
  if (node.token) {
    headers.Authorization = `Bearer ${node.token}`;
  }
  return headers;
}

export function createNodeRegistry(options: {
  localName?: string;
  getLocalHealth: () => Promise<LocalHealthInfo>;
  stateKey?: string;
}) {
  const localName =
    options.localName?.trim() ||
    process.env.WEBADB_NODE_NAME?.trim() ||
    hostname() ||
    "本机";
  const stateKey = options.stateKey ?? "registry";
  let loadPromise: Promise<void> | null = null;
  let mutationChain: Promise<unknown> = Promise.resolve();
  let remoteNodes: StoredNode[] = [];
  let localHidden = false;

  function ensureLoaded(): Promise<void> {
    if (!loadPromise) {
      loadPromise = (async () => {
        // Propagate I/O and parse errors so a corrupted registry is never silently overwritten.
        const saved = await readNodesStateStrict<unknown>(stateKey);
        const list = Array.isArray(saved)
          ? saved
          : saved && typeof saved === "object"
            ? (saved as { remotes?: unknown[]; localHidden?: boolean }).remotes
            : null;
        if (saved && !Array.isArray(saved) && typeof saved === "object") {
          localHidden = Boolean(
            (saved as { localHidden?: boolean }).localHidden,
          );
        }
        if (!Array.isArray(list)) return;
        remoteNodes = list
          .filter((item): item is StoredNode => {
            if (!item || typeof item !== "object") return false;
            const candidate = item as Partial<StoredNode>;
            return (
              typeof candidate.id === "string" &&
              candidate.id !== LOCAL_NODE_ID &&
              isValidNodeId(candidate.id) &&
              typeof candidate.name === "string" &&
              candidate.name.trim().length > 0 &&
              typeof candidate.url === "string" &&
              normalizeNodeUrl(candidate.url) !== null
            );
          })
          .slice(0, MAX_NODES)
          .map((item) => ({
            id: item.id,
            name: item.name.trim(),
            url: normalizeNodeUrl(item.url)!,
            token:
              typeof item.token === "string" && item.token
                ? item.token
                : undefined,
          }));
      })().catch((err) => {
        loadPromise = null;
        throw err;
      });
    }
    return loadPromise;
  }

  function runSerializedMutation<T>(fn: () => Promise<T>): Promise<T> {
    const task = mutationChain.then(fn, fn);
    mutationChain = task.catch(() => undefined);
    return task;
  }

  function probeRemoteAdbChannel(node: StoredNode): Promise<NodeChannelLatency> {
    const started = Date.now();
    const wsUrl = toUpstreamWsUrl(node.url, "/ws/adb");
    return new Promise<NodeChannelLatency>((resolve) => {
      let settled = false;
      const done = (result: NodeChannelLatency) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          ws.terminate();
        } catch {}
        resolve(result);
      };
      const ws = new WebSocket(wsUrl, {
        headers: buildUpstreamHeaders(node),
        perMessageDeflate: false,
        handshakeTimeout: HEALTH_TIMEOUT_MS,
      });
      const timer = setTimeout(() => {
        done({
          id: "adb",
          kind: "adb",
          label: "ADB 通道",
          status: "offline",
          error: "ADB 通道探测超时",
        });
      }, HEALTH_TIMEOUT_MS);

      ws.on("open", () => {
        ws.send(Buffer.from("000chost:version"), { binary: true });
      });
      ws.on("message", () => {
        done({
          id: "adb",
          kind: "adb",
          label: "ADB 通道",
          status: "online",
          latencyMs: Date.now() - started,
        });
      });
      ws.on("error", (err) => {
        done({
          id: "adb",
          kind: "adb",
          label: "ADB 通道",
          status: "offline",
          error: err.message || "ADB 通道不可达",
        });
      });
      ws.on("close", () => {
        done({
          id: "adb",
          kind: "adb",
          label: "ADB 通道",
          status: "offline",
          error: "ADB 通道已关闭",
        });
      });
    });
  }

  async function probeRemote(node: StoredNode): Promise<NodeSummary> {
    const started = Date.now();
    const adbProbePromise = probeRemoteAdbChannel(node);
    try {
      const response = await fetch(`${node.url}/api/health`, {
        headers: buildUpstreamHeaders(node),
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
      const latencyMs = Date.now() - started;
      const data = (await response.json().catch(() => null)) as
        | Partial<LocalHealthInfo>
        | null;
      const adbChannel = await adbProbePromise;
      const httpReachable = response.status < 500 || data !== null;
      const httpChannel: NodeChannelLatency = {
        id: "http",
        kind: "http",
        label: "HTTP 控制",
        status: httpReachable ? "online" : "offline",
        latencyMs,
        error: httpReachable
          ? undefined
          : `HTTP ${response.status}`,
      };
      if (!response.ok || data?.status !== "ok") {
        return {
          id: node.id,
          name: node.name,
          url: node.url,
          local: false,
          status: "offline",
          latencyMs,
          channels: [httpChannel, adbChannel],
          adb: data?.adb,
          hasToken: Boolean(node.token),
          error:
            typeof data?.message === "string" && data.message
              ? data.message
              : `HTTP ${response.status}`,
        };
      }
      return {
        id: node.id,
        name: node.name,
        url: node.url,
        local: false,
        status: "online",
        adbServer: data.adbServer,
        versionHex: data.versionHex,
        deviceCount: data.deviceCount,
        updateMethod: data.updateMethod,
        latencyMs,
        channels: [httpChannel, adbChannel],
        adb: data.adb,
        hasToken: Boolean(node.token),
      };
    } catch (error) {
      const adbChannel = await adbProbePromise;
      const errMsg =
        error instanceof Error && error.name === "TimeoutError"
          ? "连接节点超时"
          : error instanceof Error
            ? error.message
            : String(error);
      return {
        id: node.id,
        name: node.name,
        url: node.url,
        local: false,
        status: "offline",
        channels: [
          {
            id: "http",
            kind: "http",
            label: "HTTP 控制",
            status: "offline",
            error: errMsg,
          },
          adbChannel,
        ],
        hasToken: Boolean(node.token),
        error: errMsg,
      };
    }
  }

  async function listNodes(): Promise<NodeSummary[]> {
    await ensureLoaded();
    const localStarted = Date.now();
    const localPromise: Promise<NodeSummary> = options
      .getLocalHealth()
      .then((health): NodeSummary => {
        const adbMs = Date.now() - localStarted;
        return {
          id: LOCAL_NODE_ID,
          name: localName,
          local: true,
          status: health.status === "ok" ? "online" : "offline",
          adbServer: health.adbServer,
          versionHex: health.versionHex,
          deviceCount: health.deviceCount,
          updateMethod: health.updateMethod,
          latencyMs: adbMs,
          adb: health.adb,
          channels: [
            {
              id: "http",
              kind: "http",
              label: "HTTP 控制",
              status: "online",
              latencyMs: 0,
            },
            {
              id: "adb",
              kind: "adb",
              label: "ADB 通道",
              status: health.status === "ok" ? "online" : "offline",
              latencyMs: adbMs,
              error: health.status === "ok" ? undefined : health.message,
            },
          ],
          error: health.status === "ok" ? undefined : health.message,
        };
      })
      .catch((error): NodeSummary => ({
        id: LOCAL_NODE_ID,
        name: localName,
        local: true,
        status: "offline",
        latencyMs: 0,
        channels: [
          {
            id: "http",
            kind: "http",
            label: "HTTP 控制",
            status: "online",
            latencyMs: 0,
          },
          {
            id: "adb",
            kind: "adb",
            label: "ADB 通道",
            status: "offline",
            error: error instanceof Error ? error.message : String(error),
          },
        ],
        error: error instanceof Error ? error.message : String(error),
      }));

    const remotes = await Promise.all(
      remoteNodes.map((node) => probeRemote(node)),
    );
    if (localHidden) {
      return remotes;
    }
    const local = await localPromise;
    return [local, ...remotes];
  }

  async function addNode(input: AddNodeInput): Promise<NodeSummary> {
    const node = await runSerializedMutation(async () => {
      await ensureLoaded();
      if (remoteNodes.length >= MAX_NODES) {
        throw new Error(`最多支持添加 ${MAX_NODES} 台远端物理机`);
      }
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (!name || name.length > 48) {
        throw new Error("请输入 1~48 字的物理机名称");
      }
      const url = normalizeNodeUrl(typeof input.url === "string" ? input.url : "");
      if (!url) {
        throw new Error("请输入有效的节点地址，例如 http://192.168.1.10:3000");
      }
      const token =
        typeof input.token === "string" && input.token.trim()
          ? input.token.trim()
          : undefined;
      if (token && token.length > 256) {
        throw new Error("访问令牌长度不能超过 256 字符");
      }
      if (token && !/^[\x21-\x7e]+$/.test(token)) {
        throw new Error("访问令牌只能包含可见 ASCII 字符（不能含空格或换行）");
      }
      if (remoteNodes.some((item) => item.url === url)) {
        throw new Error("该物理机地址已存在");
      }

      const existingIds = new Set(remoteNodes.map((item) => item.id));
      existingIds.add(LOCAL_NODE_ID);
      const nextNode: StoredNode = {
        id: buildNodeId(name, existingIds),
        name,
        url,
        token,
      };
      const nextRemotes = [...remoteNodes, nextNode];
      await writeNodesState({ remotes: nextRemotes, localHidden }, stateKey);
      remoteNodes = nextRemotes;
      return nextNode;
    });
    return probeRemote(node);
  }

  async function removeNode(id: string): Promise<boolean> {
    return runSerializedMutation(async () => {
      await ensureLoaded();
      if (id === LOCAL_NODE_ID) {
        if (localHidden) return false;
        await writeNodesState({ remotes: remoteNodes, localHidden: true }, stateKey);
        localHidden = true;
        return true;
      }
      const nextRemotes = remoteNodes.filter((item) => item.id !== id);
      if (nextRemotes.length === remoteNodes.length) return false;
      await writeNodesState({ remotes: nextRemotes, localHidden }, stateKey);
      remoteNodes = nextRemotes;
      return true;
    });
  }

  async function restoreLocalNode(): Promise<boolean> {
    return runSerializedMutation(async () => {
      await ensureLoaded();
      if (!localHidden) return false;
      await writeNodesState({ remotes: remoteNodes, localHidden: false }, stateKey);
      localHidden = false;
      return true;
    });
  }

  async function getRemoteNode(id: string): Promise<StoredNode | undefined> {
    await ensureLoaded();
    return remoteNodes.find((item) => item.id === id);
  }

  async function proxyHttpRequest(
    nodeId: string,
    subPath: string,
    req: express.Request,
    res: express.Response,
  ) {
    const node = await getRemoteNode(nodeId);
    if (!node) {
      res.status(404).json({ message: "物理机节点不存在" });
      return;
    }

    const target = new URL(`${node.url}${subPath}`);
    const transport = target.protocol === "https:" ? https : http;
    const forwardHeaders: Record<string, string> = buildUpstreamHeaders(node);
    const passThrough = [
      "content-type",
      "content-length",
      "accept",
      "last-event-id",
      "accept-language",
    ] as const;
    for (const header of passThrough) {
      const value = req.headers[header];
      if (typeof value === "string" && value) {
        forwardHeaders[header] = value;
      }
    }

    const source = req.headers["x-source-id"];
    if (/\/api\/system-camera\/(?:frame|rtc)$/.test(target.pathname) && typeof source === "string") {
      forwardHeaders["x-source-id"] = source;
    }
    const upstream = transport.request(
      target,
      {
        method: req.method,
        headers: forwardHeaders,
      },
      (upstreamRes) => {
        const statusCode = upstreamRes.statusCode ?? 502;
        const responseHeaders: Record<string, string | string[]> = {};
        const allowedResHeaders = [
          "content-type",
          "content-length",
          "content-disposition",
          "cache-control",
          "x-content-type-options",
        ] as const;
        for (const header of allowedResHeaders) {
          const value = upstreamRes.headers[header];
          if (value !== undefined) {
            responseHeaders[header] = value;
          }
        }
        res.writeHead(statusCode, responseHeaders);
        upstreamRes.pipe(res);
      },
    );

    upstream.on("error", (error) => {
      if (!res.headersSent) {
        res.status(502).json({
          message: `远端物理机 ${node.name} 不可达：${error.message}`,
        });
      } else {
        res.end();
      }
    });

    const cleanup = () => {
      if (!upstream.destroyed) {
        upstream.destroy();
      }
    };
    req.on("aborted", cleanup);
    res.on("close", () => {
      if (!res.writableEnded) cleanup();
    });

    if (req.method === "GET" || req.method === "HEAD") {
      upstream.end();
    } else {
      req.pipe(upstream);
    }
  }

  async function proxyAdbWebSocket(nodeId: string, clientWs: WebSocket) {
    const node = await getRemoteNode(nodeId);
    if (!node) {
      clientWs.close(1008, "Node not found");
      return;
    }

    const upstreamUrl = toUpstreamWsUrl(node.url, "/ws/adb");
    const upstreamWs = new WebSocket(upstreamUrl, {
      headers: buildUpstreamHeaders(node),
      perMessageDeflate: false,
      maxPayload: MAX_WS_BUFFERED_BYTES,
      handshakeTimeout: 10_000,
    });

    let closed = false;
    const pendingClientFrames: Buffer[] = [];
    let pendingBytes = 0;

    function closeBoth(code: number, reason: string) {
      if (closed) return;
      closed = true;
      const shortReason = Array.from(reason).slice(0, 30).join("");
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.close(code, shortReason);
      } else {
        clientWs.terminate();
      }
      if (upstreamWs.readyState === WebSocket.OPEN) {
        upstreamWs.close(code, shortReason);
      } else {
        upstreamWs.terminate();
      }
    }

    upstreamWs.on("open", () => {
      for (const frame of pendingClientFrames) {
        if (upstreamWs.readyState !== WebSocket.OPEN) break;
        upstreamWs.send(frame, { binary: true });
      }
      pendingClientFrames.length = 0;
      pendingBytes = 0;
    });

    upstreamWs.on("message", (data, isBinary) => {
      if (!isBinary) {
        closeBoth(1003, "Binary frames only");
        return;
      }
      if (clientWs.readyState !== WebSocket.OPEN) return;
      if (clientWs.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
        closeBoth(1013, "Client send queue overflow");
        return;
      }
      clientWs.send(data, { binary: true }, (error) => {
        if (error) closeBoth(1011, error.message || "Client send error");
      });
    });

    clientWs.on("message", (data, isBinary) => {
      if (!isBinary) {
        closeBoth(1003, "Binary frames only");
        return;
      }
      const chunk = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      if (upstreamWs.readyState === WebSocket.CONNECTING) {
        pendingBytes += chunk.length;
        if (pendingBytes > MAX_WS_BUFFERED_BYTES) {
          closeBoth(1013, "Upstream queue overflow");
          return;
        }
        pendingClientFrames.push(chunk);
        return;
      }
      if (upstreamWs.readyState !== WebSocket.OPEN) {
        closeBoth(1011, "Upstream unavailable");
        return;
      }
      if (upstreamWs.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
        closeBoth(1013, "Upstream send queue overflow");
        return;
      }
      upstreamWs.send(chunk, { binary: true }, (error) => {
        if (error) closeBoth(1011, error.message || "Upstream send error");
      });
    });

    upstreamWs.on("close", (code, reason) => {
      closeBoth(code === 1000 ? 1000 : 1011, reason.toString() || "Upstream closed");
    });
    upstreamWs.on("error", (error) => {
      closeBoth(1011, error.message || "Upstream bridge error");
    });
    clientWs.on("close", () => {
      closeBoth(1000, "Client closed");
    });
    clientWs.on("error", () => {
      closeBoth(1011, "Client error");
    });
  }

  async function proxyUpstreamWebSocket(
    nodeId: string,
    pathname: string,
    search: string,
    clientWs: WebSocket,
  ) {
    const node = await getRemoteNode(nodeId);
    if (!node) {
      clientWs.close(1008, "Node not found");
      return;
    }

    const upstreamUrl = toUpstreamWsUrl(node.url, pathname, search);
    const upstreamWs = new WebSocket(upstreamUrl, {
      headers: buildUpstreamHeaders(node),
      perMessageDeflate: false,
      maxPayload: MAX_WS_BUFFERED_BYTES,
      handshakeTimeout: 10_000,
    });

    let closed = false;
    function closeBoth(code: number, reason: string) {
      if (closed) return;
      closed = true;
      const safeCode =
        code === 1000 || (code >= 3000 && code <= 4999) ? code : 1011;
      const shortReason = Array.from(reason).slice(0, 30).join("");
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.close(safeCode, shortReason);
      } else {
        clientWs.terminate();
      }
      if (upstreamWs.readyState === WebSocket.OPEN) {
        upstreamWs.close(safeCode, shortReason);
      } else {
        upstreamWs.terminate();
      }
    }

    upstreamWs.on("message", (data, isBinary) => {
      if (clientWs.readyState !== WebSocket.OPEN) return;
      clientWs.send(data, { binary: isBinary }, (error) => {
        if (error) closeBoth(1011, error.message || "Client send error");
      });
    });
    clientWs.on("message", (data, isBinary) => {
      if (upstreamWs.readyState !== WebSocket.OPEN) return;
      if (isBinary && upstreamWs.bufferedAmount > MAX_WS_BUFFERED_BYTES) return;
      if (!isBinary && upstreamWs.bufferedAmount > MAX_WS_BUFFERED_BYTES * 2) {
        closeBoth(1011, "Upstream backpressure exceeded");
        return;
      }
      upstreamWs.send(data, { binary: isBinary }, (error) => {
        if (error) closeBoth(1011, error.message || "Upstream send error");
      });
    });
    upstreamWs.on("close", (code, reason) => {
      closeBoth(code, reason.toString() || "Upstream closed");
    });
    upstreamWs.on("error", (error) => {
      closeBoth(1011, error.message || "Upstream bridge error");
    });
    clientWs.on("close", () => {
      closeBoth(1000, "Client closed");
    });
    clientWs.on("error", () => {
      closeBoth(1011, "Client error");
    });
  }

  async function proxyHyperConnectMediaWebSocket(
    nodeId: string,
    streamId: string,
    search: string,
    clientWs: WebSocket,
  ) {
    const node = await getRemoteNode(nodeId);
    if (clientWs.readyState !== WebSocket.OPEN) return;
    if (!node) {
      clientWs.close(1008, "Node not found");
      return;
    }

    const upstreamUrl = toUpstreamWsUrl(
      node.url,
      `/ws/hyperconnect/media/${encodeURIComponent(streamId)}`,
      search,
    );
    const upstreamWs = new WebSocket(upstreamUrl, {
      headers: buildUpstreamHeaders(node),
      perMessageDeflate: false,
      maxPayload: MAX_WS_BUFFERED_BYTES,
      handshakeTimeout: 10_000,
    });

    let closed = false;
    function closeBoth(code: number, reason: string) {
      if (closed) return;
      closed = true;
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close(code, reason);
      if (
        upstreamWs.readyState === WebSocket.OPEN ||
        upstreamWs.readyState === WebSocket.CONNECTING
      ) {
        upstreamWs.close();
      }
    }

    upstreamWs.on("message", (data, isBinary) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(data, { binary: isBinary });
      }
    });
    upstreamWs.on("close", () => closeBoth(1000, "Upstream closed"));
    upstreamWs.on("error", () => closeBoth(1011, "Upstream error"));
    clientWs.on("close", () => closeBoth(1000, "Client closed"));
    clientWs.on("error", () => closeBoth(1011, "Client error"));
  }

  return {
    listNodes,
    addNode,
    removeNode,
    restoreLocalNode,
    getRemoteNode,
    proxyHttpRequest,
    proxyAdbWebSocket,
    proxyMicrophoneWebSocket: (nodeId: string, search: string, clientWs: WebSocket) =>
      proxyUpstreamWebSocket(nodeId, "/ws/microphone", search, clientWs),
    proxyPhoneWebSocket: (nodeId: string, search: string, clientWs: WebSocket) =>
      proxyUpstreamWebSocket(nodeId, "/ws/phone", search, clientWs),
    proxyHyperConnectMediaWebSocket,
  };
}
