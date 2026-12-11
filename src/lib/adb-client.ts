import { AdbServerClient } from "@yume-chan/adb";

import {
  LOCAL_NODE_ID,
  nodeWsAdbPath,
  normalizeNodeId,
} from "../../shared/nodes";
import {
  AdbServerWebSocketConnector,
  toWebSocketUrl,
} from "./adb-server-websocket";
import { getMeshClientForNode, isMeshNodeId } from "./node-transport";

const clients = new Map<string, AdbServerClient>();

export function getAdbClient(nodeId?: string) {
  const id = normalizeNodeId(nodeId);
  if (isMeshNodeId(id)) {
    const mesh = getMeshClientForNode(id);
    if (!mesh) {
      throw new Error("Mesh 物理机节点未连接");
    }
    return new AdbServerClient(mesh.client.createAdbConnector(mesh.peerId));
  }
  let client = clients.get(id);
  if (!client) {
    client = new AdbServerClient(
      new AdbServerWebSocketConnector(toWebSocketUrl(nodeWsAdbPath(id))),
    );
    clients.set(id, client);
  }
  return client;
}

export const adbClient = getAdbClient(LOCAL_NODE_ID);
