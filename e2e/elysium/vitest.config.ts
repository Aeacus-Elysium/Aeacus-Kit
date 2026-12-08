import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// Same source aliases as the root config. Only this config runs e2e/elysium, so `pnpm test` never starts it.
export default defineConfig({
  resolve: {
    alias: [
      { find: "@aeacus/verifier", replacement: resolve(root, "services/verifier/src/index.ts") },
      { find: "@aeacus/facilitator", replacement: resolve(root, "services/facilitator/src/index.ts") },
      { find: "@aeacus/contracts-client/submit", replacement: resolve(root, "packages/contracts-client/src/submit.ts") },
      { find: /^@aeacus\/(.*)$/, replacement: resolve(root, "packages/$1/src/index.ts") },
      { find: "@witness/core", replacement: resolve(root, "vendor/witness-core/src/index.ts") },
    ],
  },
  test: {
    root,
    include: ["e2e/elysium/*.e2e.ts"],
    testTimeout: 900_000,
    hookTimeout: 180_000,
  },
});
