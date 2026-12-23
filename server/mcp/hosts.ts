import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { runP2pDebug } from "../../cli/p2p-debug";
import type { NodeSummary } from "../../shared/nodes";
import type { MeshAgentStatus } from "../mesh/agent";
import { host, result, type RegisterTool } from "./tools";

export function registerHosts(tool: RegisterTool) {
  tool(
    "nodes",
    "列出本机和 HTTP 物理机。includeMesh 可附加当前网络在线节点，id 用作 hostNode",
    { includeMesh: z.boolean().optional() },
    async ({ includeMesh }, api) => {
      const nodes = await api.json<NodeSummary[]>("/nodes");
      if (!includeMesh) return result({ nodes });
      const mesh = await api.connectMesh();
      const peers = mesh.listOnlineNodes().map(({ peerId, name }) => ({
        id: `mesh:${mesh.invite.networkId}:${peerId}`,
        name,
        peerId,
        status: "online",
      }));
      return result({ nodes: [...nodes, ...peers] });
    },
    true,
  );
  tool(
    "health",
    "检查 WebADB 和 ADB 连接状态",
    host,
    async (_, api) => result(await api.json("/health")),
    true,
  );
  tool(
    "doctor",
    "检查目标节点、设备和 MCP 主机的 FFmpeg",
    host,
    async (_, api) => {
      const health = await api
        .json("/health?devices=1")
        .catch((error) => ({ status: "error", message: error.message }));
      const ffmpeg = await promisify(execFile)(process.env.FFMPEG_PATH || "ffmpeg", ["-version"], {
        timeout: 3000,
      }).then(
        ({ stdout }) => ({ version: stdout.split(/\r?\n/)[0] }),
        () => ({ error: "FFmpeg 不可用" }),
      );
      return result({ health, localFfmpeg: ffmpeg });
    },
    true,
  );
  tool(
    "node_version",
    "查看节点版本和更新方式",
    host,
    async (_, api) => result(await api.json("/node/version")),
    true,
  );
  tool(
    "adb_status",
    "查看物理机的 ADB 安装与运行状态",
    host,
    async (_, api) => result(await api.json("/adb/status")),
    true,
  );
  tool(
    "mesh_status",
    "查看本机 Mesh 网络、Relay 状态和连接数",
    {},
    async (_, api) => {
      const { nodeId, nodeName, networkId, relays, connectedClients } =
        await api.json<MeshAgentStatus>("/mesh/status");
      return result({ nodeId, nodeName, networkId, relays, connectedClients });
    },
    true,
  );
  tool(
    "p2p_debug",
    "诊断本机 Mesh 网络的 STUN、Relay 和 P2P，peerId 可限定目标",
    {
      peerId: z.string().regex(/^[a-zA-Z0-9_:-]+$/).optional(),
    },
    async ({ peerId }, api) => {
      const invite = await api.invite();
      if (!invite) throw new Error("当前主机未配置 Mesh 网络");
      return result({ ...(await runP2pDebug({ invite, targetHostNode: peerId })) });
    },
    true,
  );
}
