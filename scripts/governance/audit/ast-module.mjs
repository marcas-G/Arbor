import { dirname, join, normalize } from "node:path";
import { parse as babelParse } from "@babel/parser";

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
        callNode: cur,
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

export function analyzeModule(source, filePath) {
  const { ast, parseErrors } = parseModuleAst(source, filePath);

  const imports = []; // { source, isTypeOnly, isDynamic, specifiers: [{ imported, local, isTypeOnly }] }
  const reExports = []; // { source, isStar, isTypeOnly, specifiers: [{ local, exported }] }
  const localAliasToImported = new Map(); // localIdent -> { imported, source, isTypeOnly }
  const exports = []; // { name, localName, kind, line, isDeprecated, isLegacy }
  const effectPorts = []; // { name, filePath, line }
  const exportedLayerCallNodes = new Set();
  const effectLayers = []; // { name, filePath, line, kind, providedService, dynamic, isInline, isExported, directYieldServices, composedLayers }
  const functionEffectDeps = []; // { name, filePath, line, directYieldServices, hasDynamicProvide }
  const serviceConsumers = new Set();
  const serviceProviders = new Set();
  const runtimeRootLayers = new Set(); // Layer identifiers passed to Effect.provide / ManagedRuntime.make / Layer.build / Layer.launch
  const dynamicLayerConfigPorts = new Set(); // Ports provided via optional config or Layer.unwrap/suspend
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
                if (layerInfo?.callNode) {
                  exportedLayerCallNodes.add(layerInfo.callNode);
                }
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
                  isInline: false,
                  isExported: true,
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

  // Collect exported layer lines so inline scan doesn't duplicate top-level exported layers
  const exportedLayerKeys = new Set(
    effectLayers.map((l) => `${l.providedService ?? ""}@${l.line ?? ""}`),
  );

  // Also capture non-exported top-level or local Layer variable declarations & runtime instantiation roots
  const localLayerDeclNodes = new Set(exportedLayerCallNodes);

  walkAst(ast.program, (node) => {
    if (node.type === "VariableDeclarator" && node.id?.type === "Identifier") {
      const layerInfo = extractLayerInfo(node.init);
      if (layerInfo) {
        const dLine = node.loc?.start.line ?? null;
        const resolvedProvided = layerInfo.serviceName
          ? resolveCanonicalName(layerInfo.serviceName)
          : null;
        const alreadyExported =
          (layerInfo.callNode &&
            exportedLayerCallNodes.has(layerInfo.callNode)) ||
          effectLayers.some((l) => l.name === node.id.name && l.line === dLine);
        if (!alreadyExported) {
          if (layerInfo.callNode) localLayerDeclNodes.add(layerInfo.callNode);
          localLayerDeclNodes.add(node.init);
          const fnDeps = collectFunctionEffectDeps(
            node.init,
            node.id.name,
            filePath,
            dLine,
            localAliasToImported,
          );
          effectLayers.push({
            name: node.id.name,
            filePath,
            line: dLine,
            kind: layerInfo.kind,
            providedService: resolvedProvided,
            dynamic: layerInfo.dynamic,
            isInline: true,
            isExported: false,
            directYieldServices: fnDeps.directYieldServices.filter(
              (s) => s !== resolvedProvided,
            ),
            composedLayers: collectReferencedLayerIdentifiers(
              node.init,
              localAliasToImported,
            ),
          });
          if (resolvedProvided) {
            exportedLayerKeys.add(`${resolvedProvided}@${dLine ?? ""}`);
          }
        }
      }
    }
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
          const svc = resolveCanonicalName(arg0.name);
          serviceProviders.add(svc);
          // Inline anonymous Layer.succeed/effect(Service, ...) not bound to a named variable
          const lLine = node.loc?.start.line ?? null;
          if (
            calleeName.startsWith("Layer.") &&
            !localLayerDeclNodes.has(node) &&
            !exportedLayerKeys.has(`${svc}@${lLine ?? ""}`)
          ) {
            exportedLayerKeys.add(`${svc}@${lLine ?? ""}`);
            const fnDeps = collectFunctionEffectDeps(
              node,
              `<inline:${svc}@L${lLine ?? 0}>`,
              filePath,
              lLine,
              localAliasToImported,
            );
            effectLayers.push({
              name: `<inline:${svc}@L${lLine ?? 0}>`,
              filePath,
              line: lLine,
              kind: calleeName,
              providedService: svc,
              dynamic: false,
              isInline: true,
              isExported: false,
              directYieldServices: fnDeps.directYieldServices.filter(
                (s) => s !== svc,
              ),
              composedLayers: collectReferencedLayerIdentifiers(
                node,
                localAliasToImported,
              ),
            });
          }
        }
        if (
          arg1?.type === "Identifier" &&
          calleeName.startsWith("Effect.provideService")
        ) {
          serviceProviders.add(resolveCanonicalName(arg1.name));
        }
      }
      // Track runtime instantiation / composition root sinks
      if (
        calleeName === "ManagedRuntime.make" ||
        calleeName === "Effect.provide" ||
        calleeName === "Layer.build" ||
        calleeName === "Layer.launch" ||
        calleeName === "Layer.toRuntime"
      ) {
        for (const arg of node.arguments || []) {
          if (arg.type === "Identifier") {
            runtimeRootLayers.add(resolveCanonicalName(arg.name));
          } else if (
            arg.type === "CallExpression" &&
            arg.callee?.type === "Identifier"
          ) {
            runtimeRootLayers.add(resolveCanonicalName(arg.callee.name));
          } else {
            // Also collect any layer identifiers nested inside the argument expression
            for (const nested of collectReferencedLayerIdentifiers(
              arg,
              localAliasToImported,
            )) {
              runtimeRootLayers.add(nested);
            }
          }
        }
      }
      // Track dynamic Layer.unwrap / Layer.suspend
      if (calleeName === "Layer.unwrap" || calleeName === "Layer.suspend") {
        dynamicLayerConfigPorts.add(filePath);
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
    runtimeRootLayers,
    dynamicLayerConfigPorts,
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
