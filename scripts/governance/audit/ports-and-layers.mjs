import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_EXCLUDED_PACKAGES,
  parseModuleAst,
  walkAst,
} from "../analyze-reachability-lib.mjs";

const isExcludedPkg = (filePath) =>
  DEFAULT_EXCLUDED_PACKAGES.some((prefix) => filePath.startsWith(`${prefix}/`));

/**
 * AST receiver-binding tracker for Port method-level consumer analysis.
 * Binds local variable names to canonical Port names from:
 * - `const v = yield* PortTag`
 * - `const v = yield* Effect.serviceOption(PortTag)` / `Context.get(PortTag)`
 * - `const { m1, m2 } = yield* PortTag`
 * - typed parameters / variables `v: PortServiceInterface`
 * Then attributes `v.method(...)` ONLY to the Port bound to `v`.
 */
export function extractBoundPortMethodCalls(
  source,
  filePath,
  ifaceToPort,
  localAliasToImported = new Map(),
) {
  const { ast } = parseModuleAst(source, filePath);
  const resolveCanonical = (ident) => {
    const alias = localAliasToImported.get(ident);
    return alias && alias.imported !== "*" && alias.imported !== "default"
      ? alias.imported
      : ident;
  };
  const varToPort = new Map(); // localVar -> canonicalPortName
  const portToCalledMethods = new Map(); // canonicalPortName -> Set<methodName>
  const record = (portName, methodName) => {
    if (!portToCalledMethods.has(portName)) {
      portToCalledMethods.set(portName, new Set());
    }
    portToCalledMethods.get(portName).add(methodName);
  };

  const portFromInit = (init) => {
    if (!init) return null;
    if (init.type === "YieldExpression" && init.delegate) {
      const arg = init.argument;
      if (arg?.type === "Identifier") return resolveCanonical(arg.name);
      if (
        arg?.type === "CallExpression" &&
        arg.callee?.type === "MemberExpression" &&
        (arg.callee.property?.name === "serviceOption" ||
          arg.callee.property?.name === "serviceOptional" ||
          arg.callee.property?.name === "get" ||
          arg.callee.property?.name === "getOption")
      ) {
        const a0 = arg.arguments?.[0];
        if (a0?.type === "Identifier") return resolveCanonical(a0.name);
      }
    }
    return null;
  };

  const portFromTypeAnnotation = (typeAnn) => {
    const t = typeAnn?.typeAnnotation;
    if (!t) return null;
    if (t.type === "TSTypeReference" && t.typeName?.type === "Identifier") {
      const canonical = resolveCanonical(t.typeName.name);
      return ifaceToPort.get(canonical) ?? null;
    }
    return null;
  };

  // Pass 1: collect bindings
  walkAst(ast.program, (node) => {
    if (node.type === "VariableDeclarator") {
      const initPort = portFromInit(node.init);
      if (node.id?.type === "Identifier") {
        const bound =
          initPort ?? portFromTypeAnnotation(node.id.typeAnnotation);
        if (bound) varToPort.set(node.id.name, bound);
      } else if (node.id?.type === "ObjectPattern" && initPort) {
        for (const prop of node.id.properties || []) {
          if (
            prop.type === "ObjectProperty" &&
            prop.key?.type === "Identifier"
          ) {
            record(initPort, prop.key.name);
          }
        }
      }
    }
    if (
      node.type === "Identifier" &&
      node.typeAnnotation &&
      !varToPort.has(node.name)
    ) {
      const bound = portFromTypeAnnotation(node.typeAnnotation);
      if (bound) varToPort.set(node.name, bound);
    }
  });

  // Pass 2: collect member calls on bound receivers
  walkAst(ast.program, (node) => {
    if (
      node.type === "CallExpression" &&
      node.callee?.type === "MemberExpression" &&
      !node.callee.computed &&
      node.callee.property?.type === "Identifier"
    ) {
      let receiverName = null;
      if (node.callee.object?.type === "Identifier") {
        receiverName = node.callee.object.name;
      } else if (
        node.callee.object?.type === "MemberExpression" &&
        node.callee.object.object?.type === "Identifier" &&
        node.callee.object.property?.name === "value"
      ) {
        // Option.isSome(opt) -> opt.value.method(...)
        receiverName = node.callee.object.object.name;
      }
      if (receiverName && varToPort.has(receiverName)) {
        record(varToPort.get(receiverName), node.callee.property.name);
      }
    }
  });

  return portToCalledMethods;
}

