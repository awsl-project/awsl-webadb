import { cliMeshIdentity } from "../../cli/mesh-identity";
import { decodeInviteToken } from "../../shared/mesh/crypto";
import { MAX_MESH_BODY_BYTES, meshResponse } from "../../shared/mesh/protocol";
import { nodeApiPath } from "../../shared/nodes";
import { MeshTunnelClient } from "../../src/lib/mesh/client";
import { fetchSessionExport } from "../../shared/session-export";
import { readBoundedBody } from "../read-bounded-body";

export const MAX_FILE_BYTES = MAX_MESH_BODY_BYTES;

export function query(values: Record<string, string | number | undefined>) {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(values))
    if (value !== undefined) params.set(name, String(value));
  return params.size ? "?" + params : "";
}

export class WebAdbApi {
  private mesh?: MeshTunnelClient;

  constructor(
    private origin: string,
    readonly signal: AbortSignal,
    private hostNode = "local",
  ) {}

  close() {
    this.mesh?.close();
  }

  async invite() {
    const response = await fetch(this.origin + "/api/mesh/status", {
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(10_000)]),
      redirect: "error",
    });
    if (!response.ok) throw new Error("无法读取本机 Mesh 配置");
    const { inviteToken } = await response.json();
    return inviteToken ? decodeInviteToken(inviteToken) : null;
  }

  async connectMesh() {
    if (this.mesh) return this.mesh;
    const invite = await this.invite();
    if (!invite) throw new Error("当前主机未配置 Mesh 网络");
    const identity = await cliMeshIdentity(invite.networkId);
    this.signal.throwIfAborted();
    this.mesh = new MeshTunnelClient({ invite, ...identity });
    this.signal.addEventListener("abort", () => this.close(), { once: true });
    await this.mesh.connect();
    return this.mesh;
  }

  async request(path: string, method = "GET", data?: object, timeoutMs = 30_000): Promise<Response> {
    const body = data instanceof Buffer ? data : data && JSON.stringify(data);
    const headers: Record<string, string> = {};
    if (body !== undefined)
      headers["Content-Type"] = typeof body === "string" ? "application/json" : "application/octet-stream";
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(timeoutMs)]);
    const init = { method, body, headers, signal };
    let response: Response;
    if (this.hostNode.startsWith("mesh:")) {
      const mesh = await this.connectMesh();
      const peer = mesh
        .listOnlineNodes()
        .find((p) => this.hostNode === `mesh:${mesh.invite.networkId}:${p.peerId}`);
      if (!peer) throw new Error("Mesh 节点不在线，请重新读取 nodes");
      response = meshResponse(await mesh.request(peer.peerId, "/api" + path, { ...init, timeoutMs }));
    } else {
      response = await fetch(this.origin + nodeApiPath(this.hostNode, "/api" + path), {
        ...init,
        redirect: "error",
      });
    }
    if (response.ok) return response;
    const raw = await readBoundedBody(response, 64 * 1024);
    const error = await new Response(raw).json().catch(() => null);
    const message = error?.message || `WebADB HTTP ${response.status}`;
    throw new Error(String(message).replace("--device", "transportId"));
  }

  async sessionExport(path: string, format: "screenshot" | "xml") {
    return fetchSessionExport(path, format, async (url) => {
      const response = await this.request(url);
      return new Response(await readBoundedBody(response, MAX_FILE_BYTES), { headers: response.headers });
    });
  }

  async json<T = Record<string, unknown>>(
    path: string,
    method?: string,
    data?: object,
    timeoutMs?: number,
  ): Promise<T> {
    const response = await this.request(path, method, data, timeoutMs);
    const bytes = await readBoundedBody(response, MAX_FILE_BYTES);
    return JSON.parse(bytes.toString());
  }
}
