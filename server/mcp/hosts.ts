import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { runP2pDebug } from "../../cli/p2p-debug";
import { NODE_ID_PATTERN, NODE_UPDATE_TIMEOUT_MS, type NodeSummary } from "../../shared/nodes";
import type { MeshAgentStatus } from "../mesh/agent";
import { readBoundedBody } from "../read-bounded-body";
import { host, result, type RegisterTool } from "./tools";

const httpUrl = z.url({ protocol: /^https?$/ });

function meshStatus({ inviteToken, ...status }: MeshAgentStatus) {
  return result(status);
}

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
    "add_node",
    "注册直连 HTTP(S) 物理机",
    {
      name: z.string().min(1),
      url: httpUrl,
      token: z.string().optional(),
    },
    async (body, api) => result(await api.json("/nodes", "POST", body)),
  );
  tool(
    "remove_node",
    "移除已注册的远程物理机",
    {
      id: z
        .string()
        .regex(NODE_ID_PATTERN)
        .refine((id) => id !== "local"),
    },
    async ({ id }, api) => result(await api.json("/nodes/" + id, "DELETE")),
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
    "update_node",
    "更新物理机上的 WebADB 服务，默认重启",
    {
      ...host,
      tarballUrl: httpUrl.optional(),
      restart: z.boolean().optional(),
    },
    async ({ tarballUrl, restart }, api) =>
      result(await api.json("/node/update", "POST", { tarballUrl, restart }, NODE_UPDATE_TIMEOUT_MS)),
  );
  tool(
    "adb_status",
    "查看物理机的 ADB 安装与运行状态",
    host,
    async (_, api) => result(await api.json("/adb/status")),
    true,
  );
  for (const [name, label] of Object.entries({
    start: "启动",
    install: "安装",
    upgrade: "升级",
    uninstall: "卸载",
  })) {
    tool("adb_" + name, label + "物理机上的 ADB", host, async (_, api) =>
      result(await api.json("/adb/" + name, "POST", undefined, 180_000)),
    );
  }

  tool(
    "mesh_status",
    "查看本机 Mesh 网络、成员和待配对请求",
    {},
    async (_, api) => meshStatus(await api.json("/mesh/status")),
    true,
  );
  tool(
    "join",
    "通过邀请令牌或 Relay 地址和短码加入 Mesh 网络，可能替换当前网络",
    {
      invite: z.string().min(1).optional(),
      relay: httpUrl.optional(),
      code: z
        .string()
        .regex(/^[a-zA-Z0-9]{6,12}$/)
        .optional(),
    },
    async ({ invite, relay, code }, api) => {
      if (relay && code && !invite) {
        const response = await fetch(relay.replace(/\/+$/, "") + "/reach/" + code.toUpperCase(), {
          redirect: "error",
          signal: AbortSignal.any([api.signal, AbortSignal.timeout(10_000)]),
        });
        if (!response.ok) throw new Error("短码无效或已过期");
        invite = JSON.parse((await readBoundedBody(response, 8192)).toString()).invite;
      } else if (!invite || relay || code) throw new Error("请提供 invite 或 relay 和 code");
      if (!invite) throw new Error("缺少邀请令牌");
      return meshStatus(await api.json("/mesh/join", "POST", { invite }));
    },
  );
  const peerId = z.string().regex(/^[a-zA-Z0-9_:-]+$/);
  tool(
    "approve",
    "核对配对码后批准 Mesh 配对请求",
    { peerId, sasCode: z.string().regex(/^\d{6}$/) },
    async ({ peerId, sasCode }, api) =>
      meshStatus(await api.json(`/mesh/knocks/${peerId}/approve`, "POST", { sasCode })),
  );
  tool("reject", "拒绝 Mesh 配对请求", { peerId }, async ({ peerId }, api) =>
    meshStatus(await api.json(`/mesh/knocks/${peerId}/reject`, "POST")),
  );
  tool(
    "p2p_debug",
    "诊断本机 Mesh 网络的 STUN、Relay 和 P2P，peerId 可限定目标",
    {
      peerId: peerId.optional(),
    },
    async ({ peerId }, api) => {
      const invite = await api.invite();
      if (!invite) throw new Error("当前主机未配置 Mesh 网络");
      return result({ ...(await runP2pDebug({ invite, targetHostNode: peerId })) });
    },
    true,
  );
}