export function extractPortInventory({ rootDir, trackedFiles, reachability }) {
  const { modules, prodFileReachable, prodTypeSymbols, prodValueSymbols } =
    reachability._internal;
  const portFiles = trackedFiles
    .filter(
      (f) =>
        f.startsWith("packages/ports/src/") &&
        f.endsWith(".ts") &&
        !f.endsWith("/index.ts"),
    )
    .sort();

  const prodFiles = trackedFiles.filter(
    (f) =>
      /^(?:packages|adapters|apps)\/[^/]+\/src\/.+\.(?:ts|tsx)$/u.test(f) &&
      !f.endsWith(".d.ts") &&
      !isExcludedPkg(f) &&
      prodFileReachable.has(f),
  );
  const testFiles = trackedFiles.filter((f) =>
    /^(?:tests\/|(?:packages|adapters|apps)\/[^/]+\/test\/).+\.(?:ts|tsx)$/u.test(
      f,
    ),
  );

  const fileContents = new Map();
  for (const f of [...portFiles, ...prodFiles, ...testFiles]) {
    fileContents.set(f, readFileSync(join(rootDir, f), "utf8"));
  }

  // Index layers by providedService and assemblyStatus
  const assembledByService = new Map();
  const unknownByService = new Map();
  const declaredByService = new Map();
  for (const l of reachability.layers) {
    if (!l.providedService) continue;
    const ref = `${l.filePath}::${l.name}`;
    if (!declaredByService.has(l.providedService)) {
      declaredByService.set(l.providedService, []);
    }
    declaredByService.get(l.providedService).push(ref);
    if (l.assemblyStatus === "Assembled") {
      if (!assembledByService.has(l.providedService)) {
        assembledByService.set(l.providedService, []);
      }
      assembledByService.get(l.providedService).push(ref);
    } else if (l.assemblyStatus === "Unknown") {
      if (!unknownByService.has(l.providedService)) {
        unknownByService.set(l.providedService, []);
      }
      unknownByService.get(l.providedService).push(ref);
    }
  }

  // Pre-collect port specs & interface -> port map for AST receiver binding
  const portSpecs = [];
  const ifaceToPort = new Map();
  for (const pf of portFiles) {
    const src = fileContents.get(pf);
    const { ast } = parseModuleAst(src, pf);
    const mod = modules.get(pf);
    if (!mod) continue;
    const ifaceMethods = new Map();
    for (const stmt of ast.program.body) {
      if (
        stmt.type === "ExportNamedDeclaration" &&
        stmt.declaration?.type === "TSInterfaceDeclaration"
      ) {
        const iface = stmt.declaration;
        const members = [];
        for (const m of iface.body.body) {
          if (
            (m.type === "TSMethodSignature" ||
              m.type === "TSPropertySignature") &&
            m.key?.type === "Identifier"
          ) {
            members.push(m.key.name);
          }
        }
        ifaceMethods.set(iface.id.name, members);
      }
    }
    for (const port of mod.effectPorts) {
      const serviceIfaceName = ifaceMethods.has(`${port.name}Service`)
        ? `${port.name}Service`
        : ifaceMethods.has(`${port.name.replace(/Port$/u, "")}Service`)
          ? `${port.name.replace(/Port$/u, "")}Service`
          : null;
      const methods = serviceIfaceName
        ? ifaceMethods.get(serviceIfaceName)
        : [];
      if (serviceIfaceName) ifaceToPort.set(serviceIfaceName, port.name);
      portSpecs.push({ pf, port, serviceIfaceName, methods });
    }
  }

  // Precompute AST-bound method calls per prod and test file (eliminating cross-repo same-method collisions)
  const prodBoundCallsByFile = new Map();
  for (const f of prodFiles) {
    const mod = modules.get(f);
    prodBoundCallsByFile.set(
      f,
      extractBoundPortMethodCalls(
        fileContents.get(f),
        f,
        ifaceToPort,
        mod?.localAliasToImported,
      ),
    );
  }
  const testBoundCallsByFile = new Map();
  for (const f of testFiles) {
    const mod = modules.get(f);
    testBoundCallsByFile.set(
      f,
      extractBoundPortMethodCalls(
        fileContents.get(f),
        f,
        ifaceToPort,
        mod?.localAliasToImported,
      ),
    );
  }

  const ports = [];
  for (const { pf, port, serviceIfaceName, methods } of portSpecs) {
    const typeRefFiles = [];
    const runtimeConsumerFiles = [];
    const methodMatrix = {};
    for (const m of methods) {
      methodMatrix[m] = { prodCallers: [], testCallers: [] };
    }

    const consumerRe = new RegExp(
      `(?:yield\\*\\s+${port.name}\\b|serviceOption\\(\\s*${port.name}\\b|Context\\.get\\(\\s*${port.name}\\b)`,
      "u",
    );
    const ifaceRe = serviceIfaceName
      ? new RegExp(`\\b${serviceIfaceName}\\b`, "u")
      : null;
    const portIdentRe = new RegExp(`\\b${port.name}\\b`, "u");

    const consumerMethodSets = [];

    for (const f of prodFiles) {
      if (f === pf) continue;
      const txt = fileContents.get(f);
      const hasPort = portIdentRe.test(txt);
      const hasIface = ifaceRe ? ifaceRe.test(txt) : false;
      if (!hasPort && !hasIface) continue;

      const isConsumer = consumerRe.test(txt);
      if (isConsumer) {
        runtimeConsumerFiles.push(f);
      } else {
        typeRefFiles.push(f);
      }

      const boundCalls = prodBoundCallsByFile.get(f)?.get(port.name);
      const usedHere = new Set();
      if (boundCalls) {
        for (const m of methods) {
          if (boundCalls.has(m)) {
            methodMatrix[m].prodCallers.push(f);
            usedHere.add(m);
          }
        }
      }
      if (isConsumer && methods.length > 0) {
        consumerMethodSets.push(usedHere);
      }
    }

    for (const f of testFiles) {
      const boundCalls = testBoundCallsByFile.get(f)?.get(port.name);
      if (!boundCalls) continue;
      for (const m of methods) {
        if (boundCalls.has(m)) {
          methodMatrix[m].testCallers.push(f);
        }
      }
    }

    const uncalledMethods = methods.filter(
      (m) =>
        methodMatrix[m].prodCallers.length === 0 &&
        methodMatrix[m].testCallers.length === 0,
    );
    const testOnlyMethods = methods.filter(
      (m) =>
        methodMatrix[m].prodCallers.length === 0 &&
        methodMatrix[m].testCallers.length > 0,
    );

    const averageConsumerMethodUtilization =
      consumerMethodSets.length > 0 && methods.length > 0
        ? Number(
            (
              consumerMethodSets.reduce(
                (acc, s) => acc + s.size / methods.length,
                0,
              ) / consumerMethodSets.length
            ).toFixed(3),
          )
        : null;

    const declaredImpls = declaredByService.get(port.name) ?? [];
    const assembledImpls = assembledByService.get(port.name) ?? [];
    const unknownImpls = unknownByService.get(port.name) ?? [];
    const prodAssemblyStatus =
      assembledImpls.length > 0
        ? "Assembled"
        : unknownImpls.length > 0
          ? "Unknown"
          : "Unassembled";

    const symKey = `${pf}::${port.name}`;
    ports.push({
      port: port.name,
      location: `${pf}:${port.line ?? 1}`,
      serviceInterfaceName: serviceIfaceName,
      methodCount: methods.length,
      methods,
      declarationOnly:
        runtimeConsumerFiles.length === 0 &&
        assembledImpls.length === 0 &&
        unknownImpls.length === 0 &&
        typeRefFiles.length === 0,
      typeReferenceCount: typeRefFiles.length,
      prodRuntimeConsumerCount: runtimeConsumerFiles.length,
      declaredImplementationCount: declaredImpls.length,
      productionAssembledImplementationCount: assembledImpls.length,
      unknownAssemblyImplementationCount: unknownImpls.length,
      productionAssemblyStatus: prodAssemblyStatus,
      productionWired: prodAssemblyStatus === "Assembled",
      symbolReachability: {
        prodValue: prodValueSymbols.has(symKey),
        prodType: prodTypeSymbols.has(symKey),
      },
      uncalledMethods,
      testOnlyMethods,
      averageConsumerMethodUtilization,
      methodConsumerMatrix: Object.fromEntries(
        methods.map((m) => [
          m,
          {
            prodCallerCount: methodMatrix[m].prodCallers.length,
            testCallerCount: methodMatrix[m].testCallers.length,
          },
        ]),
      ),
    });
  }

  return {
    schema: "arbor/architecture-audit/port-inventory/v2",
    summary: {
      totalPortsInPackagesPorts: ports.length,
      productionWiredPorts: ports.filter(
        (p) => p.productionAssemblyStatus === "Assembled",
      ).length,
      unknownAssemblyPorts: ports.filter(
        (p) => p.productionAssemblyStatus === "Unknown",
      ).length,
      unwiredPorts: ports.filter(
        (p) => p.productionAssemblyStatus === "Unassembled",
      ).length,
      portsWithUncalledMethods: ports.filter(
        (p) => p.uncalledMethods.length > 0,
      ).length,
      portsWithTestOnlyMethods: ports.filter(
        (p) => p.testOnlyMethods.length > 0,
      ).length,
    },
    methodology: {
      methodCallNote:
        "Method-level consumer counts use AST receiver variable binding (`const x = yield* Port`, typed params/vars, destructuring) so same-named methods on different Repositories are never cross-attributed.",
      utilizationRule:
        "averageConsumerMethodUtilization = mean(|methods called by consumer| / |total port methods|) across production runtime consumers. Method count, consumer count, or utilization alone NEVER justifies splitting or merging a Port.",
    },
    ports,
  };
}

