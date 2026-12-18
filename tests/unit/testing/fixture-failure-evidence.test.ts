import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  archiveProductionFixtureFailure,
  writeProductionFixtureArchiveSkipped,
} from "../../functional/support/fixture-failure-evidence.js";
import type { ProductionFixture } from "../../functional/support/production-fixture.js";

const cleanupPaths: string[] = [];

const makeMockSchema44Fixture = (): ProductionFixture => {
  const schemaRoot = mkdtempSync(
    join(resolve(process.cwd()), ".arbor-functional-schema44-unit-"),
  );
  cleanupPaths.push(schemaRoot);
  const fixtureDir = join(schemaRoot, "fixture-unit");
  const workspaceDir = join(fixtureDir, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
  const databaseFile = join(fixtureDir, "arbor.db");
  writeFileSync(databaseFile, "sqlite-placeholder", "utf8");
  return {
    directory: fixtureDir,
    databaseFile,
    workspaceDirectory: workspaceDir,
    daemonsExited: () => true,
  } as unknown as ProductionFixture;
};

afterEach(() => {
  while (cleanupPaths.length > 0) {
    const p = cleanupPaths.pop();
    if (p !== undefined) {
      rmSync(p, { recursive: true, force: true });
    }
  }
});

describe("fixture-failure-evidence result directory handling", () => {
  it("normalizes bare .test-results root to .test-results/direct-failures instead of throwing a secondary teardown error", () => {
    const fixture = makeMockSchema44Fixture();
    const bareResultsRoot = resolve(process.cwd(), ".test-results");

    const archivedDir = archiveProductionFixtureFailure({
      fixture,
      resultDirectory: bareResultsRoot,
      artifactPrefix: "unit-bare-root",
      evidence: { reason: "simulated-failure" },
    });
    cleanupPaths.push(archivedDir);

    expect(archivedDir).toContain(
      join(bareResultsRoot, "direct-failures", "unit-bare-root-"),
    );
    expect(existsSync(join(archivedDir, "failure-evidence.json"))).toBe(true);
    const parsed = JSON.parse(
      readFileSync(join(archivedDir, "failure-evidence.json"), "utf8"),
    ) as { reason: string; databaseFile: string };
    expect(parsed.reason).toBe("simulated-failure");
    expect(existsSync(parsed.databaseFile)).toBe(true);
  });

  it("supports writeProductionFixtureArchiveSkipped with both bare .test-results and explicit child directory", () => {
    const fixture = makeMockSchema44Fixture();
    const childResultsDir = resolve(
      process.cwd(),
      ".test-results",
      `unit-child-${Date.now()}`,
    );
    cleanupPaths.push(childResultsDir);

    const skippedFile = writeProductionFixtureArchiveSkipped({
      fixture,
      resultDirectory: childResultsDir,
      evidence: { note: "skipped-check" },
    });
    expect(existsSync(skippedFile)).toBe(true);
  });

  it("still rejects escaping result directories outside .test-results", () => {
    const fixture = makeMockSchema44Fixture();
    const outsideDir = resolve(process.cwd(), "..");
    expect(() =>
      archiveProductionFixtureFailure({
        fixture,
        resultDirectory: outsideDir,
        artifactPrefix: "unit-escape",
        evidence: {},
      }),
    ).toThrow(/direct \.test-results child/);
  });
});
