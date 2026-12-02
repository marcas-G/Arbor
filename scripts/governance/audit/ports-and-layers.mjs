import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_EXCLUDED_PACKAGES,
  parseModuleAst,
} from "../analyze-reachability-lib.mjs";

const isExcludedPkg = (filePath) =>
  DEFAULT_EXCLUDED_PACKAGES.some((prefix) => filePath.startsWith(`${prefix}/`));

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

  // Index assembled production layers by providedService
  const assembledByService = new Map();
  const declaredByService = new Map();
  for (const l of reachability.layers) {
    if (!l.providedService) continue;
    if (!declaredByService.has(l.providedService)) {
      declaredByService.set(l.providedService, []);
    }
    declaredByService.get(l.providedService).push(`${l.filePath}::${l.name}`);
    if (l.assembledInProd) {
      if (!assembledByService.has(l.providedService)) {
        assembledByService.set(l.providedService, []);
      }
      assembledByService
        .get(l.providedService)
        .push(`${l.filePath}::${l.name}`);
    }
  }

  const ports = [];
  for (const pf of portFiles) {
    const src = fileContents.get(pf);
    const { ast } = parseModuleAst(src, pf);
    const mod = modules.get(pf);
    if (!mod) continue;

    // Map interface name -> exact list of method/member names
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

      // Track per-consumer method sets for cohesion calculation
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

        // Method-level call detection in files that reference this Port or its Service interface
        const usedHere = new Set();
        for (const m of methods) {
          if (new RegExp(`\\.${m}\\s*\\(`, "u").test(txt)) {
            methodMatrix[m].prodCallers.push(f);
            usedHere.add(m);
          }
        }
        if (isConsumer && methods.length > 0) {
          consumerMethodSets.push(usedHere);
        }
      }

      for (const f of testFiles) {
        const txt = fileContents.get(f);
        if (!portIdentRe.test(txt) && !ifaceRe?.test(txt)) continue;
        for (const m of methods) {
          if (new RegExp(`\\.${m}\\s*\\(`, "u").test(txt)) {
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

      // Cohesion: average fraction of methods used by each production runtime consumer
      const consumerCohesion =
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
          typeRefFiles.length === 0,
        typeReferenceCount: typeRefFiles.length,
        prodRuntimeConsumerCount: runtimeConsumerFiles.length,
        declaredImplementationCount: declaredImpls.length,
        productionAssembledImplementationCount: assembledImpls.length,
        productionWired: assembledImpls.length > 0,
        symbolReachability: {
          prodValue: prodValueSymbols.has(symKey),
          prodType: prodTypeSymbols.has(symKey),
        },
        uncalledMethods,
        testOnlyMethods,
        consumerCohesion,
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
  }

  return {
    schema: "arbor/architecture-audit/port-inventory/v2",
    summary: {
      totalPortsInPackagesPorts: ports.length,
      productionWiredPorts: ports.filter((p) => p.productionWired).length,
      unwiredPorts: ports.filter((p) => !p.productionWired).length,
      portsWithUncalledMethods: ports.filter(
        (p) => p.uncalledMethods.length > 0,
      ).length,
      portsWithTestOnlyMethods: ports.filter(
        (p) => p.testOnlyMethods.length > 0,
      ).length,
      lowCohesionWidePorts: ports.filter(
        (p) =>
          p.methodCount >= 8 &&
          p.consumerCohesion !== null &&
          p.consumerCohesion < 0.35,
      ).length,
    },
    methodology: {
      methodCallNote:
        "Method-level consumer counts scan `.method(` calls inside files importing the Port or its Service interface. This is a high-precision static approximation; destructured methods or dynamic dispatch are not tracked.",
      cohesionRule:
        "consumerCohesion = mean(|methods used by consumer| / |total port methods|) across production runtime consumers. Split/merge recommendations require low cohesion or unused/test-only methods, never raw method count alone.",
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
        assembledInProd: l.assembledInProd,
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
        providedService: l.providedService,
        directYieldServices: l.directYieldServices,
        composedLayers: l.composedLayers,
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
      assembledProdLayerCount: list.filter((x) => x.assembledInProd).length,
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

  return {
    schema: "arbor/architecture-audit/service-layer-graph/v2",
    summary: {
      totalDeclaredProdLayers: prodLayers.length,
      assembledProdLayers: productionAssemblyGraph.length,
      unwiredDeclaredLayers: prodLayers.length - productionAssemblyGraph.length,
      servicesInDependencyGraph: Object.keys(serviceDepsSerialized).length,
      duplicateProviderServices: duplicateProviders.length,
      analyzedEffectFunctions: functionDependencies.length,
      passThroughLayerCandidates: passThroughLayers.length,
    },
    methodology: {
      distinction:
        "Explicitly separates declared Layers vs production-assembled Layers, and measures function-level direct yield* dependencies (static lower bound) rather than file-level symbol reference counts.",
      limitations:
        "Higher-order Effect combinators, helper functions yielding services transitively without being Effect Layers, and dynamic Layer.unwrap/suspend are marked as static approximations or Unknown.",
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
