import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		projects: [
			{
				plugins: [
					cloudflareTest({
						wrangler: { configPath: "./wrangler.jsonc" },
						miniflare: {
							bindings: { WEBHOOK_SECRET: "test-webhook-secret", ADMIN_TOKEN: "test-admin-token" },
						},
					}),
				],
				test: { name: "hub", include: ["src/hub/**/*.spec.ts"] },
			},
			{
				test: {
					name: "node",
					include: ["src/cli/**/*.spec.ts", "src/events/**/*.spec.ts"],
					setupFiles: ["test/setup-node.ts"],
					globalSetup: ["test/build.ts"],
				},
			},
		],
		coverage: {
			provider: "istanbul",
			include: ["src/**/*.ts"],
			// bin.ts and exit.ts run only as their own process: exit.spec.ts spawns one.
			exclude: [
				"**/*.spec.ts",
				"src/**/*.d.ts",
				"src/**/index.ts",
				"src/cli/bin.ts",
				"src/cli/exit.ts",
			],
			reporter: ["text-summary", "text", "json-summary"],
			// Just under the current numbers. Raise them as coverage grows.
			thresholds: { statements: 99.45, branches: 94.85, functions: 99.3, lines: 99.85 },
		},
	},
});
