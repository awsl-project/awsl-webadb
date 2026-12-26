import { serveVersionedAssets } from "./static-assets";
import { rememberedDevices } from "./remembered-devices";
import { installMcp } from "./mcp";
import { createOriginGuard } from "./request-origin";
import { createNodeRegistry, matchesNodeToken } from "./node-registry";
import { createMeshAgent } from "./mesh/agent";
import { createAdbManager } from "./adb-manager";
import { createTaskQueue } from "./task-queue";
import { getNodeVersionInfo, nodeUpdateMethod, runNodeSelfUpdate } from "./node-updater";
import { isValidNodeId } from "../shared/nodes";
import { normalizeLocale } from "../shared/locale";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";

import { AdbServerClient } from "@yume-chan/adb";
import { AdbServerNodeTcpConnector } from "@yume-chan/adb-server-node-tcp";
import express from "express";
import { AndroidXml, readManifest } from "./android-xml";
import { installAppSessions } from "./app-sessions";
import { installDeviceApi } from "./device-api";
import { installPhoneApi } from "./phone-api";
import { createPhoneBridgeManager } from "./phone-bridge";
import { createHyperConnectBridge } from "./hyperconnect/bridge";
import { installHyperConnectRoutes } from "./hyperconnect/routes";
import { AndroidResources } from "./android-resources";
import { WebSocketServer } from "ws";
import { MICROPHONE_PACKET_BYTES } from "../shared/microphone";
import { TOUCH_PACKET_BYTES } from "../shared/touch";

import {
  PACKAGE_PATTERN,
  MAX_DESKTOP_APPS,
  appKey,
  parseAppKey,
  parseUserId,
} from "../shared/apps";
import { readAndroidApps, readAndroidUsers } from "./android-apps";
import {
  readAppMetadata,
  writeAppMetadata,
  readFavorites,
  writeFavorites,
  type AppMetadata,
} from "./app-cache";

const app = express();
const server = createServer(app);

const webPort = toInteger(process.env.PORT, 3000);
const webHost = process.env.HOST ?? "127.0.0.1";
const adbHost = process.env.ADB_SERVER_HOST ?? "127.0.0.1";
const adbPort = toInteger(process.env.ADB_SERVER_PORT, 5037);
const adbTarget = `${adbHost}:${adbPort}`;
const production =
  fileURLToPath(import.meta.url).startsWith("/$bunfs/") ||
  process.env.NODE_ENV === "production";
const allowedOrigins = new Set(
  (
    process.env.ALLOWED_ORIGINS ??
    (production ? "" : "http://localhost:5173,http://127.0.0.1:5173")
  )
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
);
const sourceDistDir = resolve(
  fileURLToPath(new URL("../../dist", import.meta.url)),
);
const embeddedDistDir = resolve(
  fileURLToPath(new URL("./dist", import.meta.url)),
);
const distDir = process.env.STATIC_DIR
  ? resolve(process.env.STATIC_DIR)
  : ([sourceDistDir, embeddedDistDir, resolve("dist")].find((path) =>
      existsSync(resolve(path, "index.html")),
    ) ?? resolve("dist"));

const connector = new AdbServerNodeTcpConnector({
  host: adbHost,
  port: adbPort,
});
const adbClient = new AdbServerClient(connector);
const trackedStates = ["device", "offline", "unauthorized"] as const;
const deviceMetadataCache = new Map<
  string,
  { value: AppMetadata; expiresAt: number }
>();
const deviceMetadataRequests = new Map<string, Promise<AppMetadata>>();
const audioLeases = new Map<string, { leaseId: string; expiresAt: number }>();
const metadataByDevice = createTaskQueue();
const metadataSlots = [createTaskQueue(), createTaskQueue()];
let nextSlot = 0;
const listConnected = () => adbClient.getDevices(["device"]);
let connected: ReturnType<typeof listConnected> | undefined;
let connectedUntil = 0;
async function deviceSerial(transportId: string) {
  if (!connected || Date.now() >= connectedUntil) {
    connectedUntil = Date.now() + 500;
    connected = listConnected();
  }
  const devices = await connected;
  const serial = devices.find(
    (device) => String(device.transportId) === transportId,
  )?.serial;
  if (!serial) throw new Error("设备未连接");
  return serial;
}
const audioLeaseTtl = 15_000;

const bridge = new WebSocketServer({
  noServer: true,
  perMessageDeflate: false,
  maxPayload: 16 * 1024 * 1024,
});
const microphoneBridge = new WebSocketServer({
  noServer: true,
  maxPayload: MICROPHONE_PACKET_BYTES,
});
const touchBridge = new WebSocketServer({
  noServer: true,
  perMessageDeflate: false,
  maxPayload: TOUCH_PACKET_BYTES,
});
const remoteBridge = new WebSocketServer({
  noServer: true,
  perMessageDeflate: false,
  maxPayload: 16 * 1024 * 1024,
});
const phoneBridgeWs = new WebSocketServer({
  noServer: true,
  perMessageDeflate: false,
  maxPayload: 1024 * 1024,
});
const hyperConnectMediaWs = new WebSocketServer({
  noServer: true,
  perMessageDeflate: false,
  maxPayload: 16 * 1024 * 1024,
});
const nodeToken = process.env.WEBADB_NODE_TOKEN?.trim() ?? "";

