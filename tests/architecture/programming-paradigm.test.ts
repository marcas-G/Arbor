import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  collectModuleSpecifiers,
  collectTypeAssertions,
  parseSourceFile,
  walkSourceFiles,
} from "./ast-utils.js";

const root = join(import.meta.dirname, "..", "..");
const productionRoots = ["packages", "apps", "adapters"];
const excludedSegments = [
  "\\test\\",
  "\\tests\\",
  "/test/",
  "/tests/",
  "fixtures",
];
const baselineTypeEscapeCount = 108;

describe("programming paradigm regression guards", () => {
  it("does not increase production unknown-to-unknown type escapes or introduce as-any assertions", () => {
    const files = productionRoots
      .flatMap((directory) =>
        walkSourceFiles(join(root, directory), [".ts", ".tsx"]),
      )
      .filter(
        (path) => !excludedSegments.some((segment) => path.includes(segment)),
      );

    const doubleAssertions: string[] = [];
    const asAnyAssertions: string[] = [];
    for (const path of files) {
      const rel = relative(root, path).replaceAll("\\", "/");
      const parsed = parseSourceFile(path, readFileSync(path, "utf8"));
      for (const site of collectTypeAssertions(parsed)) {
        if (site.kind === "double-assertion") {
          doubleAssertions.push(`${rel}:${site.line}`);
        } else if (site.kind === "as-any") {
          asAnyAssertions.push(`${rel}:${site.line}`);
        }
      }
    }

    expect(asAnyAssertions).toEqual([]);
    expect(doubleAssertions.length).toBeLessThanOrEqual(
      baselineTypeEscapeCount,
    );
  });

  it("keeps the Domain package free of infrastructure imports", () => {
    const domainFiles = walkSourceFiles(join(root, "packages", "domain"), [
      ".ts",
      ".tsx",
    ]).filter(
      (path) =>
        !path.includes("/test/") &&
        !path.includes("/tests/") &&
        !path.includes("\\test\\") &&
        !path.includes("\\tests\\"),
    );
    const forbidden =
      /^(?:node:|effect\/unstable\/sql|@arbor\/(?:ports|application|provider|tool-runtime|persistence))/;
    const violations = domainFiles.flatMap((path) => {
      const parsed = parseSourceFile(path, readFileSync(path, "utf8"));
      return collectModuleSpecifiers(parsed)
        .filter((site) => forbidden.test(site.specifier))
        .map((site) => `${path}:${site.line}: ${site.specifier}`);
    });
    expect(violations).toEqual([]);
  });

  it("keeps the proof-level manifest present", () => {
    const manifest = readFileSync(
      join(root, "planning", "reviews", "paradigm-07-test-proof-levels.md"),
      "utf8",
    );
    for (const level of ["Pure", "Port", "Application", "Process", "Public"]) {
      expect(manifest).toContain(`| ${level} |`);
    }
  });
});
