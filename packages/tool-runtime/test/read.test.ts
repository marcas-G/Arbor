import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { describe, expect } from "vitest";
import { listExecutor, readExecutor } from "../src/index.js";
import { executeFsTool, fsToolSandbox } from "./fs-tool-harness.js";

const root = mkdtempSync(join(tmpdir(), "arbor-read-"));
writeFileSync(join(root, "a.txt"), "hello world");
const sandbox = fsToolSandbox(root, "ReadOnly");

const executeRead = (argumentsJson: string) =>
  executeFsTool(
    readExecutor,
    { toolName: "read", toolVersion: "2", argumentsJson },
    sandbox,
  );

describe("read tool", () => {
  it.effect("reads a bounded slice within the sandbox", () =>
    Effect.gen(function* () {
      const result = yield* executeRead(
        '{"target":{"mount":"workspace","path":"a.txt"},"limit":5}',
      );
      expect(result.settlement._tag).toBe("Success");
      const parsed = JSON.parse(result.observation.text) as {
        readonly numberedText?: string;
        readonly text?: string;
      };
      expect(parsed.text).toBeUndefined();
      expect(parsed.numberedText).toBe("1: hello");
    }),
  );

  it.effect("rejects a path escaping the sandbox root", () =>
    Effect.gen(function* () {
      const result = yield* executeRead(
        '{"target":{"mount":"workspace","path":"../../etc/passwd"}}',
      );
      expect(result.settlement._tag).toBe("ExpectedFailure");
    }),
  );

  it.effect(
    "rejects an adjacent directory that shares the root string prefix",
    () =>
      Effect.gen(function* () {
        const sibling = `${root}-escape`;
        mkdirSync(sibling, { recursive: true });
        writeFileSync(join(sibling, "secret.txt"), "secret");
        const result = yield* executeRead(
          JSON.stringify({
            target: {
              mount: "workspace",
              path: `../${basename(sibling)}/secret.txt`,
            },
          }),
        );
        expect(result.settlement._tag).toBe("ExpectedFailure");
      }),
  );

  it.effect("rejects a sandbox symlink or junction that resolves outside", () =>
    Effect.gen(function* () {
      const outside = mkdtempSync(join(tmpdir(), "arbor-read-outside-"));
      writeFileSync(join(outside, "secret.txt"), "secret");
      symlinkSync(
        outside,
        join(root, "outside-link"),
        process.platform === "win32" ? "junction" : "dir",
      );
      const result = yield* executeRead(
        '{"target":{"mount":"workspace","path":"outside-link/secret.txt"}}',
      );
      expect(result.settlement._tag).toBe("ExpectedFailure");
    }),
  );

  it.effect(
    "returns nextOffset pagination metadata when read slice is truncated",
    () =>
      Effect.gen(function* () {
        const result = yield* executeRead(
          '{"target":{"mount":"workspace","path":"a.txt"},"offset":0,"limit":5}',
        );
        expect(result.settlement._tag).toBe("Success");
        const parsed = JSON.parse(result.observation.text) as {
          readonly truncated: boolean;
          readonly nextOffset?: number;
        };
        expect(parsed.truncated).toBe(true);
        expect(parsed.nextOffset).toBe(5);
      }),
  );

  it.effect(
    "list skips .venv and out-of-root symlinks instead of failing the entire directory listing",
    () =>
      Effect.gen(function* () {
        const listRoot = mkdtempSync(join(tmpdir(), "arbor-list-venv-"));
        mkdirSync(join(listRoot, ".venv", "bin"), { recursive: true });
        mkdirSync(join(listRoot, "src"), { recursive: true });
        writeFileSync(join(listRoot, "src", "app.py"), "print('ok')\n");
        symlinkSync(
          "/usr/bin/python3",
          join(listRoot, ".venv", "bin", "python"),
        );
        symlinkSync("/etc/hosts", join(listRoot, "external-symlink"));
        const result = yield* executeFsTool(
          listExecutor,
          {
            toolName: "list",
            toolVersion: "1",
            argumentsJson:
              '{"target":{"mount":"workspace","path":"."},"depth":2}',
          },
          fsToolSandbox(listRoot, "ReadOnly"),
        );
        expect(result.settlement._tag).toBe("Success");
        const parsed = JSON.parse(result.observation.text) as {
          readonly entries: ReadonlyArray<string>;
        };
        expect(parsed.entries).toContain("src/");
        expect(parsed.entries).toContain("src/app.py");
        expect(parsed.entries.some((e) => e.startsWith(".venv"))).toBe(false);
        expect(parsed.entries).not.toContain("external-symlink");
      }),
  );

  it.effect(
    "R1.5c: fails fast without hanging when target is a FIFO (O_NONBLOCK + !isFile())",
    () =>
      Effect.gen(function* () {
        if (process.platform !== "linux") return;
        const fifoRoot = mkdtempSync(join(tmpdir(), "arbor-read-fifo-"));
        execFileSync("mkfifo", [join(fifoRoot, "pipe.fifo")]);
        const result = yield* executeFsTool(
          readExecutor,
          {
            toolName: "read",
            toolVersion: "2",
            argumentsJson: JSON.stringify({
              target: { mount: "workspace", path: "pipe.fifo" },
            }),
          },
          fsToolSandbox(fifoRoot, "ReadOnly"),
        );
        expect(result.settlement._tag).toBe("ExpectedFailure");
      }),
  );
});
