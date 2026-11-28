import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkDomainImports,
  checkEdges,
  checkForbiddenPatterns,
  LEGACY_EFFECT_CATCH_CEILINGS,
  type PackageManifest,
} from "./package-dag.js";

const repoRoot = join(import.meta.dirname, "..", "..");

const readManifests = (dirName: string): ReadonlyArray<PackageManifest> => {
  const dir = join(repoRoot, dirName);
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir)
    .sort()
    .filter((entry) => existsSync(join(dir, entry, "package.json")))
    .map((entry) => {
      const manifest = JSON.parse(
        readFileSync(join(dir, entry, "package.json"), "utf8"),
      ) as {
        name: string;
        dependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
      };
      const allDeps = {
        ...manifest.dependencies,
        ...manifest.peerDependencies,
      };
      return {
        name: manifest.name.replace("@arbor/", ""),
        internalDependencies: Object.keys(allDeps)
          .filter((dep) => dep.startsWith("@arbor/"))
          .map((dep) => dep.replace("@arbor/", "")),
      };
    });
};

const readPackages = (): ReadonlyArray<PackageManifest> => [
  ...readManifests("packages"),
  ...readManifests("adapters"),
];

const readSources = (
  dirName: string,
): ReadonlyArray<{ readonly path: string; readonly source: string }> => {
  const dir = join(repoRoot, dirName);
  if (!existsSync(dir)) {
    return [];
  }
  const files: Array<{ readonly path: string; readonly source: string }> = [];
  for (const entry of readdirSync(dir).sort()) {
    const srcDir = join(dir, entry, "src");
    if (!existsSync(srcDir)) {
      continue;
    }
    for (const file of readdirSync(srcDir, {
      recursive: true,
      encoding: "utf8",
    }).sort()) {
      if (!file.endsWith(".ts") && !file.endsWith(".tsx")) {
        continue;
      }
      files.push({
        path: `${dirName}/${entry}/src/${file}`,
        source: readFileSync(join(srcDir, file), "utf8"),
      });
    }
  }
  return files;
};

const readDomainSources = (): ReadonlyArray<{
  readonly path: string;
  readonly source: string;
}> => {
  const srcDir = join(repoRoot, "packages", "domain", "src");
  return readdirSync(srcDir, { recursive: true, encoding: "utf8" })
    .sort()
    .filter((entry) => entry.endsWith(".ts"))
    .map((entry) => ({
      path: `packages/domain/src/${entry}`,
      source: readFileSync(join(srcDir, entry), "utf8"),
    }));
};

const dependenciesOf = (name: string): ReadonlyArray<string> =>
  readPackages().find((pkg) => pkg.name === name)?.internalDependencies ?? [];

