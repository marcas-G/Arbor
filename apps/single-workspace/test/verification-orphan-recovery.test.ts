import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ExecutionId,
  Principal,
  ProjectId,
  parse,
  VerificationId,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import { TransactionScope } from "@arbor/ports";
import { Effect, Option } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { makeOrphanVerificationRecovery } from "../src/production/daemon-sweeps.js";
import {
  cleanupOrphanVerificationDirectories,
  MAX_ORPHAN_VERIFICATION_RETRIES,
  shouldAutoRetryOrphanedVerification,
} from "../src/sandbox/verification-runtime-directory.js";

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("orphan verification cleanup and retry cap (BE-P1-06 / BE-P1-16)", () => {
  it("enforces MAX_ORPHAN_VERIFICATION_RETRIES = 2", () => {
    expect(MAX_ORPHAN_VERIFICATION_RETRIES).toBe(2);
    expect(shouldAutoRetryOrphanedVerification(0)).toBe(true);
    expect(shouldAutoRetryOrphanedVerification(1)).toBe(true);
    expect(shouldAutoRetryOrphanedVerification(2)).toBe(false);
    expect(shouldAutoRetryOrphanedVerification(3)).toBe(false);
  });

  it("cleans stale ver_* and verification-* directories while preserving active ones and never following symlinks", () => {
    const runtimeDir = makeTempDir("arbor-ver-runs-");
    const outsideDir = makeTempDir("arbor-ver-outside-");
    const outsideSentinel = join(outsideDir, "keep.txt");
    writeFileSync(outsideSentinel, "precious");

    const staleVer = join(
      runtimeDir,
      "ver_00000000-0000-7000-8000-000000000001",
    );
    const activeVer = join(
      runtimeDir,
      "ver_00000000-0000-7000-8000-000000000002",
    );
    const legacyStale = join(runtimeDir, "verification-legacy123");
    const unrelatedDir = join(runtimeDir, "custom-notes");
    mkdirSync(staleVer, { mode: 0o700 });
    mkdirSync(activeVer, { mode: 0o700 });
    mkdirSync(legacyStale, { mode: 0o700 });
    mkdirSync(unrelatedDir, { mode: 0o700 });
    symlinkSync(
      outsideDir,
      join(runtimeDir, "ver_00000000-0000-7000-8000-000000000099"),
    );

    const removed = cleanupOrphanVerificationDirectories(
      runtimeDir,
      new Set(["ver_00000000-0000-7000-8000-000000000002"]),
    );

    expect([...removed].sort()).toEqual([
      "ver_00000000-0000-7000-8000-000000000001",
      "verification-legacy123",
    ]);
    expect(existsSync(staleVer)).toBe(false);
    expect(existsSync(legacyStale)).toBe(false);
    expect(existsSync(activeVer)).toBe(true);
    expect(existsSync(unrelatedDir)).toBe(true);
    expect(existsSync(outsideSentinel)).toBe(true);
  });

  it("retries orphaned open verifications up to cap and escalates once cap is reached", async () => {
    const runtimeDir = makeTempDir("arbor-orphan-recovery-");
    const projectId = parse(ProjectId)(
      "prj_00000000-0000-7000-8000-000000000010",
    );
    const workspaceId = parse(WorkspaceId)(
      "ws_00000000-0000-7000-8000-000000000011",
    );
    const workId = parse(WorkId)("wrk_00000000-0000-7000-8000-000000000012");
    const verRetryable = parse(VerificationId)(
      "ver_00000000-0000-7000-8000-000000000013",
    );
    const verCapped = parse(VerificationId)(
      "ver_00000000-0000-7000-8000-000000000014",
    );
    const exe1 = parse(ExecutionId)("exe_00000000-0000-7000-8000-000000000015");
    const exe2 = parse(ExecutionId)("exe_00000000-0000-7000-8000-000000000016");
    mkdirSync(join(runtimeDir, verRetryable), { mode: 0o700 });
    mkdirSync(join(runtimeDir, verCapped), { mode: 0o700 });

    const submittedRetries: string[] = [];
    let idCounter = 1;
    const makeRecovery = (
      openVerId: VerificationId,
      settledExeId: ExecutionId,
      priorCount: number,
    ) =>
      makeOrphanVerificationRecovery({
        sql: {
          unsafe: () =>
            Effect.succeed([
              { verification_id: openVerId, project_id: projectId },
            ]),
        } as never,
        tx: {
          transact: (eff: Effect.Effect<unknown, unknown, TransactionScope>) =>
            Effect.provideService(eff, TransactionScope, {
              session: { id: "tx" },
            } as never),
        } as never,
        verifications: {
          findById: () =>
            Effect.succeed(
              Option.some({
                verificationId: openVerId,
                workId,
                ownerWorkspaceId: workspaceId,
                targetWorkRevision: parse(WorkRevision)(1),
                verificationExecutionIds: [settledExeId],
                state: { status: "Open" as const },
              }),
            ),
          listByWork: () =>
            Effect.succeed([
              {
                verificationId: openVerId,
                targetWorkRevision: parse(WorkRevision)(1),
              },
              ...Array.from({ length: priorCount }, (_, i) => ({
                verificationId: `ver_00000000-0000-7000-8000-00000000010${i}`,
                targetWorkRevision: parse(WorkRevision)(1),
              })),
            ]),
        } as never,
        executions: {
          findById: () =>
            Effect.succeed(
              Option.some({
                executionId: settledExeId,
                state: {
                  status: "Settled" as const,
                  settlement: { _tag: "Aborted" as const },
                },
              }),
            ),
        } as never,
        gateway: {
          execute: (envelope: {
            readonly commandType: string;
            readonly payload: { readonly verificationId: string };
          }) =>
            Effect.sync(() => {
              submittedRetries.push(envelope.payload.verificationId);
              return { resolution: { _tag: "Committed" } };
            }),
        } as never,
        clock: {
          now: () => Effect.succeed("2026-12-02T00:00:00.000Z"),
        } as never,
        ids: {
          generate: (prefix: string) =>
            Effect.succeed(`${prefix}_${idCounter++}` as never),
        } as never,
        principal: parse(Principal)("system:daemon"),
        runtimeDirectory: runtimeDir,
      });

    const retried = await Effect.runPromise(
      makeRecovery(verRetryable, exe1, 1),
    );
    expect(retried.retriedVerificationIds).toEqual([verRetryable]);
    expect(retried.escalatedVerificationIds).toEqual([]);
    expect(retried.cleanedDirectories).toContain(verRetryable);
    expect(submittedRetries).toEqual([verRetryable]);

    const escalated = await Effect.runPromise(makeRecovery(verCapped, exe2, 2));
    expect(escalated.retriedVerificationIds).toEqual([]);
    expect(escalated.escalatedVerificationIds).toEqual([verCapped]);
    expect(submittedRetries).toEqual([verRetryable]);
  });
});
