import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildResponsibilityOverlaps,
  extractBoundPortMethodCalls,
  extractStateDefinitionFromSource,
  validateAuditConsistency,
} from "./architecture-audit-lib.mjs";

const rootDir = fileURLToPath(new URL("../../", import.meta.url));

test("extractStateDefinitionFromSource handles type aliases, inline interface state unions, and transition guards", () => {
  const inlineIfaceSource = `
    export interface DemoBlocker {
      readonly state: "Open" | "Resolved" | "Superseded";
    }
    export const resolveBlocker = (b: DemoBlocker) => {
      if (b.state !== "Open") return null;
      return { ...b, state: "Resolved" as const };
    };
  `;
  const parsed = extractStateDefinitionFromSource(
    inlineIfaceSource,
    "packages/domain/src/demo.ts",
    {
      stateTypeName: "DemoBlockerState",
      interfaceName: "DemoBlocker",
      stateField: "state",
    },
  );
  assert.deepEqual(parsed.states, ["Open", "Resolved", "Superseded"]);
  assert.equal(parsed.transitions.length, 1);
  assert.deepEqual(parsed.transitions[0].guardedStates, ["Open"]);
  assert.deepEqual(parsed.transitions[0].writtenStates, ["Resolved"]);
});

test("validateAuditConsistency rejects commit mismatch and missing required finding fields", () => {
  const baseMeta = {
    commit: "aaaa1111",
    shortCommit: "aaaa1111",
    coverage: { missingProdEntrypoints: 0 },
  };
  const bad = validateAuditConsistency({
    stateMachines: {
      auditMetadata: baseMeta,
      summary: { totalStateMachines: 1 },
      stateMachines: [{}],
    },
    portInventory: {
      auditMetadata: { ...baseMeta, commit: "bbbb2222" },
      summary: { totalPortsInPackagesPorts: 1 },
      ports: [{}],
    },
    serviceLayerGraph: {
      auditMetadata: baseMeta,
      summary: { totalDeclaredProdLayers: 1 },
    },
    businessCallChains: {
      auditMetadata: baseMeta,
      summary: { totalChainsAnalyzed: 1 },
      chains: [{}],
    },
    responsibilityOverlaps: {
      auditMetadata: baseMeta,
      summary: {
        stateMachinesAudited: 1,
        portsAudited: 1,
        layersAudited: 1,
        chainsAudited: 1,
      },
      findings: [{ id: "F1", location: "a.ts:1" }],
    },
    readmeText: "no commit here",
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes("commit mismatch")));
  assert.ok(bad.errors.some((e) => e.includes("missing required field")));
  assert.ok(bad.errors.some((e) => e.includes("shortCommit")));
});

test("extractBoundPortMethodCalls tracks AST receiver bindings and avoids cross-repository same-method collisions", () => {
  const source = `
    import { Effect } from "effect";
    import { WorkRepository, WorkspaceRepository } from "@arbor/ports";
    export const run = Effect.gen(function* () {
      const workRepo = yield* WorkRepository;
      const wsRepo = yield* WorkspaceRepository;
      yield* workRepo.findById("w1");
      yield* wsRepo.listActive();
    });
  `;
  const calls = extractBoundPortMethodCalls(
    source,
    "packages/application/src/demo.ts",
    new Map([
      ["WorkRepositoryService", "WorkRepository"],
      ["WorkspaceRepositoryService", "WorkspaceRepository"],
    ]),
  );
  assert.deepEqual([...(calls.get("WorkRepository") ?? [])], ["findById"]);
  assert.deepEqual(
    [...(calls.get("WorkspaceRepository") ?? [])],
    ["listActive"],
  );
});