function toInteger(value: string | undefined, fallback: number) {
  if (!value) {
    return fallback;
  }

  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed)) {
    return fallback;
  }

  return parsed;
}

function closeWithReason(
  socket: import("ws").WebSocket,
  code: number,
  reason: string,
) {
  const text = Array.from(reason).slice(0, 30).join("");
  if (socket.readyState === socket.OPEN) {
    socket.close(code, text);
    return;
  }

  socket.terminate();
}

const acceptsOrigin = createOriginGuard(webHost, webPort, allowedOrigins);

const apiHost = webHost === "0.0.0.0" ? "127.0.0.1" : webHost === "::" ? "::1" : webHost;
const apiOrigin = `http://${net.isIPv6(apiHost) ? "[" + apiHost + "]" : apiHost}:${webPort}`;
const closeMcp = installMcp(app, apiOrigin, acceptsOrigin);
server.once("close", () => void closeMcp());

app.use("/api", (request, response, next) => {
  if (
    !acceptsOrigin(request.headers) &&
    !matchesNodeToken(request.headers, nodeToken)
  ) {
    response.status(403).json({ message: "不允许此来源访问设备" });
    return;
  }
  response.setHeader("X-Content-Type-Options", "nosniff");
  next();
});

const adbManager = createAdbManager({
  adbPort,
  checkServerRunning: async () => {
    await adbClient.getVersion();
    return true;
  },
});

let cachedAdbEnv: Awaited<ReturnType<typeof adbManager.detect>> | undefined;
let adbEnvRefreshPromise: Promise<void> | null = null;
let adbEnvUpdatedAt = 0;
let adbEnvGen = 0;
const ADB_ENV_CACHE_TTL_MS = 30_000;

function setCachedAdbEnv(env: Awaited<ReturnType<typeof adbManager.detect>>) {
  adbEnvGen++;
  cachedAdbEnv = env;
  adbEnvUpdatedAt = Date.now();
}

function refreshAdbEnvInBackground() {
  if (adbEnvRefreshPromise) return;
  const startGen = adbEnvGen;
  adbEnvRefreshPromise = adbManager
    .detect()
    .then((env) => {
      if (adbEnvGen === startGen) {
        cachedAdbEnv = env;
        adbEnvUpdatedAt = Date.now();
      }
    })
    .catch(() => undefined)
    .finally(() => {
      adbEnvRefreshPromise = null;
    });
}
refreshAdbEnvInBackground();

