import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = join(import.meta.dirname, "..", "..");
const source = (path: string) => readFileSync(join(repoRoot, path), "utf8");

describe("Windows native sandbox boundary", () => {
  it("excludes @arbor/sandbox-windows from Linux production composition (CONV-06)", () => {
    const appPackage = JSON.parse(
      source("apps/single-workspace/package.json"),
    ) as { dependencies: Record<string, string> };
    const composition = source("apps/single-workspace/src/composition.ts");

    expect(appPackage.dependencies["@arbor/sandbox-windows"]).toBeUndefined();
    expect(composition).not.toContain('from "@arbor/sandbox-windows"');
    expect(composition).not.toContain("makeWindowsSandboxProcessPort(");
    expect(composition).toContain("nativeSandboxProcessPort");
  });

  it("removes the retired adapters/sandbox-windows package from the repository", () => {
    expect(existsSync(join(repoRoot, "adapters/sandbox-windows"))).toBe(false);
  });
});
