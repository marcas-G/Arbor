import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  analyzeModule,
  analyzeRepository,
} from "./analyze-reachability-lib.mjs";

test("analyzeModule detects Effect Context.Service ports, Layer providers, aliased yield* consumers, and dynamic imports", () => {
  const portSource = `
    import { Context, type Effect } from "effect";
    export class ExamplePort extends Context.Service<ExamplePort, { run(): Effect.Effect<void> }>()("arbor/ExamplePort") {}
  `;
  const portMod = analyzeModule(portSource, "packages/ports/src/example.ts");
  assert.deepEqual(portMod.effectPorts, [
    { name: "ExamplePort", filePath: "packages/ports/src/example.ts", line: 3 },
  ]);

  const adapterSource = `
    import { Effect, Layer } from "effect";
    import { ExamplePort as RenamedPort, OtherPort as AliasedDep } from "@arbor/ports";
    export const ExamplePortLive = Layer.effect(RenamedPort, Effect.gen(function* () {
      const dep = yield* AliasedDep;
      const dyn = await import(dynamicPath);
      return { run: () => dep.ping(dyn) };
    }));
  `;
  const adapterMod = analyzeModule(
    adapterSource,
    "adapters/example/src/index.ts",
  );
  assert.equal(adapterMod.effectLayers.length, 1);
  assert.equal(adapterMod.effectLayers[0].name, "ExamplePortLive");
  // Alias resolved back to canonical Port name!
  assert.equal(adapterMod.effectLayers[0].providedService, "ExamplePort");
  assert.ok(adapterMod.serviceProviders.has("ExamplePort"));
  assert.ok(adapterMod.serviceConsumers.has("OtherPort"));
  assert.equal(adapterMod.dynamicNonLiteralImports.length, 1);
});

test("analyzeModule records syntax parse errors instead of silently dropping them", () => {
  const broken = `export const x = (((;`;
  const mod = analyzeModule(broken, "packages/domain/src/broken.ts");
  assert.ok(mod.parseErrors.length > 0);
  assert.equal(mod.parseErrors[0].filePath, "packages/domain/src/broken.ts");
});

