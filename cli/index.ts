#!/usr/bin/env bun
import { readFile, writeFile, stat, rename, rm } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { MAX_MESH_BODY_BYTES, meshResponse } from "../shared/mesh/protocol";
import { cliMeshIdentity } from "./mesh-identity";
import { createReadStream, createWriteStream } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import type { RememberedDevice } from "../shared/remembered-devices";
import { version } from "../package.json";
import { parseUserId } from "../shared/apps";
import { fetchSessionExport } from "../shared/session-export";
import { cameraFormat } from "../shared/camera-formats";
import { LOCAL_NODE_ID, NODE_UPDATE_TIMEOUT_MS, nodeApiPath } from "../shared/nodes";
import {
  filterElements,
  formatTable,
  parseCliArgs,
  resolveSessionTarget,
  type ElementNode,
  type SessionSummary,
} from "./helpers";

const parsed = parseCliArgs(process.argv.slice(2));
const { options, flags, positional } = parsed;
const [command, id, ...values] = positional;

const usage = `awsl-webadb ${version} — 同一个程序作为服务端或客户端

服务与诊断：
  awsl-webadb serve [--host 127.0.0.1] [--port 3000]
    [--adb-host 127.0.0.1] [--adb-port 5037]
    [--static-dir PATH] [--ffmpeg PATH] [--data-dir PATH]
  awsl-webadb relay [--host HOST] [--port PORT] [--static-dir PATH]
  awsl-webadb nodes [-f table]               列出物理机和通道状态
  awsl-webadb join INVITE | join RELAY_URL --code CODE
  awsl-webadb approve|reject PEER_ID         处理配对请求
  awsl-webadb adb status|install|start|upgrade|uninstall
  awsl-webadb health                          检查服务端与 ADB 连接
  awsl-webadb doctor                          诊断服务端、ADB、设备与 FFmpeg
  awsl-webadb p2p-debug [--host-node NODE]    诊断 WebRTC P2P / STUN / Fake-IP / ICE 候选人
  awsl-webadb update-node [--host-node NODE] [--tarball-url URL] 远程更新并重启物理机节点

设备连接与控制：
  awsl-webadb devices [--format table]
  awsl-webadb info [-d DEVICE]                查看型号、Android 版本、分辨率与电量
  awsl-webadb pair HOST:PORT CODE             无线调试配对
  awsl-webadb connect|remember|disconnect|forget HOST:PORT
  awsl-webadb remembered [--format table]
  awsl-webadb control ACTION [-d DEVICE]      back|home|recents|power|wake|sleep|vol-up|vol-down|mute|notifications|quick-settings|collapse
  awsl-webadb screen-capture -o screen.png [-d DEVICE]
  awsl-webadb shell [-d DEVICE] -- CMD...     执行设备 shell 命令
  awsl-webadb stop PACKAGE [-d DEVICE] [-u 0] 强行停止应用

文件管理：
  awsl-webadb ls [PATH] [-d DEVICE] [--format table]
  awsl-webadb pull REMOTE [-o LOCAL] [-d DEVICE]
  awsl-webadb push LOCAL REMOTE [-d DEVICE]

应用与会话（SESSION 支持完整 ID、短前缀、包名或 @last）：
  awsl-webadb users [-d DEVICE] [--format table]
  awsl-webadb apps [-d DEVICE] [-u 0] [--search KEYWORD] [--user-only] [--format table]
  awsl-webadb open PACKAGE [-d DEVICE] [-u 0] [--width 1080 --height 1920]
  awsl-webadb sessions [--format table]
  awsl-webadb resize SESSION WIDTH HEIGHT
  awsl-webadb focus|minimize|restart SESSION
  awsl-webadb keyboard SESSION on|off
  awsl-webadb screenshot SESSION -o app.jpg
  awsl-webadb xml SESSION [-o app.xml]
  awsl-webadb elements SESSION [--text ...] [--resource-id ...] [--description ...] [--clickable] [--format table]
  awsl-webadb wait SESSION [--text ...] [--resource-id ...] [--description ...] [--timeout 10000] [--interval 400]
  awsl-webadb tap SESSION X Y
  awsl-webadb long-press SESSION X Y [--duration 600]
  awsl-webadb swipe SESSION X Y END_X END_Y [--duration 300]
  awsl-webadb scroll SESSION up|down|left|right [--duration 300]
  awsl-webadb click SESSION --text|--resource-id|--description|--node VALUE
  awsl-webadb text SESSION "内容" [--resource-id ...]
  awsl-webadb insert SESSION "追加内容" [--resource-id ...]
  awsl-webadb key SESSION BACK|HOME|ENTER|TAB|ESC|DELETE|RECENTS|KEYCODE
  awsl-webadb batch SESSION [STEPS.json | --stdin]
  awsl-webadb close SESSION

虚拟摄像头后台推流：
  awsl-webadb camera start ./image.png|./video.mp4 [-d DEVICE] [--aspect original|3:4|4:3|9:16|16:9|1:1]
  awsl-webadb camera start URL --kind image|video|stream [-d DEVICE] [--aspect ...]
  awsl-webadb camera status|pause|resume|stop [-d DEVICE]

全局选项：
  --url http://127.0.0.1:3000   指定服务地址（或 WEBADB_URL）
  --invite INVITE               指定 Mesh 网络（或 WEBADB_INVITE）
  --host-node NODE_ID           指定目标物理机节点（或 WEBADB_NODE，默认 local）
  -f, --format json|table       输出格式（默认 json）
  --compact                     单行紧凑 JSON 输出
  -t, --timeout MS              请求超时毫秒数（默认 30000）
  -q, --quiet                   静默模式（仅输出必要值）
  -h, --help / -v, --version    显示帮助或版本`;

