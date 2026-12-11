import type { AdbServerClient } from "@yume-chan/adb";
import { MaybeConsumable, PushReadableStream } from "@yume-chan/stream-extra";

import {
  EncryptedChannel,
  decodeInviteToken,
  deriveSessionKey,
  generateEcdhKeypair,
  randomId,
  sameEcPublicKey,
  signInviteProof,
  verifyHandshakeAckProof,
  type ExportedKeypair,
  type InvitePayload,
} from "../../../shared/mesh/crypto";
import { deriveSasCode } from "../../../shared/mesh/roster";
import {
  DEFAULT_ICE_SERVERS,
  MAX_CTRL_REASSEMBLY_BYTES,
  MAX_P2P_CHUNK_BYTES,
  MUX_FLAG_CLOSE,
  MUX_FLAG_CTRL_CHUNK,
  MUX_FLAG_CTRL_END,
  MUX_FLAG_DATA,
  MUX_FLAG_OPEN,
  MUX_KIND_ADB,
  MUX_KIND_CTRL,
  MUX_KIND_PING,
  decodeMuxFrame,
  decodeRelayPacket,
  encodeMuxFrame,
  encodeRelayPacket,
  relayWsEndpoint,
  type RelayControlMessage,
  type RelayPeerInfo,
  type RtcSignalPayload,
  type TunnelHttpRequest,
  type TunnelHttpResponse,
} from "../../../shared/mesh/protocol";

