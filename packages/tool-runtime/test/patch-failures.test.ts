import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolExecutionContext } from "@arbor/ports";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { patchExecutor } from "../src/tools/patch.js";

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    fsyncSync: vi.fn(actual.fsyncSync),
  };
});

let root: string;
const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
const actualFsync = actual.fsyncSync;

beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), "arbor-patch-failure-"));
});

afterEach(() => {
  vi.mocked(fs.fsyncSync).mockReset();
  vi.mocked(fs.fsyncSync).mockImplementation(actualFsync);
  fs.rmSync(root, { recursive: true, force: true });
});

const patch = (path: string, unifiedDiff: string) =>
  Effect.runPromise(
    patchExecutor.execute({
      intent: {
        invocationId: "tin_patch_fail" as never,
        toolName: "patch",
        toolVersion: "2",
        callRef: "call",
        argumentsJson: JSON.stringify({
          target: { mount: "workspace", path },
          unifiedDiff,
        }),
        approvalId: null,
      },
      definition: {} as never,
      context: {} as ToolExecutionContext,
      sandbox: {
        handleId: "s",
        rootPath: root,
        writableRegions: [],
        mounts: [
          {
            ref: "workspace",
            rootPath: root,
            region: { resourceSpaceId: "filesystem", normalizedRegion: {} },
            access: "ReadWrite",
          },
        ],
      },
      regions: [],
    }),
  );

describe.runIf(process.platform === "linux")(
  "R6.2: patch atomic write & OutcomeUnknown failures",
  () => {
    it("keeps the original file and cleans temporary file when file fsync fails", async () => {
      fs.writeFileSync(join(root, "value.txt"), "old line\n");
      vi.mocked(fs.fsyncSync).mockImplementationOnce(() => {
        throw new Error("injected file fsync failure");
      });
      const result = await patch(
        "value.txt",
        "@@ -1,1 +1,1 @@\n-old line\n+new line",
      );
      expect(result.settlement._tag).toBe("ExpectedFailure");
      expect(fs.readFileSync(join(root, "value.txt"), "utf8")).toBe(
        "old line\n",
      );
      expect(fs.readdirSync(root)).toEqual(["value.txt"]);
    });

    it("returns OutcomeUnknown after rename when directory fsync fails", async () => {
      fs.writeFileSync(join(root, "value.txt"), "old line\n");
      vi.mocked(fs.fsyncSync).mockImplementation((fd) => {
        if (fs.fstatSync(fd).isDirectory()) {
          throw new Error("injected dir fsync failure");
        }
        actualFsync(fd);
      });
      const result = await patch(
        "value.txt",
        "@@ -1,1 +1,1 @@\n-old line\n+new line",
      );
      expect(result.settlement).toEqual({
        _tag: "OutcomeUnknown",
        reconciliationRefs: ["tin_patch_fail"],
      });
      expect(fs.readFileSync(join(root, "value.txt"), "utf8")).toBe(
        "new line\n",
      );
      expect(fs.readdirSync(root)).toEqual(["value.txt"]);
    });

    it("rejects oversized patch inputs without touching target", async () => {
      fs.writeFileSync(join(root, "value.txt"), "keep\n");
      const oversized = `@@ -1,1 +1,1 @@\n-keep\n+${"x".repeat(5_000_001)}`;
      const result = await patch("value.txt", oversized);
      expect(result.settlement._tag).toBe("ExpectedFailure");
      expect(fs.readFileSync(join(root, "value.txt"), "utf8")).toBe("keep\n");
    });
  },
);