test("analyzeRepository fails closed on missing declared production entrypoints", () => {
  const dir = mkdtempSync(join(tmpdir(), "arbor-reach-missing-"));
  try {
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "root", private: true }),
    );
    assert.throws(
      () =>
        analyzeRepository({
          rootDir: dir,
          trackedFiles: ["package.json"],
          productionEntrypoints: [
            "apps/single-workspace/src/does-not-exist.ts",
          ],
          failOnMissingEntrypoints: true,
        }),
      /Missing declared production entrypoints/u,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("analyzeRepository resolves barrel exports, aliases, declared vs assembled Layers, and test-only prod files", () => {
  const dir = mkdtempSync(join(tmpdir(), "arbor-reachability-v2-"));
  try {
    mkdirSync(join(dir, "apps/single-workspace/src"), { recursive: true });
    mkdirSync(join(dir, "apps/single-workspace/test"), { recursive: true });
    mkdirSync(join(dir, "packages/ports/src"), { recursive: true });
    mkdirSync(join(dir, "adapters/demo/src"), { recursive: true });

    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "root", private: true }),
    );
    writeFileSync(
      join(dir, "packages/ports/package.json"),
      JSON.stringify({
        name: "@arbor/ports",
        dependencies: { effect: "4.0.0" },
      }),
    );
    writeFileSync(
      join(dir, "packages/ports/src/demo.ts"),
      `import { Context } from "effect";
       export class UsedPort extends Context.Service<UsedPort, {}>()("arbor/UsedPort") {}
       export class DeadPort extends Context.Service<DeadPort, {}>()("arbor/DeadPort") {}`,
    );
    // Barrel export with star + alias
    writeFileSync(
      join(dir, "packages/ports/src/index.ts"),
      `export * from "./demo.js";`,
    );

    writeFileSync(
      join(dir, "adapters/demo/package.json"),
      JSON.stringify({
        name: "@arbor/demo",
        dependencies: { "@arbor/ports": "workspace:*", effect: "4.0.0" },
      }),
    );
    writeFileSync(
      join(dir, "adapters/demo/src/layers.ts"),
      `import { Layer } from "effect";
       import { UsedPort } from "@arbor/ports";
       export const AssembledLive = Layer.succeed(UsedPort, {});
       export const ImportedOnlyLive = Layer.succeed(UsedPort, {});
       export const UnassembledStubLive = Layer.succeed(UsedPort, {});`,
    );
    writeFileSync(
      join(dir, "adapters/demo/src/index.ts"),
      `export { AssembledLive as ExportedAssembledLive, ImportedOnlyLive, UnassembledStubLive } from "./layers.js";`,
    );

    writeFileSync(
      join(dir, "apps/single-workspace/package.json"),
      JSON.stringify({
        name: "@arbor/single-workspace",
        dependencies: {
          "@arbor/ports": "workspace:*",
          "@arbor/demo": "workspace:*",
          "unused-pkg": "1.0.0",
        },
      }),
    );
    writeFileSync(
      join(dir, "apps/single-workspace/src/main.ts"),
      `import { Effect, Layer } from "effect";
       import { UsedPort } from "@arbor/ports";
       import { ExportedAssembledLive, ImportedOnlyLive } from "@arbor/demo";
       export const AppLayer = Layer.mergeAll(ExportedAssembledLive);
       export const prog = Effect.gen(function* () { yield* UsedPort; }).pipe(Effect.provide(AppLayer));
       void ImportedOnlyLive;`,
    );
    writeFileSync(
      join(dir, "apps/single-workspace/src/test-only-helper.ts"),
      `export const onlyUsedInTests = 42;`,
    );
    writeFileSync(
      join(dir, "apps/single-workspace/src/completely-dead.ts"),
      `export const nobodyImportsMe = 0;`,
    );
    writeFileSync(
      join(dir, "apps/single-workspace/test/helper.test.ts"),
      `import { onlyUsedInTests } from "../src/test-only-helper.js";
       import { UnassembledStubLive } from "@arbor/demo";
       void onlyUsedInTests; void UnassembledStubLive;`,
    );

    const trackedFiles = [
      "package.json",
      "packages/ports/package.json",
      "packages/ports/src/demo.ts",
      "packages/ports/src/index.ts",
      "adapters/demo/package.json",
      "adapters/demo/src/layers.ts",
      "adapters/demo/src/index.ts",
      "apps/single-workspace/package.json",
      "apps/single-workspace/src/main.ts",
      "apps/single-workspace/src/test-only-helper.ts",
      "apps/single-workspace/src/completely-dead.ts",
      "apps/single-workspace/test/helper.test.ts",
    ];

    const report = analyzeRepository({
      rootDir: dir,
      trackedFiles,
      productionEntrypoints: ["apps/single-workspace/src/main.ts"],
      failOnMissingEntrypoints: true,
    });

    assert.deepEqual(report.unusedProdFiles, [
      "apps/single-workspace/src/completely-dead.ts",
    ]);
    assert.deepEqual(report.testOnlyProdFiles, [
      "apps/single-workspace/src/test-only-helper.ts",
    ]);
    assert.deepEqual(
      report.unusedDependencies.map((d) => d.dependency),
      ["unused-pkg"],
    );
    assert.deepEqual(
      report.unwiredPorts.map((p) => p.name),
      ["DeadPort"],
    );

    // Barrel + alias resolved: AssembledLive is Assembled, ImportedOnlyLive is Unknown (NOT Assembled!), UnassembledStubLive is Unassembled
    const assembled = report.layers.find((l) => l.name === "AssembledLive");
    const importedOnly = report.layers.find(
      (l) => l.name === "ImportedOnlyLive",
    );
    const unassembled = report.layers.find(
      (l) => l.name === "UnassembledStubLive",
    );
    assert.equal(assembled?.assemblyStatus, "Assembled");
    assert.equal(assembled?.assembledInProd, true);
    assert.equal(importedOnly?.importedAsValueInProd, true);
    assert.equal(importedOnly?.assembledInProd, false);
    assert.equal(importedOnly?.assemblyStatus, "Unknown");
    assert.equal(unassembled?.assemblyStatus, "Unassembled");
    assert.equal(unassembled?.assembledInProd, false);
    assert.equal(unassembled?.importedAsValueInTest, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
