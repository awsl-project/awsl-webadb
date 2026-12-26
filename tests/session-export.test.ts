import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("CLI exports validate proxy responses before replacing files", async () => {
  let mode = "redirect";
  let followed = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/login") followed = true;
      if (mode === "redirect" && path !== "/login")
        return Response.redirect(new URL("/login", req.url), 302);
      if (mode === "403") return new Response(null, { status: 403 });
      const jpg = path.endsWith("/screenshot");
      const headers = {
        "Content-Type":
          mode === "html"
            ? "text/html"
            : jpg
              ? "image/jpeg"
              : "application/xml",
      };
      return new Response(
        mode === "ok"
          ? jpg
            ? new Uint8Array([255, 216, 255, 217])
            : "<hierarchy/>"
          : "<html>Login</html>",
        { headers },
      );
    },
  });
  const dir = await mkdtemp(join(tmpdir(), "webadb-export-"));
  try {
    for (const format of ["screenshot", "xml"]) {
      const output = join(dir, format);
      await Bun.write(output, "original");
      for (mode of ["redirect", "html", "403", "mislabeled", "ok"]) {
        const process = Bun.spawn(
          [
            "bun",
            "src/cli/index.ts",
            format,
            crypto.randomUUID(),
            "--url",
            server.url.origin,
            "--output",
            output,
          ],
          { stdout: "pipe", stderr: "pipe" },
        );
        expect(await process.exited).toBe(mode === "ok" ? 0 : 1);
        if (mode !== "ok")
          expect(await Bun.file(output).text()).toBe("original");
        else if (format === "xml")
          expect(await Bun.file(output).text()).toBe("<hierarchy/>");
        else
          expect([...(await Bun.file(output).bytes())]).toEqual([
            255, 216, 255, 217,
          ]);
      }
    }
    expect(followed).toBe(false);
  } finally {
    await server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});
