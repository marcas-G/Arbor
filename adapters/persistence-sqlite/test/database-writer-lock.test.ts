import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  databaseWriterLockFilename,
  isSupportedLocalFilesystemType,
  preparePrimaryDatabasePath,
  validateProtectedDirectory,
} from "../src/database-writer-lock.js";

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // ignore cleanup errors
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("database-writer-lock (BE-P1-15)", () => {
  it("accepts overlayfs, tmpfs, and zfs local filesystem types while rejecting network filesystems", () => {
    expect(isSupportedLocalFilesystemType(0x794c7630)).toBe(true); // overlayfs
    expect(isSupportedLocalFilesystemType(0x01021994)).toBe(true); // tmpfs
    expect(isSupportedLocalFilesystemType(0x2fc12fc1)).toBe(true); // zfs
    expect(isSupportedLocalFilesystemType(0x0000ef53)).toBe(true); // ext4
    expect(isSupportedLocalFilesystemType(0x00006969)).toBe(false); // NFS
    expect(isSupportedLocalFilesystemType(0xff534d42)).toBe(false); // CIFS
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "allows user-created 0o775 (umask 0002) directories owned by current user/group and rejects 0o777",
    () => {
      const dir = makeTempDir("arbor-lock-umask0002-");
      chmodSync(dir, 0o775);
      expect(validateProtectedDirectory(dir)).toBe(true);

      const dbPath = join(dir, "arbor.db");
      const prepared = preparePrimaryDatabasePath(dbPath);
      expect(typeof prepared).toBe("object");
      expect("_tag" in prepared).toBe(false);
      if (!("_tag" in prepared)) {
        expect(prepared.databaseFilename).toBe(dbPath);
        const lockAgain = databaseWriterLockFilename(dbPath);
        expect(lockAgain).toBe(prepared.writerLockFilename);
      }

      chmodSync(dir, 0o777);
      expect(validateProtectedDirectory(dir)).toBe(false);
      const dbPath2 = join(dir, "world-writable.db");
      writeFileSync(dbPath2, "");
      const rejected = databaseWriterLockFilename(dbPath2);
      expect(rejected).toMatchObject({
        _tag: "DatabaseWriterLockFailure",
        code: "P39_WRITER_LOCK_UNSUPPORTED_DEPLOYMENT",
      });
    },
  );
});
