import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findHostSocketInDirectories } from "../../src/host-mount-socket-guard.js";

const roots: string[] = [];
const makeTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "arbor-socket-guard-"));
  roots.push(dir);
  return dir;
};

const createUnixSocketInode = (socketPath: string): void => {
  execFileSync("python3", [
    "-c",
    "import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1])",
    socketPath,
  ]);
};

afterEach(() => {
  for (const dir of roots.splice(0)) {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // ignore cleanup chmod failures
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("host mount socket guard", () => {
  it("detects a host S_IFSOCK node inside a directory tree", () => {
    const dir = makeTempDir();
    const nested = join(dir, "nested");
    mkdirSync(nested);
    const socketPath = join(nested, "host.sock");
    createUnixSocketInode(socketPath);
    expect(
      findHostSocketInDirectories([dir], { failClosedOnUnreadable: true }),
    ).toBe(socketPath);
  });

  it("does not follow symlinks outside the scanned directory tree", () => {
    const dir = makeTempDir();
    const outside = makeTempDir();
    const outsideSocket = join(outside, "outside.sock");
    createUnixSocketInode(outsideSocket);
    symlinkSync(outside, join(dir, "link-to-outside"));
    expect(
      findHostSocketInDirectories([dir], { failClosedOnUnreadable: true }),
    ).toBeUndefined();
  });

  it.skipIf(process.getuid?.() === 0)(
    "fails closed on unreadable subdirectories when failClosedOnUnreadable is true, and skips them when false",
    () => {
      const dir = makeTempDir();
      const locked = join(dir, "locked");
      mkdirSync(locked, { mode: 0o000 });
      try {
        expect(
          findHostSocketInDirectories([dir], { failClosedOnUnreadable: true }),
        ).toBe(locked);
        expect(
          findHostSocketInDirectories([dir], { failClosedOnUnreadable: false }),
        ).toBeUndefined();
      } finally {
        chmodSync(locked, 0o700);
      }
    },
  );
});
