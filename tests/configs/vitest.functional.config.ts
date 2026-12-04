import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

const MIN_WORKERS = 1;
const MAX_WORKERS = 4;

function resolveFunctionalMaxWorkers(): number {
  const raw = process.env.ARBOR_FUNCTIONAL_MAX_WORKERS?.trim();
  if (raw !== undefined && raw.length > 0) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= MIN_WORKERS) {
      return Math.min(MAX_WORKERS, Math.max(MIN_WORKERS, parsed));
    }
  }
  return availableParallelism() >= 2 ? 2 : 1;
}

const maxWorkers = resolveFunctionalMaxWorkers();

export default defineConfig({
  test: {
    globalSetup: [
      "./tests/support/windows-global-setup.ts",
      "./tests/functional/support/schema44-global-setup.ts",
    ],
    setupFiles: ["./tests/support/windows-test-setup.ts"],
    include: [
      "tests/capability/black-box/s1-s4-public-api.test.ts",
      "tests/functional/process/**/*.functional.test.ts",
      "tests/functional/package/**/*.functional.test.ts",
    ],
    exclude: ["**/node_modules/**"],
    testTimeout: 90_000,
    hookTimeout: 90_000,
    fileParallelism: maxWorkers > 1,
    maxWorkers,
    reporters: ["verbose"],
  },
});