const url = (
  options.get("url") ??
  process.env.WEBADB_URL ??
  "http://127.0.0.1:3000"
).replace(/\/$/, "");
const targetHostNode =
  options.get("host-node") ?? process.env.WEBADB_NODE ?? LOCAL_NODE_ID;
const cliInviteArg = options.get("invite") ?? process.env.WEBADB_INVITE ?? "";
const apiUrl = (path: string) => url + nodeApiPath(targetHostNode, path);

let cliMeshClient: import("../src/lib/mesh/client").MeshTunnelClient | null =
  null;

async function loadCliInvite() {
  const { decodeInviteToken, encodeInviteToken } = await import(
    "../shared/mesh/crypto"
  );
  let invite = cliInviteArg ? decodeInviteToken(cliInviteArg) : null;
  if (!invite) {
    const { readNodesState } = await import("../server/app-cache");
    const saved = await readNodesState<{
      networkId?: string;
      nodeId?: string;
      nodeName?: string;
      inviteSecret?: string;
      relays?: string[];
      keypair?: { publicKeyJwk: JsonWebKey };
    }>("mesh-identity").catch(() => null);
    if (
      saved?.networkId &&
      saved.nodeId &&
      saved.inviteSecret &&
      saved.keypair?.publicKeyJwk &&
      Array.isArray(saved.relays) &&
      saved.relays.length > 0
    ) {
      invite = decodeInviteToken(
        encodeInviteToken({
          v: 1,
          networkId: saved.networkId,
          nodeId: saved.nodeId,
          nodeName: saved.nodeName || saved.nodeId,
          nodePubKey: saved.keypair.publicKeyJwk,
          secret: saved.inviteSecret,
          relays: saved.relays,
        }),
      );
    }
  }
  return invite;
}

async function getCliMeshClient() {
  if (cliMeshClient) return cliMeshClient;
  const invite = await loadCliInvite();
  if (!invite) return null;
  const { MeshTunnelClient } = await import("../src/lib/mesh/client");
  const client = new MeshTunnelClient({ invite, ...await cliMeshIdentity(invite.networkId) });
  await client.connect(Math.min(requestTimeoutMs, 10_000));
  cliMeshClient = client;
  return client;
}

class AmbiguousMeshNodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AmbiguousMeshNodeError";
  }
}

async function resolveMeshPeerId(target: string) {
  const client = await getCliMeshClient();
  if (!client) return null;
  const peers = client.listOnlineNodes();
  let clean = target;
  if (target.startsWith("mesh:")) {
    const rest = target.slice("mesh:".length);
    const sep = rest.indexOf(":");
    if (sep <= 0 || sep >= rest.length - 1) return null;
    const netId = rest.slice(0, sep);
    if (netId !== client.invite.networkId) return null;
    clean = rest.slice(sep + 1);
  }
  // Prefer exact peerId match first
  const exact = peers.find((p) => p.peerId === clean || p.peerId === target);
  if (exact) return { client, peer: exact };
  // Fall back to name matching, rejecting ambiguity
  const byName = peers.filter((p) => p.name === target || p.name === clean);
  if (byName.length === 1) return { client, peer: byName[0]! };
  if (byName.length > 1) {
    throw new AmbiguousMeshNodeError(
      `发现多个名为 "${target}" 的在线节点，请改用精确 peerId：${byName.map((p) => p.peerId).join(", ")}`,
    );
  }
  return null;
}

const format = (options.get("format") ?? "json").toLowerCase();
const quiet = flags.has("quiet");
const compact = flags.has("compact");

const numeric = (value: string | undefined, label: string) => {
  if (!value || !/^-?\d+$/.test(value)) throw new Error(`${label} 需要整数`);
  return Number(value);
};

const requestTimeoutMs = options.has("timeout")
  ? Math.max(1000, numeric(options.get("timeout"), "timeout"))
  : 30_000;

function printJson(data: unknown) {
  if (quiet) return;
  console.log(compact ? JSON.stringify(data) : JSON.stringify(data, null, 2));
}