async function getLocalHealth(includeDevices = false) {
  if (!cachedAdbEnv || Date.now() - adbEnvUpdatedAt > ADB_ENV_CACHE_TTL_MS) {
    refreshAdbEnvInBackground();
  }
  const adb = cachedAdbEnv;
  try {
    const [version, devices] = await Promise.all([
      adbClient.getVersion(),
      adbClient.getDevices(trackedStates),
    ]);
    connected = undefined;
    return {
      status: "ok" as const,
      adbServer: adbTarget,
      updateMethod: nodeUpdateMethod,
      versionHex: version.toString(16).padStart(8, "0"),
      deviceCount: devices.length,
      devices: includeDevices
        ? devices.map(d => ({ ...d, transportId: String(d.transportId) }))
        : undefined,
      adb,
    };
  } catch (error) {
    return {
      status: "error" as const,
      adbServer: adbTarget,
      updateMethod: nodeUpdateMethod,
      adb,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

app.get("/api/adb/status", async (_req, res) => {
  const env = await adbManager.detect();
  setCachedAdbEnv(env);
  res.set("Cache-Control", "no-store").json(env);
});
app.post("/api/adb/start", async (_req, res) => {
  try {
    const env = await adbManager.startServer();
    setCachedAdbEnv(env);
    res.json(env);
  } catch (error) {
    res
      .status(400)
      .json({ message: error instanceof Error ? error.message : String(error) });
  }
});
app.post("/api/adb/install", async (_req, res) => {
  try {
    const env = await adbManager.install();
    setCachedAdbEnv(env);
    res.json(env);
  } catch (error) {
    res
      .status(400)
      .json({ message: error instanceof Error ? error.message : String(error) });
  }
});
app.post("/api/adb/upgrade", async (_req, res) => {
  try {
    const env = await adbManager.upgrade();
    setCachedAdbEnv(env);
    res.json(env);
  } catch (error) {
    res
      .status(400)
      .json({ message: error instanceof Error ? error.message : String(error) });
  }
});
app.post("/api/adb/uninstall", async (_req, res) => {
  try {
    const env = await adbManager.uninstall();
    setCachedAdbEnv(env);
    res.json(env);
  } catch (error) {
    res
      .status(400)
      .json({ message: error instanceof Error ? error.message : String(error) });
  }
});

app.get("/api/node/version", async (_req, res) => {
  res.set("Cache-Control", "no-store").json(await getNodeVersionInfo());
});
app.post("/api/node/update", express.json({ limit: "8kb" }), async (req, res) => {
  try {
    const tarballUrl =
      typeof req.body?.tarballUrl === "string" && req.body.tarballUrl.trim()
        ? req.body.tarballUrl.trim()
        : undefined;
    const restart = req.body?.restart !== false;
    res.json(await runNodeSelfUpdate({ tarballUrl, restart }));
  } catch (error) {
    res
      .status(400)
      .json({ message: error instanceof Error ? error.message : String(error) });
  }
});

const nodeRegistry = createNodeRegistry({ getLocalHealth });
const initialRelays = (process.env.WEBADB_RELAYS ?? "")
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean);
const meshAgent = createMeshAgent({
  adbHost,
  adbPort,
  localWebOrigin: apiOrigin,
  localNodeToken: nodeToken,
  initialRelays,
});
void meshAgent.start().catch((error) => {
  console.error(
    "[WebADB] Mesh 节点启动失败（本地服务仍可正常使用）：",
    error instanceof Error ? error.message : String(error),
  );
});
server.once("close", () => meshAgent.close());

app.get("/api/mesh/status", async (_req, res) => {
  res.set("Cache-Control", "no-store").json(await meshAgent.getStatus());
});
app.post("/api/mesh/relays", express.json({ limit: "4kb" }), async (req, res) => {
  try {
    const relays = Array.isArray(req.body?.relays) ? req.body.relays : [];
    res.json(await meshAgent.setRelays(relays));
  } catch (error) {
    res
      .status(400)
      .json({ message: error instanceof Error ? error.message : String(error) });
  }
});
app.post("/api/mesh/join", express.json({ limit: "8kb" }), async (req, res) => {
  try {
    const invite = typeof req.body?.invite === "string" ? req.body.invite : "";
    res.json(await meshAgent.joinNetwork(invite));
  } catch (error) {
    res
      .status(400)
      .json({ message: error instanceof Error ? error.message : String(error) });
  }
});
app.post("/api/mesh/knocks/:peerId/approve", express.json({ limit: "2kb" }), async (req, res) => {
  try {
    const sasCode =
      typeof req.body?.sasCode === "string" && req.body.sasCode.trim()
        ? req.body.sasCode.trim()
        : undefined;
    res.json(await meshAgent.approveKnock(req.params.peerId, sasCode));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = message.includes("验证码不匹配") ? 409 : 400;
    res.status(status).json({ message });
  }
});
app.post("/api/mesh/knocks/:peerId/reject", async (req, res) => {
  try {
    res.json(await meshAgent.rejectKnock(req.params.peerId));
  } catch (error) {
    res
      .status(400)
      .json({ message: error instanceof Error ? error.message : String(error) });
  }
});
app.post("/api/mesh/members/:peerId/revoke", async (req, res) => {
  try {
    res.json(await meshAgent.revokeMember(req.params.peerId));
  } catch (error) {
    res
      .status(400)
      .json({ message: error instanceof Error ? error.message : String(error) });
  }
});

app.get("/api/nodes", async (_req, res) => {
  res.set("Cache-Control", "no-store").json(await nodeRegistry.listNodes());
});
app.post("/api/nodes", express.json({ limit: "4kb" }), async (req, res) => {
  try {
    const node = await nodeRegistry.addNode(req.body ?? {});
    res.status(201).json(node);
  } catch (error) {
    res
      .status(400)
      .json({ message: error instanceof Error ? error.message : String(error) });
  }
});
app.post("/api/nodes/local/restore", async (_req, res) => {
  await nodeRegistry.restoreLocalNode();
  res.json({ ok: true });
});
app.delete("/api/nodes/:nodeId", async (req, res) => {
  try {
    const { nodeId } = req.params;
    if (!isValidNodeId(nodeId)) {
      res.status(400).json({ message: "无效的节点标识" });
      return;
    }
    const removed = await nodeRegistry.removeNode(nodeId);
    if (!removed) {
      res.status(404).json({ message: "物理机节点不存在" });
      return;
    }
    res.json({ ok: true });
  } catch (error) {
    res
      .status(400)
      .json({ message: error instanceof Error ? error.message : String(error) });
  }
});
app.use("/api/nodes/:nodeId/api", (req, res) => {
  const { nodeId } = req.params;
  if (!isValidNodeId(nodeId)) {
    res.status(400).json({ message: "无效的节点标识" });
    return;
  }
  void nodeRegistry.proxyHttpRequest(nodeId, `/api${req.url}`, req, res);
});

class ReconnectConnector extends AdbServerNodeTcpConnector {
  override connect() {
    return super.connect({ signal: AbortSignal.timeout(12_000) });
  }
}
const connections = rememberedDevices(new AdbServerClient(new ReconnectConnector({ host: adbHost, port: adbPort })));
server.once("close", () => connections.close());
app.get("/api/connections", async (_req, res) => {
  res.set("Cache-Control", "no-store").json(await connections.list());
});
app.post("/api/connections/:action", express.json({ limit: "2kb" }), async (req, res) => {
  try {
    const { action } = req.params;
    if (action !== "connect" && action !== "disconnect" && action !== "remember" && action !== "forget")
      throw new Error("未知设备操作");
    await connections.change(action, req.body?.address);
    res.json({ ok: true });
  } catch (error) {
    res.status(400).json({ message: error instanceof Error ? error.message : String(error) });
  }
});

app.get("/camera-test.html", async (_req, res) =>
  res
    .type("html")
    .send(
      await readFile(
        resolve(production ? distDir : "public", "camera-test.html"),
      ),
    ),
);
const { streamMicrophone, streamTouch } = installAppSessions(
  app,
  adbClient,
  resolve(production ? distDir : "public", "camera/webadb-camera.jar"),
  webPort,
);
const phoneBridge = createPhoneBridgeManager(
  adbClient,
  resolve(production ? distDir : "public", "phone/webadb-phone.jar"),
);
server.once("close", () => void phoneBridge.closeAll());
installDeviceApi(app, adbClient);
installPhoneApi(app, adbClient, phoneBridge);
const hyperConnectBridge = createHyperConnectBridge();
server.once("close", () => hyperConnectBridge.close());
installHyperConnectRoutes(app, hyperConnectBridge);

app.get("/api/health", async (request, response) => {
  const health = await getLocalHealth(request.query.devices === "1");
  response.status(health.status === "ok" ? 200 : 503).json(health);
});

app.post(
  "/api/audio-lease",
  express.json({ limit: "4kb" }),
  (request, response) => {
    const lease = parseAudioLeaseRequest(request.body);
    if (!lease) {
      response.sendStatus(400);
      return;
    }

    const now = Date.now();
    for (const [deviceId, value] of audioLeases) {
      if (value.expiresAt <= now) {
        audioLeases.delete(deviceId);
      }
    }
    const current = audioLeases.get(lease.deviceId);
    if (
      current &&
      current.leaseId !== lease.leaseId &&
      current.expiresAt > now
    ) {
      response.setHeader("Cache-Control", "no-store");
      response.json({
        granted: false,
        retryAfterMs: current.expiresAt - now,
      });
      return;
    }

    const expiresAt = now + audioLeaseTtl;
    audioLeases.set(lease.deviceId, {
      leaseId: lease.leaseId,
      expiresAt,
    });
    response.setHeader("Cache-Control", "no-store");
    response.json({ granted: true, expiresAt });
  },
);

app.post(
  "/api/audio-lease/release",
  express.json({ limit: "4kb" }),
  (request, response) => {
    const lease = parseAudioLeaseRequest(request.body);
    if (!lease) {
      response.sendStatus(400);
      return;
    }

    if (audioLeases.get(lease.deviceId)?.leaseId === lease.leaseId) {
      audioLeases.delete(lease.deviceId);
    }
    response.sendStatus(204);
  },
);

app.get("/api/apps", async (request, response) => {
  const transportId = String(request.query.transportId ?? "");
  if (!/^\d{1,20}$/.test(transportId)) {
    response.status(400).json({ message: "设备 ID 无效" });
    return;
  }
  let userId: number | undefined;
  try {
    userId =
      request.query.userId === undefined
        ? undefined
        : parseUserId(String(request.query.userId));
  } catch {
    response.status(400).json({ message: "Android 用户 ID 无效" });
    return;
  }
  const adb = await adbClient.createAdb({ transportId: BigInt(transportId) });
  try {
    const run = (args: string[]) =>
      adb.subprocess.noneProtocol.spawn(args).wait().toString();
    const [{ apps, users, warnings }, locale] = await Promise.all([
      readAndroidApps(adb, userId),
      run(["getprop", "persist.sys.locale"]),
    ]);
    response.setHeader("Cache-Control", "no-store");
    const language = normalizeLocale(locale.trim()) ?? "zh-CN";
    const serial = await deviceSerial(transportId);
    const hydrated = await Promise.all(
      apps.map(async (app) => {
        const key = `${serial}:${appKey(app)}:${language}`;
        const metadata =
          deviceMetadataCache.get(key) ?? (await readAppMetadata(key));
        if (!metadata || metadata.expiresAt <= Date.now()) return app;
        setBoundedCache(deviceMetadataCache, key, metadata, 160);
        const params = new URLSearchParams({
          transportId,
          package: app.packageName,
          userId: String(app.userId),
          locale: language,
          v: String(metadata.expiresAt),
        });
        return {
          ...app,
          name: metadata.value.name || app.name,
          metadataReady: true,
          iconUrl: metadata.value.icon ? `/api/app-icon?${params}` : undefined,
        };
      }),
    );
    response.json({ apps: hydrated, users, warnings, locale: language });
  } finally {
    await adb.close().catch(() => undefined);
  }
});

app.get("/api/users", async (request, response) => {
  const transportId = String(request.query.transportId ?? "");
  if (!/^\d{1,20}$/.test(transportId)) {
    response.status(400).json({ message: "设备 ID 无效" });
    return;
  }
  const adb = await adbClient.createAdb({ transportId: BigInt(transportId) });
  try {
    response.json({ users: await readAndroidUsers(adb) });
  } finally {
    await adb.close().catch(() => undefined);
  }
});

app.all(
  "/api/favorites",
  express.json({ limit: "16kb" }),
  async (request, response) => {
    const device = String(request.query.device ?? "");
    if (!/^[a-zA-Z0-9_.:-]{1,160}$/.test(device)) {
      response.status(400).json({ message: "设备标识无效" });
      return;
    }
    response.setHeader("Cache-Control", "no-store");
    if (request.method === "GET") {
      response.json({ packages: await readFavorites(device) });
      return;
    }
    if (request.method !== "PUT") {
      response.sendStatus(405);
      return;
    }
    const packages = request.body?.packages;
    if (
      !Array.isArray(packages) ||
      packages.length > MAX_DESKTOP_APPS ||
      packages.some((value) => typeof value !== "string" || !parseAppKey(value))
    ) {
      response.status(400).json({ message: `收藏应为最多 ${MAX_DESKTOP_APPS} 个应用标识` });
      return;
    }
    const saved = [
      ...new Set<string>(packages.map((value) => appKey(parseAppKey(value)!))),
    ];
    await writeFavorites(device, saved);
    response.json({ packages: saved });
  },
);

app.get(["/api/app-metadata", "/api/app-icon"], async (request, response) => {
  const packageName = String(request.query.package ?? "");
  const transportId = String(request.query.transportId ?? "");
  let userId: number;
  try {
    userId = parseUserId(String(request.query.userId ?? "0"));
  } catch {
    response.status(400).json({ message: "Android 用户 ID 无效" });
    return;
  }
  const locale = normalizeLocale(String(request.query.locale ?? "zh-CN"));
  if (
    !PACKAGE_PATTERN.test(packageName) ||
    !/^\d{1,20}$/.test(transportId) ||
    !locale
  ) {
    response.status(400).json({ message: "应用参数无效" });
    return;
  }
  const cacheKey = `${await deviceSerial(transportId)}:${appKey({ packageName, userId })}:${locale}`;
  let metadata =
    deviceMetadataCache.get(cacheKey) ?? (await readAppMetadata(cacheKey));
  if (!metadata || metadata.expiresAt <= Date.now()) {
    if (
      !deviceMetadataRequests.has(cacheKey) &&
      deviceMetadataRequests.size >= 64
    ) {
      response.sendStatus(429);
      return;
    }
    let pending = deviceMetadataRequests.get(cacheKey);
    if (!pending) {
      pending = metadataByDevice.run(transportId, () => {
        const slot = metadataSlots[nextSlot++ % metadataSlots.length];
        return slot.run("extract", () =>
          extractDeviceAppMetadata(BigInt(transportId), packageName, locale, userId),
        );
      });
      deviceMetadataRequests.set(cacheKey, pending);
    }
    try {
      const value = await pending;
      metadata = { value, expiresAt: Date.now() + 30_000 };
      if (value.name || value.icon)
        metadata.expiresAt = await writeAppMetadata(cacheKey, value);
      setBoundedCache(deviceMetadataCache, cacheKey, metadata, 160);
    } finally {
      deviceMetadataRequests.delete(cacheKey);
    }
  }
  response.setHeader("Cache-Control", "private, max-age=300");
  if (request.path === "/api/app-metadata") {
    response.json({
      name: metadata.value.name,
      hasIcon: Boolean(metadata.value.icon),
      version: metadata.expiresAt,
    });
    return;
  }
  const icon = metadata.value.icon;
  if (!icon) {
    response.sendStatus(404);
    return;
  }
  response.type(icon.contentType).send(icon.data);
});

function setBoundedCache<T>(
  cache: Map<string, T>,
  key: string,
  value: T,
  limit: number,
) {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > limit) {
    const oldestKey = cache.keys().next().value;
    if (!oldestKey) {
      return;
    }
    cache.delete(oldestKey);
  }
}

function parseAudioLeaseRequest(body: unknown) {
  if (!body || typeof body !== "object") {
    return null;
  }
  const { deviceId, leaseId } = body as Record<string, unknown>;
  if (
    typeof deviceId !== "string" ||
    typeof leaseId !== "string" ||
    !/^[a-zA-Z0-9_.:-]{1,160}$/.test(deviceId) ||
    !/^[0-9a-f-]{36}$/i.test(leaseId)
  ) {
    return null;
  }
  return { deviceId, leaseId };
}

async function extractDeviceAppMetadata(
  transportId: bigint,
  packageName: string,
  locale: string,
  userId: number,
): Promise<AppMetadata> {
  const adb = await adbClient.createAdb({ transportId });
  try {
    let apkPath = "";
    let apkPaths: string[] = [];
    try {
      const output = await adb.subprocess.noneProtocol
        .spawn(["pm", "path", "--user", String(userId), packageName])
        .wait()
        .toString();
      apkPaths = [...output.matchAll(/^package:(.+\.apk)\r?$/gm)].map((match) =>
        match[1].trim(),
      );
      apkPath =
        apkPaths.find((path) => path.endsWith("/base.apk")) ??
        apkPaths[0] ??
        "";
    } catch {}
    if (!apkPath && userId === 0) {
      const escapedPackage = packageName.replaceAll(".", "\\.");
      apkPath = (
        await adb.subprocess.noneProtocol
          .spawn(
            `find /data/app -maxdepth 3 -type f -name base.apk 2>/dev/null | grep -E '/${escapedPackage}(-|/)' | head -1`,
          )
          .wait()
          .toString()
      ).trim();
    }
    if (!apkPath) {
      return {};
    }

    const coreEntries = await listApkEntries(adb, apkPath, [
      "AndroidManifest.xml",
      "resources.arsc",
    ]);
    const manifestData = await readApkEntry(
      adb,
      apkPath,
      "AndroidManifest.xml",
      coreEntries.get("AndroidManifest.xml"),
      2 * 1024 * 1024,
    );
    const resourcesData = await readApkEntry(
      adb,
      apkPath,
      "resources.arsc",
      coreEntries.get("resources.arsc"),
      24 * 1024 * 1024,
    );
    if (!manifestData || !resourcesData) {
      return {};
    }

    const manifest = readManifest(manifestData);
    const resources = new AndroidResources(resourcesData);
    const labels =
      typeof manifest.applicationLabel === "string"
        ? [{ value: manifest.applicationLabel, locale: undefined }]
        : resources.resolve(manifest.applicationLabel);
    const deviceLocale = new Intl.Locale(locale);
    const language = deviceLocale.language;
    const country = deviceLocale.region;
    const languageSplit = apkPaths.find((path) =>
      path.endsWith(`/split_config.${language}.apk`),
    );
    if (languageSplit && typeof manifest.applicationLabel === "number") {
      try {
        const splitEntries = await listApkEntries(adb, languageSplit, [
          "resources.arsc",
        ]);
        const data = await readApkEntry(
          adb,
          languageSplit,
          "resources.arsc",
          splitEntries.get("resources.arsc"),
          24 * 1024 * 1024,
        );
        if (data)
          labels.push(
            ...new AndroidResources(data).resolve(manifest.applicationLabel),
          );
      } catch {}
    }
    const rank = (item: (typeof labels)[number]) =>
      item.locale?.language === language
        ? item.locale.country === country
          ? 0
          : 1
        : item.locale?.language
          ? 3
          : 2;
    const name = labels
      .filter((item) => typeof item.value === "string")
      .sort((left, right) => rank(left) - rank(right))[0]?.value as
      | string
      | undefined;
    const icon = await readResourceIcon(
      adb,
      apkPath,
      resources,
      manifest.applicationIcon,
    ).catch(() => undefined);
    return { name, icon };
  } catch {
    return {};
  } finally {
    await adb.close().catch(() => undefined);
  }
}

async function readResourceIcon(
  adb: Awaited<ReturnType<typeof adbClient.createAdb>>,
  apkPath: string,
  resources: AndroidResources,
  resourceId: number,
  depth = 0,
): Promise<AppMetadata["icon"]> {
  if (depth >= 3) return;
  const paths = [
    ...new Set(resources.resolve(resourceId).map((item) => item.value)),
  ].slice(0, 16);
  const entries = await listApkEntries(adb, apkPath, paths);
  paths.sort(
    (left, right) => (entries.get(right) ?? 0) - (entries.get(left) ?? 0),
  );
  for (const path of paths) {
    const data = await readApkEntry(
      adb,
      apkPath,
      path,
      entries.get(path),
      4 * 1024 * 1024,
    );
    if (!data) continue;
    const contentType = getImageContentType(data);
    if (contentType) return { data, contentType };
    if (data.length > 128 * 1024 || data.readUInt16LE(0) !== 3) continue;
    try {
      const xml = new AndroidXml(data).root;
      const adaptive = xml.children["adaptive-icon"]?.[0];
      const drawable =
        adaptive?.children.foreground?.[0]?.attributes.drawable ??
        xml.children.bitmap?.[0]?.attributes.src;
      if (typeof drawable !== "number") continue;
      const image = await readResourceIcon(
        adb,
        apkPath,
        resources,
        drawable,
        depth + 1,
      );
      if (image) return image;
    } catch {}
  }
}

async function listApkEntries(
  adb: Awaited<ReturnType<typeof adbClient.createAdb>>,
  apkPath: string,
  entries: string[],
) {
  const sizes = new Map<string, number>();
  if (!entries.length) {
    return sizes;
  }
  const output = await adb.subprocess.noneProtocol
    .spawn(["unzip", "-l", apkPath, ...entries])
    .wait()
    .toString();
  for (const line of output.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+\S+\s+\S+\s+(.+?)\s*$/);
    if (match) {
      sizes.set(match[2], Number(match[1]));
    }
  }
  return sizes;
}

