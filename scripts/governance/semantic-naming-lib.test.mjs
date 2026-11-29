import assert from "node:assert/strict";
import test from "node:test";
import {
  isOutOfScope,
  isSourcePath,
  NUMBER_EXEMPT_PATTERN,
  OUT_OF_SCOPE_PREFIXES,
  PATH_PATTERN,
  pathViolation,
  symbolViolation,
  testNameViolation,
} from "./semantic-naming-lib.mjs";

test("path rule matches historical and dot-delimited p/ah planning-code shapes", () => {
  for (const path of [
    "tests/ah99-fake.test.ts",
    "tests/p3-driver.test.ts",
    "tests/p10/actions.test.ts",
    "packages/agent-runtime/src/p12-safety-identity.ts",
    "adapters/persistence-sqlite/src/p39-maintenance.ts",
    "tests/functional/support/ah19-conversation-native-owner-fixture.ts",
    "apps/single-workspace/src/runnable-source-p7.ts",
    "tests/functional/process/model-output-ah6.functional.test.ts",
    "tests/functional/process/provider-failure-ah4.functional.test.ts",
    "tests/configs/vitest.ah10-qualification.config.ts",
    "tests/configs/vitest.p10-runtime-safety.config.ts",
  ])
    assert.equal(PATH_PATTERN.test(path), true, path);
  for (const path of [
    "packages/domain/src/workspace.ts",
    "packages/ports/src/recovery-binding.ts",
    "tests/functional/ui/app.spec.ts",
    "packages/ports/src/attention-projection.ts",
    "packages/ports/src/p2p-transport.ts",
    "packages/domain/src/http2-frame.ts",
    "packages/domain/src/step1-transition.ts",
  ])
    assert.equal(PATH_PATTERN.test(path), false, path);
});

test("path rule only considers source files and in-scope trees", () => {
  assert.deepEqual(pathViolation("tests/ah99-fake.test.ts"), {
    path: "tests/ah99-fake.test.ts",
  });
  assert.deepEqual(
    pathViolation("apps/single-workspace/src/runnable-source-p7.ts"),
    {
      path: "apps/single-workspace/src/runnable-source-p7.ts",
    },
  );
  assert.equal(pathViolation("docs/engineering/p3-note.md"), null);
  assert.equal(pathViolation("planning/p1-governance-patch.md"), null);
  assert.equal(pathViolation("assets/p10-diagram.svg"), null);
});

test("symbol rule matches planning-coded declarations only", () => {
  // Example lines are assembled so this file itself is not a violation.
  const head = "export class ";
  const iface = "export interface ";
  const typeDecl = "export type ";
  const constDecl = "const ";
  const fnDecl = "function ";
  for (const [line, symbol] of [
    [
      `${head}P39WriterLockClient extends Context.Service<`,
      "P39WriterLockClient",
    ],
    [`${iface}AH7RecoveryProbe {`, "AH7RecoveryProbe"],
    [
      `${typeDecl}P4SandboxUnavailableObservationV1 =`,
      "P4SandboxUnavailableObservationV1",
    ],
    [
      `${constDecl}P10AfterDeliverAttentionConsumerCommit = 1;`,
      "P10AfterDeliverAttentionConsumerCommit",
    ],
    [`${fnDecl}P11VerdictReader() {}`, "P11VerdictReader"],
  ])
    assert.deepEqual(symbolViolation(line)?.symbol, symbol);
  for (const line of [
    "const sha256 = createHash('sha256');",
    "export const schemaV57 = Schema.Struct({});",
    "function digest(input: string) { return sha256(input); }",
    "export class WriterLockClient {",
    "import type { P39WriterLockFailure } from './p39-writer-lock.js';",
    "  type P39MaintenanceFailure,",
  ])
    assert.equal(symbolViolation(line), null, line);
});

test("number exemption accepts protocol, algorithm and version numerals", () => {
  assert.equal(NUMBER_EXEMPT_PATTERN.test("sha256"), true);
  assert.equal(NUMBER_EXEMPT_PATTERN.test("sha-256"), true);
  assert.equal(NUMBER_EXEMPT_PATTERN.test("sha_256_hmac"), true);
  assert.equal(NUMBER_EXEMPT_PATTERN.test("sha3_256"), true);
  assert.equal(NUMBER_EXEMPT_PATTERN.test("sha1Hmac"), true);
  assert.equal(NUMBER_EXEMPT_PATTERN.test("xxHash64"), true);
  assert.equal(NUMBER_EXEMPT_PATTERN.test("md5"), true);
  assert.equal(NUMBER_EXEMPT_PATTERN.test("crc32c"), true);
  assert.equal(NUMBER_EXEMPT_PATTERN.test("base64Url"), true);
  assert.equal(NUMBER_EXEMPT_PATTERN.test("schemaV57"), true);
  assert.equal(NUMBER_EXEMPT_PATTERN.test("schema-v57"), true);
  assert.equal(NUMBER_EXEMPT_PATTERN.test("v12"), true);
  assert.equal(
    NUMBER_EXEMPT_PATTERN.test("ConversationCheckpointSourceManifestV1"),
    true,
  );
  assert.equal(NUMBER_EXEMPT_PATTERN.test("xxHash"), false);
  assert.equal(NUMBER_EXEMPT_PATTERN.test("P39WriterLockClient"), false);
  assert.equal(NUMBER_EXEMPT_PATTERN.test("AH7RecoveryProbe"), false);
  // The planning code wins over a trailing version suffix.
  const versioned = [
    "export type ",
    "P4SandboxUnavailableObservationV1 =",
  ].join("");
  assert.equal(
    symbolViolation(versioned)?.symbol,
    "P4SandboxUnavailableObservationV1",
  );
});

