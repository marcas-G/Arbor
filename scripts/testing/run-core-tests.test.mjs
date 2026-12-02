import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  BATCH_SIZE_ENV,
  CURRENT_SCHEMA_TEMPLATE_DIR_ENV,
  DEFAULT_BATCH_SIZE,
  PRIVATE_TEST_TEMP_ROOT_ENV,
  parseBatchSize,
  runCoreTests,
  sortAndBatchFiles,
} from "./run-core-tests.mjs";

const withTempWorkspace = (use) => {
  const workspace = mkdtempSync(join(tmpdir(), "arbor-core-runner-test-"));
  try {
    return use(workspace);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
};

test("root-suite files are sorted deterministically and divided into bounded batches", () => {
  assert.deepEqual(
    sortAndBatchFiles(["z.test.ts", "a.test.ts", "m.test.ts", "b.test.ts"], 2),
    [
      ["a.test.ts", "b.test.ts"],
      ["m.test.ts", "z.test.ts"],
    ],
  );
  assert.equal(DEFAULT_BATCH_SIZE, 10);
});

test("batch size accepts a positive environment override and rejects invalid values", () => {
  assert.equal(parseBatchSize(undefined), 10);
  assert.equal(parseBatchSize(" 7 "), 7);
  for (const value of ["0", "-2", "1.5", "abc", "9007199254740992"]) {
    assert.throws(() => parseBatchSize(value), new RegExp(BATCH_SIZE_ENV));
  }
});

test("runner invokes listed root files sequentially with isolated temp root and template env", () => {
  withTempWorkspace((workspace) => {
    const calls = [];
    const messages = [];
    let observedTempRoot;
    let observedTemplateDir;
    const status = runCoreTests({
      cwd: workspace,
      cliPath: "C:/fixture/node_modules/vitest/vitest.mjs",
      env: { [BATCH_SIZE_ENV]: "2", TMPDIR: "/tmp" },
      run: (executable, args, options) => {
        if (calls.length === 1) {
          observedTempRoot = options.env[PRIVATE_TEST_TEMP_ROOT_ENV];
          observedTemplateDir = options.env[CURRENT_SCHEMA_TEMPLATE_DIR_ENV];
          assert.equal(existsSync(observedTempRoot), true);
          assert.equal(existsSync(observedTemplateDir), true);
          if (process.platform !== "win32") {
            assert.equal(statSync(observedTempRoot).mode & 0o077, 0);
            assert.equal(statSync(observedTemplateDir).mode & 0o077, 0);
          }
          assert.equal(options.env.TMPDIR, "/tmp");
        }
        calls.push({ executable, args, options });
        return calls.length === 1
          ? { status: 0, stdout: "z.test.ts\na.test.ts\nm.test.ts\n" }
          : { status: 0 };
      },
      log: (message) => messages.push(message),
      error: (message) => messages.push(message),
    });

    assert.equal(status, 0);
    assert.equal(calls.length, 3);
    assert.match(observedTempRoot, /\.arbor-p39-test-tmp[/\\]core-/);
    assert.equal(existsSync(observedTempRoot), false);
    assert.equal(existsSync(observedTemplateDir), false);
    assert.deepEqual(calls[1].args.slice(1), [
      "run",
      "a.test.ts",
      "m.test.ts",
      "--maxWorkers=1",
      "--no-file-parallelism",
      "--retry=0",
    ]);
    assert.deepEqual(calls[2].args.slice(1, 3), ["run", "z.test.ts"]);
    assert.equal(calls[1].options.stdio, "inherit");
    assert.match(messages[0], /3 files in 2 sequential batches/);
    assert.match(messages.at(-1), /all 3 files passed/);
  });
});

test("runner stops on the first failed batch, propagates its status, and cleans owned temp root", () => {
  withTempWorkspace((workspace) => {
    const calls = [];
    const errors = [];
    let observedTempRoot;
    const status = runCoreTests({
      cwd: workspace,
      env: { [BATCH_SIZE_ENV]: "1" },
      run: (_executable, args, options) => {
        observedTempRoot = options.env[PRIVATE_TEST_TEMP_ROOT_ENV];
        calls.push(args);
        return calls.length === 1
          ? { status: 0, stdout: "a.test.ts\nb.test.ts\n" }
          : { status: 17 };
      },
      log: () => {},
      error: (message) => errors.push(message),
    });
    assert.equal(status, 17);
    assert.equal(calls.length, 2);
    assert.match(errors[0], /batch 1\/2 failed/);
    assert.equal(existsSync(observedTempRoot), false);
  });
});

test("runner preserves caller-provided temp root and template directories", () => {
  withTempWorkspace((workspace) => {
    const customRoot = join(workspace, "custom-p39-root");
    const customTemplate = join(workspace, "custom-template");
    mkdirSync(customRoot, { recursive: true, mode: 0o700 });
    mkdirSync(customTemplate, { recursive: true, mode: 0o700 });
    let seenEnv;
    const status = runCoreTests({
      cwd: workspace,
      env: {
        [BATCH_SIZE_ENV]: "1",
        [PRIVATE_TEST_TEMP_ROOT_ENV]: customRoot,
        [CURRENT_SCHEMA_TEMPLATE_DIR_ENV]: customTemplate,
      },
      run: (_executable, _args, options) => {
        seenEnv = options.env;
        return { status: 0, stdout: "a.test.ts\n" };
      },
      log: () => {},
      error: () => {},
    });
    assert.equal(status, 0);
    assert.equal(seenEnv[PRIVATE_TEST_TEMP_ROOT_ENV], customRoot);
    assert.equal(seenEnv[CURRENT_SCHEMA_TEMPLATE_DIR_ENV], customTemplate);
    assert.equal(existsSync(customRoot), true);
    assert.equal(existsSync(customTemplate), true);
  });
});

test("runner maps child SIGINT and SIGTERM to conventional exit codes", () => {
  withTempWorkspace((workspace) => {
    for (const [signal, expectedStatus] of [
      ["SIGINT", 130],
      ["SIGTERM", 143],
    ]) {
      let calls = 0;
      const status = runCoreTests({
        cwd: workspace,
        env: { [BATCH_SIZE_ENV]: "1" },
        run: () => {
          calls += 1;
          return calls === 1
            ? { status: 0, stdout: "a.test.ts\n" }
            : { status: null, signal };
        },
        log: () => {},
        error: () => {},
      });
      assert.equal(status, expectedStatus, signal);
      assert.equal(calls, 2, signal);
    }
  });
});

test("runner rejects an invalid batch size before starting Vitest", () => {
  let called = false;
  const errors = [];
  const status = runCoreTests({
    env: { [BATCH_SIZE_ENV]: "0" },
    run: () => {
      called = true;
      return { status: 0 };
    },
    log: () => {},
    error: (message) => errors.push(message),
  });
  assert.equal(status, 2);
  assert.equal(called, false);
  assert.match(errors[0], new RegExp(BATCH_SIZE_ENV));
});
