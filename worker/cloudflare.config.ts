import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
	worker: {
		name: "awsl-webadb-relay",
		compatibilityDate: "2025-12-01",
		entrypoint: "index.ts",
		assets: {
			notFoundHandling: "single-page-application",
		},
		domains: [
			"webadb.solarhell.com",
		],
		env: {
			MESH_ROOM: bindings.durableObject({
				worker: "awsl-webadb-relay",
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
