import { createHash } from "node:crypto";
import net from "node:net";
import { hostname } from "node:os";
import WebSocket from "ws";
import {
  RTCPeerConnection,
  RTCSessionDescription,
  type RTCDataChannel,
} from "werift";

import {
  EncryptedChannel,
  decodeInviteToken,
  deriveSessionKey,
  encodeInviteToken,
  generateEcdhKeypair,
  randomId,
  signHandshakeAckProof,
  verifyInviteProof,
  type ExportedKeypair,
} from "../../shared/mesh/crypto";
import {
  MeshRoster,
  deriveSasCode,
  generateSigningKeypair,
  signRosterRecord,
  type RosterMember,
  type SignedRosterRecord,
} from "../../shared/mesh/roster";
import {
  DEFAULT_ICE_SERVERS,
  MAX_CTRL_REASSEMBLY_BYTES,
  ControlBuffer,
  waitForCapacity,
  MAX_MESH_TIMEOUT_MS,
  MAX_RELAYS,
  MAX_MESH_BODY_BYTES,
  MUX_FLAG_CLOSE,
  MUX_FLAG_DATA,
  MUX_FLAG_OPEN,
  MUX_KIND_ADB,
  MUX_KIND_CTRL,
  MUX_KIND_PING,
  decodeMuxFrame,
  decodeRelayPacket,
  encodeMuxFrame,
  encodeRelayPacket,
  normalizeRelayUrl,
  relayWsEndpoint,
  type RelayControlMessage,
  type RtcSignalPayload,
  type TunnelHttpRequest,
  type TunnelHttpResponse,
} from "../../shared/mesh/protocol";
import { readNodesStateStrict, writeNodesState } from "../app-cache";

export interface MeshNodeIdentity {
  networkId: string;
  nodeId: string;
  nodeName: string;
  keypair: ExportedKeypair;
  signingKeypair: ExportedKeypair;
  inviteSecret: string;
  relays: string[];
  rosterRecords?: SignedRosterRecord[];
}

export interface PendingKnockSummary {
  peerId: string;
  name: string;
  sasCode: string;
  expiresAt: number;
}

export interface MeshAgentStatus {
  nodeId: string;
  nodeName: string;
  networkId: string;
  relays: Array<{
    url: string;
    status: "connected" | "connecting" | "offline";
    rttMs?: number;
  }>;
  clients: Array<{
    peerId: string;
    path: "p2p" | "relayed";
    adbStreams: number;
  }>;
  members: RosterMember[];
  pendingKnocks: PendingKnockSummary[];
  inviteToken: string | null;
  connectedClients: number;
}

interface PendingKnock extends PendingKnockSummary {
  relayUrl: string;
  pubKey: JsonWebKey;
}

interface ClientSession {
  memberId: string;
  peerId: string;
  relayUrl: string;
  channel: EncryptedChannel;
  p2pChannel: EncryptedChannel;
  rtcPc?: RTCPeerConnection;
  rtcDc?: RTCDataChannel;
  activePath: "relayed" | "p2p";
  adbStreams: Map<number, net.Socket>;
  adbStreamVia: Map<number, "p2p" | "relayed">;
  sendChain: Promise<unknown>;
  ctrlSendChain: Promise<unknown>;
  requests: number;
  writes: Promise<void>;
  abort: AbortController;
  recvChain: Promise<unknown>;
  p2pRecvChain: Promise<unknown>;
  control: Record<"p2p" | "relayed", ControlBuffer>;
}

function isUsableIceCandidate(line: string): boolean {
  // Format: [a=]candidate:<foundation> <component> <proto> <priority> <ip> <port> ...
  const parts = line.trim().split(/\s+/);
  const ip = parts[4];
  if (!ip) return true;
  // Filter Clash/Surge TUN fake-IP range (198.18.0.0/15), link-local (169.254/16),
  // and vmnet/OrbStack network-zero addresses (*.0)
  if (/^198\.1[89]\./.test(ip)) return false;
  if (/^169\.254\./.test(ip)) return false;
  if (/^\d+\.\d+\.\d+\.0$/.test(ip)) return false;
  return true;
}

function filterAnswerSdp(sdp: string): string {
  return sdp
    .split(/\r?\n/)
    .filter((line) => !line.startsWith("a=candidate:") || isUsableIceCandidate(line))
    .join("\r\n");
}

const MAX_ADB_STREAMS_PER_CLIENT = 32;
const MAX_TCP_QUEUE_BYTES = 16 * 1024 * 1024;
const DEFAULT_HTTP_TIMEOUT_MS = 25_000;
const MIN_HTTP_TIMEOUT_MS = 1_000;
const MAX_MISSED_PONGS = 3;

