import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  analyzeModule,
  analyzeRepository,
} from "./analyze-reachability-lib.mjs";

test("analyzeModule detects Effect Context.Service ports, Layer providers, and yield* consumers", () => {
  const portSource = `
    import { Context, type Effect } from "effect";
    export class ExamplePort extends Context.Service<ExamplePort, { run(): Effect.Effect<void> }>()("arbor/ExamplePort") {}
  `;
  const portMod = analyzeModule(portSource, "packages/ports/src/example.ts");
  assert.deepEqual(portMod.effectPorts, [
    { name: "ExamplePort", filePath: "packages/ports/src/example.ts" },
  ]);

  const adapterSource = `
    import { Effect, Layer } from "effect";
    import { ExamplePort } from "@arbor/ports";
    export const ExamplePortLive = Layer.effect(ExamplePort, Effect.gen(function* () {
      const dep = yield* OtherPort;
      return { run: () => dep.ping() };
    }));
  `;
  const adapterMod = analyzeModule(
    adapterSource,
    "adapters/example/src/index.ts",
  );
  assert.equal(adapterMod.effectLayers.length, 1);
  assert.equal(adapterMod.effectLayers[0].name, "ExamplePortLive");
  assert.equal(adapterMod.effectLayers[0].providedService, "ExamplePort");
  assert.ok(adapterMod.serviceProviders.has("ExamplePort"));
  assert.ok(adapterMod.serviceConsumers.has("OtherPort"));
});

test("analyzeRepository separates production reachability from test-only production files and detects unused deps", () => {
  const dir = mkdtempSync(join(tmpdir(), "arbor-reachability-test-"));
  try {
    mkdirSync(join(dir, "apps/single-workspace/src"), { recursive: true });
    mkdirSync(join(dir, "apps/single-workspace/test"), { recursive: true });
    mkdirSync(join(dir, "packages/ports/src"), { recursive: true });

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
      join(dir, "packages/ports/src/index.ts"),
      `import { Context } from "effect";
       export class UsedPort extends Context.Service<UsedPort, {}>()("arbor/UsedPort") {}
       export class DeadPort extends Context.Service<DeadPort, {}>()("arbor/DeadPort") {}`,
    );
    writeFileSync(
      join(dir, "apps/single-workspace/package.json"),
      JSON.stringify({
        name: "@arbor/single-workspace",
        dependencies: {
          "@arbor/ports": "workspace:*",
          "unused-pkg": "1.0.0",
        },
      }),
    );
    writeFileSync(
      join(dir, "apps/single-workspace/src/main.ts"),
      `import { Effect, Layer } from "effect";
       import { UsedPort } from "@arbor/ports";
       export const UsedPortLive = Layer.succeed(UsedPort, {});
       export const prog = Effect.gen(function* () { yield* UsedPort; });`,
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
       void onlyUsedInTests;`,
    );

    const trackedFiles = [
      "package.json",
      "packages/ports/package.json",
      "packages/ports/src/index.ts",
      "apps/single-workspace/package.json",
      "apps/single-workspace/src/main.ts",
      "apps/single-workspace/src/test-only-helper.ts",
      "apps/single-workspace/src/completely-dead.ts",
      "apps/single-workspace/test/helper.test.ts",
    ];

    const report = analyzeRepository({ rootDir: dir, trackedFiles });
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