// ============================================================================
// 3. EFFECT SERVICE / LAYER 4-GRAPH EXTRACTOR
// ============================================================================
export function extractServiceLayerGraph({ reachability }) {
  const { modules, prodFileReachable } = reachability._internal;
  const prodLayers = reachability.layers;

  // Graph 1: Service Dependency Graph (Service -> Services it depends on via its production-assembled Layers)
  const serviceDependencyGraph = {};
  // Graph 2: Provider Graph (Service -> all declared Layers providing it)
  const providerGraph = {};
  // Graph 3: Composition Graph (Layer -> Layers it composes via Layer.provide/mergeAll)
  const compositionGraph = {};
  // Graph 4: Production Assembly Graph (only Layers confirmed assembled in production)
  const productionAssemblyGraph = [];

  for (const l of prodLayers) {
    const id = `${l.filePath}::${l.name}`;
    if (l.providedService) {
      if (!providerGraph[l.providedService])
        providerGraph[l.providedService] = [];
      providerGraph[l.providedService].push({
        layer: l.name,
        file: l.filePath,
        line: l.line,
        kind: l.kind,
        isInline: l.isInline ?? false,
        importedAsValueInProd: l.importedAsValueInProd ?? false,
        referencedInComposition: l.referencedInComposition ?? false,
        runtimeInstantiatedInProd: l.runtimeInstantiatedInProd ?? false,
        assemblyStatus: l.assemblyStatus ?? "Unassembled",
        assembledInProd: l.assembledInProd,
      });
      if (l.assembledInProd) {
        if (!serviceDependencyGraph[l.providedService]) {
          serviceDependencyGraph[l.providedService] = new Set();
        }
        for (const dep of l.directYieldServices) {
          serviceDependencyGraph[l.providedService].add(dep);
        }
      }
    }
    if (l.composedLayers.length > 0) {
      compositionGraph[id] = {
        kind: l.kind,
        assemblyStatus: l.assemblyStatus ?? "Unassembled",
        assembledInProd: l.assembledInProd,
        runtimeInstantiatedInProd: l.runtimeInstantiatedInProd ?? false,
        dynamic: l.dynamic,
        composedLayers: l.composedLayers,
      };
    }
    if (l.assembledInProd) {
      productionAssemblyGraph.push({
        layer: l.name,
        file: l.filePath,
        line: l.line,
        kind: l.kind,
        isInline: l.isInline ?? false,
        providedService: l.providedService,
        directYieldServices: l.directYieldServices,
        composedLayers: l.composedLayers,
        runtimeInstantiatedInProd: l.runtimeInstantiatedInProd ?? false,
        dynamic: l.dynamic,
      });
    }
  }

  const serviceDepsSerialized = Object.fromEntries(
    Object.entries(serviceDependencyGraph)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, [...v].sort()]),
  );

  // Compute transitive service dependency closure (explicitly marked as static approximation)
  const transitiveClosure = (startServices) => {
    const visited = new Set();
    const queue = [...startServices];
    while (queue.length > 0) {
      const cur = queue.pop();
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const dep of serviceDepsSerialized[cur] ?? []) {
        if (!visited.has(dep)) queue.push(dep);
      }
    }
    return [...visited].sort();
  };

  // Function-level Effect dependencies (NOT file-level symbol counts!)
  const functionDependencies = [];
  for (const [filePath, mod] of modules) {
    if (!prodFileReachable.has(filePath) || isExcludedPkg(filePath)) continue;
    for (const fn of mod.functionEffectDeps) {
      const transitive = fn.hasDynamicProvide
        ? "Unknown (dynamic Layer.unwrap/suspend)"
        : transitiveClosure(fn.directYieldServices);
      functionDependencies.push({
        function: fn.name,
        location: `${fn.filePath}:${fn.line ?? 1}`,
        directYieldServiceCount: fn.directYieldServices.length,
        directYieldServices: fn.directYieldServices,
        transitiveServiceCount: Array.isArray(transitive)
          ? transitive.length
          : "Unknown",
        hasDynamicProvide: fn.hasDynamicProvide,
        metricNote:
          "directYieldServiceCount is a static lower bound of Effect R-channel services yielded directly inside this function; transitiveServiceCount is a static approximation.",
      });
    }
  }
  functionDependencies.sort(
    (a, b) => b.directYieldServiceCount - a.directYieldServiceCount,
  );

  const duplicateProviders = Object.entries(providerGraph)
    .filter(([, list]) => list.length > 1)
    .map(([service, list]) => ({
      service,
      declaredLayerCount: list.length,
      assembledProdLayerCount: list.filter(
        (x) => x.assemblyStatus === "Assembled",
      ).length,
      unknownAssemblyLayerCount: list.filter(
        (x) => x.assemblyStatus === "Unknown",
      ).length,
      unassembledLayerCount: list.filter(
        (x) => x.assemblyStatus === "Unassembled",
      ).length,
      layers: list,
    }))
    .sort((a, b) => b.declaredLayerCount - a.declaredLayerCount);

  const passThroughLayers = productionAssemblyGraph.filter(
    (l) =>
      l.providedService !== null &&
      l.directYieldServices.length >= 1 &&
      l.directYieldServices.length <= 2 &&
      l.composedLayers.length === 0,
  );

  const unknownAssemblyLayers = prodLayers.filter(
    (l) => l.assemblyStatus === "Unknown",
  ).length;
  const unassembledLayers = prodLayers.filter(
    (l) => l.assemblyStatus === "Unassembled",
  ).length;

  return {
    schema: "arbor/architecture-audit/service-layer-graph/v2",
    summary: {
      totalDeclaredProdLayers: prodLayers.length,
      assembledProdLayers: productionAssemblyGraph.length,
      unknownAssemblyLayers,
      unwiredDeclaredLayers: unassembledLayers,
      servicesInDependencyGraph: Object.keys(serviceDepsSerialized).length,
      duplicateProviderServices: duplicateProviders.length,
      analyzedEffectFunctions: functionDependencies.length,
      passThroughLayerCandidates: passThroughLayers.length,
    },
    methodology: {
      distinction:
        "Explicitly separates declared, imported, composition-referenced, production-assembled, and runtime-instantiated Layers. Merely importing a Layer in a prod-reachable file is NEVER treated as Assembled; dynamic or unresolved composition is marked Unknown.",
      limitations:
        "Higher-order Effect combinators, helper functions yielding services transitively without being Effect Layers, and dynamic Layer.unwrap/suspend or optional config-injected Layers are marked as static approximations or Unknown.",
    },
    serviceDependencyGraph: serviceDepsSerialized,
    providerGraph,
    compositionGraph,
    productionAssemblyGraph,
    duplicateProviders,
    topFunctionEffectDependencies: functionDependencies.slice(0, 30),
    passThroughLayerCandidates: passThroughLayers.slice(0, 25),
  };
}

// ============================================================================
// 4. 14-CHAIN BUSINESS CALL CHAIN EXTRACTOR (Static + Explicit Runtime Status)
// ============================================================================
