import { cliMeshIdentity } from "./client-identity";
import dns from "node:dns/promises";
import { RTCPeerConnection, RTCSessionDescription } from "werift";
import { DEFAULT_ICE_SERVERS } from "../../shared/mesh/protocol";
import type { InvitePayload } from "../../shared/mesh/crypto";
import { MeshTunnelClient } from "../../shared/mesh/client";

export interface StunDnsCheck {
  host: string;
  address?: string;
  isFakeIp: boolean;
  error?: string;
}

export interface PeerP2pDebugReport {
  peerId: string;
  name: string;
  relayRttMs?: number;
  p2pOk: boolean;
  p2pRttMs?: number;
  iceStates: string[];
  localCandidates: string[];
  remoteCandidates: string[];
  warnings: string[];
}

export interface P2pDebugReport {
  relayUrl: string;
  stunDns: StunDnsCheck[];
  peers: PeerP2pDebugReport[];
  recommendations: string[];
}

function isFakeIp(ip?: string) {
  return Boolean(ip && /^198\.1[89]\./.test(ip));
}

function summarizeCandidate(raw: string): string {
  const parts = raw.replace(/^a=/, "").trim().split(/\s+/);
  const ip = parts[4] ?? "?";
  const port = parts[5] ?? "?";
  const typIdx = parts.indexOf("typ");
  const typ = typIdx >= 0 ? (parts[typIdx + 1] ?? "?") : "?";
  return `${typ} ${ip}:${port}`;
}