describe("package DAG architecture", () => {
  it("all packages declare only allowed internal edges", () => {
    expect(checkEdges(readPackages())).toEqual([]);
  });

  it("ports depends on domain only", () => {
    expect([...dependenciesOf("ports")].sort()).toEqual(["domain"]);
  });

  it("api-contracts depends on domain only (DID 10.4.1, P10-002)", () => {
    expect([...dependenciesOf("api-contracts")].sort()).toEqual(["domain"]);
  });

  it("application depends on domain and ports only", () => {
    expect([...dependenciesOf("application")].sort()).toEqual([
      "domain",
      "ports",
    ]);
  });

  it("adapters depend on domain and ports only", () => {
    const adapters = readManifests("adapters");
    expect(adapters.length).toBeGreaterThan(0);
    for (const adapter of adapters) {
      expect(
        [...adapter.internalDependencies].sort(),
        `adapter ${adapter.name}`,
      ).toEqual(["domain", "ports"]);
    }
  });

  it("no unratcheted Effect v4 catch-all error/cause handling or service locator in production sources", () => {
    const sources = [
      ...readSources("packages"),
      ...readSources("adapters"),
      ...readSources("apps"),
    ];
    const sourcePaths = new Set(sources.map((file) => file.path));
    for (const path of Object.keys(LEGACY_EFFECT_CATCH_CEILINGS)) {
      expect(sourcePaths.has(path), `stale ceiling entry: ${path}`).toBe(true);
    }
    expect(checkForbiddenPatterns(sources)).toEqual([]);
  });

  it("checker fails on synthetic Effect v4 catch, catchCause, ceiling growth, and service locator patterns", () => {
    expect(
      checkForbiddenPatterns([
        { path: "x.ts", source: "program.pipe(Effect.catch(() => fallback))" },
      ]),
    ).toEqual(["x.ts: forbidden catch-all error handling"]);

    expect(
      checkForbiddenPatterns([
        {
          path: "y.ts",
          source: "program.pipe(Effect.catchCause(() => Effect.void))",
        },
      ]),
    ).toEqual(["y.ts: forbidden catch-all cause handling"]);

    expect(
      checkForbiddenPatterns([
        {
          path: "packages/tool-runtime/src/runtime.ts",
          source: [
            "a.pipe(Effect.catch(() => Effect.void));",
            "b.pipe(Effect.catch(() => Effect.void));",
          ].join("\n"),
        },
      ]),
    ).toEqual([
      "packages/tool-runtime/src/runtime.ts: forbidden catch-all error handling (2 > 1 allowed)",
    ]);

    expect(
      checkForbiddenPatterns([
        { path: "z.ts", source: "Context.unsafeGet(ctx, Service)" },
      ]),
    ).toEqual(["z.ts: forbidden service locator"]);
  });

  it("domain declares no internal dependency", () => {
    const domain = readPackages().find((pkg) => pkg.name === "domain");
    expect(domain?.internalDependencies).toEqual([]);
  });

  it("domain imports only relative or effect specifiers (zero node: imports)", () => {
    expect(checkDomainImports(readDomainSources())).toEqual([]);
  });

  it("checker fails on a forbidden edge", () => {
    expect(
      checkEdges([{ name: "domain", internalDependencies: ["ports"] }]),
    ).toEqual(["forbidden edge: domain -> ports"]);
  });

  it("checker fails on an unknown package", () => {
    expect(checkEdges([{ name: "mystery", internalDependencies: [] }])).toEqual(
      ["unknown package: mystery"],
    );
  });

  it("checker fails on a deep import", () => {
    expect(
      checkEdges([
        { name: "application", internalDependencies: ["domain/src/internal"] },
      ]),
    ).toEqual(["deep import: application -> domain/src/internal"]);
  });

  it("domain import checker rejects node:, single/double-quoted, side-effect, and dynamic imports", () => {
    expect(
      checkDomainImports([
        { path: "a.ts", source: 'import { db } from "sqlite";' },
        { path: "b.ts", source: 'import { createHash } from "node:crypto";' },
        { path: "c.ts", source: "import { readFileSync } from 'node:fs';" },
        { path: "d.ts", source: 'import "node:fs";' },
        { path: "e.ts", source: "import 'node:path';" },
        { path: "f.ts", source: 'const m = await import("node:crypto");' },
        { path: "g.ts", source: "type T = typeof import('node:os');" },
        {
          path: "clean.ts",
          source: [
            '// Mentioning import "node:crypto" in a comment is allowed',
            'import { Schema } from "effect";',
            "import { WorkId } from './ids.js';",
            'type S = typeof import("./environment.js").EnvironmentSnapshot;',
          ].join("\n"),
        },
      ]),
    ).toEqual([
      'a.ts: forbidden import "sqlite"',
      'b.ts: forbidden import "node:crypto"',
      'c.ts: forbidden import "node:fs"',
      'd.ts: forbidden import "node:fs"',
      'e.ts: forbidden import "node:path"',
      'f.ts: forbidden import "node:crypto"',
      'g.ts: forbidden import "node:os"',
    ]);
  });
});
