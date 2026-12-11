import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { bindings, defineConfig, exports } from "cf/config";

function loadLocalEnv(): Record<string, string> {
	const out: Record<string, string> = {};
	const envFile = resolve(import.meta.dirname, ".env.local");
	if (!existsSync(envFile)) return out;
	for (const line of readFileSync(envFile, "utf8").split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const idx = trimmed.indexOf("=");
		if (idx <= 0) continue;
		const key = trimmed.slice(0, idx).trim();
		const val = trimmed.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
		if (key) out[key] = val;
	}
	return out;
}

const localEnv = loadLocalEnv();
const workerName =
	(process.env.WEBADB_WORKER_NAME ?? localEnv.WEBADB_WORKER_NAME)?.trim() ||
	"awsl-webadb-relay";
const rawDomains =
	process.env.WEBADB_CUSTOM_DOMAINS ??
	process.env.WEBADB_CUSTOM_DOMAIN ??
	localEnv.WEBADB_CUSTOM_DOMAINS ??
	localEnv.WEBADB_CUSTOM_DOMAIN ??
	"";
const domains = rawDomains
	.split(",")
	.map((d) => d.trim())
	.filter(Boolean);

export default defineConfig({
	worker: {
		name: workerName,
		compatibilityDate: "2025-12-01",
		entrypoint: "index.ts",
		assets: {
			notFoundHandling: "single-page-application",
		},
		...(domains.length > 0 ? { domains } : {}),
		env: {
			MESH_ROOM: bindings.durableObject({
				worker: workerName,
				exportName: "MeshRoom",
			}),
		},
		exports: {
			MeshRoom: exports.durableObject({
				storage: "sqlite",
			}),
		},
	},
});
