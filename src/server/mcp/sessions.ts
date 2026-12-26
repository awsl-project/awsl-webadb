import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import {
  KEY_MAP,
  filterElements,
  resolveSessionTarget,
  type ElementNode,
  type SessionSummary,
} from "../../shared/automation";
import { type WebAdbApi, MAX_FILE_BYTES } from "./api";
import { host, size, result, type RegisterTool } from "./tools";

const session = {
  ...host,
  session: z.string().min(1).describe("会话 ID、唯一前缀、包名或 @last（最近聚焦）"),
};
const field = z.string().min(1).max(1000).optional();
const filter = {
  text: field,
  resourceId: field,
  description: field,
  clickableOnly: z.boolean().optional(),
};
const wait = {
  ...filter,
  timeout: z.int().min(1).max(120_000).optional(),
  interval: z.int().min(100).max(10_000).optional(),
};
const selector = { text: field, resourceId: field, description: field, nodeId: field };
const input = { ...selector, value: z.string().max(4096) };
const coordinate = z.int().nonnegative();
const point = { x: coordinate, y: coordinate };
const duration = z.int().min(50).max(3000).optional();
const actions = {
  tap: point,
  long_press: { ...point, duration: z.int().min(100).max(5000).optional() },
  swipe: { ...point, endX: coordinate, endY: coordinate, duration, fling: z.boolean().optional() },
  scroll: { direction: z.enum(["up", "down", "left", "right"]), duration },
  click: selector,
  text: input,
  insert: input,
  key: {
    key: z.union([z.enum(Object.keys(KEY_MAP)), z.int().min(0).max(400)]),
    metaState: z.int().min(0).max(1).optional(),
  },
};
const descriptions: Record<keyof typeof actions, string> = {
  tap: "点击窗口截图的像素坐标",
  long_press: "长按窗口坐标，默认 600 毫秒",
  swipe: "从起点滑到终点，默认 300 毫秒，拖动可设 fling=false",
  scroll: "沿指定方向滑动窗口，默认 300 毫秒",
  click: "点击元素。text、resourceId、description、nodeId 四选一",
  text: "用 value 替换输入框文字。可选一个元素定位条件，默认当前焦点",
  insert: "在光标处插入 value。可选一个元素定位条件，默认当前焦点",
  key: "按下 Android 键，使用名称或数字键码",
};
const step = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("wait"), ...wait }),
  z.strictObject({ type: z.literal("sleep"), ms: z.int().min(0).max(30_000) }),
  z.strictObject({ type: z.literal("screenshot") }),
  ...Object.entries(actions).map(([name, args]) =>
    z.strictObject({ type: z.literal(name as keyof typeof actions), ...args }),
  ),
]);
const actionTypes: Record<string, string> = {
  long_press: "longPress",
  click: "clickElement",
  text: "setText",
  insert: "insertText",
};

async function resolve(api: WebAdbApi, target: string) {
  const sessions = /^[a-f0-9-]{36}$/i.test(target) ? [] : await api.json<SessionSummary[]>("/app-sessions");
  return "/app-sessions/" + encodeURIComponent(resolveSessionTarget(target, sessions));
}

function action(type: string, args: Record<string, unknown>) {
  if (type === "key") {
    const key = args.key;
    const keyCode = typeof key === "string" ? KEY_MAP[key] : key;
    return { type, keyCode, metaState: args.metaState };
  }
  if (type === "click" || type === "text" || type === "insert") {
    const count = Object.keys(selector).filter((key) => args[key] !== undefined).length;
    if (count > 1 || (type === "click" && !count)) throw new Error("请提供一个元素定位条件");
  }
  return { ...args, type: actionTypes[type] ?? type };
}

type Search = z.infer<z.ZodObject<typeof wait>>;

async function elements(api: WebAdbApi, path: string, filter: Search, poll = false) {
  if (poll && !filter.text && !filter.resourceId && !filter.description)
    throw new Error("wait 需要 text、resourceId 或 description");
  const timeout = filter.timeout ?? 10_000;
  const deadline = Date.now() + timeout;
  while (true) {
    const remaining = deadline - Date.now();
    if (poll && remaining <= 0) throw new Error(`等待元素超时（${timeout}ms）`);
    const data = await api.json<{ elements: ElementNode[] }>(
      path + "/elements",
      "GET",
      undefined,
      poll ? remaining : undefined,
    );
    const matched = filterElements(data.elements, filter);
    if (!poll || matched.length) return matched;
    await sleep(Math.min(filter.interval ?? 400, deadline - Date.now()), undefined, { signal: api.signal });
  }
}

