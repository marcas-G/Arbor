import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  collectIdentifierNames,
  collectModuleSpecifiers,
  parseSourceFile,
  walkSourceFiles,
} from "./ast-utils.js";

const repoRoot = join(import.meta.dirname, "..", "..");

/** The P12 `04` §2 observability module physical home (E-16). */
const OBSERVABILITY_IMPORT =
  /^(\.\/observability|\.\.\/observability|\.\.\/\.\.\/projection-runtime|@arbor\/projection-runtime)/;

/** Telemetry / observability services that must never enter a decision R channel. */
const TELEMETRY_SERVICES = [
  "UsageService",
  "HealthPort",
  "PersistenceHealthProbe",
  "TelemetryService",
  "ObservabilityService",
] as const;

const DECISION_FILES = [
  ["packages/execution-runtime/src/scheduler.ts", "scheduler"],
  ["packages/tool-runtime/src/admission.ts", "tool admission"],
] as const;

describe("-observability-boundaries (G4 / CI-3)", () => {
  it("scheduler and tool admission do not import the observability module or projection-runtime", () => {
    for (const [relativePath, label] of DECISION_FILES) {
      const file = join(repoRoot, relativePath);
      const parsed = parseSourceFile(file, readFileSync(file, "utf8"));
      for (const site of collectModuleSpecifiers(parsed)) {
        expect(
          OBSERVABILITY_IMPORT.test(site.specifier),
          `${label} (${relativePath}:${site.line}): forbidden observability import "${site.specifier}"`,
        ).toBe(false);
      }
    }
  });

  it("scheduler decide() / tool admission R channels contain no telemetry service", () => {
    for (const [relativePath, label] of DECISION_FILES) {
      const file = join(repoRoot, relativePath);
      const parsed = parseSourceFile(file, readFileSync(file, "utf8"));
      const identifiers = collectIdentifierNames(parsed);
      for (const service of TELEMETRY_SERVICES) {
        expect(
          identifiers.has(service),
          `${label} (${relativePath}): telemetry service "${service}" must not be reachable from its R channel`,
        ).toBe(false);
      }
    }
  });

  it("no source file under execution-runtime / tool-runtime imports the observability module", () => {
    const roots = [
      "packages/execution-runtime/src",
      "packages/tool-runtime/src",
    ];
    for (const rootDir of roots) {
      for (const file of walkSourceFiles(join(repoRoot, rootDir), [".ts"])) {
        const rel = relative(repoRoot, file).replaceAll("\\", "/");
        const parsed = parseSourceFile(file, readFileSync(file, "utf8"));
        for (const site of collectModuleSpecifiers(parsed)) {
          expect(
            OBSERVABILITY_IMPORT.test(site.specifier) ||
              site.specifier.includes("observability") ||
              site.specifier.includes("projection-runtime"),
            `${rel}:${site.line}: forbidden observability import "${site.specifier}"`,
          ).toBe(false);
        }
      }
    }
  });
});
