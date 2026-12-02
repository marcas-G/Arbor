import { readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { parse as babelParse } from "@babel/parser";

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
  "apps/single-workspace/src/retry-verification-origin-backfill.ts",
  "apps/single-workspace/src/maintenance/restore-drill.ts",
  "apps/single-workspace/src/maintenance/storage-assessment-harness.ts",
  "apps/single-workspace/src/maintenance/inbox-rebuild-operator.ts",
  "apps/single-workspace/src/maintenance/user-db-migrator.ts",
  "apps/single-workspace/src/maintenance/user-data-backup.ts",
  "apps/single-workspace/src/runtime/resource-boundary-shrink-ops.ts",
  "apps/single-workspace/src/sandbox/sandbox-linux-capability.ts",
  "apps/single-workspace/src/sandbox/sandbox-authority-default.ts",
  "apps/single-workspace/src/settings/external-service-settings.ts",
  "apps/single-workspace/src/settings/provider-config.ts",
  "apps/single-workspace/src/transport/linux-environment-install.ts",
  "apps/single-workspace/src/transport/linux-sandbox-checks.ts",
  "apps/single-workspace/src/transport/sandbox-authority-provisioning-cli.ts",
  "apps/single-workspace/src/transport/network-proxy-helper.ts",
  "apps/single-workspace/src/transport/network-proxy-helper.mjs",
  "apps/single-workspace/src/transport/git-credential-helper.mjs",
  "apps/web/src/main.tsx",
  "scripts/cli/start-user.mjs",
];

/**
 * Parse a TypeScript/JavaScript/TSX file using @babel/parser.
 * Records all syntax/parse errors explicitly instead of silently ignoring them.
 */
