import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  analyzeModule,
  barePackageName,
  parseModuleAst,
  resolveExportOrigin,
  resolveRelativeImport,
  walkAst,
} from "./audit/ast-module.mjs";

export {
  analyzeModule,
  barePackageName,
  parseModuleAst,
  resolveExportOrigin,
  resolveRelativeImport,
  walkAst,
};

const CODE_EXT_RE = /\.(?:ts|tsx|js|mjs|cjs)$/u;
const PROD_SRC_RE =
  /^(?:packages|adapters|apps)\/[^/]+\/src\/.+\.(?:ts|tsx|mjs)$/u;
const TEST_FILE_RE = /^(?:tests\/|(?:packages|adapters|apps)\/[^/]+\/test\/)/u;

export const DEFAULT_EXCLUDED_PACKAGES = [
  "packages/testkit",
  "adapters/provider-fake",
  "adapters/provider-testecho",
];

/**
 * Canonical production entrypoints (verified fail-closed against trackedFiles).
 * Any missing entrypoint causes an explicit error instead of silent omission.
 */
export const DEFAULT_PRODUCTION_ENTRYPOINTS = [
  "apps/single-workspace/src/main.ts",
  "apps/single-workspace/src/index.ts",
  "apps/single-workspace/src/schema-upgrade.ts",
  "apps/single-workspace/src/maintenance/restore-drill.ts",
  "apps/single-workspace/src/maintenance/storage-assessment-harness.ts",
  "apps/single-workspace/src/maintenance/inbox-rebuild-operator.ts",
  "apps/single-workspace/src/runtime/resource-boundary-shrink-ops.ts",
  "apps/single-workspace/src/transport/sandbox-authority-provisioning-cli.ts",
  "apps/single-workspace/src/transport/network-proxy-helper.mjs",
  "apps/single-workspace/src/transport/git-credential-helper.mjs",
  "apps/web/src/main.tsx",
  "scripts/cli/start-user.mjs",
];

/**
 * Parse a TypeScript/JavaScript/TSX file using @babel/parser.
 * Records all syntax/parse errors explicitly instead of silently ignoring them.
 */
