import {
  collectModuleSpecifiers,
  collectPropertyCallSites,
  type ParsedSourceFile,
  parseSourceFile,
} from "./ast-utils.js";

export const ALLOWED_EDGES: Record<string, ReadonlyArray<string>> = {
  domain: [],
  ports: ["domain"],
  application: ["domain", "ports"],
  "model-context": ["domain", "ports"],
  "agent-runtime": ["domain", "ports", "application", "model-context"],
  "execution-runtime": ["domain", "ports", "application", "agent-runtime"],
  "provider-runtime": ["ports"],
  "tool-runtime": ["domain", "ports"],
  "projection-runtime": ["domain", "ports"],
  "api-contracts": ["domain"],
  // AGENTS.md: "testkit | test-only dependencies". The driver assembly
  // helper composes production adapters/runtime for tests; testkit is a
  // consumer-side tier (like apps/*), never a production dependency of
  // any package, so adapter/runtime edges here cannot invert the DAG.
  testkit: [
    "domain",
    "ports",
    "application",
    "model-context",
    "agent-runtime",
    "provider-runtime",
    "persistence-sqlite",
    "provider-fake",
    "provider-testecho",
    "sandbox-local",
    "blob-local",
  ],
  "persistence-sqlite": ["domain", "ports"],
  "environment-resolver-local": ["domain", "ports"],
  "worker-local": ["domain", "ports"],
  "provider-fake": ["domain", "ports"],
  "provider-testecho": ["domain", "ports"],
  "provider-openai": ["domain", "ports"],
  "provider-openai-responses": ["domain", "ports"],
  "provider-anthropic": ["domain", "ports"],
  "provider-gemini": ["domain", "ports"],
  "sandbox-local": ["domain", "ports"],
  "sandbox-native-posix": ["domain", "ports"],
  "secret-env": ["domain", "ports"],
  "secret-file": ["domain", "ports"],
  "blob-local": ["domain", "ports"],
};

/** Retired cross-platform adapters still present on disk for historical
 * reference only; excluded from ALLOWED_EDGES and production composition. */
const ARCHIVED_LEGACY_ADAPTERS: Readonly<
  Record<string, ReadonlyArray<string>>
> = {
  "sandbox-windows": ["domain", "ports"],
};

export interface PackageManifest {
  readonly name: string;
  readonly internalDependencies: ReadonlyArray<string>;
}

export const checkEdges = (
  packages: ReadonlyArray<PackageManifest>,
  allowed: Record<string, ReadonlyArray<string>> = ALLOWED_EDGES,
): ReadonlyArray<string> => {
  const violations: string[] = [];
  for (const pkg of packages) {
    const allowedDeps =
      allowed[pkg.name] ??
      (allowed === ALLOWED_EDGES
        ? ARCHIVED_LEGACY_ADAPTERS[pkg.name]
        : undefined);
    if (allowedDeps === undefined) {
      violations.push(`unknown package: ${pkg.name}`);
      continue;
    }
    for (const dependency of pkg.internalDependencies) {
      if (dependency.includes("/")) {
        violations.push(`deep import: ${pkg.name} -> ${dependency}`);
        continue;
      }
      if (!allowedDeps.includes(dependency)) {
        violations.push(`forbidden edge: ${pkg.name} -> ${dependency}`);
      }
    }
  }
  return violations;
};

export const checkPackageSourceImports = (
  files: ReadonlyArray<{
    readonly packageName: string;
    readonly path: string;
    readonly source: string;
  }>,
  allowed: Record<string, ReadonlyArray<string>> = ALLOWED_EDGES,
): ReadonlyArray<string> => {
  const violations: string[] = [];
  for (const file of files) {
    const allowedDeps =
      allowed[file.packageName] ??
      (allowed === ALLOWED_EDGES
        ? ARCHIVED_LEGACY_ADAPTERS[file.packageName]
        : undefined);
    if (allowedDeps === undefined) {
      violations.push(`${file.path}: unknown package "${file.packageName}"`);
      continue;
    }
    const parsed = parseSourceFile(file.path, file.source);
    for (const site of collectModuleSpecifiers(parsed)) {
      if (!site.specifier.startsWith("@arbor/")) {
        continue;
      }
      const target = site.specifier.slice("@arbor/".length);
      if (target.includes("/")) {
        violations.push(
          `${file.path}:${site.line}: deep import "${site.specifier}"`,
        );
      } else if (target !== file.packageName && !allowedDeps.includes(target)) {
        violations.push(
          `${file.path}:${site.line}: forbidden import "${site.specifier}" from "${file.packageName}"`,
        );
      }
    }
  }
  return violations;
};

