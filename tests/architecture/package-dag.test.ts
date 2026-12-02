import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseSourceFile,
  tryReadTextFile,
  walkSourceFiles,
} from "./ast-utils.js";
import {
  checkDomainImports,
  checkEdges,
  checkForbiddenPatterns,
  checkPackageSourceImports,
  countEffectCatchCalls,
  LEGACY_EFFECT_CATCH_CEILINGS,
  type PackageManifest,
} from "./package-dag.js";

const repoRoot = join(import.meta.dirname, "..", "..");

const toPosix = (filePath: string): string => filePath.split(sep).join("/");

const listSubdirectories = (dir: string): ReadonlyArray<string> => {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
};

const readManifests = (dirName: string): ReadonlyArray<PackageManifest> => {
  const dir = join(repoRoot, dirName);
  const manifests: PackageManifest[] = [];
  for (const entry of listSubdirectories(dir)) {
    const raw = tryReadTextFile(join(dir, entry, "package.json"));
    if (raw === undefined) continue;
    const manifest = JSON.parse(raw) as {
      name: string;
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    const allDeps = {
      ...manifest.dependencies,
      ...manifest.peerDependencies,
    };
    manifests.push({
      name: manifest.name.replace("@arbor/", ""),
      internalDependencies: Object.keys(allDeps)
        .filter((dep) => dep.startsWith("@arbor/"))
        .map((dep) => dep.replace("@arbor/", "")),
    });
  }
  return manifests;
};

const readPackages = (): ReadonlyArray<PackageManifest> => [
  ...readManifests("packages"),
  ...readManifests("adapters"),
];

const readSources = (
  dirName: string,
): ReadonlyArray<{
  readonly packageName: string;
  readonly path: string;
  readonly source: string;
}> => {
  const dir = join(repoRoot, dirName);
  const files: Array<{
    readonly packageName: string;
    readonly path: string;
    readonly source: string;
  }> = [];
  for (const entry of listSubdirectories(dir)) {
    const manifestText = tryReadTextFile(join(dir, entry, "package.json"));
    const packageName =
      manifestText !== undefined
        ? (JSON.parse(manifestText) as { name: string }).name.replace(
            "@arbor/",
            "",
          )
        : entry;
    const srcDir = join(dir, entry, "src");
    for (const fullPath of walkSourceFiles(srcDir, [".ts", ".tsx"])) {
      const source = tryReadTextFile(fullPath);
      if (source === undefined) continue;
      files.push({
        packageName,
        path: toPosix(relative(repoRoot, fullPath)),
        source,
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
  return walkSourceFiles(srcDir, [".ts"]).flatMap((fullPath) => {
    const source = tryReadTextFile(fullPath);
    return source === undefined
      ? []
      : [{ path: toPosix(relative(repoRoot, fullPath)), source }];
  });
};

const dependenciesOf = (name: string): ReadonlyArray<string> =>
  readPackages().find((pkg) => pkg.name === name)?.internalDependencies ?? [];

describe("package DAG architecture", () => {
  it("all packages declare only allowed internal edges", () => {
    expect(checkEdges(readPackages())).toEqual([]);
  });

  it("all package and adapter source files import only allowed @arbor/* edges without deep imports", () => {
    const sources = [...readSources("packages"), ...readSources("adapters")];
    expect(sources.length).toBeGreaterThan(0);
    expect(checkPackageSourceImports(sources)).toEqual([]);
  });

  it("package source import checker rejects forbidden and deep @arbor/* specifiers while ignoring comments and strings", () => {
    expect(
      checkPackageSourceImports([
        {
          packageName: "ports",
          path: "packages/ports/src/bad.ts",
          source: [
            '// import { x } from "@arbor/application";',
            "const msg = 'import \"@arbor/persistence-sqlite\"';",
            'import { a } from "@arbor/domain";',
            'import type { b } from "@arbor/application";',
            'const deep = await import("@arbor/domain/internal");',
          ].join("\n"),
        },
      ]),
    ).toEqual([
      'packages/ports/src/bad.ts:4: forbidden import "@arbor/application" from "ports"',
      'packages/ports/src/bad.ts:5: deep import "@arbor/domain/internal"',
    ]);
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
      const deps = [...adapter.internalDependencies].sort();
      expect(deps.length, `adapter ${adapter.name}`).toBeGreaterThan(0);
      for (const dep of deps) {
        expect(["domain", "ports"], `adapter ${adapter.name}`).toContain(dep);
      }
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

  it("checker fails on synthetic Effect v4 catch, multiline Effect.\\ncatch, catchCause, ceiling growth, and service locator patterns while ignoring comments and strings", () => {
    expect(
      countEffectCatchCalls(
        parseSourceFile(
          "multiline.ts",
          [
            "/* Effect.catch(() => fallback) */",
            'const text = "Effect.catchCause(() => fallback)";',
            "program.pipe(",
            "  Effect",
            "    .catch(() => fallback),",
            "  Effect",
            "    .catchAllCause(() => Effect.void),",
            ");",
          ].join("\n"),
        ),
      ),
    ).toEqual({ catch: 1, catchCause: 1 });

    expect(
      checkForbiddenPatterns([
        {
          path: "comments-only.ts",
          source: [
            "// Effect.catch(() => fallback)",
            "/* Context.unsafeGet(ctx, Service) */",
            'const s = "Effect.catchCause(() => Effect.void)";',
          ].join("\n"),
        },
      ]),
    ).toEqual([]);

    expect(
      checkForbiddenPatterns([
        {
          path: "x.ts",
          source: "program.pipe(Effect\n  .catch(() => fallback))",
        },
      ]),
    ).toEqual(["x.ts: forbidden catch-all error handling"]);

    expect(
      checkForbiddenPatterns([
        {
          path: "y.ts",
          source: "program.pipe(Effect\n  .catchCause(() => Effect.void))",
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

  it("domain import checker rejects node:, single/double-quoted, export-from, import-equals, side-effect, and dynamic imports while ignoring comments and strings", () => {
    expect(
      checkDomainImports([
        { path: "a.ts", source: 'import { db } from "sqlite";' },
        { path: "b.ts", source: 'import { createHash } from "node:crypto";' },
        { path: "c.ts", source: "import { readFileSync } from 'node:fs';" },
        { path: "d.ts", source: 'import "node:fs";' },
        { path: "e.ts", source: "import 'node:path';" },
        { path: "f.ts", source: 'const m = await import("node:crypto");' },
        { path: "g.ts", source: "type T = typeof import('node:os');" },
        { path: "h.ts", source: "export * from 'node:url';" },
        { path: "i.ts", source: 'import net = require("node:net");' },
        {
          path: "clean.ts",
          source: [
            '// Mentioning import "node:crypto" in a comment is allowed',
            "const note = 'from \"node:fs\"';",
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
      'h.ts: forbidden import "node:url"',
      'i.ts: forbidden import "node:net"',
    ]);
  });
});
