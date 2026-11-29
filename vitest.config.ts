import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: { bindings: { ADMIN_TOKEN: "test-token-0123456789" } },
    }),
  ],
  test: {
    // test/ui runs under node --test: it loads the browser scripts with node:vm, which the Workers pool lacks.
    exclude: ["client/**", "node_modules/**", "test/ui/**"],
  },
});
