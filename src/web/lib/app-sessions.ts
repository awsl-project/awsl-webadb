import type {
  AppElement,
  AppSessionState,
  SessionSnapshot,
} from "../../shared/sessions";
import { LOCAL_NODE_ID } from "../../shared/nodes";
import { nodeFetch } from "./node-transport";

export async function sessionRequest<T>(
  path: string,
  method = "GET",
  body?: unknown,
  nodeId?: string,
): Promise<T> {
  const init: RequestInit = {
    method,
    headers:
      body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(25_000),
  };
  const response = nodeId
    ? await nodeFetch(nodeId, path, init)
    : await fetch(path, init);
  if (!response.ok) {
    const error = (await response.json().catch(() => ({}))) as {
      message?: string;
    };
    throw new Error(error.message || `操作失败 (${response.status})`);
  }
  return response.json() as Promise<T>;
}

export function createAppSessionsClient(nodeId = LOCAL_NODE_ID) {
  return {
    snapshot: () =>
      sessionRequest<SessionSnapshot>("/api/app-state", "GET", undefined, nodeId),
    open: (body: {
      packageName: string;
      userId: number;
      transportId: string;
      cameraTest?: boolean;
    }) =>
      sessionRequest<AppSessionState>("/api/app-sessions", "POST", body, nodeId),
    close: (id: string) =>
      sessionRequest(`/api/app-sessions/${id}`, "DELETE", undefined, nodeId),
    update: (id: string, body: object) =>
      sessionRequest<AppSessionState>(
        `/api/app-sessions/${id}`,
        "PATCH",
        body,
        nodeId,
      ),
    action: (id: string, body: object) =>
      sessionRequest(`/api/app-sessions/${id}/action`, "POST", body, nodeId),
    elements: (id: string) =>
      sessionRequest<{ xml: string; elements: AppElement[] }>(
        `/api/app-sessions/${id}/elements`,
        "GET",
        undefined,
        nodeId,
      ),
  };
}

export const appSessions = createAppSessionsClient(LOCAL_NODE_ID);
