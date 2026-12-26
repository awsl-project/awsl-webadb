export interface SessionSummary {
  id: string;
  packageName: string;
  userId: number;
  transportId: string;
  focusedAt: number;
  width?: number;
  height?: number;
  minimized?: boolean;
}

const UUID_RE = /^[a-f0-9-]{36}$/i;

export function resolveSessionTarget(
  input: string | undefined,
  sessions: SessionSummary[],
): string {
  if (!input) {
    throw new Error("请指定会话 ID、短前缀、应用包名或 @last");
  }
  if (UUID_RE.test(input)) return input;
  if (input === "@last" || input === "last") {
    if (!sessions.length) throw new Error("当前没有活跃的应用会话");
    const sorted = [...sessions].sort((a, b) => b.focusedAt - a.focusedAt);
    return sorted[0]!.id;
  }
  const byPrefix = sessions.filter((s) =>
    s.id.toLowerCase().startsWith(input.toLowerCase()),
  );
  if (byPrefix.length === 1) return byPrefix[0]!.id;
  if (byPrefix.length > 1) {
    throw new Error(
      `会话前缀 "${input}" 匹配到多个会话：${byPrefix.map((s) => `${s.id.slice(0, 8)}(${s.packageName})`).join(", ")}`,
    );
  }
  const byPackage = sessions.filter((s) => s.packageName === input);
  if (byPackage.length === 1) return byPackage[0]!.id;
  if (byPackage.length > 1) {
    throw new Error(
      `包名 "${input}" 存在多个会话（多用户/多设备），请使用会话 ID 前缀：${byPackage.map((s) => `${s.id.slice(0, 8)}(user:${s.userId})`).join(", ")}`,
    );
  }
  throw new Error(`未找到匹配 "${input}" 的活跃会话，请先运行 sessions 查看`);
}

export interface ElementNode {
  nodeId?: string;
  text?: string;
  resourceId?: string;
  description?: string;
  clickable?: boolean;
  bounds?: string;
  [key: string]: unknown;
}

export interface ElementFilter {
  text?: string;
  resourceId?: string;
  description?: string;
  clickableOnly?: boolean;
}

export function filterElements(
  elements: ElementNode[],
  filter: ElementFilter,
): ElementNode[] {
  return elements.filter((node) => {
    if (filter.clickableOnly && !node.clickable) return false;
    if (
      filter.text &&
      !String(node.text ?? "")
        .toLowerCase()
        .includes(filter.text.toLowerCase())
    ) {
      return false;
    }
    if (
      filter.resourceId &&
      !String(node.resourceId ?? "")
        .toLowerCase()
        .includes(filter.resourceId.toLowerCase())
    ) {
      return false;
    }
    if (
      filter.description &&
      !String(node.description ?? "")
        .toLowerCase()
        .includes(filter.description.toLowerCase())
    ) {
      return false;
    }
    return true;
  });
}

export const KEY_MAP: Record<string, number> = {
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