export interface MeshWebSocketLike {
  readonly readyState: number;
  binaryType: string;
  send(data: string | Uint8Array | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  addEventListener(event: string, listener: (ev: any) => void, opts?: any): void;
  removeEventListener(event: string, listener: (ev: any) => void): void;
}

export type MeshWebSocketFactory = (url: string) => MeshWebSocketLike;

import type { NodeP2pDiagnostics } from "../../../shared/nodes";

function summarizeIceCandidate(raw: string): string {
  const parts = raw.replace(/^a=/, "").trim().split(/\s+/);
  const ip = parts[4] ?? "?";
  const port = parts[5] ?? "?";
  const typIdx = parts.indexOf("typ");
  const typ = typIdx >= 0 ? (parts[typIdx + 1] ?? "?") : "?";
  return `${typ} ${ip}:${port}`;
}

function buildP2pFailureHints(
  localCandidates: string[],
  remoteCandidates: string[],
  iceState?: string,
): { reason: string; hints: string[] } {
  const hints: string[] = [];
  if (localCandidates.length === 0) {
    hints.push(
      "浏览器未采集到任何本机候选人（0 个）：大概率是浏览器扩展或隐私策略锁死了 disable_non_proxied_udp / iceTransportPolicy: relay（例如 GeoSpoof、uBlock Origin 或代理/VPN 扩展的 WebRTC 防泄露开关）。请关闭对应限制或用访客窗口测试。",
    );
    const reason = `ICE ${iceState || "new"}（本机 0 / 远端 ${remoteCandidates.length} 个候选）`;
    return { reason, hints };
  }
  const hasMdnsLocal = localCandidates.some((c) => c.includes(".local:"));
  const hasRawIpv4Host = localCandidates.some((c) =>
    /^host \d+\.\d+\.\d+\.\d+:/.test(c),
  );
  const hasSrflxLocal = localCandidates.some((c) => c.startsWith("srflx "));
  const hasFakeIp =
    localCandidates.some((c) => c.includes("198.18.") || c.includes("198.19.")) ||
    remoteCandidates.some((c) => c.includes("198.18.") || c.includes("198.19."));

  if (hasMdnsLocal && !hasRawIpv4Host) {
    hints.push(
      "浏览器隐藏了真实局域网 IP（仅发送 .local mDNS 候选人）。若使用 TUN 代理（如 Mihomo/Surge），请在 route-exclude-address 中放行 224.0.0.251/32 与局域网网段，并确认 macOS「本地网络」已允许当前浏览器。",
    );
  }
  if (!hasSrflxLocal || hasFakeIp) {
    hints.push(
      "STUN 探测受阻或命中 Fake-IP，建议在代理 fake-ip-filter 与 DIRECT 规则中仅放行 stun.cloudflare.com 与 stun.l.google.com（无需关闭全局 Fake-IP）。",
    );
  }
  if (remoteCandidates.length === 0) {
    hints.push("未收到远端物理机的 ICE 候选人，请检查节点是否在线或 Relay 信令是否畅通。");
  }
  if (hints.length === 0) {
    hints.push(
      "UDP 打洞或局域网直连超时，可能被本地防火墙或对称型 NAT / 代理 UDP 策略拦截。",
    );
  }
  const reason = `ICE ${iceState || "timeout"}（本地 ${localCandidates.length} / 远端 ${remoteCandidates.length} 个候选）`;
  return { reason, hints };
}

export interface RtcDataChannelLike {
  readonly readyState: string;
  send(data: Uint8Array): void;
  close(): void;
  onOpen(cb: () => void): void;
  onClose(cb: () => void): void;
  onMessage(cb: (data: Uint8Array) => void): void;
}

export interface RtcPeerConnectionLike {
  createDataChannel(label: string): RtcDataChannelLike;
  createOffer(): Promise<string>;
  setRemoteAnswer(sdp: string): Promise<void>;
  addIceCandidate(candidate: {
    candidate: string;
    sdpMid?: string | null;
    sdpMLineIndex?: number | null;
  }): Promise<void>;
  onIceCandidate(
    cb: (candidate: {
      candidate: string;
      sdpMid?: string | null;
      sdpMLineIndex?: number | null;
    }) => void,
  ): void;
  onIceStateChange?(cb: (state: string) => void): void;
  close(): void;
}

export type RtcPeerFactory = () => RtcPeerConnectionLike;

export interface NodeChannelMetrics {
  activePath: "p2p" | "relayed";
  relayUrl: string;
  relayRttMs?: number;
  p2pRttMs?: number;
  p2pDiag?: NodeP2pDiagnostics;
}

function createBrowserRtcPeer(): RtcPeerConnectionLike {
  const pc = new RTCPeerConnection({ iceServers: DEFAULT_ICE_SERVERS });
  let remoteSet = false;
  const pendingIce: Array<{
    candidate: string;
    sdpMid?: string | null;
    sdpMLineIndex?: number | null;
  }> = [];
  return {
    createDataChannel(label: string) {
      const dc = pc.createDataChannel(label, { ordered: true });
      dc.binaryType = "arraybuffer";
      return {
        get readyState() {
          return dc.readyState;
        },
        send(data: Uint8Array) {
          const copy = new Uint8Array(new ArrayBuffer(data.byteLength));
          copy.set(data);
          dc.send(copy);
        },
        close() {
          dc.close();
        },
        onOpen(cb) {
          if (dc.readyState === "open") cb();
          else dc.addEventListener("open", cb, { once: true });
        },
        onClose(cb) {
          dc.addEventListener("close", cb, { once: true });
          dc.addEventListener("error", cb, { once: true });
        },
        onMessage(cb) {
          dc.addEventListener("message", (ev) => {
            void toBytes(ev.data).then(cb);
          });
        },
      };
    },
    async createOffer() {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      return pc.localDescription?.sdp ?? offer.sdp ?? "";
    },
    async setRemoteAnswer(sdp: string) {
      await pc.setRemoteDescription({ type: "answer", sdp });
      remoteSet = true;
      while (pendingIce.length > 0) {
        const next = pendingIce.shift()!;
        await pc.addIceCandidate(next).catch(() => undefined);
      }
    },
    async addIceCandidate(candidate) {
      if (!remoteSet) {
        pendingIce.push(candidate);
        return;
      }
      await pc.addIceCandidate(candidate);
    },
    onIceCandidate(cb) {
      pc.addEventListener("icecandidate", (ev) => {
        if (ev.candidate?.candidate) {
          cb({
            candidate: ev.candidate.candidate,
            sdpMid: ev.candidate.sdpMid,
            sdpMLineIndex: ev.candidate.sdpMLineIndex,
          });
        }
      });
    },
    onIceStateChange(cb) {
      pc.addEventListener("iceconnectionstatechange", () => {
        cb(pc.iceConnectionState);
      });
    },
    close() {
      pc.close();
    },
  };
}

interface NodeTunnelSession {
  nodeId: string;
  channel: EncryptedChannel;
  p2pChannel: EncryptedChannel;
  rtcPc?: RtcPeerConnectionLike;
  rtcDc?: RtcDataChannelLike;
  activePath: "relayed" | "p2p";
  relayRttMs?: number;
  p2pRttMs?: number;
  p2pDiag?: NodeP2pDiagnostics;
  pendingPings: Map<
    string,
    {
      via: "p2p" | "relayed";
      startedAt: number;
      resolve: (rttMs: number) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >;
  nextStreamId: number;
  pendingHttp: Map<
    string,
    {
      resolve: (res: TunnelHttpResponse) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >;
  adbStreams: Map<
    number,
    {
      via: "p2p" | "relayed";
      push: (chunk: Uint8Array) => void;
      close: (error?: Error) => void;
    }
  >;
  sendChain: Promise<unknown>;
  ctrlSendChain: Promise<unknown>;
  p2pRecvChain: Promise<unknown>;
  ctrlChunks: { relayed: Uint8Array[]; p2p: Uint8Array[] };
  ctrlBytes: { relayed: number; p2p: number };
}

const WS_OPEN = 1;

function toBytes(raw: unknown): Promise<Uint8Array> {
  if (raw instanceof Uint8Array) return Promise.resolve(raw);
  if (raw instanceof ArrayBuffer) return Promise.resolve(new Uint8Array(raw));
  if (typeof Blob !== "undefined" && raw instanceof Blob) {
    return raw.arrayBuffer().then((buf) => new Uint8Array(buf));
  }
  return Promise.resolve(new Uint8Array(0));
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export class MeshTunnelClient {
  readonly clientId: string;
  readonly invite: InvitePayload;
  private keypair: ExportedKeypair | null = null;
  private ws: MeshWebSocketLike | null = null;
  private activeRelayUrl = "";
  private closed = false;
  private connectEpoch = 0;
  private readonly activeRaceAborts = new Set<() => void>();
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private readonly onlineNodes = new Map<string, RelayPeerInfo>();
  private readonly sessions = new Map<string, NodeTunnelSession>();
  private readonly p2pUpgradePromises = new Map<string, Promise<boolean>>();
  private readonly handshakePromises = new Map<
    string,
    Promise<NodeTunnelSession>
  >();
  private wsRecvChain: Promise<unknown> = Promise.resolve();
  private readonly pendingHandshakes = new Map<
    string,
    {
      resolve: (session: NodeTunnelSession) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
      clientNonce: string;
      epoch: number;
      cancelled: boolean;
      deriving: boolean;
    }
  >();
  private readonly pendingKnocks = new Map<
    string,
    {
      resolve: () => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly wsFactory: MeshWebSocketFactory;
  private readonly rtcFactory: RtcPeerFactory;
  private readonly onPeersChange?: (nodes: RelayPeerInfo[]) => void;

  constructor(options: {
    invite: InvitePayload | string;
    clientId?: string;
    keypair?: ExportedKeypair;
    wsFactory?: MeshWebSocketFactory;
    rtcFactory?: RtcPeerFactory;
    onPeersChange?: (nodes: RelayPeerInfo[]) => void;
  }) {
    const parsed =
      typeof options.invite === "string"
        ? decodeInviteToken(options.invite)
        : options.invite;
    if (!parsed) throw new Error("无效的邀请链接");
    this.invite = parsed;
    this.clientId = options.clientId ?? `cli-${randomId(6)}`;
    this.keypair = options.keypair ?? null;
    this.wsFactory =
      options.wsFactory ??
      ((url) => new WebSocket(url) as unknown as MeshWebSocketLike);
    this.rtcFactory = options.rtcFactory ?? createBrowserRtcPeer;
    this.onPeersChange = options.onPeersChange;
  }

  get relayUrl() {
    return this.activeRelayUrl;
  }

  listOnlineNodes(): RelayPeerInfo[] {
    return [...this.onlineNodes.values()];
  }

  async connect(timeoutMs = 10_000): Promise<string> {
    this.closed = false;
    const epoch = ++this.connectEpoch;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (!this.keypair) {
      this.keypair = await generateEcdhKeypair();
    }
    if (this.closed || this.connectEpoch !== epoch) {
      throw new Error("Client closed");
    }
    const relays = this.invite.relays;
    if (!relays.length) throw new Error("邀请链接中未包含 Relay 地址");

    const winner = await this.raceRelays(relays, timeoutMs);
    if (this.closed || this.connectEpoch !== epoch) {
      winner.ws.close(1000, "Client closed");
      throw new Error("Client closed");
    }
    this.attachRelaySocket(winner.relayUrl, winner.ws, winner.initialPeers);
    return this.activeRelayUrl;
  }

  private attachRelaySocket(
    relayUrl: string,
    ws: MeshWebSocketLike,
    initialPeers: RelayPeerInfo[],
  ) {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.ws = ws;
    this.activeRelayUrl = relayUrl;
    this.reconnectAttempt = 0;
    this.onlineNodes.clear();
    for (const peer of initialPeers) {
      if (peer.role === "node") this.onlineNodes.set(peer.peerId, peer);
    }
    this.onPeersChange?.(this.listOnlineNodes());

    ws.addEventListener("message", (event: { data: unknown }) => {
      if (typeof event.data === "string") {
        this.handleText(event.data);
      } else {
        const raw = event.data;
        this.wsRecvChain = this.wsRecvChain
          .then(() => toBytes(raw))
          .then((bytes) => this.handleBinary(bytes))
          .catch(() => undefined);
      }
    });

    this.pingTimer = setInterval(() => {
      if (this.ws === ws && ws.readyState === WS_OPEN) {
        try {
          ws.send(JSON.stringify({ type: "ping" }));
        } catch {}
      }
    }, 20_000);

    ws.addEventListener("close", () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      this.failAllSessions(new Error("Relay connection closed"));
      if (!this.closed) {
        this.scheduleReconnect();
      }
    });
  }

  private scheduleReconnect() {
    if (this.closed || this.reconnectTimer) return;
    const epoch = this.connectEpoch;
    const delay = Math.min(15_000, 1_000 * 2 ** this.reconnectAttempt);
    this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 5);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed || this.connectEpoch !== epoch) return;
      void this.raceRelays(this.invite.relays, 10_000)
        .then((winner) => {
          if (this.closed || this.connectEpoch !== epoch) {
            winner.ws.close(1000, "Client closed");
            return;
          }
          this.attachRelaySocket(
            winner.relayUrl,
            winner.ws,
            winner.initialPeers,
          );
        })
        .catch(() => {
          if (!this.closed && this.connectEpoch === epoch) {
            this.scheduleReconnect();
          }
        });
    }, delay);
  }