export async function runP2pDebug(options: {
  invite: InvitePayload;
  targetHostNode?: string;
  timeoutMs?: number;
}): Promise<P2pDebugReport> {
  const timeoutMs = options.timeoutMs ?? 10_000;

  // 1. Check DNS resolution for configured STUN servers (detect Fake-IP)
  const stunHosts = Array.from(
    new Set(
      DEFAULT_ICE_SERVERS.map((s) =>
        s.urls.replace(/^stuns?:/, "").split(":")[0],
      ).filter(Boolean),
    ),
  );
  const stunDns: StunDnsCheck[] = await Promise.all(
    stunHosts.map(async (host) => {
      try {
        const res = await dns.lookup(host, { family: 4 });
        return {
          host,
          address: res.address,
          isFakeIp: isFakeIp(res.address),
        };
      } catch (error) {
        return {
          host,
          isFakeIp: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }),
  );

  // 2. Connect to Relay and inspect P2P upgrade for each target peer
  let currentPeerTrace: {
    localCandidates: string[];
    remoteCandidates: string[];
    iceStates: string[];
  } | null = null;

  const client = new MeshTunnelClient({
    invite: options.invite,
    ...await cliMeshIdentity(options.invite.networkId),
    rtcFactory: () => {
      const pc = new RTCPeerConnection({
        iceServers: DEFAULT_ICE_SERVERS,
        iceUseIpv4: true,
        iceUseIpv6: false,
      });
      const trace = currentPeerTrace;
      pc.iceConnectionStateChange.subscribe((state) => {
        trace?.iceStates.push(String(state));
      });
      return {
        createDataChannel(label) {
          const dc = pc.createDataChannel(label, { ordered: true });
          return {
            get bufferedAmount() { return dc.bufferedAmount; },
            get readyState() {
              return dc.readyState;
            },
            send(data) {
              dc.send(Buffer.from(data));
            },
            close() {
              dc.close();
            },
            onOpen(cb) {
              if (dc.readyState === "open") cb();
              else
                dc.stateChanged.subscribe((s) => {
                  if (s === "open") cb();
                });
            },
            onClose(cb) {
              dc.stateChanged.subscribe((s) => {
                if (s === "closed" || s === "closing") cb();
              });
            },
            onMessage(cb) {
              dc.onMessage.subscribe((raw) => {
                const bytes = Buffer.isBuffer(raw)
                  ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
                  : typeof raw === "string"
                    ? new TextEncoder().encode(raw)
                    : new Uint8Array(raw);
                cb(bytes);
              });
            },
          };
        },
        async createOffer() {
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          return pc.localDescription?.sdp ?? offer.sdp;
        },
        async setRemoteAnswer(sdp) {
          if (trace) {
            for (const line of sdp.split(/\r?\n/)) {
              if (line.startsWith("a=candidate:")) {
                const summary = summarizeCandidate(line);
                if (!trace.remoteCandidates.includes(summary)) {
                  trace.remoteCandidates.push(summary);
                }
              }
            }
          }
          await pc.setRemoteDescription(new RTCSessionDescription(sdp, "answer"));
        },
        async addIceCandidate(c) {
          if (trace && c.candidate) {
            const summary = summarizeCandidate(c.candidate);
            if (!trace.remoteCandidates.includes(summary)) {
              trace.remoteCandidates.push(summary);
            }
          }
          await pc.addIceCandidate(c);
        },
        onIceCandidate(cb) {
          pc.onIceCandidate.subscribe((c) => {
            if (!c?.candidate) return;
            if (trace) {
              const summary = summarizeCandidate(c.candidate);
              if (!trace.localCandidates.includes(summary)) {
                trace.localCandidates.push(summary);
              }
            }
            cb({
              candidate: c.candidate,
              sdpMid: c.sdpMid,
              sdpMLineIndex: c.sdpMLineIndex,
            });
          });
        },
        close() {
          void pc.close();
        },
      };
    },
  });

  try {
    const relayUrl = await client.connect(timeoutMs);
    let targets = client.listOnlineNodes();
    if (options.targetHostNode && options.targetHostNode !== "local") {
      const want = options.targetHostNode;
      targets = targets.filter((p) => p.peerId === want || p.name === want);
    }

    const peers: PeerP2pDebugReport[] = [];
    for (const peer of targets) {
      const trace = {
        localCandidates: [] as string[],
        remoteCandidates: [] as string[],
        iceStates: [] as string[],
      };
      currentPeerTrace = trace;

      let relayRttMs: number | undefined;
      try {
        relayRttMs = await client.pingTunnel(peer.peerId, "relayed", 5_000);
      } catch {}

      const p2pOk = await client
        .upgradeToP2P(peer.peerId, timeoutMs)
        .catch(() => false);
      const metrics = client.getChannelMetrics(peer.peerId);
      const warnings: string[] = [];

      if (trace.localCandidates.some((c) => c.includes("198.18.") || c.includes("198.19."))) {
        warnings.push("本机采集到 Fake-IP/TUN 候选地址 (198.18.0.0/15)");
      }
      if (trace.remoteCandidates.some((c) => c.includes("198.18.") || c.includes("198.19."))) {
        warnings.push("远端节点上报了 Fake-IP/TUN 候选地址 (198.18.0.0/15)");
      }
      if (!p2pOk) {
        warnings.push("WebRTC P2P 建连超时或失败，当前回退到 Relay 通道");
      }

      peers.push({
        peerId: peer.peerId,
        name: peer.name,
        relayRttMs,
        p2pOk,
        p2pRttMs: metrics?.p2pRttMs,
        iceStates: trace.iceStates,
        localCandidates: trace.localCandidates,
        remoteCandidates: trace.remoteCandidates,
        warnings,
      });
    }

    const recommendations: string[] = [];
    const fakeStunHosts = stunDns.filter((s) => s.isFakeIp).map((s) => s.host);
    if (fakeStunHosts.length > 0) {
      recommendations.push(
        `STUN 域名 (${fakeStunHosts.join(", ")}) 被解析为 Fake-IP (198.18.x.x)。请仅将这几个 STUN 域名加入代理的 fake-ip-filter 并配置 DIRECT 规则（无需关闭全局 Fake-IP）。`,
      );
    }
    if (peers.some((p) => !p.p2pOk)) {
      recommendations.push(
        "若同局域网仍无法 P2P：1) 检查 macOS「隐私与安全性 → 本地网络」是否放行浏览器；2) 若使用 TUN 代理，请在 route-exclude-address 中放行 224.0.0.251/32（mDNS）及局域网网段。",
      );
    }

    return { relayUrl, stunDns, peers, recommendations };
  } finally {
    client.close();
  }
}
