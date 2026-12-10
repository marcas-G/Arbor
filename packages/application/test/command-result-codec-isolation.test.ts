import type { StoredCommandResolution } from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { describe, expect } from "vitest";
import { decodeRegisteredCommandReceipt } from "../src/command-result-codec.js";

const uuid = "00000000-0000-7000-8000-000000000001";
const id = (prefix: string) => `${prefix}_${uuid}`;

const either = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.match(effect, {
    onSuccess: (right) => ({ _tag: "Right" as const, right }),
    onFailure: (left) => ({ _tag: "Left" as const, left }),
  });

const stored = (
  overrides: Partial<StoredCommandResolution> = {},
): StoredCommandResolution =>
  ({
    commandId: `cmd_${uuid}` as never,
    projectId: `prj_${uuid}` as never,
    semanticRequestFingerprint: "sha256:receipt-unit" as never,
    schemaVersion: "1",
    fingerprintAlgorithmVersion: 1,
    resolution: "Committed",
    resultJson: JSON.stringify({
      messageId: `msg_${uuid}`,
      state: "Pending",
    }),
    terminalErrorJson: null,
    createdAt: "2026-10-17T00:00:00.000Z",
    settledAt: "2026-10-17T00:00:00.000Z",
    ...overrides,
  }) as StoredCommandResolution;

describe("registered command receipt decoders (isolation and project flags)", () => {
  it.effect(
    "decodes CreateChildWorkspace receipts with isolationRoot variants and optional responsibilityScope, and rejects invalid isolationRoot",
    () =>
      Effect.gen(function* () {
        const base = {
          workspaceId: id("ws"),
          projectId: id("prj"),
          parentWorkspaceId: id("ws"),
          primarySessionId: id("ses"),
        };

        const validCases = [
          {
            ...base,
            isolationRoot: {
              _tag: "IsolatedGitWorktree",
              worktreePath: "/tmp/arbor/workspaces/ws_1/tree",
              branchName: "arbor/ws_1",
              baseCommitSha: "a".repeat(40),
            },
          },
          {
            ...base,
            isolationRoot: {
              _tag: "IsolatedSnapshotCopy",
              copyPath: "/tmp/arbor/workspaces/ws_1/tree",
              baseSnapshotDigest: "b".repeat(64),
            },
            responsibilityScope: {
              allowedWriteGlobs: ["src/**", "tests/**"],
            },
          },
          {
            ...base,
            isolationRoot: {
              _tag: "ProjectRootDirect",
              hostRealPath: "/tmp/project",
            },
          },
        ];

        for (const payload of validCases) {
          const decoded = yield* decodeRegisteredCommandReceipt(
            stored({ resultJson: JSON.stringify(payload) }),
            "CreateChildWorkspace",
            "1",
          );
          expect(decoded.resolution._tag).toBe("Committed");
          if (decoded.resolution._tag === "Committed") {
            expect(decoded.resolution.result).toEqual(payload);
          }
        }

        const invalidCases = [
          {
            ...base,
            isolationRoot: {
              _tag: "IsolatedGitWorktree",
              worktreePath: "/tmp/arbor/workspaces/ws_1/tree",
            },
          },
          {
            ...base,
            isolationRoot: {
              _tag: "UnknownIsolation",
              path: "/tmp/arbor",
            },
          },
          {
            ...base,
            responsibilityScope: {
              allowedWriteGlobs: [123],
            },
          },
        ];

        for (const payload of invalidCases) {
          const result = yield* either(
            decodeRegisteredCommandReceipt(
              stored({ resultJson: JSON.stringify(payload) }),
              "CreateChildWorkspace",
              "1",
            ),
          );
          expect(result._tag).toBe("Left");
        }
      }),
  );

  it.effect(
    "decodes CreateProject v2 receipts with optional existingProject flag",
    () =>
      Effect.gen(function* () {
        const payload = {
          projectId: id("prj"),
          rootWorkspaceId: id("ws"),
          primarySessionId: id("ses"),
          existingProject: true,
        };
        const decoded = yield* decodeRegisteredCommandReceipt(
          stored({
            schemaVersion: "2",
            resultJson: JSON.stringify(payload),
          }),
          "CreateProject",
          "2",
        );
        expect(decoded.resolution._tag).toBe("Committed");
        if (decoded.resolution._tag === "Committed") {
          expect(decoded.resolution.result).toEqual(payload);
        }
      }),
  );
});