  private raceRelays(relays: string[], timeoutMs: number) {
    return new Promise<{
      relayUrl: string;
      ws: MeshWebSocketLike;
      initialPeers: RelayPeerInfo[];
    }>((resolve, reject) => {
      let settled = false;
      let failures = 0;
      const attempts: MeshWebSocketLike[] = [];
      const abortRace = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeRaceAborts.delete(abortRace);
        for (const sock of attempts) sock.close(1000, "Client closed");
        reject(new Error("Client closed"));
      };
      this.activeRaceAborts.add(abortRace);

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.activeRaceAborts.delete(abortRace);
        for (const sock of attempts) sock.close(1000, "timeout");
        reject(new Error("连接 Relay 超时"));
      }, timeoutMs);

      const failOne = (err: Error) => {
        failures++;
        if (!settled && failures >= relays.length) {
          settled = true;
          clearTimeout(timer);
          this.activeRaceAborts.delete(abortRace);
          reject(err);
        }
      };

      for (const relayUrl of relays) {
        const wsUrl = `${relayWsEndpoint(relayUrl)}?network=${encodeURIComponent(this.invite.networkId)}`;
        const ws = this.wsFactory(wsUrl);
        ws.binaryType = "arraybuffer";
        attempts.push(ws);

        const onOpen = () => {
          const reg: RelayControlMessage = {
            type: "register",
            networkId: this.invite.networkId,
            peerId: this.clientId,
            role: "client",
            name: "webadb-client",
            pubKey: this.keypair!.publicKeyJwk,
          };
          ws.send(JSON.stringify(reg));
        };

        const onMessage = (event: { data: unknown }) => {
          if (typeof event.data !== "string") return;
          let msg: RelayControlMessage;
          try {
            msg = JSON.parse(event.data) as RelayControlMessage;
          } catch {
            return;
          }
          if (msg.type === "registered") {
            ws.removeEventListener("open", onOpen);
            ws.removeEventListener("message", onMessage);
            ws.removeEventListener("error", onError);
            ws.removeEventListener("close", onClose);
            if (settled) {
              ws.close(1000, "lost race");
              return;
            }
            settled = true;
            clearTimeout(timer);
            this.activeRaceAborts.delete(abortRace);
            for (const other of attempts) {
              if (other !== ws) other.close(1000, "lost race");
            }
            resolve({ relayUrl, ws, initialPeers: msg.peers });
          }
        };

        let attemptFailed = false;
        const failThisAttempt = (err: Error) => {
          if (attemptFailed) return;
          attemptFailed = true;
          failOne(err);
        };
        const onError = () =>
          failThisAttempt(new Error(`无法连接 Relay ${relayUrl}`));
        const onClose = () =>
          failThisAttempt(new Error(`Relay 连接关闭 ${relayUrl}`));

        ws.addEventListener("open", onOpen, { once: true });
        ws.addEventListener("message", onMessage);
        ws.addEventListener("error", onError, { once: true });
        ws.addEventListener("close", onClose, { once: true });
      }
    });
  }

  private handleText(raw: string) {
    let msg: RelayControlMessage;
    try {
      msg = JSON.parse(raw) as RelayControlMessage;
    } catch {
      return;
    }
    if (msg.type === "peer-joined" && msg.peer.role === "node") {
      this.onlineNodes.set(msg.peer.peerId, msg.peer);
      this.onPeersChange?.(this.listOnlineNodes());
      return;
    }
    if (msg.type === "peer-left") {
      if (this.onlineNodes.delete(msg.peerId)) {
        this.onPeersChange?.(this.listOnlineNodes());
      }
      const pending = this.pendingHandshakes.get(msg.peerId);
      if (pending) {
        pending.cancelled = true;
        clearTimeout(pending.timer);
        this.pendingHandshakes.delete(msg.peerId);
        pending.reject(new Error("远端物理机已离线"));
      }
      this.closeNodeSession(msg.peerId, new Error("远端物理机已离线"));
      return;
    }
    if (msg.type === "knock-result" && msg.fromPeerId) {
      const pending = this.pendingKnocks.get(msg.fromPeerId);
      if (!pending) return;
      this.pendingKnocks.delete(msg.fromPeerId);
      clearTimeout(pending.timer);
      if (!msg.approved) {
        pending.reject(new Error(msg.error || "配对请求被拒绝"));
      } else {
        pending.resolve();
      }
      return;
    }
    if (msg.type === "signal" && msg.fromPeerId && msg.data) {
      const session = this.sessions.get(msg.fromPeerId);
      const signal = msg.data as RtcSignalPayload;
      if (session?.rtcPc) {
        if (signal.kind === "rtc-answer") {
          if (session.p2pDiag) {
            for (const line of signal.sdp.split(/\r?\n/)) {
              if (line.startsWith("a=candidate:")) {
                const summary = summarizeIceCandidate(line);
                if (!session.p2pDiag.remoteCandidates.includes(summary)) {
                  session.p2pDiag.remoteCandidates.push(summary);
                }
              }
            }
          }
          void session.rtcPc.setRemoteAnswer(signal.sdp).catch(() => undefined);
        } else if (signal.kind === "rtc-ice") {
          if (session.p2pDiag && signal.candidate?.candidate) {
            const summary = summarizeIceCandidate(signal.candidate.candidate);
            if (!session.p2pDiag.remoteCandidates.includes(summary)) {
              session.p2pDiag.remoteCandidates.push(summary);
            }
          }
          void session.rtcPc
            .addIceCandidate(signal.candidate)
            .catch(() => undefined);
        }
      }
      return;
    }
    if (msg.type === "handshake-ack" && msg.fromPeerId) {
      const nodeId = msg.fromPeerId;
      const pending = this.pendingHandshakes.get(nodeId);
      if (!pending || pending.deriving || pending.cancelled) return;
      if (msg.clientNonce && msg.clientNonce !== pending.clientNonce) return;
      if (!msg.ok) {
        this.pendingHandshakes.delete(nodeId);
        clearTimeout(pending.timer);
        pending.reject(new Error(msg.error || "物理机拒绝握手"));
        return;
      }
      if (
        msg.clientNonce !== pending.clientNonce ||
        typeof msg.nodeNonce !== "string" ||
        !msg.nodeNonce
      ) {
        this.pendingHandshakes.delete(nodeId);
        clearTimeout(pending.timer);
        pending.reject(new Error("握手应答缺少有效的随机数"));
        return;
      }
      // Verify pinned nodePubKey for the invited node when present.
      if (
        nodeId === this.invite.nodeId &&
        this.invite.nodePubKey?.x &&
        this.invite.nodePubKey?.y &&
        !sameEcPublicKey(msg.pubKey, this.invite.nodePubKey)
      ) {
        this.pendingHandshakes.delete(nodeId);
        clearTimeout(pending.timer);
        pending.reject(new Error("物理机公钥与邀请链接不匹配"));
        return;
      }

      pending.deriving = true;
      const nodeNonce = msg.nodeNonce;
      const ackProof = typeof msg.proof === "string" ? msg.proof : "";
      const finishHandshake = async () => {
        if (this.invite.secret) {
          const proofValid = await verifyHandshakeAckProof(
            this.invite.secret,
            this.invite.networkId,
            nodeId,
            msg.pubKey,
            pending.clientNonce,
            nodeNonce,
            ackProof,
          );
          if (!proofValid) {
            throw new Error("物理机身份证明校验失败");
          }
        }
        const [key, p2pKey] = await Promise.all([
          deriveSessionKey(
            this.keypair!.privateKeyJwk,
            msg.pubKey,
            `relay:${this.invite.networkId}:${this.clientId}:${nodeId}:${pending.clientNonce}:${nodeNonce}`,
          ),
          deriveSessionKey(
            this.keypair!.privateKeyJwk,
            msg.pubKey,
            `p2p:${this.invite.networkId}:${this.clientId}:${nodeId}:${pending.clientNonce}:${nodeNonce}`,
          ),
        ]);
        if (
          pending.cancelled ||
          this.closed ||
          this.connectEpoch !== pending.epoch ||
          !this.ws ||
          this.ws.readyState !== WS_OPEN ||
          this.pendingHandshakes.get(nodeId) !== pending
        ) {
          throw new Error("握手已在完成前取消");
        }
        this.pendingHandshakes.delete(nodeId);
        clearTimeout(pending.timer);
        const session: NodeTunnelSession = {
          nodeId,
          channel: new EncryptedChannel(key, "client"),
          p2pChannel: new EncryptedChannel(p2pKey, "client"),
          activePath: "relayed",
          pendingPings: new Map(),
          nextStreamId: 1,
          pendingHttp: new Map(),
          adbStreams: new Map(),
          sendChain: Promise.resolve(),
          ctrlSendChain: Promise.resolve(),
          p2pRecvChain: Promise.resolve(),
          ctrlChunks: { relayed: [], p2p: [] },
          ctrlBytes: { relayed: 0, p2p: 0 },
        };
        this.sessions.set(nodeId, session);
        pending.resolve(session);
      };

      void finishHandshake().catch((err) => {
        if (this.pendingHandshakes.get(nodeId) === pending) {
          this.pendingHandshakes.delete(nodeId);
          clearTimeout(pending.timer);
        }
        if (!pending.cancelled) {
          pending.reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    }
  }

  private dispatchDecrypted(
    session: NodeTunnelSession,
    plain: Uint8Array,
    via: "p2p" | "relayed",
  ) {
    const frame = decodeMuxFrame(plain);
    if (frame.kind === MUX_KIND_PING) {
      const pingId = new TextDecoder().decode(frame.payload);
      const pending = session.pendingPings.get(pingId);
      if (!pending) return;
      session.pendingPings.delete(pingId);
      clearTimeout(pending.timer);
      const rtt = Math.max(0, Date.now() - pending.startedAt);
      if (pending.via === "p2p") session.p2pRttMs = rtt;
      else session.relayRttMs = rtt;
      pending.resolve(rtt);
      return;
    }
    if (frame.kind === MUX_KIND_CTRL && frame.streamId === 0) {
      let fullPayload: Uint8Array | null = null;
      if (frame.flags === MUX_FLAG_CTRL_CHUNK) {
        if (session.ctrlBytes[via] + frame.payload.byteLength <= MAX_CTRL_REASSEMBLY_BYTES) {
          session.ctrlChunks[via].push(frame.payload);
          session.ctrlBytes[via] += frame.payload.byteLength;
        } else {
          session.ctrlChunks[via] = [];
          session.ctrlBytes[via] = 0;
        }
        return;
      }
      if (frame.flags === MUX_FLAG_CTRL_END) {
        if (session.ctrlBytes[via] + frame.payload.byteLength <= MAX_CTRL_REASSEMBLY_BYTES) {
          session.ctrlChunks[via].push(frame.payload);
          const total = session.ctrlBytes[via] + frame.payload.byteLength;
          const merged = new Uint8Array(total);
          let off = 0;
          for (const part of session.ctrlChunks[via]) {
            merged.set(part, off);
            off += part.byteLength;
          }
          fullPayload = merged;
        }
        session.ctrlChunks[via] = [];
        session.ctrlBytes[via] = 0;
      } else {
        fullPayload = frame.payload;
      }
      if (!fullPayload) return;
      const reply = JSON.parse(
        new TextDecoder().decode(fullPayload),
      ) as TunnelHttpResponse;
      const pending = session.pendingHttp.get(reply.reqId);
      if (!pending) return;
      session.pendingHttp.delete(reply.reqId);
      clearTimeout(pending.timer);
      if (reply.error) pending.reject(new Error(reply.error));
      else pending.resolve(reply);
      return;
    }
    if (frame.kind === MUX_KIND_ADB && frame.streamId >= 1) {
      const stream = session.adbStreams.get(frame.streamId);
      if (!stream) return;
      if (frame.flags === MUX_FLAG_CLOSE) {
        session.adbStreams.delete(frame.streamId);
        stream.close();
      } else if (frame.flags === MUX_FLAG_DATA) {
        stream.push(frame.payload);
      }
    }
  }

  private async handleBinary(bytes: Uint8Array) {
    let decoded: { peerId: string; encryptedPayload: Uint8Array };
    try {
      decoded = decodeRelayPacket(bytes);
    } catch {
      return;
    }
    const session = this.sessions.get(decoded.peerId);
    if (!session) return;

    try {
      const plain = await session.channel.decrypt(decoded.encryptedPayload);
      this.dispatchDecrypted(session, plain, "relayed");
    } catch (error) {
      this.closeNodeSession(
        session.nodeId,
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }

  async knockAndPair(
    nodeId: string,
    options?: {
      clientName?: string;
      onSasCode?: (code: string) => void;
      timeoutMs?: number;
    },
  ): Promise<{ sasCode: string }> {
    if (!this.ws || this.ws.readyState !== WS_OPEN || !this.keypair) {
      throw new Error("未连接到 Relay");
    }
    const target = this.onlineNodes.get(nodeId);
    if (!target) {
      throw new Error(`目标物理机 ${nodeId} 不在线`);
    }
    const sasCode = await deriveSasCode(
      this.invite.networkId,
      this.keypair.publicKeyJwk,
      target.pubKey,
    );
    options?.onSasCode?.(sasCode);

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingKnocks.delete(nodeId);
        reject(new Error("等待物理机确认 6 位验证码超时"));
      }, options?.timeoutMs ?? 120_000);
      this.pendingKnocks.set(nodeId, { resolve, reject, timer });
      const msg: RelayControlMessage = {
        type: "knock",
        toPeerId: nodeId,
        pubKey: this.keypair!.publicKeyJwk,
        name: options?.clientName || this.clientId,
      };
      this.ws!.send(JSON.stringify(msg));
    });

    return { sasCode };
  }

  async ensureSession(nodeId: string): Promise<NodeTunnelSession> {
    const existing = this.sessions.get(nodeId);
    if (existing) return existing;
    const inflight = this.handshakePromises.get(nodeId);
    if (inflight) return inflight;
    if (!this.ws || this.ws.readyState !== WS_OPEN || !this.keypair) {
      throw new Error("未连接到 Relay");
    }
    const epoch = this.connectEpoch;
    const promise = (async () => {
      const proof = this.invite.secret
        ? await signInviteProof(
            this.invite.secret,
            this.invite.networkId,
            this.clientId,
          )
        : undefined;
      if (this.closed || this.connectEpoch !== epoch || !this.ws || this.ws.readyState !== WS_OPEN) {
        throw new Error("未连接到 Relay");
      }
      const clientNonce = randomId(16);
      return new Promise<NodeTunnelSession>((resolve, reject) => {
        const entry = {
          resolve,
          reject,
          timer: setTimeout(() => {
            entry.cancelled = true;
            if (this.pendingHandshakes.get(nodeId) === entry) {
              this.pendingHandshakes.delete(nodeId);
            }
            reject(new Error("与物理机建立加密握手超时"));
          }, 10_000),
          clientNonce,
          epoch,
          cancelled: false,
          deriving: false,
        };
        this.pendingHandshakes.set(nodeId, entry);
        const msg: RelayControlMessage = {
          type: "handshake",
          toPeerId: nodeId,
          pubKey: this.keypair!.publicKeyJwk,
          proof,
          name: "webadb-client",
          clientNonce,
        };
        this.ws!.send(JSON.stringify(msg));
      });
    })();
    this.handshakePromises.set(nodeId, promise);
    try {
      return await promise;
    } finally {
      if (this.handshakePromises.get(nodeId) === promise) {
        this.handshakePromises.delete(nodeId);
      }
    }
  }

  private sendMux(
    session: NodeTunnelSession,
    streamId: number,
    flags: number,
    kind: number,
    payload: Uint8Array,
    forceVia?: "p2p" | "relayed",
  ): Promise<void> {
    const mux = encodeMuxFrame({ streamId, flags, kind, payload });
    const task = session.sendChain.then(async () => {
      const useP2p =
        forceVia !== "relayed" &&
        session.rtcDc &&
        session.rtcDc.readyState === "open" &&
        mux.byteLength <= 16_000;
      if (useP2p) {
        const encrypted = await session.p2pChannel.encrypt(mux);
        session.rtcDc!.send(encrypted);
        return;
      }
      if (forceVia === "p2p") {
        throw new Error("P2P DataChannel unavailable");
      }
      if (!this.ws || this.ws.readyState !== WS_OPEN) {
        throw new Error("Relay connection unavailable");
      }
      const encrypted = await session.channel.encrypt(mux);
      this.ws.send(encodeRelayPacket(session.nodeId, encrypted));
    });
    session.sendChain = task.catch(() => undefined);
    return task;
  }

  async pingTunnel(
    nodeId: string,
    via?: "p2p" | "relayed",
    timeoutMs = 5_000,
  ): Promise<number> {
    const session = await this.ensureSession(nodeId);
    const chosenVia: "p2p" | "relayed" =
      via ??
      (session.rtcDc && session.rtcDc.readyState === "open"
        ? "p2p"
        : "relayed");
    const pingId = randomId(6);
    const startedAt = Date.now();
    return new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pendingPings.delete(pingId);
        reject(new Error(`${chosenVia} ping timeout`));
      }, timeoutMs);
      session.pendingPings.set(pingId, {
        via: chosenVia,
        startedAt,
        resolve,
        reject,
        timer,
      });
      void this.sendMux(
        session,
        0,
        MUX_FLAG_DATA,
        MUX_KIND_PING,
        new TextEncoder().encode(pingId),
        chosenVia,
      ).catch((err) => {
        session.pendingPings.delete(pingId);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  async upgradeToP2P(nodeId: string, timeoutMs = 12_000): Promise<boolean> {
    const existing = this.p2pUpgradePromises.get(nodeId);
    if (existing) return existing;
    const task = this.runUpgradeToP2P(nodeId, timeoutMs);
    this.p2pUpgradePromises.set(nodeId, task);
    try {
      return await task;
    } finally {
      if (this.p2pUpgradePromises.get(nodeId) === task) {
        this.p2pUpgradePromises.delete(nodeId);
      }
    }
  }

  private async runUpgradeToP2P(
    nodeId: string,
    timeoutMs: number,
  ): Promise<boolean> {
    const session = await this.ensureSession(nodeId);
    if (session.rtcDc && session.rtcDc.readyState === "open") {
      return true;
    }
    if (!this.ws || this.ws.readyState !== WS_OPEN) {
      return false;
    }

    try {
      session.rtcDc?.close();
      session.rtcPc?.close();
    } catch {}
    session.rtcDc = undefined;
    session.activePath = "relayed";

    const pc = this.rtcFactory();
    session.rtcPc = pc;
    const diag: NodeP2pDiagnostics = {
      state: "connecting",
      iceState: "new",
      localCandidates: [],
      remoteCandidates: [],
      hints: [],
      updatedAt: Date.now(),
    };
    session.p2pDiag = diag;
    const dc = pc.createDataChannel("mesh");

    const sendSignal = (data: RtcSignalPayload) => {
      if (this.ws && this.ws.readyState === WS_OPEN) {
        this.ws.send(
          JSON.stringify({
            type: "signal",
            toPeerId: nodeId,
            data,
          } satisfies RelayControlMessage),
        );
      }
    };

    pc.onIceStateChange?.((state) => {
      diag.iceState = state;
      diag.updatedAt = Date.now();
    });

    pc.onIceCandidate((candidate) => {
      if (candidate?.candidate) {
        const summary = summarizeIceCandidate(candidate.candidate);
        if (!diag.localCandidates.includes(summary)) {
          diag.localCandidates.push(summary);
        }
      }
      sendSignal({ kind: "rtc-ice", candidate });
    });

    dc.onMessage((bytes) => {
      session.p2pRecvChain = session.p2pRecvChain
        .then(() => session.p2pChannel.decrypt(bytes))
        .then((plain) => this.dispatchDecrypted(session, plain, "p2p"))
        .catch(() => {
          if (session.rtcDc === dc) {
            session.rtcDc = undefined;
            session.activePath = "relayed";
            session.p2pRttMs = undefined;
          }
          try {
            dc.close();
          } catch {}
        });
    });

    dc.onClose(() => {
      if (session.rtcDc === dc) {
        session.rtcDc = undefined;
        session.activePath = "relayed";
        session.p2pRttMs = undefined;
        session.ctrlChunks.p2p = [];
        session.ctrlBytes.p2p = 0;
        // Close P2P-pinned ADB streams locally and notify remote agent over Relay
        for (const [sid, stream] of [...session.adbStreams.entries()]) {
          if (stream.via !== "p2p") continue;
          session.adbStreams.delete(sid);
          stream.close(new Error("P2P DataChannel closed"));
          void this.sendMux(
            session,
            sid,
            MUX_FLAG_CLOSE,
            MUX_KIND_ADB,
            new Uint8Array(0),
            "relayed",
          ).catch(() => undefined);
        }
      }
    });

    const opened = new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      dc.onOpen(() => {
        if (session.rtcPc !== pc) return finish(false);
        session.rtcDc = dc;
        session.activePath = "p2p";
        finish(true);
      });
    });

    const offerSdp = await pc.createOffer();
    sendSignal({ kind: "rtc-offer", sdp: offerSdp });

    const ok = await opened;
    if (!ok) {
      const { reason, hints } = buildP2pFailureHints(
        diag.localCandidates,
        diag.remoteCandidates,
        diag.iceState,
      );
      diag.state = "failed";
      diag.reason = reason;
      diag.hints = hints;
      diag.updatedAt = Date.now();
      try {
        dc.close();
        pc.close();
      } catch {}
      if (session.rtcPc === pc) {
        session.rtcPc = undefined;
        session.rtcDc = undefined;
        session.activePath = "relayed";
      }
      return false;
    }

    diag.state = "connected";
    diag.reason = undefined;
    diag.hints = [];
    diag.updatedAt = Date.now();
    await this.pingTunnel(nodeId, "p2p").catch(() => undefined);
    return true;
  }

  getChannelMetrics(nodeId: string): NodeChannelMetrics | null {
    const session = this.sessions.get(nodeId);
    if (!session) return null;
    return {
      activePath: session.activePath,
      relayUrl: this.activeRelayUrl,
      relayRttMs: session.relayRttMs,
      p2pRttMs: session.p2pRttMs,
      p2pDiag: session.p2pDiag
        ? {
            ...session.p2pDiag,
            localCandidates: [...session.p2pDiag.localCandidates],
            remoteCandidates: [...session.p2pDiag.remoteCandidates],
            hints: [...session.p2pDiag.hints],
          }
        : undefined,
    };
  }

  async request(
    nodeId: string,
    path: string,
    options?: {
      method?: string;
      headers?: Record<string, string>;
      body?: Uint8Array | string;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<{
    status: number;
    headers: Record<string, string>;
    body: Uint8Array;
    json<T = unknown>(): T;
  }> {
    const signal = options?.signal;
    const makeAbortError = () => {
      const reason = signal?.reason;
      if (reason instanceof Error) return reason;
      const err = new Error(typeof reason === "string" ? reason : "The operation was aborted");
      err.name = "AbortError";
      return err;
    };
    if (signal?.aborted) {
      throw makeAbortError();
    }

    const session = await (signal
      ? new Promise<NodeTunnelSession>((resolve, reject) => {
          const onAbort = () => reject(makeAbortError());
          signal.addEventListener("abort", onAbort, { once: true });
          this.ensureSession(nodeId).then(
            (s) => {
              signal.removeEventListener("abort", onAbort);
              resolve(s);
            },
            (err) => {
              signal.removeEventListener("abort", onAbort);
              reject(err);
            },
          );
        })
      : this.ensureSession(nodeId));

    if (signal?.aborted) {
      throw makeAbortError();
    }

    const effectiveTimeoutMs =
      typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs)
        ? Math.min(300_000, Math.max(1_000, Math.round(options.timeoutMs)))
        : 25_000;

    const reqId = randomId(8);
    const bodyBytes =
      options?.body === undefined
        ? undefined
        : typeof options.body === "string"
          ? new TextEncoder().encode(options.body)
          : options.body;

    const req: TunnelHttpRequest = {
      type: "http-req",
      reqId,
      method: options?.method ?? "GET",
      path,
      headers: options?.headers,
      bodyBase64: bodyBytes ? bytesToBase64(bodyBytes) : undefined,
      timeoutMs: effectiveTimeoutMs,
    };

    const reply = await new Promise<TunnelHttpResponse>((resolve, reject) => {
      let settled = false;
      let sent = false;
      const cleanup = () => {
        session.pendingHttp.delete(reqId);
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(makeAbortError());
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("加密隧道 HTTP 请求超时"));
      }, effectiveTimeoutMs);

      signal?.addEventListener("abort", onAbort, { once: true });
      session.pendingHttp.set(reqId, {
        resolve: (res) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(res);
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
        timer,
      });

      const payload = new TextEncoder().encode(JSON.stringify(req));
      if (payload.byteLength > MAX_CTRL_REASSEMBLY_BYTES) {
        cleanup();
        reject(new Error("请求体超过加密隧道大小上限"));
        return;
      }
      const sendWholeMessage = async (via: "p2p" | "relayed") => {
        if (settled || signal?.aborted) return;
        if (payload.byteLength <= MAX_P2P_CHUNK_BYTES) {
          await this.sendMux(session, 0, MUX_FLAG_DATA, MUX_KIND_CTRL, payload, via);
          return;
        }
        for (let off = 0; off < payload.byteLength; off += MAX_P2P_CHUNK_BYTES) {
          if (settled || signal?.aborted) return;
          const end = Math.min(off + MAX_P2P_CHUNK_BYTES, payload.byteLength);
          const isLast = end >= payload.byteLength;
          await this.sendMux(
            session,
            0,
            isLast ? MUX_FLAG_CTRL_END : MUX_FLAG_CTRL_CHUNK,
            MUX_KIND_CTRL,
            payload.subarray(off, end),
            via,
          );
        }
      };

      const sendTask = session.ctrlSendChain.then(async () => {
        if (settled || signal?.aborted) return;
        sent = true;
        const preferP2p =
          session.rtcDc && session.rtcDc.readyState === "open";
        if (preferP2p) {
          try {
            await sendWholeMessage("p2p");
            return;
          } catch {
            // If P2P fails mid-message, resend the full request over Relay.
          }
        }
        await sendWholeMessage("relayed");
      });
      session.ctrlSendChain = sendTask.catch(() => undefined);
      void sendTask.catch((err) => {
        if (settled) return;
        if (!sent && signal?.aborted) {
          onAbort();
          return;
        }
        settled = true;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });

    const body = reply.bodyBase64 ? base64ToBytes(reply.bodyBase64) : new Uint8Array(0);
    return {
      status: reply.status,
      headers: reply.headers ?? {},
      body,
      json: <T = unknown>() => JSON.parse(new TextDecoder().decode(body)) as T,
    };
  }

  createAdbConnector(nodeId: string): AdbServerClient.ServerConnector {
    return {
      connect: async (
        _options?: AdbServerClient.ServerConnectionOptions,
      ): Promise<AdbServerClient.ServerConnection> => {
        const session = await this.ensureSession(nodeId);
        const streamId = session.nextStreamId++;
        if (session.nextStreamId > 65000) session.nextStreamId = 1;

        let settled = false;
        let resolveClosed!: (value: undefined) => void;
        let rejectClosed!: (err: Error) => void;
        const closed = new Promise<undefined>((res, rej) => {
          resolveClosed = res;
          rejectClosed = rej;
        });
        void closed.catch(() => undefined);

        let controller!: {
          enqueue(chunk: Uint8Array): Promise<unknown>;
          close(): void;
          error(reason?: unknown): void;
        };

        const readable = new PushReadableStream<Uint8Array>((ctrl) => {
          controller = ctrl;
        });

        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          session.adbStreams.delete(streamId);
          if (err) {
            controller?.error(err);
            rejectClosed(err);
          } else {
            controller?.close();
            resolveClosed(undefined);
          }
        };

        const streamPath: "p2p" | "relayed" =
          session.rtcDc && session.rtcDc.readyState === "open"
            ? "p2p"
            : "relayed";

        let enqueueChain = Promise.resolve();
        session.adbStreams.set(streamId, {
          via: streamPath,
          push: (chunk) => {
            if (settled) return;
            enqueueChain = enqueueChain
              .then(async () => {
                if (!settled) await controller?.enqueue(chunk);
              })
              .catch(() => undefined);
          },
          close: (err) => {
            if (err) {
              finish(err);
            } else {
              void enqueueChain.then(() => finish());
            }
          },
        });

        try {
          await this.sendMux(
            session,
            streamId,
            MUX_FLAG_OPEN,
            MUX_KIND_ADB,
            new Uint8Array(0),
            streamPath,
          );
        } catch (err) {
          session.adbStreams.delete(streamId);
          throw err;
        }

        const writable = new MaybeConsumable.WritableStream<Uint8Array>({
          write: async (chunk) => {
            if (settled) throw new Error("ADB tunnel stream closed");
            const MAX_ADB_CHUNK = 15_800;
            for (let offset = 0; offset < chunk.byteLength; offset += MAX_ADB_CHUNK) {
              if (settled) throw new Error("ADB tunnel stream closed");
              const slice = chunk.subarray(
                offset,
                Math.min(offset + MAX_ADB_CHUNK, chunk.byteLength),
              );
              await this.sendMux(
                session,
                streamId,
                MUX_FLAG_DATA,
                MUX_KIND_ADB,
                slice,
                streamPath,
              );
            }
          },
          close: async () => {
            if (!settled) {
              await this.sendMux(
                session,
                streamId,
                MUX_FLAG_CLOSE,
                MUX_KIND_ADB,
                new Uint8Array(0),
                streamPath,
              ).catch(() => undefined);
              finish();
            }
          },
          abort: async (reason) => {
            if (!settled) {
              await this.sendMux(
                session,
                streamId,
                MUX_FLAG_CLOSE,
                MUX_KIND_ADB,
                new Uint8Array(0),
                streamPath,
              ).catch(() => undefined);
              finish(
                reason instanceof Error
                  ? reason
                  : new Error(String(reason ?? "aborted")),
              );
            }
          },
        });

        return {
          readable,
          writable,
          closed,
          close: async () => {
            if (!settled) {
              await this.sendMux(
                session,
                streamId,
                MUX_FLAG_CLOSE,
                MUX_KIND_ADB,
                new Uint8Array(0),
                streamPath,
              ).catch(() => undefined);
              finish();
            }
          },
        };
      },
      addReverseTunnel: async () => {
        throw new Error("Reverse tunnel is not supported over mesh relay");
      },
      removeReverseTunnel: async () => undefined,
      clearReverseTunnels: async () => undefined,
    };
  }

  private closeNodeSession(nodeId: string, error: Error) {
    const session = this.sessions.get(nodeId);
    if (!session) return;
    this.sessions.delete(nodeId);
    try {
      session.rtcDc?.close();
    } catch {}
    try {
      session.rtcPc?.close();
    } catch {}
    for (const pending of session.pendingPings.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    session.pendingPings.clear();
    for (const pending of session.pendingHttp.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    session.pendingHttp.clear();
    for (const stream of session.adbStreams.values()) {
      stream.close(error);
    }
    session.adbStreams.clear();
  }

  private failAllSessions(error: Error) {
    for (const pending of this.pendingHandshakes.values()) {
      pending.cancelled = true;
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pendingHandshakes.clear();
    this.handshakePromises.clear();
    for (const nodeId of [...this.sessions.keys()]) {
      this.closeNodeSession(nodeId, error);
    }
  }

  close() {
    this.closed = true;
    this.connectEpoch++;
    for (const abort of [...this.activeRaceAborts]) {
      abort();
    }
    this.activeRaceAborts.clear();
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const pending of this.pendingKnocks.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Client closed"));
    }
    this.pendingKnocks.clear();
    this.failAllSessions(new Error("Client closed"));
    this.ws?.close(1000, "Client closed");
    this.ws = null;
  }
}