async function readApkEntry(
  adb: Awaited<ReturnType<typeof adbClient.createAdb>>,
  apkPath: string,
  entry: string,
  size: number | undefined,
  maxSize: number,
) {
  if (size === undefined || size > maxSize) {
    return null;
  }
  const data = Buffer.from(
    await adb.subprocess.noneProtocol
      .spawn(["unzip", "-p", apkPath, entry])
      .wait(),
  );
  return data.length <= maxSize ? data : null;
}

function getImageContentType(data: Buffer) {
  if (
    data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  ) {
    return "image/png";
  }
  if (data.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) {
    return "image/jpeg";
  }
  if (
    data.subarray(0, 4).toString("ascii") === "RIFF" &&
    data.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return "";
}

bridge.on("connection", (webSocket) => {
  const adbSocket = new net.Socket();
  adbSocket.setNoDelay(true);
  adbSocket.setTimeout(10_000);
  adbSocket.once("connect", () => adbSocket.setTimeout(0));
  adbSocket.once("timeout", () =>
    destroyBridge(1011, "ADB connection timed out"),
  );
  adbSocket.on("drain", () => webSocket.resume());

  let bridgeClosed = false;

  function destroyBridge(code: number, reason: string) {
    if (bridgeClosed) {
      return;
    }

    bridgeClosed = true;
    adbSocket.destroy();
    closeWithReason(webSocket, code, reason);
  }

  adbSocket.on("data", (chunk) => {
    if (webSocket.readyState !== webSocket.OPEN) {
      return;
    }
    adbSocket.pause();
    webSocket.send(chunk, { binary: true }, (error) => {
      if (error) {
        destroyBridge(1011, error.message || "WebSocket send error");
        return;
      }
      if (!bridgeClosed) {
        adbSocket.resume();
      }
    });
  });

  adbSocket.on("error", (error) => {
    destroyBridge(1011, error.message || "ADB bridge error");
  });

  adbSocket.on("close", (hadError) => {
    if (bridgeClosed) {
      return;
    }

    destroyBridge(
      hadError ? 1011 : 1000,
      hadError ? "ADB socket error" : "ADB socket closed",
    );
  });

  webSocket.on("message", (chunk, isBinary) => {
    if (!isBinary) {
      destroyBridge(1003, "Binary frames only");
      return;
    }

    if (adbSocket.destroyed) {
      destroyBridge(1011, "ADB socket unavailable");
      return;
    }

    if (adbSocket.writableLength > 16 * 1024 * 1024) {
      destroyBridge(1013, "ADB send queue overflow");
      return;
    }
    if (!adbSocket.write(chunk as Buffer)) webSocket.pause();
  });

  webSocket.on("close", () => {
    bridgeClosed = true;
    adbSocket.destroy();
  });

  webSocket.on("error", () => {
    bridgeClosed = true;
    adbSocket.destroy();
  });

  adbSocket.connect({
    host: adbHost,
    port: adbPort,
  });
});

server.on("upgrade", (request, socket, head) => {
  const url = new URL(request.url ?? "/", "http://localhost");
  const authorized =
    acceptsOrigin(request.headers, true) ||
    matchesNodeToken(request.headers, nodeToken);
  if (!authorized) {
    socket.destroy();
    return;
  }

  if (url.pathname === "/ws/microphone") {
    microphoneBridge.handleUpgrade(request, socket, head, (webSocket) => {
      void streamMicrophone(
        webSocket,
        url.searchParams.get("sessionId") ?? "",
        url.searchParams.get("shared") === "1",
      );
    });
    return;
  }

  if (url.pathname === "/ws/phone") {
    phoneBridgeWs.handleUpgrade(request, socket, head, (webSocket) => {
      void phoneBridge.handleWebSocket(
        webSocket,
        url.searchParams.get("transportId") ?? "",
      );
    });
    return;
  }

  if (url.pathname === "/ws/touch") {
    touchBridge.handleUpgrade(request, socket, head, (webSocket) => {
      void streamTouch(webSocket, url.searchParams.get("sessionId") ?? "");
    });
    return;
  }

  if (url.pathname === "/ws/adb") {
    bridge.handleUpgrade(request, socket, head, (webSocket) => {
      bridge.emit("connection", webSocket, request);
    });
    return;
  }

  const hcMediaMatch = /^\/ws\/hyperconnect\/media\/([a-zA-Z0-9_-]{1,80})$/.exec(
    url.pathname,
  );
  if (hcMediaMatch) {
    const streamId = hcMediaMatch[1]!;
    const rawOwner = String(
      request.headers["x-webadb-owner"] ?? url.searchParams.get("owner") ?? "",
    ).trim();
    const owner = /^[a-zA-Z0-9_-]{1,64}$/.test(rawOwner) ? rawOwner : "default";
    hyperConnectMediaWs.handleUpgrade(request, socket, head, (clientWs) => {
      void hyperConnectBridge
        .openWebSocket(
          `/ws/media/${encodeURIComponent(streamId)}?owner=${encodeURIComponent(owner)}`,
        )
        .then((upstreamWs) => {
          if (clientWs.readyState !== clientWs.OPEN) {
            upstreamWs.close();
            return;
          }
          upstreamWs.on("message", (data, isBinary) => {
            if (clientWs.readyState === clientWs.OPEN) {
              clientWs.send(data, { binary: isBinary });
            }
          });
          upstreamWs.on("close", () => {
            if (clientWs.readyState === clientWs.OPEN) clientWs.close();
          });
          upstreamWs.on("error", () => {
            if (clientWs.readyState === clientWs.OPEN) clientWs.close(1011);
          });
          clientWs.on("close", () => {
            if (upstreamWs.readyState === upstreamWs.OPEN) upstreamWs.close();
          });
          clientWs.on("error", () => {
            if (upstreamWs.readyState === upstreamWs.OPEN) upstreamWs.close();
          });
        })
        .catch(() => {
          if (clientWs.readyState === clientWs.OPEN) clientWs.close(1011);
        });
    });
    return;
  }

  const remoteHcMediaMatch =
    /^\/ws\/nodes\/([^/]+)\/hyperconnect-media\/([a-zA-Z0-9_-]{1,80})$/.exec(
      url.pathname,
    );
  if (remoteHcMediaMatch) {
    let nodeId: string;
    try {
      nodeId = decodeURIComponent(remoteHcMediaMatch[1]!);
    } catch {
      socket.destroy();
      return;
    }
    if (!isValidNodeId(nodeId)) {
      socket.destroy();
      return;
    }
    const streamId = remoteHcMediaMatch[2]!;
    const rawOwner = String(
      request.headers["x-webadb-owner"] ?? url.searchParams.get("owner") ?? "",
    ).trim();
    const owner = /^[a-zA-Z0-9_-]{1,64}$/.test(rawOwner) ? rawOwner : "default";
    hyperConnectMediaWs.handleUpgrade(request, socket, head, (webSocket) => {
      void nodeRegistry.proxyHyperConnectMediaWebSocket(
        nodeId,
        streamId,
        `?owner=${encodeURIComponent(owner)}`,
        webSocket,
      );
    });
    return;
  }

  const remoteMatch = /^\/ws\/nodes\/([^/]+)\/(adb|microphone|phone)$/.exec(url.pathname);
  if (remoteMatch) {
    let nodeId: string;
    try {
      nodeId = decodeURIComponent(remoteMatch[1]);
    } catch {
      socket.destroy();
      return;
    }
    if (!isValidNodeId(nodeId)) {
      socket.destroy();
      return;
    }
    if (remoteMatch[2] === "microphone") {
      microphoneBridge.handleUpgrade(request, socket, head, (webSocket) => {
        void nodeRegistry.proxyMicrophoneWebSocket(
          nodeId,
          url.search,
          webSocket,
        );
      });
      return;
    }
    if (remoteMatch[2] === "phone") {
      phoneBridgeWs.handleUpgrade(request, socket, head, (webSocket) => {
        void nodeRegistry.proxyPhoneWebSocket(
          nodeId,
          url.search,
          webSocket,
        );
      });
      return;
    }
    remoteBridge.handleUpgrade(request, socket, head, (webSocket) => {
      void nodeRegistry.proxyAdbWebSocket(nodeId, webSocket);
    });
    return;
  }

  socket.destroy();
});

app.use("/api", (_request, response) => {
  response.status(404).json({ message: "接口不存在" });
});
app.use(
  (
    error: Error & { status?: number },
    _request: express.Request,
    response: express.Response,
    _next: express.NextFunction,
  ) => {
    const status =
      error.status && error.status >= 400 && error.status < 500
        ? error.status
        : 502;
    response
      .status(status)
      .json({ message: error.message || "ADB 服务不可用" });
  },
);

app.use("/auth", (_req, res) => res.sendStatus(404));

serveVersionedAssets(app, distDir);
if (distDir.startsWith("/$bunfs/")) {
  app.get(/^(?!\/api\/|\/ws\/).*/, async (request, response) => {
    let path = resolve(distDir, `.${decodeURIComponent(request.path)}`);
    if (path !== distDir && !path.startsWith(distDir + "/")) {
      response.sendStatus(400);
      return;
    }
    if (path === distDir || !existsSync(path))
      path = resolve(distDir, "index.html");
    response.type(extname(path)).send(await readFile(path));
  });
} else if (existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get(/^(?!\/api\/).*/, (_request, response) => {
    response.sendFile(resolve(distDir, "index.html"));
  });
}

server.on("error", (error) => {
  console.error(`服务启动失败：${error.message}`);
  process.exit(1);
});

server.listen(webPort, webHost, () => {
  console.log(`ADB bridge ready at http://${webHost}:${webPort}`);
  console.log(
    `Forwarding browser WebSocket traffic to adb server ${adbTarget}`,
  );
});
