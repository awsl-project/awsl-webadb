import type { McpServer, CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { NODE_ID_PATTERN } from "../../shared/nodes";
import { WebAdbApi } from "./api";

export const host = {
  hostNode: z
    .string()
    .refine((id) => NODE_ID_PATTERN.test(id) || /^mesh:[^:]+:[^:]+$/.test(id))
    .describe("nodes 返回的物理机 id，默认 local")
    .optional(),
};
export const size = z.int().min(320).max(2560);
export const device = {
  ...host,
  transportId: z
    .string()
    .regex(/^\d{1,20}$/)
    .describe("devices 返回的设备 ID，只有一台时可省略")
    .optional(),
};

export function result(structuredContent: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent };
}

export function createTools(server: McpServer, origin: string, signal?: AbortSignal) {
  return function tool<S extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: S,
    run: (args: z.output<z.ZodObject<S>>, api: WebAdbApi) => Promise<CallToolResult>,
    readOnlyHint = false,
  ) {
    const inputSchema = z.strictObject(shape);
    server.registerTool(
      name,
      { description, inputSchema, annotations: { readOnlyHint } },
      async (args, ctx) => {
        const abort = ctx.mcpReq.signal;
        const api = new WebAdbApi(
          origin,
          signal ? AbortSignal.any([signal, abort]) : abort,
          (args as { hostNode?: string }).hostNode,
        );
        try {
          return await run(args, api);
        } finally {
          api.close();
        }
      },
    );
  };
}

export type RegisterTool = ReturnType<typeof createTools>;
