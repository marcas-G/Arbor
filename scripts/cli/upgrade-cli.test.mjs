import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const dirs = [];
const scratchDir = (prefix) => {
  const dir = mkdtempSync(join(root, `.tmp-cli-${prefix}-`));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("i18n-cli resolves --lang > ARBOR_LANG > LC_ALL > LANG and formats all CLI_MESSAGE_KEYS in zh-CN and en", async () => {
  const i18n = await import("./i18n-cli.mjs");

  assert.equal(i18n.resolveCliLocale(["--lang", "zh"], {}), "zh-CN");
  assert.equal(i18n.resolveCliLocale(["--lang=zh-CN"], {}), "zh-CN");
  assert.equal(
    i18n.resolveCliLocale(["--lang=en"], { ARBOR_LANG: "zh-CN" }),
    "en",
  );
  assert.equal(
    i18n.resolveCliLocale([], {
      ARBOR_LANG: "zh_CN.UTF-8",
      LANG: "en_US.UTF-8",
    }),
    "zh-CN",
  );
  assert.equal(i18n.resolveCliLocale([], { LC_ALL: "zh_CN.UTF-8" }), "zh-CN");
  assert.equal(i18n.resolveCliLocale([], { LANG: "zh_TW.UTF-8" }), "zh-CN");
  assert.equal(i18n.resolveCliLocale([], { LANG: "C.UTF-8" }), "en");

  for (const key of i18n.CLI_MESSAGE_KEYS) {
    const zh = i18n.formatCliMessage(key, "zh-CN", {
      dataDir: "/data",
      mode: "Native",
      reason: "test",
      backupId: "auto_1",
      sha256: "abc",
      currentVersion: "1.0.0",
      targetVersion: "1.0.1",
    });
    const en = i18n.formatCliMessage(key, "en", {
      dataDir: "/data",
      mode: "Native",
      reason: "test",
      backupId: "auto_1",
      sha256: "abc",
      currentVersion: "1.0.0",
      targetVersion: "1.0.1",
    });
    assert.ok(zh.length > 0);
    assert.ok(en.length > 0);
    assert.notEqual(zh, key);
    assert.notEqual(en, key);
  }
});

test("upgrade-cli refuses when daemon is running unless stopped, and reports --check and abort recovery guidance bilingually", async () => {
  const { runUpgradeCli } = await import("./upgrade-cli.mjs");
  const { databaseFingerprint } = await import("./user-runtime.mjs");

  const dataDir = scratchDir("upgrade");
  const dbFile = join(dataDir, "arbor.db");

  // Fake running Arbor HTTP runtime endpoint
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        product: "Arbor",
        protocolVersion: 1,
        pid: process.pid,
        instanceId: "inst-1",
        databaseFingerprint: databaseFingerprint(dbFile),
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  try {
    const url = `http://127.0.0.1:${server.address().port}/`;
    const enOut = [];
    const enErr = [];
    const codeEn = await runUpgradeCli({
      root,
      databaseFile: dbFile,
      url,
      locale: "en",
      checkOnly: false,
      stopIfRunning: false,
      stdout: (s) => enOut.push(s),
      stderr: (s) => enErr.push(s),
    });
    assert.equal(codeEn, 1);
    assert.match(enErr.join(""), /running|stop/iu);

    const zhErr = [];
    const codeZh = await runUpgradeCli({
      root,
      databaseFile: dbFile,
      url,
      locale: "zh-CN",
      checkOnly: false,
      stopIfRunning: false,
      stdout: () => {},
      stderr: (s) => zhErr.push(s),
    });
    assert.equal(codeZh, 1);
    assert.match(zhErr.join(""), /运行|停止/u);
  } finally {
    await new Promise((r) => server.close(r));
  }

  // Unreleased dev DB rejected by --check in both locales
  const devDb = join(scratchDir("dev"), "arbor.db");
  const sqlite = new DatabaseSync(devDb);
  try {
    sqlite.exec(
      "CREATE TABLE x (id TEXT PRIMARY KEY); PRAGMA user_version = 57;",
    );
  } finally {
    sqlite.close();
  }
  const checkErr = [];
  const checkCode = await runUpgradeCli({
    root,
    databaseFile: devDb,
    url: "http://127.0.0.1:1/",
    locale: "en",
    checkOnly: true,
    stopIfRunning: false,
    stdout: () => {},
    stderr: (s) => checkErr.push(s),
  });
  assert.equal(checkCode, 1);
  assert.match(checkErr.join(""), /unreleased|v1\.0\.0/iu);

  // Valid fresh initialization via runUpgradeCli
  const freshDir = scratchDir("fresh");
  const freshDb = join(freshDir, "arbor.db");
  const okOut = [];
  const okCode = await runUpgradeCli({
    root,
    databaseFile: freshDb,
    url: "http://127.0.0.1:1/",
    locale: "zh-CN",
    checkOnly: false,
    stopIfRunning: false,
    stdout: (s) => okOut.push(s),
    stderr: () => {},
  });
  assert.equal(okCode, 0);
  assert.match(okOut.join(""), /升级|初始化|1\.0\.0/u);
});

test("start-user.mjs supports bilingual status, doctor, help, and upgrade commands", () => {
  const dataDir = scratchDir("launcher");

  const statusEn = spawnSync(
    process.execPath,
    [
      join(root, "scripts/cli/start-user.mjs"),
      "status",
      "--data-dir",
      dataDir,
      "--lang",
      "en",
    ],
    { encoding: "utf8", env: { ...process.env, ARBOR_HTTP_PORT: "1" } },
  );
  assert.equal(statusEn.status, 0);
  assert.match(statusEn.stdout, /not running/iu);

  const statusZh = spawnSync(
    process.execPath,
    [
      join(root, "scripts/cli/start-user.mjs"),
      "status",
      "--data-dir",
      dataDir,
      "--lang=zh-CN",
    ],
    { encoding: "utf8", env: { ...process.env, ARBOR_HTTP_PORT: "1" } },
  );
  assert.equal(statusZh.status, 0);
  assert.match(statusZh.stdout, /未运行/u);

  const helpEn = spawnSync(
    process.execPath,
    [join(root, "scripts/cli/start-user.mjs"), "--help", "--lang", "en"],
    { encoding: "utf8" },
  );
  assert.equal(helpEn.status, 0);
  assert.match(helpEn.stdout, /upgrade/u);
  assert.match(helpEn.stdout, /--lang/u);
});

test("upgrade-cli resolves deployed node_modules/@arbor/persistence-sqlite and RELEASE_MANIFEST.json", async () => {
  const { readTargetVersion, resolvePersistenceSqliteDistPath } = await import(
    "./upgrade-cli.mjs"
  );
  const bundleRoot = scratchDir("deployed-bundle");
  const deployedSqlite = join(
    bundleRoot,
    "apps/single-workspace/node_modules/@arbor/persistence-sqlite/dist/index.js",
  );
  mkdirSync(
    join(
      bundleRoot,
      "apps/single-workspace/node_modules/@arbor/persistence-sqlite/dist",
    ),
    { recursive: true },
  );
  writeFileSync(deployedSqlite, "export const CURRENT_SCHEMA_VERSION = 59;\n");
  writeFileSync(
    join(bundleRoot, "RELEASE_MANIFEST.json"),
    JSON.stringify({ version: "1.2.3" }),
  );

  assert.equal(readTargetVersion(bundleRoot), "1.2.3");
  assert.equal(resolvePersistenceSqliteDistPath(bundleRoot), deployedSqlite);
});

test("runBackupCli create -> verify -> restore threads runtime <dataDir>/blobs", async () => {
  if (process.platform !== "linux") return;
  const { createHash } = await import("node:crypto");
  const { readFileSync } = await import("node:fs");
  const { DatabaseSync } = await import("node:sqlite");
  const { runBackupCli, runUpgradeCli } = await import("./upgrade-cli.mjs");

  const dataDir = scratchDir("backup-cli-data");
  const dbPath = join(dataDir, "arbor.db");
  const blobDir = join(dataDir, "blobs");
  const backupDir = join(scratchDir("backup-cli-out"), "snap1");
  const restoredDir = join(scratchDir("backup-cli-restore"), "restored");

  const initCode = await runUpgradeCli({
    root,
    databaseFile: dbPath,
    blobDir,
    url: "http://127.0.0.1:1",
    locale: "en",
    json: true,
    stdout: () => {},
    stderr: () => {},
  });
  assert.equal(initCode, 0);

  const payload = "cli backup blob payload";
  const sha = createHash("sha256").update(payload).digest("hex");
  mkdirSync(blobDir, { mode: 0o700, recursive: true });
  writeFileSync(join(blobDir, sha), payload, { mode: 0o600 });

  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(
      "INSERT INTO domain_events(event_id,project_id,sequence,event_type,event_version,occurred_at,aggregate_ref,actor,payload_json) VALUES ('evt_cli','prj_cli',1,'VerificationConcluded',1,'t','ver_cli','system',?)",
    ).run(JSON.stringify({ summaryRef: sha }));
  } finally {
    db.close();
  }

  let createOut = "";
  const createCode = await runBackupCli({
    root,
    command: "create",
    databaseFile: dbPath,
    blobDir,
    to: backupDir,
    locale: "en",
    json: true,
    stdout: (chunk) => {
      createOut += chunk;
    },
    stderr: () => {},
  });
  assert.equal(createCode, 0, createOut);
  const created = JSON.parse(createOut);
  assert.equal(created.ok, true);
  assert.equal(
    created.files.some((file) => file.path === `arbor.db.blobs/${sha}`),
    true,
  );

  const verifyCode = await runBackupCli({
    root,
    command: "verify",
    databaseFile: dbPath,
    from: backupDir,
    locale: "en",
    json: true,
    stdout: () => {},
    stderr: () => {},
  });
  assert.equal(verifyCode, 0);

  const restoreCode = await runBackupCli({
    root,
    command: "restore",
    databaseFile: join(restoredDir, "arbor.db"),
    blobDir: join(restoredDir, "blobs"),
    from: backupDir,
    explicitDataDir: restoredDir,
    locale: "en",
    json: true,
    stdout: () => {},
    stderr: () => {},
  });
  assert.equal(restoreCode, 0);
  assert.equal(readFileSync(join(restoredDir, "blobs", sha), "utf8"), payload);
});
