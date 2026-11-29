import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["./tests/support/windows-global-setup.ts"],
    setupFiles: ["./tests/support/windows-test-setup.ts"],
    testTimeout: 30_000,
    // Prefer reliability on the constrained Windows host; performance tuning
    // is deferred. Functional, architecture, and Web suites use separate
    // configs and worker budgets.
    maxWorkers: 1,
    include: [
      "packages/*/test/**/*.test.ts",
      "adapters/*/test/**/*.test.ts",
      "apps/*/test/**/*.test.ts",
      "tests/**/*.test.ts",
    ],
    // `apps/web` runs its own jsdom vitest project (`pnpm --filter
    // @arbor/web test`); its tests must not run under the root node-env
    // configuration (P13 `05` §5).
    exclude: [
      "**/node_modules/**",
      "apps/web/**",
      "tests/capability/real-provider/**",
      "tests/architecture/**",
      "tests/capability/black-box/s1-s4-public-api.test.ts",
      "tests/functional/**",
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary"],
      // Workspace `@arbor/*` imports resolve to `dist/*.js` before V8 remaps
      // source maps back to `src/*.{ts,tsx}`; include both so cross-package
      // execution hits remap cleanly while excluding tests and `testkit`.
      include: [
        "packages/*/src/**/*.{ts,tsx}",
        "adapters/*/src/**/*.{ts,tsx}",
        "apps/*/src/**/*.{ts,tsx}",
        "packages/*/dist/**/*.js",
        "adapters/*/dist/**/*.js",
        "apps/*/dist/**/*.js",
      ],
      exclude: [
        "**/*.d.ts",
        "**/test/**",
        "**/tests/**",
        "packages/testkit/**",
      ],
    },
  },
});