export function createMeshAgent(options: {
  adbHost: string;
  adbPort: number;
  localWebOrigin: string;
  localNodeToken?: string;
  initialRelays?: string[];
  nodeName?: string;
  stateKey?: string;
}) {
  const stateKey = options.stateKey ?? "mesh-identity";
  const defaultName =
    options.nodeName?.trim() ||
    process.env.WEBADB_NODE_NAME?.trim() ||
    hostname() ||
    "webadb-node";

  let identity: MeshNodeIdentity | null = null;
  let identityPromise: Promise<MeshNodeIdentity> | null = null;
  let roster: MeshRoster | null = null;
  let closed = false;
  let networkEpoch = 0;

  const MAX_PENDING_KNOCKS = 16;
  const KNOCK_TTL_MS = 2 * 60 * 1000;
  const pendingKnocks = new Map<string, PendingKnock>();

  function pruneKnocks() {
    const now = Date.now();
    for (const [peerId, knock] of pendingKnocks) {
      if (knock.expiresAt <= now) pendingKnocks.delete(peerId);
    }
  }

  const relaySockets = new Map<
    string,
    {
      ws: WebSocket | null;
      status: "connected" | "connecting" | "offline";
      rttMs?: number;
      pingTimer: ReturnType<typeof setInterval> | null;
      retryTimer: ReturnType<typeof setTimeout> | null;
      attempt: number;
      missedPongs: number;
    }
  >();
  const sessions = new Map<string, ClientSession>();
  const peerHandshakeSeq = new Map<string, symbol>();

  async function ensureIdentity(): Promise<MeshNodeIdentity> {
    if (identity) return identity;
    if (!identityPromise) {
      identityPromise = (async () => {
        // Propagate non-ENOENT I/O and parse errors rather than overwriting an existing identity file.
        const saved = await readNodesStateStrict<Partial<MeshNodeIdentity>>(stateKey);
        const envRelays = (options.initialRelays ?? [])
          .map(normalizeRelayUrl)
          .filter((u): u is string => Boolean(u))
          .slice(0, MAX_RELAYS);

        if (
          saved &&
          typeof saved.networkId === "string" &&
          typeof saved.nodeId === "string" &&
          typeof saved.inviteSecret === "string" &&
          saved.keypair?.publicKeyJwk &&
          saved.keypair?.privateKeyJwk
        ) {
          const mergedRelays = Array.from(
            new Set([
              ...envRelays,
              ...(Array.isArray(saved.relays) ? saved.relays : [])
                .map((r) => (typeof r === "string" ? normalizeRelayUrl(r) : null))
                .filter((u): u is string => Boolean(u)),
            ]),
          ).slice(0, MAX_RELAYS);
          const signingKeypair =
            saved.signingKeypair?.publicKeyJwk && saved.signingKeypair?.privateKeyJwk
              ? saved.signingKeypair
              : await generateSigningKeypair();
          const candidate: MeshNodeIdentity = {
            networkId: saved.networkId,
            nodeId: saved.nodeId,
            nodeName:
              typeof saved.nodeName === "string" && saved.nodeName.trim()
                ? saved.nodeName.trim()
                : defaultName,
            keypair: saved.keypair,
            signingKeypair,
            inviteSecret: saved.inviteSecret,
            relays: mergedRelays,
            rosterRecords: Array.isArray(saved.rosterRecords)
              ? saved.rosterRecords
              : [],
          };
          const candidateRoster = new MeshRoster(candidate.networkId);
          for (const rec of candidate.rosterRecords ?? []) {
            await candidateRoster.apply(rec);
          }
          if (!saved.signingKeypair?.publicKeyJwk) {
            await writeNodesState(candidate, stateKey);
          }
          identity = candidate;
          roster = candidateRoster;
          return identity;
        }

        const candidate: MeshNodeIdentity = {
          networkId: `net-${randomId(10)}`,
          nodeId: `node-${randomId(6)}`,
          nodeName: defaultName,
          keypair: await generateEcdhKeypair(),
          signingKeypair: await generateSigningKeypair(),
          inviteSecret: randomId(24),
          relays: envRelays,
          rosterRecords: [],
        };
        const candidateRoster = new MeshRoster(candidate.networkId);
        await writeNodesState(candidate, stateKey);
        identity = candidate;
        roster = candidateRoster;
        return identity;
      })().finally(() => {
        identityPromise = null;
      });
    }
    return identityPromise;
  }

  function destroySession(peerId: string) {
    const session = sessions.get(peerId);
    if (!session) return;
    sessions.delete(peerId);
    session.abort.abort();
    session.control.p2p.reset();
    session.control.relayed.reset();
    try {
      session.rtcDc?.close();
    } catch {}
    try {
      void session.rtcPc?.close();
    } catch {}
    for (const sock of session.adbStreams.values()) {
      sock.destroy();
    }
    session.adbStreams.clear();
    session.adbStreamVia.clear();
  }

  function sendEncryptedFrame(
    session: ClientSession,
    streamId: number,
    flags: number,
    kind: number,
    payload: Uint8Array,
    forceVia?: "p2p" | "relayed",
  ): Promise<void> {
    const mux = encodeMuxFrame({ streamId, flags, kind, payload });
    const task = session.sendChain.then(async () => {
      const dc = session.rtcDc;
      if (forceVia !== "relayed" && dc?.readyState === "open" && mux.byteLength <= 16_000) {
        await waitForCapacity(dc);
        const encrypted = await session.p2pChannel.encrypt(mux);
        if (dc === session.rtcDc && dc.readyState === "open") {
          dc.send(Buffer.from(encrypted));
          return;
        }
        if (forceVia === "p2p") {
          throw new Error("P2P DataChannel closed before send");
        }
      }
      if (forceVia === "p2p") {
        throw new Error("P2P DataChannel is not open");
      }
      const conn = relaySockets.get(session.relayUrl);
      if (!conn?.ws || conn.ws.readyState !== WebSocket.OPEN) {
        throw new Error("Relay WebSocket is not open");
      }
      await waitForCapacity(conn.ws);
      const encrypted = await session.channel.encrypt(mux);
      const packet = encodeRelayPacket(session.peerId, encrypted);
      if (conn.ws.readyState !== WebSocket.OPEN) {
        throw new Error("Relay WebSocket closed before send");
      }
      conn.ws.send(packet, { binary: true });
    });
    session.sendChain = task.catch(() => undefined);
    return task;
  }

  function dispatchDecrypted(
    session: ClientSession,
    plain: Uint8Array,
    via: "p2p" | "relayed",
  ) {
    const frame = decodeMuxFrame(plain);
    if (frame.kind === MUX_KIND_PING) {
      return sendEncryptedFrame(
        session,
        0,
        MUX_FLAG_DATA,
        MUX_KIND_PING,
        frame.payload,
        via,
      );
    }
    if (frame.kind === MUX_KIND_CTRL && frame.streamId === 0) {
      const payload = session.control[via].accept(frame);
      if (payload) dispatchRequest(session, payload);
      return;
    }
    if (frame.kind === MUX_KIND_ADB && frame.streamId >= 1) {
      handleAdbFrame(session, frame.streamId, frame.flags, frame.payload, via);
    }
  }

  async function handleRtcSignal(
    session: ClientSession,
    signal: RtcSignalPayload,
  ) {
    const conn = relaySockets.get(session.relayUrl);
    const sendSignal = (data: RtcSignalPayload) => {
      if (conn?.ws && conn.ws.readyState === WebSocket.OPEN) {
        conn.ws.send(
          JSON.stringify({
            type: "signal",
            toPeerId: session.peerId,
            data,
          } satisfies RelayControlMessage),
        );
      }
    };

    if (signal.kind === "rtc-offer") {
      try {
        session.rtcDc?.close();
        await session.rtcPc?.close();
      } catch {}
      session.rtcDc = undefined;
      session.activePath = "relayed";

      const pc = new RTCPeerConnection({
        iceServers: DEFAULT_ICE_SERVERS,
        iceUseIpv4: true,
        iceUseIpv6: false,
      });
      session.rtcPc = pc;

      pc.onIceCandidate.subscribe((candidate) => {
        if (!candidate?.candidate) return;
        if (!isUsableIceCandidate(candidate.candidate)) return;
        sendSignal({
          kind: "rtc-ice",
          candidate: {
            candidate: candidate.candidate,
            sdpMid: candidate.sdpMid,
            sdpMLineIndex: candidate.sdpMLineIndex,
          },
        });
      });

      pc.onDataChannel.subscribe((dc) => {
        if (dc.label !== "mesh") return;
        const onOpen = () => {
          if (session.rtcPc !== pc) return;
          session.rtcDc = dc;
          session.activePath = "p2p";
        };
        if (dc.readyState === "open") onOpen();
        dc.stateChanged.subscribe((state) => {
          if (state === "open") onOpen();
          if (state === "closed" || state === "closing") {
            if (session.rtcDc === dc) {
              session.rtcDc = undefined;
              session.activePath = "relayed";
              session.control.p2p.reset();
              // Terminate ADB streams pinned to the closed P2P DataChannel
              for (const [sid, viaPath] of [...session.adbStreamVia.entries()]) {
                if (viaPath !== "p2p") continue;
                session.adbStreamVia.delete(sid);
                const sock = session.adbStreams.get(sid);
                if (sock) {
                  session.adbStreams.delete(sid);
                  sock.destroy();
                }
                void sendEncryptedFrame(
                  session,
                  sid,
                  MUX_FLAG_CLOSE,
                  MUX_KIND_ADB,
                  new Uint8Array(0),
                  "relayed",
                ).catch(() => undefined);
              }
            }
          }
        });
        dc.onMessage.subscribe((raw) => {
          const bytes = Buffer.isBuffer(raw)
            ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
            : typeof raw === "string"
              ? new TextEncoder().encode(raw)
              : new Uint8Array(raw);
          session.p2pRecvChain = session.p2pRecvChain
            .then(() => session.p2pChannel.decrypt(bytes))
            .then((plain) => dispatchDecrypted(session, plain, "p2p"))
            .catch(() => {
              if (session.rtcDc === dc) {
                session.rtcDc = undefined;
                session.activePath = "relayed";
              }
              try {
                dc.close();
              } catch {}
            });
        });
      });

      await pc.setRemoteDescription(new RTCSessionDescription(signal.sdp, "offer"));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      if (pc.localDescription?.sdp) {
        sendSignal({
          kind: "rtc-answer",
          sdp: filterAnswerSdp(pc.localDescription.sdp),
        });
      }
      return;
    }

    if (signal.kind === "rtc-ice" && session.rtcPc) {
      await session.rtcPc.addIceCandidate(signal.candidate).catch(() => undefined);
    }
  }

  async function readBoundedBody(
    res: Response,
    maxBytes: number,
  ): Promise<Buffer> {
    if (!res.body) {
      return Buffer.alloc(0);
    }
    if (Number(res.headers.get("content-length")) > maxBytes) {
      await res.body.cancel().catch(() => undefined);
      throw new Error("Response too large for tunnel");
    }
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error("Response too large for tunnel");
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
      return Buffer.concat(chunks, total);
    } finally {
      reader.releaseLock();
    }
  }

  function sendCtrlJson(
    session: ClientSession,
    obj: TunnelHttpResponse,
  ): Promise<void> {
    const payload = new TextEncoder().encode(JSON.stringify(obj));
    const sendOnPath = (path: "p2p" | "relayed") =>
      session.control[path].send(payload, (flag, part) =>
        sendEncryptedFrame(session, 0, flag, MUX_KIND_CTRL, part, path),
      );

    const task = session.ctrlSendChain.then(async () => {
      const preferP2p =
        session.rtcDc && session.rtcDc.readyState === "open";
      if (preferP2p) {
        try {
          await sendOnPath("p2p");
          return;
        } catch {
          // If P2P failed mid-message, resend the complete message over Relay.
        }
      }
      await sendOnPath("relayed");
    });
    session.ctrlSendChain = task.catch(() => undefined);
    return task;
  }

  function dispatchRequest(
    session: ClientSession,
    payload: Uint8Array,
  ) {
    let req: TunnelHttpRequest;
    try {
      req = JSON.parse(new TextDecoder().decode(payload)) as TunnelHttpRequest;
    } catch {
      return;
    }
    if (req?.type !== "http-req" || !req.reqId || !req.path?.startsWith("/api/")) {
      const bad: TunnelHttpResponse = {
        type: "http-res",
        reqId: req?.reqId ?? "",
        status: 400,
        error: "Invalid tunnel HTTP request",
      };
      void sendCtrlJson(session, bad).catch(() => undefined);
      return;
    }

    if (session.requests >= 16) {
      void sendCtrlJson(session, {
        type: "http-res", reqId: req.reqId, status: 429, error: "节点请求过多",
      }).catch(() => undefined);
      return;
    }
    const timeoutMs =
      typeof req.timeoutMs === "number" && Number.isFinite(req.timeoutMs)
        ? Math.min(MAX_MESH_TIMEOUT_MS, Math.max(MIN_HTTP_TIMEOUT_MS, Math.round(req.timeoutMs)))
        : DEFAULT_HTTP_TIMEOUT_MS;
    const deadline = AbortSignal.timeout(timeoutMs);
    session.requests++;
    const run = async () => {
      try {
        if (!session.abort.signal.aborted) await handleCtrlRequest(session, req, deadline);
      } finally {
        session.requests--;
      }
    };
    if (req.method === "GET" || req.method === "HEAD") void run();
    else session.writes = session.writes.then(run, run);
  }

  async function handleCtrlRequest(session: ClientSession, req: TunnelHttpRequest, deadline: AbortSignal) {
    try {
      const headers: Record<string, string> = {
        Origin: options.localWebOrigin,
        ...(req.headers ?? {}),
      };
      if (options.localNodeToken) {
        headers.Authorization = `Bearer ${options.localNodeToken}`;
      }
      deadline.throwIfAborted();
      const init: RequestInit = {
        method: req.method || "GET",
        headers,
        signal: AbortSignal.any([session.abort.signal, deadline]),
      };
      if (req.bodyBase64 && init.method !== "GET" && init.method !== "HEAD") {
        const body = Buffer.from(req.bodyBase64, "base64");
        if (body.byteLength > MAX_MESH_BODY_BYTES) throw new Error("Request too large for tunnel");
        init.body = body;
      }
      const res = await fetch(`${options.localWebOrigin}${req.path}`, init);
      const buf = await readBoundedBody(res, MAX_MESH_BODY_BYTES);
      const outHeaders: Record<string, string> = {};
      const ct = res.headers.get("content-type");
      if (ct) outHeaders["content-type"] = ct;
      const frame = res.headers.get("x-webadb-frame");
      if (frame) outHeaders["x-webadb-frame"] = frame;
      const reply: TunnelHttpResponse = {
        type: "http-res",
        reqId: req.reqId,
        status: res.status,
        headers: outHeaders,
        bodyBase64: buf.toString("base64"),
      };
      const encodedBytes = Buffer.byteLength(JSON.stringify(reply), "utf8");
      if (encodedBytes > MAX_CTRL_REASSEMBLY_BYTES) {
        await sendCtrlJson(session, {
          type: "http-res",
          reqId: req.reqId,
          status: 413,
          error: "Response exceeds mesh tunnel size limit",
        }).catch(() => undefined);
        return;
      }
      await sendCtrlJson(session, reply).catch(() => undefined);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = message.includes("too large") ? 413 : 502;
      const reply: TunnelHttpResponse = {
        type: "http-res",
        reqId: req.reqId,
        status,
        error: message,
      };
      await sendCtrlJson(session, reply).catch(() => undefined);
    }
  }

  function handleAdbFrame(
    session: ClientSession,
    streamId: number,
    flags: number,
    payload: Uint8Array,
    via: "p2p" | "relayed",
  ) {
    if (flags === MUX_FLAG_OPEN) {
      if (session.adbStreams.size >= MAX_ADB_STREAMS_PER_CLIENT) {
        void sendEncryptedFrame(
          session,
          streamId,
          MUX_FLAG_CLOSE,
          MUX_KIND_ADB,
          new Uint8Array(0),
          via,
        ).catch(() => undefined);
        return;
      }
      session.adbStreams.get(streamId)?.destroy();
      const tcp = new net.Socket();
      tcp.setNoDelay(true);
      session.adbStreams.set(streamId, tcp);
      // Pin this ADB stream to the path it opened on so Relay->P2P upgrades
      // never deliver frames out of order for an in-flight stream.
      const streamVia = via;
      session.adbStreamVia.set(streamId, streamVia);

      let sendChain = Promise.resolve();
      const MAX_ADB_CHUNK = 15_800;
      tcp.on("data", (chunk: Buffer) => {
        tcp.pause();
        const bytes = new Uint8Array(
          chunk.buffer,
          chunk.byteOffset,
          chunk.byteLength,
        );
        sendChain = sendChain
          .then(async () => {
            for (
              let offset = 0;
              offset < bytes.byteLength;
              offset += MAX_ADB_CHUNK
            ) {
              const slice = bytes.subarray(
                offset,
                Math.min(offset + MAX_ADB_CHUNK, bytes.byteLength),
              );
              await sendEncryptedFrame(
                session,
                streamId,
                MUX_FLAG_DATA,
                MUX_KIND_ADB,
                slice,
                streamVia,
              );
            }
          })
          .catch(() => {
            if (!tcp.destroyed) tcp.destroy();
          })
          .finally(() => {
            if (!tcp.destroyed) tcp.resume();
          });
      });

      const finish = () => {
        if (session.adbStreams.get(streamId) === tcp) {
          session.adbStreams.delete(streamId);
          session.adbStreamVia.delete(streamId);
          sendChain = sendChain.then(() =>
            sendEncryptedFrame(
              session,
              streamId,
              MUX_FLAG_CLOSE,
              MUX_KIND_ADB,
              new Uint8Array(0),
              streamVia,
            ).catch(() => undefined),
          );
        }
      };
      tcp.on("close", finish);
      tcp.on("error", () => tcp.destroy());
      tcp.connect({ host: options.adbHost, port: options.adbPort });
      return;
    }

    const tcp = session.adbStreams.get(streamId);
    if (!tcp) return;

    if (flags === MUX_FLAG_CLOSE) {
      session.adbStreams.delete(streamId);
      session.adbStreamVia.delete(streamId);
      tcp.destroy();
      return;
    }

    if (flags === MUX_FLAG_DATA && !tcp.destroyed) {
      if (tcp.writableLength > MAX_TCP_QUEUE_BYTES) {
        const streamVia = session.adbStreamVia.get(streamId) ?? via;
        session.adbStreams.delete(streamId);
        session.adbStreamVia.delete(streamId);
        tcp.destroy();
        void sendEncryptedFrame(
          session,
          streamId,
          MUX_FLAG_CLOSE,
          MUX_KIND_ADB,
          new Uint8Array(0),
          streamVia,
        ).catch(() => undefined);
        return;
      }
      tcp.write(payload);
    }
  }

  function connectRelay(relayUrl: string, id: MeshNodeIdentity) {
    if (closed) return;
    let entry = relaySockets.get(relayUrl);
    if (!entry) {
      entry = {
        ws: null,
        status: "connecting",
        rttMs: undefined,
        pingTimer: null,
        retryTimer: null,
        attempt: 0,
        missedPongs: 0,
      };
      relaySockets.set(relayUrl, entry);
    }
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }
    entry.status = "connecting";
    entry.missedPongs = 0;

    const wsUrl = `${relayWsEndpoint(relayUrl)}?network=${encodeURIComponent(id.networkId)}`;
    const ws = new WebSocket(wsUrl, {
      perMessageDeflate: false,
      maxPayload: MAX_TCP_QUEUE_BYTES,
      handshakeTimeout: 10_000,
    });
    entry.ws = ws;

    ws.on("open", () => {
      if (relaySockets.get(relayUrl) !== entry || entry.ws !== ws) return;
      entry.status = "connected";
      entry.attempt = 0;
      entry.missedPongs = 0;
      const reg: RelayControlMessage = {
        type: "register",
        networkId: id.networkId,
        peerId: id.nodeId,
        role: "node",
        name: id.nodeName,
        pubKey: id.keypair.publicKeyJwk,
      };
      ws.send(JSON.stringify(reg));
      const sendPing = () => {
        if (relaySockets.get(relayUrl) !== entry || entry.ws !== ws) return;
        if (ws.readyState !== WebSocket.OPEN) return;
        if (entry.missedPongs >= MAX_MISSED_PONGS) {
          ws.terminate();
          return;
        }
        entry.missedPongs++;
        ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
      };
      sendPing();
      if (entry.pingTimer) clearInterval(entry.pingTimer);
      entry.pingTimer = setInterval(sendPing, 5_000);
    });

    ws.on("message", (data, isBinary) => {
      if (relaySockets.get(relayUrl) !== entry || entry.ws !== ws) return;
      if (!isBinary) {
        let msg: RelayControlMessage;
        try {
          msg = JSON.parse(data.toString("utf8")) as RelayControlMessage;
        } catch {
          return;
        }
        if (msg.type === "pong" && typeof msg.ts === "number") {
          entry.missedPongs = 0;
          entry.rttMs = Math.max(0, Date.now() - msg.ts);
          return;
        }
        if (msg.type === "peer-left") {
          peerHandshakeSeq.delete(msg.peerId);
          const existing = sessions.get(msg.peerId);
          if (existing && existing.relayUrl === relayUrl) {
            destroySession(msg.peerId);
          }
          return;
        }
        if (msg.type === "signal" && msg.fromPeerId && msg.data) {
          const session = sessions.get(msg.fromPeerId);
          if (session) {
            void handleRtcSignal(session, msg.data as RtcSignalPayload).catch(
              () => undefined,
            );
          }
          return;
        }
        if (msg.type === "knock" && msg.fromPeerId && msg.pubKey) {
          const fromPeerId = msg.fromPeerId;
          const knockName = (
            typeof msg.name === "string" && msg.name.trim()
              ? msg.name.trim()
              : fromPeerId
          ).slice(0, 64);
          void (async () => {
            pruneKnocks();
            if (roster?.isRevoked(fromPeerId)) {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(
                  JSON.stringify({
                    type: "knock-result",
                    toPeerId: fromPeerId,
                    approved: false,
                    error: "该设备已被吊销访问权限",
                  } satisfies RelayControlMessage),
                );
              }
              return;
            }
            if (
              !pendingKnocks.has(fromPeerId) &&
              pendingKnocks.size >= MAX_PENDING_KNOCKS
            ) {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(
                  JSON.stringify({
                    type: "knock-result",
                    toPeerId: fromPeerId,
                    approved: false,
                    error: "待确认配对请求过多，请稍后重试",
                  } satisfies RelayControlMessage),
                );
              }
              return;
            }
            const sasCode = await deriveSasCode(
              id.networkId,
              msg.pubKey,
              id.keypair.publicKeyJwk,
            );
            pendingKnocks.set(fromPeerId, {
              peerId: fromPeerId,
              name: knockName,
              sasCode,
              expiresAt: Date.now() + KNOCK_TTL_MS,
              relayUrl,
              pubKey: msg.pubKey,
            });
            console.log(
              `[WebADB] 收到配对请求：${knockName} (${fromPeerId}) · 6 位验证码：${sasCode.slice(0, 3)} ${sasCode.slice(3)}`,
            );
            console.log(
              `[WebADB] 批准命令：awsl-webadb approve ${fromPeerId}（或在 Web 控制台弹窗点击批准）`,
            );
          })();
          return;
        }
        if (msg.type === "handshake" && msg.fromPeerId) {
          const fromPeerId = msg.fromPeerId;
          const memberId = fromPeerId.startsWith("cli-session-")
            ? "cli-key-" + createHash("sha256")
                .update(JSON.stringify([msg.pubKey?.x, msg.pubKey?.y])).digest("hex")
            : fromPeerId;
          const clientNonce =
            typeof msg.clientNonce === "string" ? msg.clientNonce : "";
          const startEpoch = networkEpoch;
          const myHandshakeSeq = Symbol();
          peerHandshakeSeq.set(fromPeerId, myHandshakeSeq);
          void (async () => {
            if (!clientNonce) {
              const rejectAck: RelayControlMessage = {
                type: "handshake-ack",
                toPeerId: fromPeerId,
                pubKey: id.keypair.publicKeyJwk,
                ok: false,
                error: "缺少握手随机数",
              };
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify(rejectAck));
              }
              return;
            }
            if (roster?.isRevoked(memberId)) {
              const rejectAck: RelayControlMessage = {
                type: "handshake-ack",
                toPeerId: fromPeerId,
                pubKey: id.keypair.publicKeyJwk,
                ok: false,
                clientNonce,
                error: "该设备已被吊销访问权限",
              };
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify(rejectAck));
              }
              return;
            }
            const grantedByRoster =
              roster?.isGranted(memberId, msg.pubKey) ?? false;
            const validProof =
              !grantedByRoster &&
              typeof msg.proof === "string" &&
              (await verifyInviteProof(
                id.inviteSecret,
                id.networkId,
                fromPeerId,
                msg.proof,
              ));
            if (!grantedByRoster && !validProof) {
              const rejectAck: RelayControlMessage = {
                type: "handshake-ack",
                toPeerId: fromPeerId,
                pubKey: id.keypair.publicKeyJwk,
                ok: false,
                clientNonce,
                error: "无效的邀请凭证或设备未授权",
              };
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify(rejectAck));
              }
              return;
            }
            if (validProof && roster) {
              const activeRoster = roster;
              const grantApplied = await activeRoster.runSerialized(async () => {
                const currentId = identity;
                if (
                  closed ||
                  !currentId ||
                  networkEpoch !== startEpoch ||
                  roster !== activeRoster ||
                  activeRoster.isRevoked(memberId)
                ) {
                  return false;
                }
                if (activeRoster.isGranted(memberId, msg.pubKey)) return true;
                const record = await signRosterRecord(
                  {
                    v: 1,
                    kind: "grant",
                    networkId: currentId.networkId,
                    seq: activeRoster.nextSeq(),
                    peerId: memberId,
                    role: "client",
                    name: (
                      typeof msg.name === "string" && msg.name.trim()
                        ? msg.name.trim()
                        : fromPeerId
                    ).slice(0, 64),
                    pubKey: msg.pubKey,
                    issuedAt: Date.now(),
                    issuedBy: currentId.nodeId,
                    issuerPubKey: currentId.signingKeypair.publicKeyJwk,
                  },
                  currentId.signingKeypair.privateKeyJwk,
                );
                // Persist candidate records BEFORE publishing into the live roster
                const nextRecords = [...activeRoster.exportRecords(), record];
                const candidate: MeshNodeIdentity = {
                  ...currentId,
                  rosterRecords: nextRecords,
                };
                await writeNodesState(candidate, stateKey);
                const applied = await activeRoster.apply(record);
                if (!applied || activeRoster.isRevoked(memberId)) {
                  return false;
                }
                identity = candidate;
                return true;
              });
              if (!grantApplied) {
                const rejectAck: RelayControlMessage = {
                  type: "handshake-ack",
                  toPeerId: fromPeerId,
                  pubKey: id.keypair.publicKeyJwk,
                  ok: false,
                  clientNonce,
                  error: "该设备已被吊销访问权限",
                };
                if (ws.readyState === WebSocket.OPEN) {
                  ws.send(JSON.stringify(rejectAck));
                }
                return;
              }
            }
            const nodeNonce = randomId(16);
            const [key, p2pKey, ackProof] = await Promise.all([
              deriveSessionKey(
                id.keypair.privateKeyJwk,
                msg.pubKey,
                `relay:${id.networkId}:${fromPeerId}:${id.nodeId}:${clientNonce}:${nodeNonce}`,
              ),
              deriveSessionKey(
                id.keypair.privateKeyJwk,
                msg.pubKey,
                `p2p:${id.networkId}:${fromPeerId}:${id.nodeId}:${clientNonce}:${nodeNonce}`,
              ),
              signHandshakeAckProof(
                id.inviteSecret,
                id.networkId,
                id.nodeId,
                id.keypair.publicKeyJwk,
                clientNonce,
                nodeNonce,
              ),
            ]);
            // Re-verify authorization, network epoch, handshake recency, and relay socket ownership before committing session.
            if (
              closed ||
              networkEpoch !== startEpoch ||
              peerHandshakeSeq.get(fromPeerId) !== myHandshakeSeq ||
              relaySockets.get(relayUrl) !== entry ||
              entry.ws !== ws ||
              roster?.isRevoked(memberId)
            ) {
              if (ws.readyState === WebSocket.OPEN && roster?.isRevoked(memberId)) {
                ws.send(
                  JSON.stringify({
                    type: "handshake-ack",
                    toPeerId: fromPeerId,
                    pubKey: id.keypair.publicKeyJwk,
                    ok: false,
                    clientNonce,
                    error: "该设备已被吊销访问权限",
                  } satisfies RelayControlMessage),
                );
              }
              return;
            }
            destroySession(fromPeerId);
            sessions.set(fromPeerId, {
              peerId: fromPeerId,
              memberId,
              relayUrl,
              channel: new EncryptedChannel(key, "node"),
              p2pChannel: new EncryptedChannel(p2pKey, "node"),
              activePath: "relayed",
              adbStreams: new Map(),
              adbStreamVia: new Map(),
              sendChain: Promise.resolve(),
              ctrlSendChain: Promise.resolve(),
              recvChain: Promise.resolve(),
              p2pRecvChain: Promise.resolve(),
              control: { relayed: new ControlBuffer(), p2p: new ControlBuffer() },
              requests: 0,
              writes: Promise.resolve(),
              abort: new AbortController(),
            });
            const ack: RelayControlMessage = {
              type: "handshake-ack",
              toPeerId: fromPeerId,
              pubKey: id.keypair.publicKeyJwk,
              ok: true,
              clientNonce,
              nodeNonce,
              proof: ackProof,
            };
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify(ack));
            }
          })();
        }
        return;
      }

      const bytes = Buffer.isBuffer(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : Array.isArray(data)
          ? new Uint8Array(Buffer.concat(data))
          : new Uint8Array(data);
      let decoded: { peerId: string; encryptedPayload: Uint8Array };
      try {
        decoded = decodeRelayPacket(bytes);
      } catch {
        return;
      }
      const session = sessions.get(decoded.peerId);
      if (!session) return;

      session.recvChain = session.recvChain
        .then(() => session.channel.decrypt(decoded.encryptedPayload))
        .then((plain) => dispatchDecrypted(session, plain, "relayed"))
        .catch(() => {
          destroySession(session.peerId);
        });
    });

    const scheduleReconnect = () => {
      if (entry.pingTimer) {
        clearInterval(entry.pingTimer);
        entry.pingTimer = null;
      }
      if (relaySockets.get(relayUrl) !== entry || entry.ws !== ws) return;
      entry.ws = null;
      entry.status = "offline";
      entry.rttMs = undefined;
      for (const [peerId, session] of sessions) {
        if (session.relayUrl === relayUrl) destroySession(peerId);
      }
      if (closed || !identity?.relays.includes(relayUrl)) return;
      const delay = Math.min(30_000, 1_000 * 2 ** Math.min(entry.attempt, 5));
      entry.attempt++;
      entry.retryTimer = setTimeout(() => {
        if (
          !closed &&
          relaySockets.get(relayUrl) === entry &&
          identity &&
          identity.relays.includes(relayUrl)
        ) {
          connectRelay(relayUrl, identity);
        }
      }, delay);
    };

    ws.on("close", scheduleReconnect);
    ws.on("error", () => {
      ws.terminate();
    });
  }

  function syncRelays(id: MeshNodeIdentity) {
    const desired = new Set(id.relays);
    for (const [url, entry] of relaySockets) {
      if (!desired.has(url)) {
        if (entry.pingTimer) clearInterval(entry.pingTimer);
        if (entry.retryTimer) clearTimeout(entry.retryTimer);
        entry.ws?.close(1000, "Relay removed");
        relaySockets.delete(url);
        for (const [peerId, session] of [...sessions.entries()]) {
          if (session.relayUrl === url) destroySession(peerId);
        }
      }
    }
    for (const url of desired) {
      if (!relaySockets.has(url)) {
        connectRelay(url, id);
      }
    }
  }

  async function start() {
    const id = await ensureIdentity();
    syncRelays(id);
    return id;
  }

  async function setRelays(relays: string[]) {
    const id = await ensureIdentity();
    const normalized = Array.from(
      new Set(
        relays
          .map(normalizeRelayUrl)
          .filter((u): u is string => Boolean(u)),
      ),
    ).slice(0, MAX_RELAYS);
    const candidate: MeshNodeIdentity = { ...id, relays: normalized };
    await writeNodesState(candidate, stateKey);
    identity = candidate;
    syncRelays(candidate);
    return getStatus();
  }

  async function joinNetwork(rawInvite: string) {
    const invite = decodeInviteToken(rawInvite);
    if (!invite) {
      throw new Error("无效的邀请链接");
    }
    const id = await ensureIdentity();
    const sameNetwork = id.networkId === invite.networkId;
    const nextRelays = invite.relays
      .map(normalizeRelayUrl)
      .filter((u): u is string => Boolean(u))
      .slice(0, MAX_RELAYS);
    if (nextRelays.length === 0) {
      throw new Error("邀请链接中不包含有效的 Relay 地址");
    }
    const candidate: MeshNodeIdentity = {
      ...id,
      networkId: invite.networkId,
      inviteSecret: invite.secret,
      relays: nextRelays,
      rosterRecords: sameNetwork ? (id.rosterRecords ?? []) : [],
    };
    await writeNodesState(candidate, stateKey);
    identity = candidate;
    networkEpoch++;
    if (!sameNetwork) {
      roster = new MeshRoster(candidate.networkId);
      pendingKnocks.clear();
    } else if (!roster || roster.networkId !== candidate.networkId) {
      roster = new MeshRoster(candidate.networkId);
      for (const rec of candidate.rosterRecords ?? []) {
        await roster.apply(rec);
      }
    }
    for (const entry of relaySockets.values()) {
      if (entry.pingTimer) clearInterval(entry.pingTimer);
      if (entry.retryTimer) clearTimeout(entry.retryTimer);
      entry.ws?.close(1000, "Joining network");
    }
    relaySockets.clear();
    for (const peerId of [...sessions.keys()]) {
      destroySession(peerId);
    }
    syncRelays(candidate);
    return getStatus();
  }

  async function approveKnock(peerId: string, expectedSasCode?: string) {
    const id = await ensureIdentity();
    const startEpoch = networkEpoch;
    pruneKnocks();
    const knock = pendingKnocks.get(peerId);
    if (!knock) {
      throw new Error("未找到该配对请求或已过期");
    }
    if (expectedSasCode && knock.sasCode !== expectedSasCode) {
      throw new Error("配对请求已更新，验证码不匹配，请重新核对 6 位验证码");
    }
    if (!roster || roster.networkId !== id.networkId) {
      roster = new MeshRoster(id.networkId);
    }
    const activeRoster = roster;
    await activeRoster.runSerialized(async () => {
      const currentId = identity;
      if (
        !currentId ||
        networkEpoch !== startEpoch ||
        roster !== activeRoster
      ) {
        throw new Error("网络配置已切换，请重新核对配对请求");
      }
      const record = await signRosterRecord(
        {
          v: 1,
          kind: "grant",
          networkId: currentId.networkId,
          seq: activeRoster.nextSeq(),
          peerId: knock.peerId,
          role: "client",
          name: knock.name,
          pubKey: knock.pubKey,
          issuedAt: Date.now(),
          issuedBy: currentId.nodeId,
          issuerPubKey: currentId.signingKeypair.publicKeyJwk,
        },
        currentId.signingKeypair.privateKeyJwk,
      );
      const candidate: MeshNodeIdentity = {
        ...currentId,
        rosterRecords: [...activeRoster.exportRecords(), record],
      };
      await writeNodesState(candidate, stateKey);
      const applied = await activeRoster.apply(record);
      if (!applied) {
        throw new Error("成员表拒绝应用该授权记录");
      }
      identity = candidate;
    });
    pendingKnocks.delete(peerId);

    const conn = relaySockets.get(knock.relayUrl);
    if (conn?.ws && conn.ws.readyState === WebSocket.OPEN) {
      conn.ws.send(
        JSON.stringify({
          type: "knock-result",
          toPeerId: knock.peerId,
          approved: true,
          pubKey: id.keypair.publicKeyJwk,
        } satisfies RelayControlMessage),
      );
    }
    return getStatus();
  }

  async function rejectKnock(peerId: string) {
    await ensureIdentity();
    pruneKnocks();
    const knock = pendingKnocks.get(peerId);
    if (!knock) return getStatus();
    pendingKnocks.delete(peerId);
    const conn = relaySockets.get(knock.relayUrl);
    if (conn?.ws && conn.ws.readyState === WebSocket.OPEN) {
      conn.ws.send(
        JSON.stringify({
          type: "knock-result",
          toPeerId: knock.peerId,
          approved: false,
          error: "配对请求已被物理机拒绝",
        } satisfies RelayControlMessage),
      );
    }
    return getStatus();
  }

  async function revokeMember(peerId: string) {
    const id = await ensureIdentity();
    const startEpoch = networkEpoch;
    if (!roster || roster.networkId !== id.networkId) {
      roster = new MeshRoster(id.networkId);
    }
    const activeRoster = roster;
    await activeRoster.runSerialized(async () => {
      const currentId = identity;
      if (
        !currentId ||
        networkEpoch !== startEpoch ||
        roster !== activeRoster
      ) {
        throw new Error("网络配置已切换，吊销操作已取消");
      }
      const record = await signRosterRecord(
        {
          v: 1,
          kind: "revoke",
          networkId: currentId.networkId,
          seq: activeRoster.nextSeq(),
          peerId,
          role: "client",
          name: peerId,
          issuedAt: Date.now(),
          issuedBy: currentId.nodeId,
          issuerPubKey: currentId.signingKeypair.publicKeyJwk,
        },
        currentId.signingKeypair.privateKeyJwk,
      );
      const candidate: MeshNodeIdentity = {
        ...currentId,
        rosterRecords: [...activeRoster.exportRecords(), record],
      };
      await writeNodesState(candidate, stateKey);
      const applied = await activeRoster.apply(record);
      if (!applied) {
        throw new Error("成员表拒绝应用该吊销记录");
      }
      identity = candidate;
    });
    for (const session of sessions.values()) {
      if (session.memberId === peerId) destroySession(session.peerId);
    }
    pendingKnocks.delete(peerId);
    return getStatus();
  }

  async function getStatus(): Promise<MeshAgentStatus> {
    const id = await ensureIdentity();
    pruneKnocks();
    return {
      nodeId: id.nodeId,
      nodeName: id.nodeName,
      networkId: id.networkId,
      relays: id.relays.map((url) => ({
        url,
        status: relaySockets.get(url)?.status ?? "offline",
        rttMs: relaySockets.get(url)?.rttMs,
      })),
      clients: [...sessions.values()].map((s) => ({
        peerId: s.peerId,
        path: s.activePath,
        adbStreams: s.adbStreams.size,
      })),
      members: roster?.listMembers() ?? [],
      pendingKnocks: [...pendingKnocks.values()].map(
        ({ peerId, name, sasCode, expiresAt }) => ({
          peerId,
          name,
          sasCode,
          expiresAt,
        }),
      ),
      inviteToken:
        id.relays.length > 0
          ? encodeInviteToken({
              v: 1,
              networkId: id.networkId,
              nodeId: id.nodeId,
              nodeName: id.nodeName,
              nodePubKey: id.keypair.publicKeyJwk,
              secret: id.inviteSecret,
              relays: id.relays,
            })
          : null,
      connectedClients: sessions.size,
    };
  }

  function close() {
    closed = true;
    for (const entry of relaySockets.values()) {
      if (entry.pingTimer) clearInterval(entry.pingTimer);
      if (entry.retryTimer) clearTimeout(entry.retryTimer);
      entry.ws?.terminate();
    }
    relaySockets.clear();
    for (const peerId of [...sessions.keys()]) {
      destroySession(peerId);
    }
  }

  return {
    start,
    setRelays,
    joinNetwork,
    approveKnock,
    rejectKnock,
    revokeMember,
    getStatus,
    close,
  };
}
