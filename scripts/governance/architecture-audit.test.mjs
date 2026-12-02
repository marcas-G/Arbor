import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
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

test("checked-in docs/reports/architecture-audit/* passes strict cross-report consistency", () => {
  const dir = join(rootDir, "docs/reports/architecture-audit");
  const load = (name) => JSON.parse(readFileSync(join(dir, name), "utf8"));
  const result = validateAuditConsistency({
    stateMachines: load("state-machines.json"),
    portInventory: load("port-inventory.json"),
    serviceLayerGraph: load("service-layer-graph.json"),
    businessCallChains: load("business-call-chains.json"),
    responsibilityOverlaps: load("responsibility-overlaps.json"),
    readmeText: readFileSync(join(dir, "README.md"), "utf8"),
  });
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
});