test("buildResponsibilityOverlaps lowers ARCH-01 confidence when 0 layers are Assembled and never cites deleted files in ARCH-06", () => {
  const result = buildResponsibilityOverlaps({
    reachability: {
      testOnlyProdFiles: ["packages/application/src/kept-legacy.ts"],
      diagnostics: { dynamicNonLiteralImportCount: 2 },
    },
    stateMachines: { summary: { totalStateMachines: 1 } },
    portInventory: {
      summary: {
        totalPortsInPackagesPorts: 1,
        unwiredPorts: 0,
        unknownAssemblyPorts: 0,
        portsWithUncalledMethods: 0,
        portsWithTestOnlyMethods: 0,
      },
      ports: [],
    },
    serviceLayerGraph: {
      summary: { totalDeclaredProdLayers: 2 },
      duplicateProviders: [
        {
          service: "CommandHandlerRegistry",
          declaredLayerCount: 2,
          assembledProdLayerCount: 0,
          unknownAssemblyLayerCount: 1,
          unassembledLayerCount: 1,
          layers: [
            {
              layer: "makeSingleWorkspaceCommandHandlerRegistryLive",
              file: "apps/single-workspace/src/registry.ts",
              line: 148,
              assemblyStatus: "Unknown",
            },
            {
              layer: "CommandHandlerRegistryLive",
              file: "packages/application/src/command-handler-registry.ts",
              line: 15,
              assemblyStatus: "Unassembled",
            },
          ],
        },
      ],
      topFunctionEffectDependencies: [],
    },
    businessCallChains: { summary: { totalChainsAnalyzed: 1 } },
  });

  const arch01 = result.findings.find((f) => f.id === "ARCH-01");
  assert.ok(arch01);
  assert.equal(arch01.confidence, "Low");
  assert.match(arch01.evidence, /Assembled=0/u);
  assert.match(arch01.evidence, /Unknown=1/u);
  assert.match(arch01.evidence, /Unassembled=1/u);
  assert.doesNotMatch(
    JSON.stringify(arch01),
    /P1CommandHandlerRegistryLive|P2CommandHandlerRegistryLive|P1\/P2/u,
  );

  const arch06 = result.findings.find((f) => f.id === "ARCH-06");
  assert.ok(arch06);
  assert.match(arch06.location, /packages\/application\/src\/kept-legacy\.ts/u);
  assert.match(arch06.evidence, /kept-legacy\.ts/u);
  assert.doesNotMatch(JSON.stringify(arch06), /runtime-layer-factory\.ts/u);
});

test("validateAuditConsistency rejects stale deleted file references and overconfident ARCH-01", () => {
  const baseMeta = {
    commit: "aaaa1111",
    shortCommit: "aaaa1111",
    coverage: { missingProdEntrypoints: 0 },
  };
  const bad = validateAuditConsistency({
    stateMachines: {
      auditMetadata: baseMeta,
      summary: { totalStateMachines: 1 },
      stateMachines: [{}],
    },
    portInventory: {
      auditMetadata: baseMeta,
      summary: { totalPortsInPackagesPorts: 1 },
      ports: [{}],
    },
    serviceLayerGraph: {
      auditMetadata: baseMeta,
      summary: { totalDeclaredProdLayers: 2 },
      duplicateProviders: [
        {
          service: "CommandHandlerRegistry",
          declaredLayerCount: 2,
          assembledProdLayerCount: 0,
          unknownAssemblyLayerCount: 1,
          unassembledLayerCount: 1,
          layers: [],
        },
      ],
    },
    businessCallChains: {
      auditMetadata: baseMeta,
      summary: { totalChainsAnalyzed: 1 },
      chains: [{}],
    },
    responsibilityOverlaps: {
      auditMetadata: baseMeta,
      summary: {
        stateMachinesAudited: 1,
        portsAudited: 1,
        layersAudited: 2,
        chainsAudited: 1,
      },
      findings: [
        {
          id: "ARCH-01",
          location: "apps/single-workspace/src/registry.ts:1",
          method: "m",
          evidence: "e",
          confidence: "High",
          limitations: "l",
          recommendation: "r",
          risks: "rk",
        },
        {
          id: "ARCH-06",
          location:
            "apps/single-workspace/src/runtime/runtime-layer-factory.ts",
          method: "m",
          evidence: "含 runtime-layer-factory.ts",
          confidence: "High",
          limitations: "l",
          recommendation: "迁移 runtime-layer-factory.ts",
          risks: "rk",
        },
      ],
    },
    readmeText: "aaaa1111 1 1",
    trackedFiles: ["apps/single-workspace/src/registry.ts"],
  });
  assert.equal(bad.ok, false);
  assert.ok(
    bad.errors.some((e) =>
      e.includes(
        "references non-existent repo path: apps/single-workspace/src/runtime/runtime-layer-factory.ts",
      ),
    ),
  );
  assert.ok(
    bad.errors.some((e) =>
      e.includes("references non-existent filename: runtime-layer-factory.ts"),
    ),
  );
  assert.ok(
    bad.errors.some((e) => e.includes("ARCH-01 claims High confidence")),
  );
});

test("checked-in docs/reports/architecture-audit/* passes strict cross-report consistency", () => {
  const dir = join(rootDir, "docs/reports/architecture-audit");
  const load = (name) => JSON.parse(readFileSync(join(dir, name), "utf8"));
  const trackedFiles = execFileSync("git", ["ls-files", "-z"], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter(Boolean);
  const result = validateAuditConsistency({
    stateMachines: load("state-machines.json"),
    portInventory: load("port-inventory.json"),
    serviceLayerGraph: load("service-layer-graph.json"),
    businessCallChains: load("business-call-chains.json"),
    responsibilityOverlaps: load("responsibility-overlaps.json"),
    readmeText: readFileSync(join(dir, "README.md"), "utf8"),
    trackedFiles,
  });
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
});