export function parseModuleAst(source, filePath) {
  const isTsx = filePath.endsWith(".tsx") || filePath.endsWith(".jsx");
  try {
    const ast = babelParse(source, {
      sourceType: "module",
      errorRecovery: true,
      plugins: [
        "typescript",
        ...(isTsx ? ["jsx"] : []),
        "decorators-legacy",
        "importAttributes",
      ],
    });
    const parseErrors = (ast.errors || []).map((err) => ({
      filePath,
      message: err.message || String(err),
      line: err.loc?.line ?? null,
      column: err.loc?.column ?? null,
    }));
    return { ast, parseErrors };
  } catch (err) {
    return {
      ast: { type: "File", program: { type: "Program", body: [] } },
      parseErrors: [
        {
          filePath,
          message: err?.message || String(err),
          line: err?.loc?.line ?? null,
          column: err?.loc?.column ?? null,
        },
      ],
    };
  }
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
    base.replace(/\/dist\//u, "/src/").replace(/\.js$/u, ".ts"),
    base.replace(/\/dist\//u, "/src/").replace(/\.js$/u, ".tsx"),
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
 * Extract package name from a bare import specifier.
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

export function walkAst(node, visit) {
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

export function getMemberCalleeName(callee) {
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

function extractLayerInfo(initNode) {
  if (!initNode) return null;
  let cur = initNode;
  while (
    cur?.type === "CallExpression" &&
    cur.callee?.type === "MemberExpression" &&
    cur.callee.property?.name === "pipe"
  ) {
    cur = cur.callee.object;
  }
  if (cur?.type === "ArrowFunctionExpression" && cur.body) {
    if (cur.body.type !== "BlockStatement") {
      return extractLayerInfo(cur.body);
    }
    for (const stmt of cur.body.body) {
      if (stmt.type === "ReturnStatement" && stmt.argument) {
        const found = extractLayerInfo(stmt.argument);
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
      return {
        kind: calleeName,
        serviceName: firstArg.name,
        dynamic: false,
      };
    }
  }
  if (
    calleeName === "Layer.mergeAll" ||
    calleeName === "Layer.merge" ||
    calleeName === "Layer.provide" ||
    calleeName === "Layer.provideMerge" ||
    calleeName === "Layer.unwrap" ||
    calleeName === "Layer.fresh" ||
    calleeName === "Layer.suspend"
  ) {
    return {
      kind: calleeName,
      serviceName: null,
      dynamic: calleeName === "Layer.unwrap" || calleeName === "Layer.suspend",
    };
  }
  return null;
}

/**
 * Analyze a single module's AST with explicit tracking of:
 * - value vs type-only imports (including aliases: local -> imported)
 * - barrel re-exports (named & star)
 * - dynamic imports (static string vs non-literal dynamic expression)
 * - Effect Ports, Layers, function-level yield* consumers, and providers
 * - parse errors
 */
export function analyzeModule(source, filePath) {
  const { ast, parseErrors } = parseModuleAst(source, filePath);

  const imports = []; // { source, isTypeOnly, isDynamic, specifiers: [{ imported, local, isTypeOnly }] }
  const reExports = []; // { source, isStar, isTypeOnly, specifiers: [{ local, exported }] }
  const localAliasToImported = new Map(); // localIdent -> { imported, source, isTypeOnly }
  const exports = []; // { name, localName, kind, line, isDeprecated, isLegacy }
  const effectPorts = []; // { name, filePath, line }
  const effectLayers = []; // { name, filePath, line, kind, providedService, dynamic, directYieldServices, composedLayers }
  const functionEffectDeps = []; // { name, filePath, line, directYieldServices, hasDynamicProvide }
  const serviceConsumers = new Set();
  const serviceProviders = new Set();
  const dynamicNonLiteralImports = [];
  const bareImports = new Set();
  const valueBareImports = new Set();

  const hasDeprecatedComment = (node) =>
    (node.leadingComments || []).some((c) => /@deprecated/iu.test(c.value));

  // First pass: collect top-level imports & exports
  for (const stmt of ast.program.body) {
    if (stmt.type === "ImportDeclaration") {
      const spec = stmt.source.value;
      const declTypeOnly = stmt.importKind === "type";
      const pkg = barePackageName(spec);
      if (pkg) {
        bareImports.add(pkg);
        if (!declTypeOnly) valueBareImports.add(pkg);
      }
      const specifiers = [];
      for (const s of stmt.specifiers || []) {
        if (s.type === "ImportSpecifier") {
          const imported =
            s.imported.type === "Identifier"
              ? s.imported.name
              : s.imported.value;
          const local = s.local.name;
          const isTypeOnly = declTypeOnly || s.importKind === "type";
          specifiers.push({ imported, local, isTypeOnly });
          localAliasToImported.set(local, {
            imported,
            source: spec,
            isTypeOnly,
          });
        } else if (s.type === "ImportDefaultSpecifier") {
          specifiers.push({
            imported: "default",
            local: s.local.name,
            isTypeOnly: declTypeOnly,
          });
          localAliasToImported.set(s.local.name, {
            imported: "default",
            source: spec,
            isTypeOnly: declTypeOnly,
          });
        } else if (s.type === "ImportNamespaceSpecifier") {
          specifiers.push({
            imported: "*",
            local: s.local.name,
            isTypeOnly: declTypeOnly,
          });
          localAliasToImported.set(s.local.name, {
            imported: "*",
            source: spec,
            isTypeOnly: declTypeOnly,
          });
        }
      }
      imports.push({
        source: spec,
        isTypeOnly: declTypeOnly,
        isDynamic: false,
        specifiers,
      });
    } else if (stmt.type === "ExportAllDeclaration") {
      const spec = stmt.source.value;
      const pkg = barePackageName(spec);
      if (pkg) bareImports.add(pkg);
      reExports.push({
        source: spec,
        isStar: true,
        isTypeOnly: stmt.exportKind === "type",
        specifiers: [],
      });
    } else if (stmt.type === "ExportNamedDeclaration") {
      const deprecated = hasDeprecatedComment(stmt);
      if (stmt.source) {
        const spec = stmt.source.value;
        const pkg = barePackageName(spec);
        if (pkg) bareImports.add(pkg);
        const specs = (stmt.specifiers || [])
          .filter((s) => s.type === "ExportSpecifier")
          .map((s) => ({
            local: s.local.name,
            exported:
              s.exported.type === "Identifier"
                ? s.exported.name
                : s.exported.value,
          }));
        reExports.push({
          source: spec,
          isStar: false,
          isTypeOnly: stmt.exportKind === "type",
          specifiers: specs,
        });
      }
      if (stmt.declaration) {
        const decl = stmt.declaration;
        const line = decl.loc?.start.line ?? stmt.loc?.start.line ?? null;
        if (decl.type === "ClassDeclaration" && decl.id) {
          const name = decl.id.name;
          exports.push({
            name,
            localName: name,
            kind: "class",
            line,
            isDeprecated: deprecated,
            isLegacy: /legacy/iu.test(name),
          });
          if (isContextServiceSuperClass(decl.superClass)) {
            effectPorts.push({ name, filePath, line });
          }
        } else if (decl.type === "FunctionDeclaration" && decl.id) {
          const name = decl.id.name;
          exports.push({
            name,
            localName: name,
            kind: "function",
            line,
            isDeprecated: deprecated,
            isLegacy: /legacy/iu.test(name),
          });
          const fnDeps = collectFunctionEffectDeps(
            decl,
            name,
            filePath,
            line,
            localAliasToImported,
          );
          if (fnDeps.directYieldServices.length > 0) {
            functionEffectDeps.push(fnDeps);
          }
        } else if (decl.type === "VariableDeclaration") {
          for (const d of decl.declarations) {
            if (d.id?.type === "Identifier") {
              const name = d.id.name;
              const dLine = d.loc?.start.line ?? line;
              exports.push({
                name,
                localName: name,
                kind: "const",
                line: dLine,
                isDeprecated: deprecated,
                isLegacy: /legacy/iu.test(name),
              });
              const layerInfo = extractLayerInfo(d.init);
              const fnDeps = collectFunctionEffectDeps(
                d.init,
                name,
                filePath,
                dLine,
                localAliasToImported,
              );
              if (layerInfo || name.endsWith("Live")) {
                const resolvedProvided = layerInfo?.serviceName
                  ? (localAliasToImported.get(layerInfo.serviceName)
                      ?.imported ?? layerInfo.serviceName)
                  : null;
                effectLayers.push({
                  name,
                  filePath,
                  line: dLine,
                  kind: layerInfo?.kind ?? "named-live",
                  providedService: resolvedProvided,
                  dynamic: layerInfo?.dynamic ?? false,
                  directYieldServices: fnDeps.directYieldServices.filter(
                    (s) => s !== resolvedProvided,
                  ),
                  composedLayers: collectReferencedLayerIdentifiers(
                    d.init,
                    localAliasToImported,
                  ),
                });
              } else if (fnDeps.directYieldServices.length > 0) {
                functionEffectDeps.push(fnDeps);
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
            localName: name,
            kind: "type",
            line,
            isDeprecated: deprecated,
            isLegacy: /legacy/iu.test(name),
          });
        }
      }
      if (!stmt.source && stmt.specifiers?.length) {
        for (const s of stmt.specifiers) {
          if (s.type === "ExportSpecifier") {
            const exportedName =
              s.exported.type === "Identifier"
                ? s.exported.name
                : s.exported.value;
            exports.push({
              name: exportedName,
              localName: s.local.name,
              kind: stmt.exportKind === "type" ? "type" : "value",
              line: s.loc?.start.line ?? null,
              isDeprecated: deprecated,
              isLegacy: /legacy/iu.test(exportedName),
            });
          }
        }
      }
    }
  }

  // Second pass: full AST walk for dynamic imports & module-wide Effect DI sites
  const resolveCanonicalName = (localName) => {
    const alias = localAliasToImported.get(localName);
    return alias && alias.imported !== "*" && alias.imported !== "default"
      ? alias.imported
      : localName;
  };

  walkAst(ast.program, (node) => {
    if (node.type === "CallExpression" && node.callee?.type === "Import") {
      const arg = node.arguments?.[0];
      if (arg?.type === "StringLiteral") {
        const spec = arg.value;
        const pkg = barePackageName(spec);
        if (pkg) {
          bareImports.add(pkg);
          valueBareImports.add(pkg);
        }
        imports.push({
          source: spec,
          isTypeOnly: false,
          isDynamic: true,
          specifiers: [{ imported: "*", local: "*", isTypeOnly: false }],
        });
      } else {
        dynamicNonLiteralImports.push({
          filePath,
          line: node.loc?.start.line ?? null,
        });
      }
    }
    if (
      node.type === "YieldExpression" &&
      node.delegate &&
      node.argument?.type === "Identifier"
    ) {
      serviceConsumers.add(resolveCanonicalName(node.argument.name));
    }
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
        if (arg0?.type === "Identifier") {
          serviceConsumers.add(resolveCanonicalName(arg0.name));
        }
        if (arg1?.type === "Identifier") {
          serviceConsumers.add(resolveCanonicalName(arg1.name));
        }
      }
      if (
        calleeName === "Layer.effect" ||
        calleeName === "Layer.succeed" ||
        calleeName === "Layer.scoped" ||
        calleeName === "Layer.sync" ||
        calleeName === "Effect.provideService" ||
        calleeName === "Effect.provideServiceEffect"
      ) {
        if (arg0?.type === "Identifier") {
          serviceProviders.add(resolveCanonicalName(arg0.name));
        }
        if (
          arg1?.type === "Identifier" &&
          calleeName.startsWith("Effect.provideService")
        ) {
          serviceProviders.add(resolveCanonicalName(arg1.name));
        }
      }
    }
  });

  return {
    filePath,
    parseErrors,
    imports,
    reExports,
    localAliasToImported,
    bareImports,
    valueBareImports,
    exports,
    effectPorts,
    effectLayers,
    functionEffectDeps,
    serviceConsumers,
    serviceProviders,
    dynamicNonLiteralImports,
  };
}

function collectFunctionEffectDeps(
  rootNode,
  name,
  filePath,
  line,
  localAliasToImported,
) {
  const services = new Set();
  let hasDynamicProvide = false;
  const resolveName = (ident) => {
    const alias = localAliasToImported.get(ident);
    return alias && alias.imported !== "*" && alias.imported !== "default"
      ? alias.imported
      : ident;
  };
  walkAst(rootNode, (node) => {
    if (
      node.type === "YieldExpression" &&
      node.delegate &&
      node.argument?.type === "Identifier"
    ) {
      services.add(resolveName(node.argument.name));
    }
    if (node.type === "CallExpression") {
      const calleeName = getMemberCalleeName(node.callee);
      const arg0 = node.arguments?.[0];
      if (
        (calleeName === "Effect.serviceOption" ||
          calleeName === "Effect.serviceOptional" ||
          calleeName === "Context.get" ||
          calleeName === "Context.getOption") &&
        arg0?.type === "Identifier"
      ) {
        services.add(resolveName(arg0.name));
      }
      if (calleeName === "Layer.unwrap" || calleeName === "Layer.suspend") {
        hasDynamicProvide = true;
      }
    }
  });
  return {
    name,
    filePath,
    line,
    directYieldServices: [...services].sort(),
    hasDynamicProvide,
  };
}

function collectReferencedLayerIdentifiers(rootNode, localAliasToImported) {
  const refs = new Set();
  walkAst(rootNode, (node) => {
    if (node.type === "CallExpression") {
      const calleeName = getMemberCalleeName(node.callee);
      if (
        calleeName === "Layer.provide" ||
        calleeName === "Layer.provideMerge" ||
        calleeName === "Layer.mergeAll" ||
        calleeName === "Layer.merge" ||
        calleeName === "Effect.provide"
      ) {
        for (const arg of node.arguments || []) {
          if (arg.type === "Identifier") {
            const alias = localAliasToImported.get(arg.name);
            refs.add(
              alias && alias.imported !== "*" && alias.imported !== "default"
                ? alias.imported
                : arg.name,
            );
          } else if (
            arg.type === "CallExpression" &&
            arg.callee?.type === "Identifier"
          ) {
            const alias = localAliasToImported.get(arg.callee.name);
            refs.add(
              alias && alias.imported !== "*" && alias.imported !== "default"
                ? alias.imported
                : arg.callee.name,
            );
          }
        }
      }
    }
  });
  return [...refs].sort();
}

/**
 * Resolve a symbol exported from a file through barrel re-exports (`export { x } from`, `export * from`).
 * Returns canonical defining `{ filePath, symbol }` or null if unresolved.
 */
export function resolveExportOrigin(
  filePath,
  symbolName,
  modules,
  resolveSpec,
  visited = new Set(),
) {
  const key = `${filePath}::${symbolName}`;
  if (visited.has(key)) return null;
  visited.add(key);
  const mod = modules.get(filePath);
  if (!mod) return null;

  // Directly declared export in this file
  if (mod.exports.some((e) => e.name === symbolName)) {
    return { filePath, symbol: symbolName };
  }
  // Named re-export (handles aliases: export { local as exported } from "...")
  for (const re of mod.reExports) {
    if (!re.isStar) {
      const hit = re.specifiers.find((s) => s.exported === symbolName);
      if (hit) {
        const target = resolveSpec(filePath, re.source);
        if (!target) return null;
        return resolveExportOrigin(
          target,
          hit.local,
          modules,
          resolveSpec,
          visited,
        );
      }
    }
  }
  // Star re-export (`export * from "..."`)
  for (const re of mod.reExports) {
    if (re.isStar) {
      const target = resolveSpec(filePath, re.source);
      if (!target) continue;
      const found = resolveExportOrigin(
        target,
        symbolName,
        modules,
        resolveSpec,
        visited,
      );
      if (found) return found;
    }
  }
  return null;
}

/**
 * Compute fail-closed 3-level reachability (file, symbol, Effect assembly)
 * with explicit parse-error and unresolved-import reporting.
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
  const allPorts = [];
  const allLayers = [];
  const prodConsumers = new Set();
  const prodProviders = new Set();
  const testConsumers = new Set();
  const testProviders = new Set();
  const prodComposedLayerRefs = new Set();

  for (const [filePath, mod] of modules) {
    const inProd = prodFileReachable.has(filePath);
    const inTest = !inProd && allFileReachable.has(filePath);
    for (const p of mod.effectPorts) allPorts.push(p);
    for (const l of mod.effectLayers) {
      allLayers.push({ ...l, fileInProd: inProd });
      if (inProd) {
        for (const r of l.composedLayers) prodComposedLayerRefs.add(r);
      }
    }
    if (inProd) {
      for (const c of mod.serviceConsumers) prodConsumers.add(c);
      for (const p of mod.serviceProviders) prodProviders.add(p);
    } else if (inTest) {
      for (const c of mod.serviceConsumers) testConsumers.add(c);
      for (const p of mod.serviceProviders) testProviders.add(p);
    }
  }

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
      const isEntrypointLayer = validProdEntries.includes(l.filePath);
      return {
        ...l,
        assembledInProd:
          l.fileInProd &&
          (importedAsValueInProd ||
            referencedInComposition ||
            isEntrypointLayer),
        importedAsValueInProd,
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
