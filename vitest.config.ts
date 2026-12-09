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
				test: { name: "node", include: ["src/cli/**/*.spec.ts", "src/events/**/*.spec.ts"] },
			},
		],
		coverage: {
			provider: "istanbul",
			include: ["src/**/*.ts"],
			exclude: ["**/*.spec.ts", "src/**/*.d.ts", "src/events/kinds/index.ts"],
			reporter: ["text-summary", "text", "json-summary"],
			// Just under the current numbers. Raise them as coverage grows.
			thresholds: { statements: 98, branches: 88, functions: 98, lines: 99 },
		},
	},
});
