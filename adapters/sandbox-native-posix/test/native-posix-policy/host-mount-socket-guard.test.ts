import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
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
    "import os,socket,sys; p=sys.argv[1]; os.chdir(os.path.dirname(p)); s=socket.socket(socket.AF_UNIX); s.bind(os.path.basename(p))",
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

  it("allows git-fsmonitor--daemon sockets while still rejecting other sockets", () => {
    const dir = makeTempDir();
    const gitDir = join(dir, ".git");
    mkdirSync(gitDir);
    createUnixSocketInode(join(gitDir, "fsmonitor--daemon.ipc"));
    createUnixSocketInode(join(gitDir, "git-fsmonitor--daemon.sock"));
    expect(
      findHostSocketInDirectories([dir], { failClosedOnUnreadable: true }),
    ).toBeUndefined();

    const suspicious = join(gitDir, "other-daemon.sock");
    createUnixSocketInode(suspicious);
    expect(
      findHostSocketInDirectories([dir], { failClosedOnUnreadable: true }),
    ).toBe(suspicious);
  });

  it("bounds directory traversal by maxDepth and maxEntries using breadth-first order", () => {
    const dir = makeTempDir();
    // Wide sibling directory with many regular files plus a shallow socket in sibling b.
    const wide = join(dir, "a-wide");
    mkdirSync(wide);
    for (let i = 0; i < 10; i += 1) {
      writeFileSync(join(wide, `file-${i}.txt`), "ok");
    }
    const deep1 = join(dir, "d1");
    const deep2 = join(deep1, "d2");
    const deep3 = join(deep2, "d3");
    mkdirSync(deep3, { recursive: true });
    createUnixSocketInode(join(deep3, "deep.sock"));

    // Depth cap of 1 stops before d1/d2/d3.
    expect(
      findHostSocketInDirectories([dir], {
        failClosedOnUnreadable: true,
        maxDepth: 1,
      }),
    ).toBeUndefined();

    // Entry cap terminates cleanly without hanging.
    expect(
      findHostSocketInDirectories([dir], {
        failClosedOnUnreadable: true,
        maxEntries: 5,
      }),
    ).toBeUndefined();

    // Shallow socket in another root is still detected before a wide sibling's deep files.
    const shallowDir = makeTempDir();
    const shallowSock = join(shallowDir, "shallow.sock");
    createUnixSocketInode(shallowSock);
    expect(
      findHostSocketInDirectories([wide, shallowDir], {
        failClosedOnUnreadable: true,
        maxEntries: 20,
      }),
    ).toBe(shallowSock);
  });
});