const ALLOWED_DOMAIN_SPECIFIERS = /^(\.\/|\.\.\/|effect$)/;

export const checkDomainImports = (
  files: ReadonlyArray<{ readonly path: string; readonly source: string }>,
): ReadonlyArray<string> => {
  const violations: string[] = [];
  for (const file of files) {
    const parsed = parseSourceFile(file.path, file.source);
    for (const site of collectModuleSpecifiers(parsed)) {
      if (!ALLOWED_DOMAIN_SPECIFIERS.test(site.specifier)) {
        violations.push(`${file.path}: forbidden import "${site.specifier}"`);
      }
    }
  }
  return violations;
};

export interface LegacyCatchCeiling {
  readonly catch?: number;
  readonly catchCause?: number;
}

/**
 * Monotonic Effect v4 catch-all ratchet across production sources.
 * Counts may only shrink toward zero; no new file or additional site may use
 * untyped `Effect.catch(` or `Effect.catchCause(`.
 */
export const LEGACY_EFFECT_CATCH_CEILINGS: Readonly<
  Record<string, LegacyCatchCeiling>
> = {
  "adapters/persistence-sqlite/src/transaction.ts": { catch: 1 },
  "adapters/sandbox-local/src/trusted-local-process.ts": { catch: 1 },
  "apps/single-workspace/src/control-actions/command-receipts.ts": {
    catch: 1,
  },
  "apps/single-workspace/src/control-actions/delivery.ts": { catch: 1 },
  "apps/single-workspace/src/executable-tool-handler.ts": { catch: 2 },
  "apps/single-workspace/src/main.ts": { catch: 1 },
  "apps/single-workspace/src/projection-query.ts": { catch: 2 },
  "apps/single-workspace/src/sandbox-process-policy-materializer.ts": {
    catch: 1,
  },
  "apps/single-workspace/src/verification-command-environment.ts": {
    catch: 1,
  },
  "packages/application/src/commands/conclude-verification.ts": { catch: 1 },
  "packages/application/src/commands/produce-deliverable.ts": { catch: 1 },
  "packages/application/src/commands/start-verification.ts": { catch: 1 },
  "packages/tool-runtime/src/runtime.ts": { catch: 1 },
  "packages/tool-runtime/src/runtime/recovery/reconcile-admitted-invocation.ts":
    { catchCause: 1 },
};

const EFFECT_CATCH_METHODS = [
  "catch",
  "catchAll",
  "catchCause",
  "catchAllCause",
] as const;

export const countEffectCatchCalls = (
  sourceFile: ParsedSourceFile,
): { readonly catch: number; readonly catchCause: number } => {
  let catchCount = 0;
  let catchCauseCount = 0;
  for (const site of collectPropertyCallSites(
    sourceFile,
    "Effect",
    EFFECT_CATCH_METHODS,
  )) {
    if (site.methodName === "catch" || site.methodName === "catchAll") {
      catchCount += 1;
    } else {
      catchCauseCount += 1;
    }
  }
  return { catch: catchCount, catchCause: catchCauseCount };
};

export const checkForbiddenPatterns = (
  files: ReadonlyArray<{ readonly path: string; readonly source: string }>,
  ceilings: Readonly<
    Record<string, LegacyCatchCeiling>
  > = LEGACY_EFFECT_CATCH_CEILINGS,
): ReadonlyArray<string> => {
  const violations: string[] = [];
  for (const file of files) {
    const parsed = parseSourceFile(file.path, file.source);
    const ceiling = ceilings[file.path];
    const maxCatch = ceiling?.catch ?? 0;
    const maxCatchCause = ceiling?.catchCause ?? 0;
    const counts = countEffectCatchCalls(parsed);

    if (counts.catch > maxCatch) {
      violations.push(
        maxCatch === 0 && counts.catch === 1
          ? `${file.path}: forbidden catch-all error handling`
          : `${file.path}: forbidden catch-all error handling (${counts.catch} > ${maxCatch} allowed)`,
      );
    }

    if (counts.catchCause > maxCatchCause) {
      violations.push(
        maxCatchCause === 0 && counts.catchCause === 1
          ? `${file.path}: forbidden catch-all cause handling`
          : `${file.path}: forbidden catch-all cause handling (${counts.catchCause} > ${maxCatchCause} allowed)`,
      );
    }

    if (
      collectPropertyCallSites(parsed, "Context", ["unsafeGet"], {
        includeReferences: true,
      }).length > 0
    ) {
      violations.push(`${file.path}: forbidden service locator`);
    }
  }
  return violations;
};