test("number exemption evaluates adversarial 80-char non-matching inputs in linear time", () => {
  const adversarialInputs = [
    `xx${"0".repeat(80)}!`,
    `sha${"a".repeat(80)}!`,
    `base${"-a".repeat(40)}!`,
    `${"a_".repeat(40)}!`,
  ];
  const startedAt = performance.now();
  for (const candidate of adversarialInputs) {
    assert.equal(NUMBER_EXEMPT_PATTERN.test(candidate), false, candidate);
  }
  const elapsedMs = performance.now() - startedAt;
  assert.ok(
    elapsedMs < 25,
    `expected NUMBER_EXEMPT_PATTERN adversarial check in < 25ms, took ${elapsedMs.toFixed(2)}ms`,
  );
});

test("test-name rule matches describe/it/test literals opening with a code", () => {
  const d = 'describe("';
  const i = "it('";
  const t = "test(`";
  for (const [line, name] of [
    [`${d}P3 DDL", () => {`, "P3"],
    [`${i}AH7 replays the ledger', async () => {`, "AH7"],
    [`${t}P12 transport compiles\`, () => {`, "P12"],
  ])
    assert.equal(testNameViolation(line)?.name, name);
  for (const line of [
    'describe("the DDL migration", () => {',
    'it("replays normally", async () => {',
    'test("passes", () => {',
    'describe("helpers stay clean", () => {',
  ])
    assert.equal(testNameViolation(line), null, line);
});

test("symbol rule catches SCREAMING_SNAKE_CASE, mid-word codes, F<N> prefixes, trailing codes, and typed exports without false positives", () => {
  const c = "export const ";
  const f = "export function ";
  const t = "export type ";
  const cls = "export class ";
  const iface = "export interface ";
  const enm = "export enum ";
  const cases = [
    [`${c}P39_WRITER_LOCK_DDL = \`...\`;`, "P39_WRITER_LOCK_DDL"],
    [
      `${c}PINNED_P45_BACKFILL_SOURCE_SHA256 = "abc";`,
      "PINNED_P45_BACKFILL_SOURCE_SHA256",
    ],
    [`${c}AH7_SCENARIOS = [];`, "AH7_SCENARIOS"],
    [`${c}F18_CASE_BUDGET = 10;`, "F18_CASE_BUDGET"],
    [`${c}NOT_P39_RECEIPT = "no";`, "NOT_P39_RECEIPT"],
    [`${f}makeP1CommandHandlers() {}`, "makeP1CommandHandlers"],
    [`${f}runP39SqliteMaintenance<T>() {}`, "runP39SqliteMaintenance"],
    [
      `${t}SelectedP39RecoveryEvidence = string;`,
      "SelectedP39RecoveryEvidence",
    ],
    [`${f}canonicalP6InboxJson() {}`, "canonicalP6InboxJson"],
    [`${f}waitForF18Public() {}`, "waitForF18Public"],
    [`${t}F18CaseDiagnostics = { ok: boolean };`, "F18CaseDiagnostics"],
    [`${c}F18StageRecord: Record<string, unknown> = {};`, "F18StageRecord"],
    [
      `${c}P1CommandHandlerRegistryLive: Layer.Layer<never> =`,
      "P1CommandHandlerRegistryLive",
    ],
    [`${cls}F18Runner implements Disposable {`, "F18Runner"],
    [`${t}LegacyP39 = string;`, "LegacyP39"],
    [`${c}FOO_P39 = 1;`, "FOO_P39"],
    [`${f}waitForF18() {}`, "waitForF18"],
    [`${c}P39 = 1;`, "P39"],
    [`${c}P1 = 1;`, "P1"],
    [`${f}makeP4() {}`, "makeP4"],
    [`${c}x_P12 = 1;`, "x_P12"],
    [`${t}FooP4 = string;`, "FooP4"],
    [`${cls}FooP12 extends Bar {}`, "FooP12"],
    [`${iface}FooAH7 {`, "FooAH7"],
    [`${enm}P12 {`, "P12"],
    [`${t}F18 = string;`, "F18"],
    [`${c}fooP39_bar = 1;`, "fooP39_bar"],
  ];
  for (const [line, expected] of cases) {
    assert.equal(symbolViolation(line)?.symbol, expected, line);
  }

  for (const line of [
    "export const sha256 = createHash('sha256');",
    "export const http2 = 1;",
    "export const http2Frame = { id: 1 };",
    "export const base64 = 1;",
    "export const UTF16_MAX = 0xffff;",
    "export const utf16Units = 2;",
    "export const EXE_DF1 = 'ok';",
    "export const schemaV57 = 57;",
    "export const p2pTransport = { ready: true };",
    "export type ConversationCheckpointSourceManifestV1 = { v: 1 };",
  ]) {
    assert.equal(symbolViolation(line), null, line);
  }
});

test("scope helpers exclude frozen inventory trees", () => {
  assert.deepEqual(OUT_OF_SCOPE_PREFIXES, ["docs/", "planning/"]);
  assert.equal(isOutOfScope("planning/history/p3-map.md"), true);
  assert.equal(isOutOfScope("packages/p3-helper/src/x.ts"), false);
  assert.equal(isSourcePath("a/x.test.ts"), true);
  assert.equal(isSourcePath("a/x.md"), false);
});