export function analyzeRepository({
  rootDir,
  trackedFiles,
  productionEntrypoints = DEFAULT_PRODUCTION_ENTRYPOINTS,
  failOnMissingEntrypoints = true,
}) {
  const trackedSet = new Set(trackedFiles);
  const codeFiles = trackedFiles.filter(
    (f) => CODE_EXT_RE.test(f) && !f.endsWith(".d.ts"),
  );
  const prodSrcFiles = trackedFiles.filter(
    (f) => PROD_SRC_RE.test(f) && !f.endsWith(".d.ts"),
  );

  // Fail-closed validation of explicit production entrypoints
  const missingEntrypoints = productionEntrypoints.filter(
    (e) => !trackedSet.has(e),
  );
  if (failOnMissingEntrypoints && missingEntrypoints.length > 0) {
    throw new Error(
      `Missing declared production entrypoints (fail-closed): ${missingEntrypoints.join(", ")}`,
    );
  }

  // Map workspace package name -> dir and entry file
  const workspaces = new Map();
  const pkgNameToEntry = new Map();
  const pkgJsons = trackedFiles.filter(
    (f) =>
      f === "package.json" ||
      /^(?:packages|adapters|apps)\/[^/]+\/package\.json$/u.test(f),
  );
  for (const pj of pkgJsons) {
    const pkg = JSON.parse(readFileSync(join(rootDir, pj), "utf8"));
    const dir = pj === "package.json" ? "." : dirname(pj);
    workspaces.set(dir, { file: pj, pkg });
    if (dir !== "." && pkg.name) {
      const idx = `${dir}/src/index.ts`;
      if (trackedSet.has(idx)) {
        pkgNameToEntry.set(pkg.name, idx);
      }
    }
  }

  const resolveSpec = (fromFile, specifier) => {
    if (specifier.startsWith(".")) {
      return resolveRelativeImport(fromFile, specifier, trackedSet);
    }
    const pkg = barePackageName(specifier);
    if (pkg && pkgNameToEntry.has(pkg)) {
      return pkgNameToEntry.get(pkg);
    }
    return null;
  };

  // Parse all code files and record diagnostics
  const modules = new Map();
  const fileAdj = new Map();
  const parseErrors = [];
  const unresolvedRelativeImports = [];
  const dynamicNonLiteralImports = [];

  for (const f of codeFiles) {
    let source;
    try {
      source = readFileSync(join(rootDir, f), "utf8");
    } catch (err) {
      parseErrors.push({
        filePath: f,
        message: `Read error: ${String(err)}`,
        line: null,
        column: null,
      });
      continue;
    }
    const mod = analyzeModule(source, f);
    modules.set(f, mod);
    parseErrors.push(...mod.parseErrors);
    dynamicNonLiteralImports.push(...mod.dynamicNonLiteralImports);

    const edges = new Set();
    for (const imp of mod.imports) {
      const target = resolveSpec(f, imp.source);
      if (target) {
        edges.add(target);
      } else if (imp.source.startsWith(".")) {
        unresolvedRelativeImports.push({ from: f, specifier: imp.source });
      }
    }
    for (const re of mod.reExports) {
      const target = resolveSpec(f, re.source);
      if (target) {
        edges.add(target);
      } else if (re.source.startsWith(".")) {
        unresolvedRelativeImports.push({ from: f, specifier: re.source });
      }
    }
    // Also discover CLI dynamic `apps/single-workspace/dist/*.js` string loads
    if (f.startsWith("scripts/cli/")) {
      for (const m of source.matchAll(
        /apps\/single-workspace\/dist\/([A-Za-z0-9_/-]+)\.js/gu,
      )) {
        const candidate = `apps/single-workspace/src/${m[1]}.ts`;
        if (trackedSet.has(candidate)) edges.add(candidate);
      }
    }
    fileAdj.set(f, edges);
  }

  const validProdEntries = productionEntrypoints.filter((e) =>
    trackedSet.has(e),
  );
  const testEntrypoints = codeFiles.filter(
    (f) => TEST_FILE_RE.test(f) || f.startsWith("scripts/"),
  );

  // Level 1: File-level BFS reachability
  const bfsFiles = (seeds) => {
    const visited = new Set();
    const queue = [...seeds];
    while (queue.length > 0) {
      const cur = queue.pop();
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const nxt of fileAdj.get(cur) ?? []) {
        if (!visited.has(nxt)) queue.push(nxt);
      }
    }
    return visited;
  };

  const prodFileReachable = bfsFiles(validProdEntries);
  const allFileReachable = bfsFiles([...validProdEntries, ...testEntrypoints]);

  // Level 2: Symbol-level reachability (resolving aliases & barrel re-exports)
  const prodValueSymbols = new Set(); // "originFile::symbol"
  const prodTypeSymbols = new Set();
  const testValueSymbols = new Set();
  const testTypeSymbols = new Set();

  for (const [filePath, mod] of modules) {
    const inProd = prodFileReachable.has(filePath);
    const inTest = !inProd && allFileReachable.has(filePath);
    if (!inProd && !inTest) continue;

    for (const imp of mod.imports) {
      const target = resolveSpec(filePath, imp.source);
      if (!target) continue;
      for (const s of imp.specifiers) {
        if (s.imported === "*" || s.imported === "default") {
          const key = `${target}::${s.imported}`;
          if (inProd) {
            (s.isTypeOnly ? prodTypeSymbols : prodValueSymbols).add(key);
          } else {
            (s.isTypeOnly ? testTypeSymbols : testValueSymbols).add(key);
          }
          continue;
        }
        const origin = resolveExportOrigin(
          target,
          s.imported,
          modules,
          resolveSpec,
        );
        const key = origin
          ? `${origin.filePath}::${origin.symbol}`
          : `${target}::${s.imported}`;
        if (inProd) {
          (s.isTypeOnly ? prodTypeSymbols : prodValueSymbols).add(key);
        } else {
          (s.isTypeOnly ? testTypeSymbols : testValueSymbols).add(key);
        }
      }
    }
  }

  // Level 3: Effect DI Assembly reachability
  // Explicitly distinguishes: declared vs imported vs composition-referenced vs runtime-instantiated
  const allPorts = [];
  const allLayers = [];
  const prodConsumers = new Set();
  const prodProviders = new Set();
  const testConsumers = new Set();
  const testProviders = new Set();
  const prodComposedLayerRefs = new Set();
  const prodRuntimeRootLayers = new Set();
  const prodLayerAdj = new Map(); // layerName -> Set<referencedLayerName>
  const prodDynamicFiles = new Set();

  // Helper to resolve a local/imported layer identifier through barrel re-export aliases to its canonical symbol name
  const resolveCanonicalLayerName = (filePath, mod, ident) => {
    const alias = mod.localAliasToImported?.get(ident);
    if (!alias || alias.imported === "*" || alias.imported === "default") {
      return ident;
    }
    const target = resolveSpec(filePath, alias.source);
    if (!target) return alias.imported;
    const origin = resolveExportOrigin(
      target,
      alias.imported,
      modules,
      resolveSpec,
    );
    return origin ? origin.symbol : alias.imported;
  };

  for (const [filePath, mod] of modules) {
    const inProd = prodFileReachable.has(filePath);
    const inTest = !inProd && allFileReachable.has(filePath);
    for (const p of mod.effectPorts) allPorts.push(p);
    for (const l of mod.effectLayers) {
      allLayers.push({ ...l, fileInProd: inProd });
      if (inProd) {
        if (!prodLayerAdj.has(l.name)) prodLayerAdj.set(l.name, new Set());
        for (const r of l.composedLayers) {
          const canonical = resolveCanonicalLayerName(filePath, mod, r);
          prodComposedLayerRefs.add(canonical);
          prodLayerAdj.get(l.name).add(canonical);
        }
      }
    }
    if (inProd) {
      for (const c of mod.serviceConsumers) prodConsumers.add(c);
      for (const p of mod.serviceProviders) prodProviders.add(p);
      for (const r of mod.runtimeRootLayers ?? []) {
        prodRuntimeRootLayers.add(resolveCanonicalLayerName(filePath, mod, r));
      }
      for (const df of mod.dynamicLayerConfigPorts ?? [])
        prodDynamicFiles.add(df);
    } else if (inTest) {
      for (const c of mod.serviceConsumers) testConsumers.add(c);
      for (const p of mod.serviceProviders) testProviders.add(p);
    }
  }

  // BFS from production runtime instantiation roots through composition edges
  // Also include files directly inside apps/*/src/composition* that construct inline layers
  const prodRuntimeAssembledNames = new Set();
  const layerQueue = [...prodRuntimeRootLayers];
  while (layerQueue.length > 0) {
    const cur = layerQueue.pop();
    if (prodRuntimeAssembledNames.has(cur)) continue;
    prodRuntimeAssembledNames.add(cur);
    for (const nxt of prodLayerAdj.get(cur) ?? []) {
      if (!prodRuntimeAssembledNames.has(nxt)) layerQueue.push(nxt);
    }
  }

  // Inline layers declared inside production composition files that are themselves called by runtime roots
  const isProdCompositionFile = (fp) =>
    prodFileReachable.has(fp) &&
    (fp.includes("/composition") ||
      fp.includes("/main/") ||
      validProdEntries.includes(fp));

  const isExcludedPkg = (f) =>
    DEFAULT_EXCLUDED_PACKAGES.some((prefix) => f.startsWith(`${prefix}/`));

  const unusedProdFiles = prodSrcFiles
    .filter((f) => !allFileReachable.has(f) && !isExcludedPkg(f))
    .sort();
  const testOnlyProdFiles = prodSrcFiles
    .filter(
      (f) =>
        !prodFileReachable.has(f) &&
        allFileReachable.has(f) &&
        !isExcludedPkg(f),
    )
    .sort();

  const unwiredPorts = allPorts
    .filter((p) => !isExcludedPkg(p.filePath))
    .map((p) => ({
      ...p,
      consumedInProd: prodConsumers.has(p.name),
      providedInProd: prodProviders.has(p.name),
      consumedInTest: testConsumers.has(p.name),
      providedInTest: testProviders.has(p.name),
    }))
    .filter((p) => !p.consumedInProd && !p.providedInProd);

  const assembledProdLayers = allLayers
    .filter((l) => PROD_SRC_RE.test(l.filePath) && !isExcludedPkg(l.filePath))
    .map((l) => {
      const symKey = `${l.filePath}::${l.name}`;
      const importedAsValueInProd = prodValueSymbols.has(symKey);
      const referencedInComposition = prodComposedLayerRefs.has(l.name);
      const runtimeInstantiatedInProd =
        l.fileInProd &&
        (prodRuntimeAssembledNames.has(l.name) ||
          (l.isInline && isProdCompositionFile(l.filePath)));
      // Never treat merely being imported in a prod-reachable file as Assembled!
      let assemblyStatus;
      if (
        runtimeInstantiatedInProd ||
        (l.fileInProd && referencedInComposition)
      ) {
        assemblyStatus = "Assembled";
      } else if (
        l.dynamic ||
        (l.fileInProd &&
          (prodDynamicFiles.has(l.filePath) || importedAsValueInProd))
      ) {
        // Imported in prod or uses dynamic Layer.unwrap/suspend without a static composition edge -> Unknown
        assemblyStatus = "Unknown";
      } else {
        assemblyStatus = "Unassembled";
      }
      return {
        ...l,
        declared: true,
        importedAsValueInProd,
        referencedInComposition,
        runtimeInstantiatedInProd,
        assemblyStatus,
        assembledInProd: assemblyStatus === "Assembled",
        importedAsValueInTest: testValueSymbols.has(symKey),
      };
    });

  // Unused workspace dependencies
  const unusedDependencies = [];
  for (const [dir, { file, pkg }] of workspaces) {
    const wsCodeFiles = codeFiles.filter((f) =>
      dir === "."
        ? f.startsWith("scripts/") || f.startsWith("tests/")
        : f.startsWith(`${dir}/`),
    );
    const usedPkgs = new Set();
    for (const f of wsCodeFiles) {
      const mod = modules.get(f);
      if (mod) {
        for (const b of mod.bareImports) usedPkgs.add(b);
      }
    }
    const scriptsText = JSON.stringify(pkg.scripts ?? {});
    for (const dep of Object.keys(pkg.dependencies ?? {})) {
      if (!usedPkgs.has(dep) && !scriptsText.includes(dep)) {
        unusedDependencies.push({
          workspace: dir,
          packageJson: file,
          dependency: dep,
          section: "dependencies",
        });
      }
    }
  }

  return {
    schema: "arbor/reachability-analysis/v2",
    coverage: {
      totalTrackedFiles: trackedFiles.length,
      totalCodeFiles: codeFiles.length,
      parsedCodeFiles: modules.size,
      totalProdSrcFiles: prodSrcFiles.length,
      prodFileReachableSrcFiles: prodSrcFiles.filter((f) =>
        prodFileReachable.has(f),
      ).length,
      declaredProdEntrypoints: validProdEntries.length,
      missingProdEntrypoints: missingEntrypoints.length,
    },
    diagnostics: {
      parseErrorCount: parseErrors.length,
      parseErrors,
      unresolvedRelativeImportCount: unresolvedRelativeImports.length,
      unresolvedRelativeImports,
      dynamicNonLiteralImportCount: dynamicNonLiteralImports.length,
      dynamicNonLiteralImports,
    },
    summary: {
      totalCodeFiles: codeFiles.length,
      totalProdSrcFiles: prodSrcFiles.length,
      prodReachableSrcFiles: prodSrcFiles.filter((f) =>
        prodFileReachable.has(f),
      ).length,
      unusedProdFiles: unusedProdFiles.length,
      testOnlyProdFiles: testOnlyProdFiles.length,
      unusedDependencies: unusedDependencies.length,
      totalEffectPorts: allPorts.length,
      unwiredEffectPorts: unwiredPorts.length,
      totalEffectLayers: assembledProdLayers.length,
      assembledProdLayers: assembledProdLayers.filter((l) => l.assembledInProd)
        .length,
      unwiredEffectLayers: assembledProdLayers.filter((l) => !l.assembledInProd)
        .length,
    },
    unusedProdFiles,
    testOnlyProdFiles,
    unusedDependencies,
    unwiredPorts,
    layers: assembledProdLayers,
    // Internal structures exposed for downstream architecture-audit extractors
    _internal: {
      modules,
      prodFileReachable,
      allFileReachable,
      prodValueSymbols,
      prodTypeSymbols,
      testValueSymbols,
      testTypeSymbols,
      resolveSpec,
    },
  };
}
