import { readdir, readFile, writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";

const dir = new URL("../dist/assets/", import.meta.url);
for (const name of await readdir(dir)) {
  if (!/\.(js|css)$/.test(name)) continue;
  const data = await readFile(new URL(name, dir));
  if (data.length < 1024) continue;
  await writeFile(new URL(name + ".gz", dir), gzipSync(data));
}
