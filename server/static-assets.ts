import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import type { Express } from "express";

export function serveVersionedAssets(app: Express, distDir: string) {
  app.get(/^\/assets\/[\w.-]+-[\w-]{8}\.(js|css)$/, async (request, response, next) => {
    const path = resolve(distDir, `.${request.path}`);
    if (!existsSync(path)) return next();
    response.set("Cache-Control", "public, max-age=31536000, immutable");
    if (!existsSync(path + ".gz")) return next();
    response.vary("Accept-Encoding");
    if (request.headers.range || request.acceptsEncodings("gzip", "identity") !== "gzip") return next();
    const data = await readFile(path + ".gz");
    response.set("Content-Encoding", "gzip").type(extname(path)).send(data);
  });
}
