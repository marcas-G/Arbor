import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  collectIdentifierNames,
  collectModuleSpecifiers,
  collectStringLiterals,
  parseSourceFile,
  tryReadTextFile,
  walkSourceFiles,
} from "./ast-utils.js";

const repoRoot = join(import.meta.dirname, "..", "..");

const SQL_WRITE_RE =
  /\b(INSERT\s+INTO|REPLACE\s+INTO|DELETE\s+FROM|UPDATE\s|DROP\s+TABLE|DROP\s+INDEX|TRUNCATE|ALTER\s+TABLE|CREATE\s+TABLE|CREATE\s+UNIQUE\s+INDEX|CREATE\s+INDEX|CREATE\s+TRIGGER)\b/;

describe("-boundaries", () => {
  it("projection-runtime owns zero SQL write surface — write statements blacklisted in string literals; rebuild's materialized writes ride injected P1 port faces only (the sole whitelist)", () => {
    for (const file of walkSourceFiles(
      join(repoRoot, "packages/projection-runtime/src"),
      [".ts"],
    )) {
      const parsed = parseSourceFile(file, readFileSync(file, "utf8"));
      for (const literal of collectStringLiterals(parsed)) {
        expect(
          SQL_WRITE_RE.test(literal),
          `${file}: SQL write statement in string literal: "${literal}"`,
        ).toBe(false);
      }
    }
    const rebuild = readFileSync(
      join(repoRoot, "packages/projection-runtime/src/rebuild.ts"),
      "utf8",
    );
    for (const face of [
      "readonly catchUpView:",
      "readonly forceResetView:",
      "readonly rebuildView:",
    ]) {
      expect(
        rebuild.includes(face),
        `rebuild.ts must declare the P1-port write face "${face}" as an injected dependency`,
      ).toBe(true);
    }
    expect(
      rebuild.includes("readonly prunedFloor:"),
      "rebuild.ts observes the pruned floor read-only (journal horizon stays P1 04)",
    ).toBe(true);
  });

  it("api-contracts declares only the domain edge + effect runtime schemas (DID §10.4.1) — source imports domain, effect, or relative", () => {
    const manifest = JSON.parse(
      readFileSync(
        join(repoRoot, "packages/api-contracts/package.json"),
        "utf8",
      ),
    ) as { dependencies?: Record<string, string> };
    expect(Object.keys(manifest.dependencies ?? {}).sort()).toEqual([
      "@arbor/domain",
      "effect",
    ]);
    for (const file of walkSourceFiles(
      join(repoRoot, "packages/api-contracts/src"),
      [".ts"],
    )) {
      const parsed = parseSourceFile(file, readFileSync(file, "utf8"));
      for (const site of collectModuleSpecifiers(parsed)) {
        expect(
          /^(\.\/|\.\.\/|@arbor\/domain$|effect$)/.test(site.specifier),
          `${file}:${site.line}: forbidden api-contracts import "${site.specifier}"`,
        ).toBe(true);
      }
    }
  });

  it("boundary: transport lives only under apps/*/src/transport; packages/adapters/tests stay transport-free", () => {
    const TRANSPORT_IMPORT =
      /^(node:http|node:https|node:http2|node:ws|node:net|node:readline|node:repl|ws|express|fastify|socket\.io|@fastify\/.*|commander|yargs|clipanion)$/;
    const TRANSPORT_NAME_SEGMENTS = new Set([
      "server",
      "http",
      "https",
      "ws",
      "websocket",
      "cli",
    ]);
    const isTransportOwned = (file: string): boolean => {
      const normalized = file.replaceAll("\\", "/");
      return (
        /\/apps\/[^/]+\/src\/transport\//.test(normalized) ||
        normalized.includes("/tests/capability/") ||
        normalized.includes("/tests/functional/") ||
        normalized.includes("/tests/provider-runtime/") ||
        normalized.endsWith(
          "/adapters/sandbox-native-posix/test/native-posix-policy/verification-broker.test.ts",
        )
      );
    };
    for (const root of ["packages", "apps", "adapters", "tests"]) {
      for (const file of walkSourceFiles(join(repoRoot, root), [".ts"])) {
        if (isTransportOwned(file)) {
          continue;
        }
        const parsed = parseSourceFile(file, readFileSync(file, "utf8"));
        for (const site of collectModuleSpecifiers(parsed)) {
          expect(
            TRANSPORT_IMPORT.test(site.specifier),
            `${file}:${site.line}: transport import "${site.specifier}" is apps/*/src/transport territory`,
          ).toBe(false);
        }
        const base = file.split("/").pop() ?? "";
        const stem = base.replace(/\.ts$/, "");
        const segments = stem.split(/[-.]/);
        expect(
          segments.filter((segment) => TRANSPORT_NAME_SEGMENTS.has(segment)),
          `${file}: transport-named source file is apps/*/src/transport territory`,
        ).toEqual([]);
      }
    }
    expect(
      tryReadTextFile(join(repoRoot, "apps/web", "package.json")),
    ).toBeDefined();
  });

  it("HumanInterventionApplied emission is application-package-only (P10 06 §2); the read side may filter the event type but never emits", () => {
    const offenders: Array<string> = [];
    const applicationSrc = join(repoRoot, "packages/application/src");
    for (const root of ["packages", "apps", "adapters"]) {
      for (const file of walkSourceFiles(join(repoRoot, root), [".ts"])) {
        const parsed = parseSourceFile(file, readFileSync(file, "utf8"));
        const identifiers = collectIdentifierNames(parsed);
        const emits =
          identifiers.has("emitHumanIntervention") ||
          identifiers.has("humanStopInterventionEvent");
        if (emits && !file.startsWith(applicationSrc)) {
          offenders.push(file);
        }
      }
    }
    expect(offenders).toEqual([]);
    const detailPath = join(
      repoRoot,
      "packages/projection-runtime/src/views/workspace-detail.ts",
    );
    const detailParsed = parseSourceFile(
      detailPath,
      readFileSync(detailPath, "utf8"),
    );
    expect(collectStringLiterals(detailParsed)).toContain(
      "HumanInterventionApplied",
    );
    expect(
      collectIdentifierNames(detailParsed).has("emitHumanIntervention"),
    ).toBe(false);
  });
});
