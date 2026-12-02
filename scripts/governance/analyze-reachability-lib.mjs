import { readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { parse as babelParse } from "@babel/parser";

const CODE_EXT_RE = /\.(?:ts|tsx|js|mjs|cjs)$/u;
const PROD_SRC_RE =
  /^(?:packages|adapters|apps)\/[^/]+\/src\/.+\.(?:ts|tsx|mjs)$/u;
const TEST_FILE_RE = /^(?:tests\/|(?:packages|adapters|apps)\/[^/]+\/test\/)/u;

/**
 * Parse a TypeScript/JavaScript/TSX file using @babel/parser.
 * Pure JS — runs identically on pre-AVX2 CPUs and GitHub-hosted runners.
 */
export function parseModuleAst(source, filePath) {
  const isTsx = filePath.endsWith(".tsx") || filePath.endsWith(".jsx");
  return babelParse(source, {
    sourceType: "module",
    errorRecovery: true,
    plugins: [
      "typescript",
      ...(isTsx ? ["jsx"] : []),
      "decorators-legacy",
      "importAttributes",
    ],
  });
}

/**
 * Resolve a relative import specifier against a repository-relative file path.
 */
export function resolveRelativeImport(fromFile, specifier, trackedSet) {
  if (!specifier.startsWith(".")) return null;
  const base = normalize(join(dirname(fromFile), specifier)).replace(
    /\\/gu,
    "/",
  );
  const candidates = [
    base,
    base.replace(/\.js$/u, ".ts"),
    base.replace(/\.js$/u, ".tsx"),
    base.replace(/\.jsx$/u, ".tsx"),
    base.replace(/\.mjs$/u, ".ts"),
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mjs`,
    `${base}.js`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
    `${base}/index.js`,
  ];
  for (const candidate of candidates) {
    if (trackedSet.has(candidate)) return candidate;
  }
  return null;
}

/**
 * Extract package name from a bare import specifier (e.g. "@arbor/domain/foo" -> "@arbor/domain").
 */
export function barePackageName(specifier) {
  if (
    !specifier ||
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.startsWith("node:")
  ) {
    return null;
  }
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split("/")[0];
}

function walkAst(node, visit) {
  if (!node || typeof node !== "object") return;
  visit(node);
  for (const key of Object.keys(node)) {
    if (
      key === "loc" ||
      key === "start" ||
      key === "end" ||
      key === "tokens" ||
      key === "comments"
    ) {
      continue;
    }
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item === "object" && typeof item.type === "string") {
          walkAst(item, visit);
        }
      }
    } else if (val && typeof val === "object" && typeof val.type === "string") {
      walkAst(val, visit);
    }
  }
}

function getMemberCalleeName(callee) {
  if (!callee) return null;
  if (callee.type === "MemberExpression" && !callee.computed) {
    const obj =
      callee.object?.type === "Identifier" ? callee.object.name : null;
    const prop =
      callee.property?.type === "Identifier" ? callee.property.name : null;
    if (obj && prop) return `${obj}.${prop}`;
  }
  return null;
}

function isContextServiceSuperClass(superClass) {
  if (!superClass) return false;
  // Matches: class Foo extends Context.Service<Foo, Shape>()("id")
  // AST: CallExpression(callee: CallExpression(callee: MemberExpression(Context.Service)))
  // or CallExpression(callee: MemberExpression(Context.Tag / ServiceMap.Service))
  let cur = superClass;
  while (
    cur &&
    (cur.type === "CallExpression" || cur.type === "TSInstantiationExpression")
  ) {
    cur = cur.type === "CallExpression" ? cur.callee : cur.expression;
  }
  const name = getMemberCalleeName(cur);
  return (
    name === "Context.Service" ||
    name === "Context.Tag" ||
    name === "ServiceMap.Service"
  );
}

function extractLayerProvidedService(initNode) {
  if (!initNode) return null;
  let cur = initNode;
  // Unwrap `.pipe(...)` chains: Layer.effect(Port, ...).pipe(...)
  while (
    cur?.type === "CallExpression" &&
    cur.callee?.type === "MemberExpression" &&
    cur.callee.property?.name === "pipe"
  ) {
    cur = cur.callee.object;
  }
  // Unwrap arrow functions returning Layer.effect(Port, ...)
  if (cur?.type === "ArrowFunctionExpression" && cur.body) {
    if (cur.body.type !== "BlockStatement") {
      return extractLayerProvidedService(cur.body);
    }
    for (const stmt of cur.body.body) {
      if (stmt.type === "ReturnStatement" && stmt.argument) {
        const found = extractLayerProvidedService(stmt.argument);
        if (found) return found;
      }
    }
    return null;
  }
  if (cur?.type !== "CallExpression") return null;
  const calleeName = getMemberCalleeName(cur.callee);
  if (
    calleeName === "Layer.effect" ||
    calleeName === "Layer.succeed" ||
    calleeName === "Layer.scoped" ||
    calleeName === "Layer.sync"
  ) {
    const firstArg = cur.arguments?.[0];
    if (firstArg?.type === "Identifier") {
      return { kind: calleeName, serviceName: firstArg.name };
    }
  }
  if (
    calleeName === "Layer.mergeAll" ||
    calleeName === "Layer.merge" ||
    calleeName === "Layer.provide" ||
    calleeName === "Layer.provideMerge" ||
    calleeName === "Layer.unwrap" ||
    calleeName === "Layer.fresh"
  ) {
    return { kind: calleeName, serviceName: null };
  }
  return null;
}

/**
 * Analyze a single module's AST for imports, exports, Effect Ports/Services,
 * Effect Layers, and Effect service consumption/provision sites.
 */
export function analyzeModule(source, filePath) {
  const ast = parseModuleAst(source, filePath);
  const relativeImports = [];
  const bareImports = new Set();
  const importedNames = new Set();
  const exports = []; // { name, kind, isReExport, isDeprecated, isLegacy }
  const effectPorts = []; // { name, filePath }
  const effectLayers = []; // { name, filePath, kind, providedService }
  const serviceConsumers = new Set(); // Port identifier names consumed via yield* / serviceOption / get
  const serviceProviders = new Set(); // Port identifier names provided via Layer.effect/succeed/scoped/sync or provideService

  const hasDeprecatedComment = (node) => {
    const comments = node.leadingComments || [];
    return comments.some((c) => /@deprecated/iu.test(c.value));
  };

  for (const stmt of ast.program.body) {
    if (stmt.type === "ImportDeclaration") {
      const spec = stmt.source.value;
      if (spec.startsWith(".")) {
        relativeImports.push(spec);
      } else {
        const pkg = barePackageName(spec);
        if (pkg) bareImports.add(pkg);
      }
      for (const s of stmt.specifiers || []) {
        if (s.type === "ImportSpecifier") {
          const importedName =
            s.imported.type === "Identifier"
              ? s.imported.name
              : s.imported.value;
          importedNames.add(importedName);
        } else if (
          s.type === "ImportDefaultSpecifier" ||
          s.type === "ImportNamespaceSpecifier"
        ) {
          importedNames.add(s.local.name);
        }
      }
    } else if (stmt.type === "ExportAllDeclaration") {
      const spec = stmt.source.value;
      if (spec.startsWith(".")) relativeImports.push(spec);
      else {
        const pkg = barePackageName(spec);
        if (pkg) bareImports.add(pkg);
      }
    } else if (stmt.type === "ExportNamedDeclaration") {
      if (stmt.source) {
        const spec = stmt.source.value;
        if (spec.startsWith(".")) relativeImports.push(spec);
        else {
          const pkg = barePackageName(spec);
          if (pkg) bareImports.add(pkg);
        }
      }
      const deprecated = hasDeprecatedComment(stmt);
      if (stmt.declaration) {
        const decl = stmt.declaration;
        if (decl.type === "ClassDeclaration" && decl.id) {
          const name = decl.id.name;
          exports.push({
            name,
            kind: "class",
            isReExport: false,
            isDeprecated: deprecated,
            isLegacy: /legacy/iu.test(name),
          });
          if (isContextServiceSuperClass(decl.superClass)) {
            effectPorts.push({ name, filePath });
          }
        } else if (decl.type === "FunctionDeclaration" && decl.id) {
          const name = decl.id.name;
          exports.push({
            name,
            kind: "function",
            isReExport: false,
            isDeprecated: deprecated,
            isLegacy: /legacy/iu.test(name),
          });
        } else if (decl.type === "VariableDeclaration") {
          for (const d of decl.declarations) {
            if (d.id?.type === "Identifier") {
              const name = d.id.name;
              exports.push({
                name,
                kind: "const",
                isReExport: false,
                isDeprecated: deprecated,
                isLegacy: /legacy/iu.test(name),
              });
              const layerInfo = extractLayerProvidedService(d.init);
              if (layerInfo || name.endsWith("Live")) {
                effectLayers.push({
                  name,
                  filePath,
                  kind: layerInfo?.kind ?? "named-live",
                  providedService: layerInfo?.serviceName ?? null,
                });
              }
            }
          }
        } else if (
          (decl.type === "TSInterfaceDeclaration" ||
            decl.type === "TSTypeAliasDeclaration" ||
            decl.type === "TSEnumDeclaration") &&
          decl.id
        ) {
          const name = decl.id.name;
          exports.push({
            name,
            kind: "type",
            isReExport: false,
            isDeprecated: deprecated,
            isLegacy: /legacy/iu.test(name),
          });
        }
      }
      for (const s of stmt.specifiers || []) {
        if (s.type === "ExportSpecifier") {
          const exportedName =
            s.exported.type === "Identifier"
              ? s.exported.name
              : s.exported.value;
          exports.push({
            name: exportedName,
            kind: stmt.exportKind === "type" ? "type" : "value",
            isReExport: Boolean(stmt.source),
            isDeprecated: deprecated,
            isLegacy: /legacy/iu.test(exportedName),
          });
          if (s.local?.type === "Identifier") {
            importedNames.add(s.local.name);
          }
        }
      }
    }
  }

  // Full AST walk for dynamic imports and Effect DI consumers/providers
  walkAst(ast.program, (node) => {
    // Dynamic import("...")
    if (node.type === "CallExpression" && node.callee?.type === "Import") {
      const arg = node.arguments?.[0];
      if (arg?.type === "StringLiteral") {
        if (arg.value.startsWith(".")) relativeImports.push(arg.value);
        else {
          const pkg = barePackageName(arg.value);
          if (pkg) bareImports.add(pkg);
        }
      }
    }
    // yield* Port
    if (
      node.type === "YieldExpression" &&
      node.delegate &&
      node.argument?.type === "Identifier"
    ) {
      serviceConsumers.add(node.argument.name);
    }
    // Effect.serviceOption(Port), Context.get(Port), Effect.provideService(Port, ...)
    if (node.type === "CallExpression") {
      const calleeName = getMemberCalleeName(node.callee);
      const arg0 = node.arguments?.[0];
      const arg1 = node.arguments?.[1];
      if (
        calleeName === "Effect.serviceOption" ||
        calleeName === "Effect.serviceOptional" ||
        calleeName === "Context.get" ||
        calleeName === "Context.getOption"
      ) {
        if (arg0?.type === "Identifier") serviceConsumers.add(arg0.name);
        if (arg1?.type === "Identifier") serviceConsumers.add(arg1.name);
      }
      if (
        calleeName === "Layer.effect" ||
        calleeName === "Layer.succeed" ||
        calleeName === "Layer.scoped" ||
        calleeName === "Layer.sync" ||
        calleeName === "Effect.provideService" ||
        calleeName === "Effect.provideServiceEffect"
      ) {
        if (arg0?.type === "Identifier") serviceProviders.add(arg0.name);
        if (
          arg1?.type === "Identifier" &&
          calleeName.startsWith("Effect.provideService")
        ) {
          serviceProviders.add(arg1.name);
        }
      }
    }
  });

  return {
    filePath,
    relativeImports,
    bareImports,
    importedNames,
    exports,
    effectPorts,
    effectLayers,
    serviceConsumers,
    serviceProviders,
  };
}

/**
 * Compute full repository production vs test reachability and Effect DI wiring.
 */
export function analyzeRepository({ rootDir, trackedFiles }) {
  const trackedSet = new Set(trackedFiles);
  const codeFiles = trackedFiles.filter(
    (f) => CODE_EXT_RE.test(f) && !f.endsWith(".d.ts"),
  );
  const prodSrcFiles = trackedFiles.filter(
    (f) => PROD_SRC_RE.test(f) && !f.endsWith(".d.ts"),
  );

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

  // Parse all code files
  const modules = new Map();
  const adj = new Map();
  for (const f of codeFiles) {
    let source;
    try {
      source = readFileSync(join(rootDir, f), "utf8");
    } catch {
      continue;
    }
    const mod = analyzeModule(source, f);
    modules.set(f, mod);
    const edges = new Set();
    for (const rel of mod.relativeImports) {
      const target = resolveRelativeImport(f, rel, trackedSet);
      if (target) edges.add(target);
    }
    for (const pkgName of mod.bareImports) {
      const entry = pkgNameToEntry.get(pkgName);
      if (entry) edges.add(entry);
    }
    adj.set(f, edges);
  }

  // Production entrypoints (applications, bins, CLI ops, helpers — NOT package barrels alone)
  const prodEntrypoints = new Set(
    [
      "apps/single-workspace/src/main.ts",
      "apps/single-workspace/src/index.ts",
      "apps/single-workspace/src/schema-upgrade.ts",
      "apps/single-workspace/src/restore-drill.ts",
      "apps/single-workspace/src/storage-assessment-harness.ts",
      "apps/single-workspace/src/inbox-rebuild-operator.ts",
      "apps/single-workspace/src/resource-boundary-shrink-ops.ts",
      "apps/single-workspace/src/user-db-migrator.ts",
      "apps/single-workspace/src/transport/linux-environment-install.ts",
      "apps/single-workspace/src/transport/linux-sandbox-checks.ts",
      "apps/single-workspace/src/transport/sandbox-authority-provisioning-cli.ts",
      "apps/single-workspace/src/transport/network-proxy-helper.ts",
      "apps/single-workspace/src/transport/network-proxy-helper.mjs",
      "apps/single-workspace/src/transport/git-credential-helper.mjs",
      "apps/web/src/main.tsx",
      "scripts/cli/start-user.mjs",
    ].filter((f) => trackedSet.has(f)),
  );

  // Test & tooling entrypoints
  const testEntrypoints = new Set(
    codeFiles.filter((f) => TEST_FILE_RE.test(f) || f.startsWith("scripts/")),
  );

  // BFS from production entrypoints
  const bfs = (seeds) => {
    const visited = new Set();
    const queue = [...seeds];
    while (queue.length > 0) {
      const cur = queue.pop();
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const nxt of adj.get(cur) ?? []) {
        if (!visited.has(nxt)) queue.push(nxt);
      }
    }
    return visited;
  };

  const prodReachable = bfs(prodEntrypoints);
  const allReachable = bfs([...prodEntrypoints, ...testEntrypoints]);

  // 1. Unused files & test-only production files
  const unusedProdFiles = prodSrcFiles
    .filter((f) => !allReachable.has(f) && !f.startsWith("packages/testkit/"))
    .sort();
  const testOnlyProdFiles = prodSrcFiles
    .filter(
      (f) =>
        !prodReachable.has(f) &&
        allReachable.has(f) &&
        !f.startsWith("packages/testkit/") &&
        !f.startsWith("adapters/provider-fake/") &&
        !f.startsWith("adapters/provider-testecho/"),
    )
    .sort();

  // 2. Effect DI Port & Layer wiring analysis
  const allPorts = [];
  const allLayers = [];
  const prodConsumers = new Set();
  const prodProviders = new Set();
  const testConsumers = new Set();
  const testProviders = new Set();
  const prodImportedNames = new Set();
  const testImportedNames = new Set();

  for (const [filePath, mod] of modules) {
    const inProd = prodReachable.has(filePath);
    const inTest = !inProd && allReachable.has(filePath);
    for (const p of mod.effectPorts) allPorts.push(p);
    for (const l of mod.effectLayers) allLayers.push(l);
    if (inProd) {
      for (const c of mod.serviceConsumers) prodConsumers.add(c);
      for (const p of mod.serviceProviders) prodProviders.add(p);
      for (const n of mod.importedNames) prodImportedNames.add(n);
    } else if (inTest) {
      for (const c of mod.serviceConsumers) testConsumers.add(c);
      for (const p of mod.serviceProviders) testProviders.add(p);
      for (const n of mod.importedNames) testImportedNames.add(n);
    }
  }

  const unwiredPorts = allPorts
    .filter((p) => !p.filePath.startsWith("packages/testkit/"))
    .map((p) => ({
      ...p,
      consumedInProd: prodConsumers.has(p.name),
      providedInProd: prodProviders.has(p.name),
      consumedInTest: testConsumers.has(p.name),
      providedInTest: testProviders.has(p.name),
    }))
    .filter((p) => !p.consumedInProd && !p.providedInProd);

  const unwiredLayers = allLayers
    .filter(
      (l) =>
        !l.filePath.startsWith("packages/testkit/") &&
        !l.filePath.startsWith("adapters/provider-fake/") &&
        !l.filePath.startsWith("adapters/provider-testecho/"),
    )
    .map((l) => ({
      ...l,
      wiredInProd:
        prodImportedNames.has(l.name) ||
        (prodReachable.has(l.filePath) &&
          prodProviders.has(l.providedService ?? "")),
      usedInTest: testImportedNames.has(l.name),
      fileInProd: prodReachable.has(l.filePath),
    }))
    .filter(
      (l) => !prodImportedNames.has(l.name) && !l.filePath.endsWith("/main.ts"),
    );

  // 3. Unused workspace dependencies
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
    // Also scan package.json scripts and config files in that workspace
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

  // 4. Legacy / deprecated inventory in production src
  const legacyExports = [];
  for (const f of prodSrcFiles) {
    const mod = modules.get(f);
    if (!mod) continue;
    for (const exp of mod.exports) {
      if (exp.isDeprecated || exp.isLegacy) {
        legacyExports.push({
          filePath: f,
          name: exp.name,
          kind: exp.kind,
          isDeprecated: exp.isDeprecated,
          inProdReachable: prodReachable.has(f),
          referencedInProd: prodImportedNames.has(exp.name),
          referencedInTest: testImportedNames.has(exp.name),
        });
      }
    }
  }

  return {
    schema: "arbor/reachability-analysis/v1",
    summary: {
      totalCodeFiles: codeFiles.length,
      totalProdSrcFiles: prodSrcFiles.length,
      prodReachableSrcFiles: prodSrcFiles.filter((f) => prodReachable.has(f))
        .length,
      unusedProdFiles: unusedProdFiles.length,
      testOnlyProdFiles: testOnlyProdFiles.length,
      unusedDependencies: unusedDependencies.length,
      totalEffectPorts: allPorts.length,
      unwiredEffectPorts: unwiredPorts.length,
      totalEffectLayers: allLayers.length,
      unwiredEffectLayers: unwiredLayers.length,
      legacyExports: legacyExports.length,
    },
    unusedProdFiles,
    testOnlyProdFiles,
    unusedDependencies,
    unwiredPorts,
    unwiredLayers,
    legacyExports,
  };
}
