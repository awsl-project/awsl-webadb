import { expect, test } from "bun:test";
import { fetchAppMetadata } from "../src/web/lib/app-metadata";

test("app metadata retries temporary failures and respects cancellation and permanent errors", async () => {
  let attempts = 0;
  let status = 429;
  const controller = new AbortController();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      attempts++;
      if (status === 503) controller.abort();
      if (status === 429 && attempts > 1)
        return Response.json({ name: "demo" });
      return new Response(null, { status });
    },
  });
  try {
    const url = server.url.href;
    expect(await fetchAppMetadata(url, controller.signal)).toEqual({
      name: "demo",
    });
    expect(attempts).toBe(2);
    status = 403;
    expect(await fetchAppMetadata(url, controller.signal)).toBeNull();
    expect(attempts).toBe(3);
    status = 503;
    await expect(fetchAppMetadata(url, controller.signal)).rejects.toThrow();
    expect(attempts).toBe(4);
  } finally {
    await server.stop(true);
  }
});