async function rawFetch(
  targetUrl: string,
  init: RequestInit & { duplex?: "half" } = {},
  timeoutMs = requestTimeoutMs,
) {
  // Tunnel via E2EE Mesh Relay when --host-node targets a Mesh peer
  if (targetHostNode !== LOCAL_NODE_ID) {
    const prefix = `${url}/api/nodes/${encodeURIComponent(targetHostNode)}`;
    if (targetUrl.startsWith(prefix)) {
      const apiPath = targetUrl.slice(prefix.length) || "/";
      let mesh: Awaited<ReturnType<typeof resolveMeshPeerId>> = null;
      try {
        mesh = await resolveMeshPeerId(targetHostNode);
      } catch (err) {
        if (
          err instanceof AmbiguousMeshNodeError ||
          targetHostNode.startsWith("mesh:")
        ) {
          throw err;
        }
        // Relay unavailable before any Mesh request was sent: fall back to HTTP node registry
        mesh = null;
      }
      if (mesh) {
        const headers: Record<string, string> = {};
        if (init.headers) {
          const h = new Headers(init.headers);
          h.forEach((v, k) => {
            headers[k] = v;
          });
        }
        let body: Uint8Array | string | undefined;
        if (typeof init.body === "string") {
          body = init.body;
        } else if (init.body instanceof Uint8Array) {
          body = init.body;
        } else if (init.body instanceof ArrayBuffer) {
          body = new Uint8Array(init.body);
        } else if (
          init.body &&
          typeof (init.body as unknown as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] === "function"
        ) {
          if (Number(headers["content-length"]) > MAX_MESH_BODY_BYTES) {
            throw new Error("通过 Mesh 隧道上传的文件不能超过 11 MiB，请改用直连 HTTP 节点或本机节点");
          }
          const chunks: Buffer[] = [];
          let total = 0;
          for await (const part of init.body as unknown as AsyncIterable<Uint8Array | Buffer>) {
            const buf = Buffer.isBuffer(part) ? part : Buffer.from(part);
            total += buf.byteLength;
            if (total > MAX_MESH_BODY_BYTES) {
              throw new Error(
                "通过 Mesh 隧道上传的文件不能超过 11 MiB，请改用直连 HTTP 节点或本机节点",
              );
            }
            chunks.push(buf);
          }
          body = Buffer.concat(chunks, total);
        }
        const res = await mesh.client.request(mesh.peer.peerId, apiPath, {
          method: init.method ?? "GET",
          headers,
          body,
          timeoutMs,
          signal: init.signal ?? undefined,
        });
        return meshResponse(res);
      }
    }
  }
  try {
    const signal = init.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    return await fetch(targetUrl, {
      ...init,
      signal,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/ECONNREFUSED|Unable to connect|fetch failed/i.test(msg)) {
      throw new Error(
        `无法连接到 WebADB 服务 (${url})，请先启动服务：awsl-webadb serve`,
      );
    }
    throw error;
  }
}

async function request(
  path: string,
  method = "GET",
  body?: object,
  base = "/api/app-sessions",
) {
  const response = await rawFetch(apiUrl(base + path), {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    const error = (await response.json().catch(() => ({}))) as {
      message?: string;
    };
    throw new Error(error.message || `服务返回 ${response.status}`);
  }
  return response;
}

const selector = () => {
  const result: Record<string, string> = {};
  for (const [flag, key] of [
    ["text", "text"],
    ["resource-id", "resourceId"],
    ["description", "description"],
    ["node", "nodeId"],
  ]) {
    if (options.has(flag!)) result[key!] = options.get(flag!)!;
  }
  return result;
};

async function resolveDeviceId(): Promise<string> {
  const specified = options.get("device");
  if (specified) return specified;
  const devices = (await (await request("/devices")).json()) as {
    transportId: string;
  }[];
  if (devices.length !== 1) {
    throw new Error(
      devices.length === 0
        ? "未检测到已授权的 Android 设备"
        : "检测到多台设备，请用 --device 指定 transport ID",
    );
  }
  return devices[0]!.transportId;
}

async function resolveSessionId(input: string | undefined): Promise<string> {
  if (input && /^[a-f0-9-]{36}$/i.test(input)) return input;
  const sessions = (await (await request("")).json()) as SessionSummary[];
  return resolveSessionTarget(input, sessions);
}

const KEY_MAP: Record<string, number> = {
  BACK: 4,
  HOME: 3,
  ENTER: 66,
  TAB: 61,
  ESC: 111,
  DELETE: 67,
  RECENTS: 187,
  VOLUME_UP: 24,
  VOLUME_DOWN: 25,
  POWER: 26,
  SPACE: 62,
};

function parseKeyCode(value: string | undefined) {
  return (
    KEY_MAP[value?.toUpperCase() ?? ""] ?? numeric(value, "KEYCODE")
  );
}

async function runWaitForElement(
  sessionId: string,
  filter: { text?: string; resourceId?: string; description?: string; clickableOnly?: boolean },
  timeoutMs: number,
  intervalMs: number,
) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const payload = (await (
      await request(`/${sessionId}/elements`)
    ).json()) as { elements: ElementNode[] };
    const matched = filterElements(payload.elements ?? [], filter);
    if (matched.length > 0) return matched;
    if (Date.now() >= deadline) {
      throw new Error(`等待元素超时（${timeoutMs}ms）`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

async function main() {
  if (flags.has("version")) {
    console.log(version);
    return;
  }
  if (!command || flags.has("help") || command === "help") {
    console.log(usage);
    return;
  }

  if (command === "serve") {
    if (id)
      throw new Error("serve 不接受位置参数，请使用 --host、--port 等选项");
    const variables: Record<string, string> = {
      host: "HOST",
      port: "PORT",
      "adb-host": "ADB_SERVER_HOST",
      "adb-port": "ADB_SERVER_PORT",
      "static-dir": "STATIC_DIR",
      ffmpeg: "FFMPEG_PATH",
      "data-dir": "WEBADB_DATA_DIR",
      relay: "WEBADB_RELAYS",
      "node-name": "WEBADB_NODE_NAME",
      "node-token": "WEBADB_NODE_TOKEN",
    };
    for (const [key, value] of options) {
      const variable = variables[key];
      if (!variable) throw new Error(`serve 不支持 --${key}`);
      if (key === "port" || key === "adb-port") {
        const port = numeric(value, key);
        if (port < 1 || port > 65535)
          throw new Error(`${key} 应在 1–65535 范围内`);
      }
      process.env[variable] =
        key === "static-dir" || key === "ffmpeg" || key === "data-dir"
          ? resolve(value)
          : value;
    }
    process.env.NODE_ENV ??= "production";
    await import("../server/index");
    return;
  }

  if (command === "relay") {
    if (id) throw new Error("relay 不接受位置参数，请使用 --host、--port 等选项");
    const host = options.get("host") ?? "0.0.0.0";
    const port = options.has("port") ? numeric(options.get("port")!, "port") : 8787;
    if (port < 1 || port > 65535) throw new Error("port 应在 1–65535 范围内");
    const staticDir = options.get("static-dir")
      ? resolve(options.get("static-dir")!)
      : undefined;
    const trustedProxies = options.has("trusted-proxies")
      ? options
          .get("trusted-proxies")!
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const { createRelayServer } = await import("../server/relay");
    const relay = createRelayServer({ host, port, staticDir, trustedProxies });
    const bound = await relay.listen();
    console.log(`WebADB relay ready at http://${bound.host}:${bound.port}`);
    return;
  }

  if (command === "nodes") {
    type CliNodeRow = {
      id: string;
      name: string;
      status: string;
      deviceCount?: number;
      channels?: Array<{ label: string; status: string; latencyMs?: number }>;
    };
    const list: CliNodeRow[] = [];
    try {
      const res = await rawFetch(`${url}/api/nodes`);
      if (res.ok) {
        const localList = (await res.json()) as CliNodeRow[];
        list.push(...localList.filter((n) => n.status === "online" || n.id === LOCAL_NODE_ID));
      }
    } catch {}
    const mesh = await getCliMeshClient().catch(() => null);
    if (mesh) {
      const peers = mesh.listOnlineNodes();
      const probed = await Promise.all(
        peers.map(async (peer): Promise<CliNodeRow> => {
          const started = Date.now();
          try {
            const h = await mesh.request(peer.peerId, "/api/health");
            const rtt = Date.now() - started;
            const data = h.json<{ status?: string; deviceCount?: number }>();
            return {
              id: peer.peerId,
              name: peer.name,
              status: data.status === "ok" ? "online" : "offline",
              deviceCount: data.deviceCount,
              channels: [
                {
                  label: "Relay",
                  status: data.status === "ok" ? "online" : "offline",
                  latencyMs: rtt,
                },
              ],
            };
          } catch {
            return {
              id: peer.peerId,
              name: peer.name,
              status: "offline",
              channels: [{ label: "Relay", status: "offline" }],
            };
          }
        }),
      );
      for (const row of probed) {
        if (!list.some((existing) => existing.id === row.id)) {
          list.push(row);
        }
      }
    }
    if (format === "table") {
      console.log(
        formatTable(
          ["ID", "名称", "状态", "设备数", "通道延迟"],
          list.map((n) => [
            n.id,
            n.name,
            n.status,
            String(n.deviceCount ?? "-"),
            (n.channels ?? [])
              .map((c) =>
                c.status === "online" && typeof c.latencyMs === "number"
                  ? `${c.label}:${c.latencyMs}ms`
                  : `${c.label}:offline`,
              )
              .join(" "),
          ]),
        ),
      );
      return;
    }
    printJson(list);
    return;
  }

  if (command === "join") {
    let inviteToken = id ?? "";
    const code = options.get("code")?.trim().toUpperCase();
    if (code) {
      const relayBase = (inviteToken || url).replace(/\/+$/, "");
      const reachRes = await rawFetch(
        `${relayBase}/reach/${encodeURIComponent(code)}`,
      );
      const reachData = (await reachRes.json().catch(() => ({}))) as {
        invite?: string;
        message?: string;
      };
      if (!reachRes.ok || !reachData.invite) {
        throw new Error(reachData.message || "短码无效或已过期");
      }
      inviteToken = reachData.invite;
    }
    if (!inviteToken) {
      throw new Error(
        "用法：awsl-webadb join <webadb-invite:...> 或 awsl-webadb join <relay-url> --code <短码>",
      );
    }
    let res: Response | null = null;
    try {
      res = await rawFetch(`${url}/api/mesh/join`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ invite: inviteToken }),
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!/无法连接到 WebADB 服务|ECONNREFUSED|Unable to connect|fetch failed/i.test(msg)) {
        throw error;
      }
    }
    if (res) {
      const data = (await res.json().catch(() => null)) as {
        message?: string;
        networkId?: string;
        nodeId?: string;
      } | null;
      if (!res.ok) {
        throw new Error(data?.message || `加入失败 (${res.status})`);
      }
      if (!data || typeof data.networkId !== "string" || typeof data.nodeId !== "string") {
        throw new Error(`目标地址 ${url} 未返回有效的 WebADB Mesh 节点状态`);
      }
      printJson(data);
      return;
    }
    const { createMeshAgent } = await import("../server/mesh/agent");
    const agent = createMeshAgent({
      adbHost: process.env.ADB_SERVER_HOST ?? "127.0.0.1",
      adbPort: Number.parseInt(process.env.ADB_SERVER_PORT ?? "5037", 10),
      localWebOrigin: url,
    });
    const status = await agent.joinNetwork(inviteToken);
    agent.close();
    printJson(status);
    return;
  }

  if (command === "approve" || command === "reject") {
    if (!id) throw new Error(`用法：awsl-webadb ${command} <peerId>`);
    const res = await rawFetch(
      `${url}/api/mesh/knocks/${encodeURIComponent(id)}/${command}`,
      { method: "POST" },
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(
        (data as { message?: string }).message || `操作失败 (${res.status})`,
      );
    }
    printJson(data);
    return;
  }

  if (command === "adb") {
    const sub = id || "status";
    if (sub === "status") {
      const res = await rawFetch(apiUrl("/api/adb/status"));
      if (!res.ok) throw new Error(`服务返回 ${res.status}`);
      printJson(await res.json());
      return;
    }
    if (
      sub === "install" ||
      sub === "start" ||
      sub === "upgrade" ||
      sub === "uninstall"
    ) {
      const res = await rawFetch(
        apiUrl(`/api/adb/${sub}`),
        { method: "POST" },
        180_000,
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(
          (data as { message?: string }).message || `服务返回 ${res.status}`,
        );
      }
      printJson(data);
      return;
    }
    throw new Error("adb 子命令仅支持 status | install | start | upgrade | uninstall");
  }

  if (command === "health") {
    const data = await (await request("", "GET", undefined, "/api/health")).json();
    printJson(data);
    return;
  }

  if (command === "update-node") {
    const tarballUrl = options.get("tarball-url")?.trim() || undefined;
    const restart = !flags.has("no-restart");
    const res = await rawFetch(
      apiUrl("/api/node/update"),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tarballUrl, restart }),
      },
      NODE_UPDATE_TIMEOUT_MS,
    );
    const data = (await res.json().catch(() => ({}))) as { message?: string };
    if (!res.ok) {
      throw new Error(data.message || `更新节点失败 (${res.status})`);
    }
    printJson(data);
    return;
  }

  if (command === "p2p-debug") {
    const invite = await loadCliInvite();
    if (!invite) {
      throw new Error(
        "未找到 Mesh 网络配置，请先运行 awsl-webadb join <invite> 或传入 --invite",
      );
    }
    const { runP2pDebug } = await import("./p2p-debug");
    const report = await runP2pDebug({
      invite,
      targetHostNode,
      timeoutMs: Math.min(requestTimeoutMs, 12_000),
    });
    if (format === "table") {
      console.log(`Relay: ${report.relayUrl}\n`);
      console.log(
        formatTable(
          ["STUN 域名", "解析 IP", "Fake-IP"],
          report.stunDns.map((s) => [
            s.host,
            s.address ?? s.error ?? "-",
            s.isFakeIp ? "是 (需放行)" : "否",
          ]),
        ),
      );
      console.log("");
      console.log(
        formatTable(
          ["节点", "P2P", "P2P RTT", "Relay RTT", "ICE 状态"],
          report.peers.map((p) => [
            `${p.name} (${p.peerId})`,
            p.p2pOk ? "直连成功" : "仅 Relay",
            typeof p.p2pRttMs === "number" ? `${p.p2pRttMs}ms` : "-",
            typeof p.relayRttMs === "number" ? `${p.relayRttMs}ms` : "-",
            p.iceStates.join(" -> ") || "-",
          ]),
        ),
      );
      if (report.recommendations.length > 0) {
        console.log("\n建议：");
        for (const rec of report.recommendations) console.log(`- ${rec}`);
      }
      process.exit(0);
    }
    printJson(report);
    process.exit(0);
  }

  if (command === "doctor") {
    const report: Record<string, unknown> = {
      cliVersion: version,
      serverUrl: url,
      server: { ok: false },
      devices: [],
      ffmpeg: { ok: false },
    };
    try {
      const health = await (
        await request("", "GET", undefined, "/api/health")
      ).json();
      report.server = { ok: true, ...(health as object) };
      report.devices = await (await request("/devices")).json();
    } catch (error) {
      report.server = {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    const ff = spawnSync(process.env.FFMPEG_PATH || "ffmpeg", ["-version"], {
      encoding: "utf8",
      timeout: 3000,
    });
    if (ff.status === 0) {
      report.ffmpeg = {
        ok: true,
        version: ff.stdout.split(/\r?\n/)[0] ?? "",
      };
    } else {
      report.ffmpeg = { ok: false, error: "未找到 ffmpeg（媒体推流需要）" };
    }
    printJson(report);
    return;
  }

  if (command === "pair") {
    const code = values[0];
    if (!id || !code) throw new Error("pair 用法：awsl-webadb pair HOST:PORT CODE");
    const data = await (
      await request("/pair", "POST", { address: id, code }, "/api/device")
    ).json();
    printJson(data);
    return;
  }

  if (
    ["remembered", "remember", "connect", "disconnect", "forget"].includes(
      command,
    )
  ) {
    const list = command === "remembered";
    if (!list && !id) throw new Error("请指定 HOST:PORT");
    const data = await (
      await request(
        list ? "" : "/" + command,
        list ? "GET" : "POST",
        list ? undefined : { address: id },
        "/api/connections",
      )
    ).json();
    if (list && format === "table" && Array.isArray(data)) {
      console.log(
        formatTable(
          ["ADDRESS", "STATE"],
          data.map((d: RememberedDevice) => [d.address, d.state]),
        ),
      );
      return;
    }
    printJson(data);
    return;
  }

  if (command === "devices") {
    const data = (await (await request("/devices")).json()) as Array<
      Record<string, unknown>
    >;
    if (format === "table") {
      console.log(
        formatTable(
          ["ID", "SERIAL", "MODEL", "STATE"],
          data.map((d) => [
            String(d.transportId ?? ""),
            String(d.serial ?? ""),
            String(d.model ?? "—"),
            String(d.state ?? "device"),
          ]),
        ),
      );
      return;
    }
    printJson(data);
    return;
  }

  if (command === "info") {
    const query = options.has("device")
      ? `?transportId=${encodeURIComponent(options.get("device")!)}`
      : "";
    const data = await (
      await request(`/info${query}`, "GET", undefined, "/api/device")
    ).json();
    printJson(data);
    return;
  }

  if (command === "control") {
    if (!id) throw new Error("control 需要动作名，例如 home、back、wake、vol-up");
    const data = await (
      await request(
        "/control",
        "POST",
        { action: id, transportId: options.get("device") },
        "/api/device",
      )
    ).json();
    printJson(data);
    return;
  }

  if (command === "stop") {
    if (!id) throw new Error("stop 需要应用包名");
    const data = await (
      await request(
        "/stop-app",
        "POST",
        {
          packageName: id,
          userId: parseUserId(options.get("user") ?? 0),
          transportId: options.get("device"),
        },
        "/api/device",
      )
    ).json();
    printJson(data);
    return;
  }

  if (command === "screen-capture") {
    const output = options.get("output") ?? id;
    if (!output) throw new Error("screen-capture 需要 --output screen.png");
    const query = options.has("device")
      ? `?transportId=${encodeURIComponent(options.get("device")!)}`
      : "";
    const response = await request(
      `/screenshot${query}`,
      "GET",
      undefined,
      "/api/device",
    );
    await writeFile(output, new Uint8Array(await response.arrayBuffer()));
    printJson({ path: resolve(output) });
    return;
  }

  if (command === "shell") {
    const cmdParts = id ? [id, ...values] : [];
    if (!cmdParts.length) throw new Error("shell 需要要执行的命令");
    const data = (await (
      await request(
        "/shell",
        "POST",
        {
          command: cmdParts.length === 1 ? cmdParts[0] : cmdParts,
          transportId: options.get("device"),
        },
        "/api/device",
      )
    ).json()) as { stdout: string };
    if (format === "plain" || quiet) {
      process.stdout.write(data.stdout);
      return;
    }
    printJson(data);
    return;
  }

  if (command === "ls") {
    const params = new URLSearchParams();
    if (options.has("device")) params.set("transportId", options.get("device")!);
    if (id) params.set("path", id);
    const data = (await (
      await request(`/files?${params}`, "GET", undefined, "/api/device")
    ).json()) as {
      path: string;
      entries: Array<{ name: string; type: string; size: number; mtime: number }>;
    };
    if (format === "table") {
      console.log(
        formatTable(
          ["TYPE", "SIZE", "NAME"],
          data.entries.map((e) => [
            e.type === "directory" ? "DIR" : "FILE",
            e.type === "directory" ? "-" : String(e.size),
            e.name,
          ]),
        ),
      );
      return;
    }
    printJson(data);
    return;
  }

  if (command === "pull") {
    if (!id) throw new Error("pull 需要设备上的远程文件路径");
    const output = options.get("output") ?? values[0] ?? basename(id);
    const params = new URLSearchParams({ path: id });
    if (options.has("device")) params.set("transportId", options.get("device")!);
    const response = await request(
      `/files/download?${params}`,
      "GET",
      undefined,
      "/api/device",
    );
    if (!response.body) throw new Error("下载响应缺少文件流");
    const temporary = resolve(dirname(output), `.${crypto.randomUUID()}.part`);
    try {
      const input = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream);
      await pipeline(input, createWriteStream(temporary, { flags: "wx", mode: 0o600 }));
      await rename(temporary, output);
    } finally {
      await rm(temporary, { force: true });
    }
    printJson({ remote: id, path: resolve(output) });
    return;
  }

  if (command === "push") {
    const remote = values[0];
    if (!id || !remote) throw new Error("push 用法：awsl-webadb push LOCAL REMOTE");
    const localPath = resolve(id);
    const info = await stat(localPath);
    if (!info.isFile()) throw new Error("本地路径不是文件");
    const params = new URLSearchParams({ path: remote });
    if (options.has("device")) params.set("transportId", options.get("device")!);
    const stream = createReadStream(localPath);
    try {
      const response = await rawFetch(
        apiUrl(`/api/device/files/upload?${params}`),
        {
          method: "POST",
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(info.size),
          },
          body: stream as unknown as BodyInit,
          duplex: "half",
        },
        Math.max(requestTimeoutMs, 120_000),
      );
      const data = await response.json();
      if (!response.ok) {
        throw new Error(
          (data as { message?: string }).message || `服务返回 ${response.status}`,
        );
      }
      printJson(data);
    } finally {
      stream.destroy();
    }
    return;
  }

  if (command === "apps" || command === "users") {
    const transportId = await resolveDeviceId();
    const params = new URLSearchParams({ transportId });
    if (options.has("user"))
      params.set("userId", String(parseUserId(options.get("user"))));
    const response = await rawFetch(apiUrl(`/api/${command}?${params}`));
    const data = (await response.json()) as Record<string, unknown>;
    if (!response.ok)
      throw new Error(
        (data.message as string) || `服务返回 ${response.status}`,
      );
    if (command === "apps") {
      let list = (data.apps as Array<Record<string, unknown>>) ?? [];
      const userOnly = flags.has("user-only");
      if (userOnly) {
        list = list.filter((a) => !a.system);
      }
      const search = options.get("search")?.toLowerCase();
      if (search) {
        list = list.filter(
          (a) =>
            String(a.name ?? "").toLowerCase().includes(search) ||
            String(a.packageName ?? "").toLowerCase().includes(search),
        );
      }
      if (format === "table") {
        console.log(
          formatTable(
            ["USER", "PACKAGE", "NAME", "SYSTEM"],
            list.map((a) => [
              String(a.userId ?? 0),
              String(a.packageName ?? ""),
              String(a.name ?? ""),
              a.system ? "yes" : "no",
            ]),
          ),
        );
        return;
      }
      printJson(search || userOnly ? { ...data, apps: list } : data);
      return;
    }
    if (format === "table" && Array.isArray(data.users)) {
      console.log(
        formatTable(
          ["ID", "NAME", "RUNNING"],
          (data.users as Array<Record<string, unknown>>).map((u) => [
            String(u.id ?? ""),
            String(u.name ?? ""),
            u.running ? "yes" : "no",
          ]),
        ),
      );
      return;
    }
    printJson(data);
    return;
  }

  if (command === "sessions") {
    const data = (await (await request("")).json()) as SessionSummary[];
    if (format === "table") {
      console.log(
        formatTable(
          ["ID", "DEVICE", "USER", "PACKAGE", "SIZE", "MINIMIZED"],
          data.map((s) => [
            s.id.slice(0, 8),
            s.transportId,
            s.userId,
            s.packageName,
            `${s.width ?? "?"}x${s.height ?? "?"}`,
            s.minimized ? "yes" : "no",
          ]),
        ),
      );
      return;
    }
    printJson(data);
    return;
  }

  if (command === "open") {
    if (!id) throw new Error("open 需要应用包名");
    const body = {
      packageName: id,
      userId: parseUserId(options.get("user") ?? 0),
      transportId: options.get("device"),
      width: options.has("width")
        ? numeric(options.get("width"), "width")
        : undefined,
      height: options.has("height")
        ? numeric(options.get("height"), "height")
        : undefined,
    };
    const data = (await (await request("", "POST", body)).json()) as {
      id?: string;
    };
    if (quiet && data.id) {
      console.log(data.id);
      return;
    }
    printJson(data);
    return;
  }

  if (command === "camera") {
    const query = options.has("device")
      ? `?transportId=${encodeURIComponent(options.get("device")!)}`
      : "";
    const operation = id || "status";
    const read = async (response: Response) => {
      if (!response.ok)
        throw new Error(
          ((await response.json().catch(() => ({}))) as { message?: string })
            .message || `服务返回 ${response.status}`,
        );
      return response.json();
    };
    let result: unknown;
    if (operation === "start") {
      const input = values[0];
      if (!input)
        throw new Error("camera start 需要图片、视频文件路径或媒体链接");
      const kind = options.get("kind") || "auto";
      const aspect = cameraFormat(options.get("aspect")).value;
      if (!["auto", "image", "video", "stream"].includes(kind))
        throw new Error("kind 应为 auto、image、video 或 stream");
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) {
        if (kind === "auto")
          throw new Error("媒体链接必须用 --kind image|video|stream 指明类型");
        result = await read(
          await rawFetch(apiUrl(`/api/system-camera/url${query}`), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: input, kind, aspect }),
          }),
        );
      } else {
        const path = resolve(input);
        const info = await stat(path);
        if (!info.isFile()) throw new Error("需要本地图片或视频文件");
        const fileKind =
          kind === "auto"
            ? /\.(png|jpe?g|gif|webp|avif|bmp|heic)$/i.test(path)
              ? "image"
              : "video"
            : kind;
        if (fileKind !== "image" && fileKind !== "video")
          throw new Error("本地文件类型应为 image 或 video");
        const params = new URLSearchParams({
          kind: fileKind,
          aspect,
          name: path.split(/[\\/]/).at(-1)!,
        });
        if (options.has("device"))
          params.set("transportId", options.get("device")!);
        const stream = createReadStream(path);
        try {
          result = await read(
            await rawFetch(
              apiUrl(`/api/system-camera/file?${params}`),
              {
                method: "POST",
                headers: {
                  "Content-Type": "application/octet-stream",
                  "Content-Length": String(info.size),
                },
                body: stream as unknown as BodyInit,
                duplex: "half",
              },
              Math.max(requestTimeoutMs, 120_000),
            ),
          );
        } finally {
          stream.destroy();
        }
      }
      printJson({ background: true, camera: result });
    } else {
      if (!["status", "pause", "resume", "stop"].includes(operation))
        throw new Error("camera 支持 start、status、pause、resume、stop");
      const pause = operation === "pause" || operation === "resume";
      result = await read(
        await rawFetch(
          apiUrl(`/api/system-camera${pause ? "/pause" : ""}${query}`),
          {
            method: pause ? "POST" : operation === "stop" ? "DELETE" : "GET",
            headers: { "Content-Type": "application/json" },
            body: pause
              ? JSON.stringify({ paused: operation === "pause" })
              : undefined,
          },
        ),
      );
      printJson(result);
    }
    return;
  }

  const sessionCommands = new Set([
    "screenshot",
    "xml",
    "elements",
    "wait",
    "close",
    "resize",
    "focus",
    "minimize",
    "restart",
    "keyboard",
    "tap",
    "long-press",
    "swipe",
    "scroll",
    "click",
    "text",
    "insert",
    "key",
    "batch",
  ]);
  if (!sessionCommands.has(command)) {
    throw new Error(`未知命令：${command}\n${usage}`);
  }

  const sessionId = await resolveSessionId(id);
  const path = `/${sessionId}`;

  if (command === "screenshot" || command === "xml") {
    const output = options.get("output");
    if (!output && command === "screenshot")
      throw new Error("截图需要 --output app.jpg");
    const suffix =
      command === "screenshot" ? "/screenshot" : "/elements?format=xml";
    const blob = await fetchSessionExport(
      apiUrl("/api/app-sessions" + path + suffix),
      command,
      (target, init) => rawFetch(target, init),
    );
    if (output) {
      await writeFile(output, new Uint8Array(await blob.arrayBuffer()));
      printJson({ path: resolve(output) });
    } else {
      process.stdout.write(await blob.text());
    }
    return;
  }

  if (command === "elements") {
    const raw = (
      (await (await request(path + "/elements")).json()) as {
        elements: ElementNode[];
      }
    ).elements;
    const filtered = filterElements(raw, {
      text: options.get("text"),
      resourceId: options.get("resource-id"),
      description: options.get("description"),
      clickableOnly: flags.has("clickable"),
    });
    if (format === "table") {
      console.log(
        formatTable(
          ["NODE", "TEXT", "RESOURCE_ID", "DESC", "CLICK"],
          filtered.map((n) => [
            String(n.nodeId ?? ""),
            String(n.text ?? "").slice(0, 32),
            String(n.resourceId ?? ""),
            String(n.description ?? "").slice(0, 24),
            n.clickable ? "yes" : "no",
          ]),
        ),
      );
      return;
    }
    printJson(filtered);
    return;
  }

  if (command === "wait") {
    const filter = {
      text: options.get("text"),
      resourceId: options.get("resource-id"),
      description: options.get("description"),
      clickableOnly: flags.has("clickable"),
    };
    if (!filter.text && !filter.resourceId && !filter.description) {
      throw new Error("wait 需要 --text、--resource-id 或 --description");
    }
    const timeoutMs = options.has("timeout")
      ? numeric(options.get("timeout"), "timeout")
      : 10_000;
    const intervalMs = options.has("interval")
      ? Math.max(100, numeric(options.get("interval"), "interval"))
      : 400;
    const matched = await runWaitForElement(
      sessionId,
      filter,
      timeoutMs,
      intervalMs,
    );
    printJson(matched);
    return;
  }

  if (command === "close") {
    printJson(await (await request(path, "DELETE")).json());
    return;
  }

  if (command === "resize") {
    const width = numeric(values[0], "WIDTH");
    const height = numeric(values[1], "HEIGHT");
    printJson(await (await request(path, "PATCH", { width, height })).json());
    return;
  }

  if (command === "focus" || command === "minimize" || command === "restart") {
    const patch =
      command === "focus"
        ? { focus: true }
        : command === "minimize"
          ? { minimized: true }
          : { restart: true };
    printJson(await (await request(path, "PATCH", patch)).json());
    return;
  }

  if (command === "keyboard") {
    const mode = values[0]?.toLowerCase();
    if (mode !== "on" && mode !== "off") {
      throw new Error("keyboard 用法：awsl-webadb keyboard SESSION on|off");
    }
    printJson(
      await (
        await request(path, "PATCH", { nativeKeyboard: mode === "on" })
      ).json(),
    );
    return;
  }

  if (command === "batch") {
    const source = flags.has("stdin") || !values[0]
      ? await new Promise<string>((resolveStdin, rejectStdin) => {
          const chunks: Buffer[] = [];
          process.stdin.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
          process.stdin.on("end", () =>
            resolveStdin(Buffer.concat(chunks).toString("utf8")),
          );
          process.stdin.on("error", rejectStdin);
        })
      : await readFile(resolve(values[0]), "utf8");
    const steps = JSON.parse(source) as Array<Record<string, unknown>>;
    if (!Array.isArray(steps)) throw new Error("batch 输入应为 JSON 步骤数组");
    const results: Array<Record<string, unknown>> = [];
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!;
      const type = String(step.type ?? "");
      if (type === "sleep") {
        const ms = Math.max(0, Number(step.ms ?? 300));
        await new Promise((r) => setTimeout(r, ms));
        results.push({ step: i, type, ok: true });
      } else if (type === "wait") {
        const matched = await runWaitForElement(
          sessionId,
          {
            text: step.text ? String(step.text) : undefined,
            resourceId: step.resourceId ? String(step.resourceId) : undefined,
            description: step.description ? String(step.description) : undefined,
          },
          Number(step.timeout ?? 10_000),
          Number(step.interval ?? 400),
        );
        results.push({ step: i, type, ok: true, count: matched.length });
      } else if (type === "screenshot") {
        const output = String(step.output ?? `step-${i}.jpg`);
        const blob = await fetchSessionExport(
          apiUrl("/api/app-sessions" + path + "/screenshot"),
          "screenshot",
          (target, init) => rawFetch(target, init),
        );
        await writeFile(output, new Uint8Array(await blob.arrayBuffer()));
        results.push({ step: i, type, ok: true, path: resolve(output) });
      } else {
        const payload =
          type === "click"
            ? { ...step, type: "clickElement" }
            : type === "text"
              ? { ...step, type: "setText" }
              : type === "insert"
                ? { ...step, type: "insertText" }
                : type === "key" && typeof step.key === "string"
                  ? { type: "key", keyCode: parseKeyCode(step.key) }
                  : step;
        await request(path + "/action", "POST", payload);
        results.push({ step: i, type, ok: true });
      }
    }
    printJson({ ok: true, steps: results });
    return;
  }

  let action: object;
  if (command === "tap") {
    action = {
      type: "tap",
      x: numeric(values[0], "X"),
      y: numeric(values[1], "Y"),
    };
  } else if (command === "long-press") {
    action = {
      type: "longPress",
      x: numeric(values[0], "X"),
      y: numeric(values[1], "Y"),
      duration: options.has("duration")
        ? numeric(options.get("duration"), "duration")
        : 600,
    };
  } else if (command === "swipe") {
    action = {
      type: "swipe",
      x: numeric(values[0], "X"),
      y: numeric(values[1], "Y"),
      endX: numeric(values[2], "END_X"),
      endY: numeric(values[3], "END_Y"),
      duration: options.has("duration")
        ? numeric(options.get("duration"), "duration")
        : 300,
    };
  } else if (command === "scroll") {
    action = {
      type: "scroll",
      direction: values[0] ?? "up",
      duration: options.has("duration")
        ? numeric(options.get("duration"), "duration")
        : 300,
    };
  } else if (command === "click") {
    action = { type: "clickElement", ...selector() };
  } else if (command === "text" || command === "insert") {
    if (values[0] === undefined) throw new Error(`${command} 需要输入内容`);
    action = {
      type: command === "insert" ? "insertText" : "setText",
      value: values[0],
      ...selector(),
    };
  } else if (command === "key") {
    action = {
      type: "key",
      keyCode: parseKeyCode(values[0]),
    };
  } else {
    throw new Error(`未知命令：${command}\n${usage}`);
  }

  printJson(await (await request(path + "/action", "POST", action)).json());
}

function closeCliMeshClient() {
  if (cliMeshClient) {
    cliMeshClient.close();
    cliMeshClient = null;
    if (command !== "serve" && command !== "relay") {
      process.exit(typeof process.exitCode === "number" ? process.exitCode : 0);
    }
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  closeCliMeshClient();
}
