import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  createP39PrivateTestFile,
  makeP39PrivateTestDirectory,
  removeP39PrivateTestDirectory,
} from "../../../tests/support/windows-deployment-qualification.js";
import {
  assertDistinctPaths,
  existingPathIdentity,
  logicalSqliteDigest,
  type SchemaUpgradePathIdentity,
  SchemaUpgradeRefusal,
  writeFullyAndSync,
} from "../src/maintenance/schema-upgrade-manifest.js";
import {
  formatSchemaUpgradeCliFailure,
  parseSchemaUpgradeArguments,
} from "../src/schema-upgrade.js";

describe("offline –schema-upgrade CLI unit checks", () => {
  it("loops through short manifest writes and never flushes a stalled append", () => {
    const bytes = Buffer.from("append-only-record\n", "utf8");
    let output = Buffer.alloc(0);
    let flushCount = 0;
    writeFullyAndSync(
      bytes,
      (buffer, offset, remaining) => {
        const count = Math.min(3, remaining);
        output = Buffer.concat([
          output,
          buffer.subarray(offset, offset + count),
        ]);
        return count;
      },
      () => {
        flushCount += 1;
      },
    );
    expect(output).toEqual(bytes);
    expect(flushCount).toBe(1);

    let stalledFlushCount = 0;
    expect(() =>
      writeFullyAndSync(
        bytes,
        () => 0,
        () => {
          stalledFlushCount += 1;
        },
      ),
    ).toThrow(/forward progress/u);
    expect(stalledFlushCount).toBe(0);
  });

  it("renders structured CLI failures without object dumps, paths, or secrets", () => {
    const message = formatSchemaUpgradeCliFailure({
      _tag: "MaintenanceFailure",
      code: "P39_WRITER_LOCK_ACQUIRE_FAILED",
      cause: {
        _tag: "DatabaseWriterLockFailure",
        code: "P39_WRITER_LOCK_ACQUIRE_FAILED",
        reasonCode: "SQLITE_BUSY",
        message: "secret=not-for-output C:\\private\\db.sqlite",
      },
    });
    expect(message).toBe(
      "MaintenanceFailure/P39_WRITER_LOCK_ACQUIRE_FAILED: " +
        "DatabaseWriterLockFailure/P39_WRITER_LOCK_ACQUIRE_FAILED/SQLITE_BUSY",
    );
    expect(message).not.toContain("[object Object]");
    expect(message).not.toContain("private");
    expect(message).not.toContain("not-for-output");

    const refusal = formatSchemaUpgradeCliFailure(
      new SchemaUpgradeRefusal(
        "source path C:\\private\\source.sqlite rejected; token=hidden",
      ),
    );
    expect(refusal).toBe("SchemaUpgradeRefusal: source path <path>");
    const windowsPath = formatSchemaUpgradeCliFailure(
      new SchemaUpgradeRefusal(
        "failed C:\\Users\\ThinkPad\\Private Workspace\\db.sqlite; token=hidden",
      ),
    );
    expect(windowsPath).not.toContain("ThinkPad");
    expect(windowsPath).not.toContain("Private");
    expect(windowsPath).not.toContain("Workspace");
    expect(windowsPath).not.toContain("db.sqlite");

    const unixPath = formatSchemaUpgradeCliFailure(
      new SchemaUpgradeRefusal(
        "failed /var/lib/arbor private data.sqlite; secret=hidden",
      ),
    );
    expect(unixPath).not.toContain("/var");
    expect(unixPath).not.toContain("arbor");
    expect(unixPath).not.toContain("private");
    expect(unixPath).not.toContain("data.sqlite");
    expect(unixPath).not.toContain("hidden");
  });

  it("requires explicit complete mode arguments and rejects ambiguous source combinations", () => {
    expect(() =>
      parseSchemaUpgradeArguments(["--mode", "fresh", "--database", "db"]),
    ).toThrow();
    expect(() =>
      parseSchemaUpgradeArguments([
        "--mode",
        "fresh",
        "--database",
        "db",
        "--p39-report-db",
        "report",
        "--copy-manifest",
        "manifest",
        "--source-database",
        "source",
      ]),
    ).toThrow(/does not accept/u);
    expect(() =>
      parseSchemaUpgradeArguments([
        "--mode",
        "resume-copy",
        "--database",
        "target",
        "--p39-report-db",
        "report",
        "--copy-manifest",
        "manifest",
      ]),
    ).toThrow(/requires --source-database/u);
    expect(
      parseSchemaUpgradeArguments([
        "--mode",
        "copy",
        "--source-database",
        "source",
        "--database",
        "target",
        "--p39-report-db",
        "report",
        "--copy-manifest",
        "manifest",
      ]).mode,
    ).toBe("copy");
  });

  it("hashes SQLite storage classes, duplicate rows and AUTOINCREMENT state while ignoring physical/planner state", () => {
    const directory = mkdtempSync(join(process.cwd(), ".schema-digest-test-"));
    const filename = join(directory, "digest.sqlite");
    const db = new DatabaseSync(filename);
    try {
      db.exec(
        "CREATE TABLE values_table(value); INSERT INTO values_table VALUES (1),(1.5),('1'),(x'31'),(NULL)",
      );
      const typedDigest = logicalSqliteDigest(filename);
      db.exec("ANALYZE");
      expect(logicalSqliteDigest(filename)).toBe(typedDigest);
      db.exec("VACUUM");
      expect(logicalSqliteDigest(filename)).toBe(typedDigest);
      db.exec("INSERT INTO values_table VALUES (1)");
      expect(logicalSqliteDigest(filename)).not.toBe(typedDigest);

      db.exec(
        "CREATE TABLE sequence_table(id INTEGER PRIMARY KEY AUTOINCREMENT); INSERT INTO sequence_table DEFAULT VALUES; DELETE FROM sequence_table",
      );
      const sequenceDigest = logicalSqliteDigest(filename);
      db.exec("DELETE FROM sqlite_sequence WHERE name = 'sequence_table'");
      expect(logicalSqliteDigest(filename)).not.toBe(sequenceDigest);
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: false });
    }
  });

  it("rejects hard-link identities and symlink path components before opening a source", () => {
    const directory = makeP39PrivateTestDirectory(
      process.cwd(),
      ".schema-upgrade-alias-",
    );
    const original = join(directory, "source.sqlite");
    const hardLink = join(directory, "hard-link.sqlite");
    const junctionTarget = join(directory, "junction-target");
    const junction = join(directory, "junction");
    try {
      createP39PrivateTestFile(original);
      linkSync(original, hardLink);
      expect(() => existingPathIdentity(original)).toThrow(
        /identity\/owner\/ACL/u,
      );
      expect(() =>
        assertDistinctPaths([
          [
            "source",
            {
              canonicalPath: original,
              file: { device: "1", fileId: "9" },
            } as SchemaUpgradePathIdentity,
          ],
          [
            "target",
            {
              canonicalPath: hardLink,
              file: { device: "1", fileId: "9" },
            } as SchemaUpgradePathIdentity,
          ],
        ]),
      ).toThrow(/same file/u);
      mkdirSync(junctionTarget);
      createP39PrivateTestFile(join(junctionTarget, "source.sqlite"));
      symlinkSync(
        junctionTarget,
        junction,
        process.platform === "win32" ? "junction" : "dir",
      );
      expect(() =>
        existingPathIdentity(join(junction, "source.sqlite")),
      ).toThrow(/reparse path component/u);
    } finally {
      removeP39PrivateTestDirectory(directory);
    }
  });
});