async function screenshot(api: WebAdbApi, path: string) {
  const image = await api.sessionExport(path + "/screenshot", "screenshot");
  return {
    type: "image" as const,
    mimeType: "image/jpeg",
    data: Buffer.from(await image.arrayBuffer()).toString("base64"),
  };
}

export function registerSessions(tool: RegisterTool) {
  tool(
    "sessions",
    "列出活跃应用窗口及其 ID、尺寸和焦点状态",
    host,
    async (_, api) => result({ sessions: await api.json("/app-sessions") }),
    true,
  );
  tool("close", "关闭并释放应用窗口", session, async ({ session }, api) =>
    result(await api.json(await resolve(api, session), "DELETE")),
  );
  tool(
    "resize",
    "调整应用窗口像素尺寸",
    { ...session, width: size, height: size },
    async ({ session, width, height }, api) =>
      result(await api.json(await resolve(api, session), "PATCH", { width, height })),
  );
  tool(
    "keyboard",
    "切换 Android 原生软键盘",
    { ...session, enabled: z.boolean() },
    async ({ session, enabled }, api) =>
      result(await api.json(await resolve(api, session), "PATCH", { nativeKeyboard: enabled })),
  );
  for (const [name, label, patch] of [
    ["focus", "聚焦并还原窗口", { focus: true }],
    ["minimize", "最小化窗口", { minimized: true }],
    ["restart", "重新启动窗口内应用", { restart: true }],
  ] as const) {
    tool(name, label, session, async ({ session }, api) =>
      result(await api.json(await resolve(api, session), "PATCH", patch)),
    );
  }
  tool(
    "screenshot",
    "获取应用窗口原始分辨率 JPEG 截图",
    session,
    async ({ session }, api) => ({ content: [await screenshot(api, await resolve(api, session))] }),
    true,
  );
  tool(
    "xml",
    "读取应用窗口的无障碍 XML 树",
    session,
    async ({ session }, api) => {
      const path = await resolve(api, session);
      const xml = await api.sessionExport(path + "/elements?format=xml", "xml");
      return { content: [{ type: "text", text: await xml.text() }] };
    },
    true,
  );
  tool(
    "elements",
    "读取元素，可按属性做不区分大小写的子串过滤。页面变化后请重新获取 nodeId",
    { ...session, ...filter },
    async (a, api) => result({ elements: await elements(api, await resolve(api, a.session), a) }),
    true,
  );
  tool(
    "wait",
    "等待匹配 text、description 或 resourceId 的元素，默认超时 10000 毫秒、间隔 400 毫秒",
    { ...session, ...wait },
    async (a, api) => result({ elements: await elements(api, await resolve(api, a.session), a, true) }),
    true,
  );
  for (const name of Object.keys(actions) as (keyof typeof actions)[]) {
    tool(
      name,
      descriptions[name],
      { ...session, ...actions[name] },
      async ({ session, hostNode, ...args }, api) =>
        result(await api.json((await resolve(api, session)) + "/action", "POST", action(name, args))),
    );
  }
  tool(
    "batch",
    "在同一窗口按顺序执行操作、等待或截图。type 使用工具名，sleep 的 ms 为毫秒。失败即停止，已执行步骤不回滚",
    { ...session, steps: z.array(step).min(1).max(100) },
    async ({ session, steps }, api) => {
      const path = await resolve(api, session);
      const images = [];
      let encodedLength = 0;
      const completed = [];
      for (const [index, item] of steps.entries()) {
        api.signal.throwIfAborted();
        const { type, ...args } = item;
        try {
          if (type === "sleep") await sleep(item.ms, undefined, { signal: api.signal });
          else if (type === "wait") await elements(api, path, item, true);
          else if (type === "screenshot") {
            const image = await screenshot(api, path);
            encodedLength += image.data.length;
            if (encodedLength > Math.ceil(MAX_FILE_BYTES / 3) * 4) throw new Error("批量截图超过 11 MiB");
            images.push(image);
          } else await api.json(path + "/action", "POST", action(type, args));
          completed.push({ index, type });
        } catch (error) {
          throw new Error(
            `步骤 ${index + 1} (${type}) 失败，之前的步骤已执行：${error instanceof Error ? error.message : error}`,
          );
        }
      }
      const output = result({ steps: completed });
      output.content.push(...images);
      return output;
    },
  );
}
