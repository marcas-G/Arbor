import { randomUUID } from "node:crypto";
import {
  DOMAIN_APPROVAL_TIMEOUT_MS,
  type ExecutionId,
  matchesShellRememberPattern,
  normalizeShellRememberPattern,
  type ProjectId,
  type WorkspaceId,
  type WorkspacePermissionMode,
} from "@arbor/domain";
import type {
  ActionApprovalStoreService,
  TransactionPortService,
  UnifiedActionApprovalRecord,
  WorkspacePermissionStoreService,
} from "@arbor/ports";
import { Effect, Option } from "effect";

export type GitReceivePackAuthorizationOutcome =
  | {
      readonly allowed: true;
      readonly source: "BypassAudited" | "RememberedCommand" | "ApprovedOnce";
    }
  | {
      readonly allowed: false;
      readonly reason: string;
    };

export interface GitReceivePackBypassAuditEvent {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly executionId: ExecutionId | null;
  readonly host: string;
  readonly repoPath: string;
  readonly targetRepo: string;
  readonly phase: "refs" | "pack";
  readonly occurredAt: string;
}

export interface GitReceivePackCoordinatorDependencies {
  readonly tx: TransactionPortService;
  readonly actionApprovals: Pick<
    ActionApprovalStoreService,
    "findById" | "putPendingGitPush" | "expirePendingApproval"
  >;
  readonly workspacePermissions: Pick<
    WorkspacePermissionStoreService,
    "getMode" | "listRules"
  >;
  readonly now?: () => string;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly pairedPackTtlMs?: number;
  readonly onBypassAudit?: (event: GitReceivePackBypassAuditEvent) => void;
  readonly onApprovalCreated?: (record: UnifiedActionApprovalRecord) => void;
}

export interface AuthorizeGitReceivePackInput {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly executionId: ExecutionId | null;
  readonly host: string;
  readonly repoPath: string;
  readonly targetRepo: string;
  readonly phase: "refs" | "pack";
  readonly isVerificationCopy?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface GitReceivePackCoordinator {
  readonly authorize: (
    input: AuthorizeGitReceivePackInput,
  ) => Promise<GitReceivePackAuthorizationOutcome>;
  readonly notifyResolved: (approvalId: string) => void;
  readonly close: () => Promise<void>;
}

const DEFAULT_POLL_INTERVAL_MS = 200;
const DEFAULT_PAIRED_PACK_TTL_MS = 60_000;

interface InFlightGitPushApproval {
  readonly approvalId: string;
  readonly promise: Promise<GitReceivePackAuthorizationOutcome>;
  readonly wake: () => void;
  readonly cancel: () => void;
}

/**
 * Shared proxy-layer authorizer for Git Smart HTTP `git-receive-pack` pushes
 * (`domains/03 §3.2 #5`, `#430`).
 *
 * - Verification copies: hard deny
 * - `Plan`: hard deny
 * - `Bypass`: allow + audit
 * - `Ask`: explicit remembered `Command` rule or interactive `Command` approval
 *   displaying `targetRepo`, coalescing concurrent pushes to the same repo and
 *   bridging a single `info/refs?service=git-receive-pack` approval to its
 *   immediately paired `POST .../git-receive-pack` without double-prompting.
 */
export const createGitReceivePackCoordinator = (
  deps: GitReceivePackCoordinatorDependencies,
): GitReceivePackCoordinator => {
  const nowFn = deps.now ?? (() => new Date().toISOString());
  const timeoutMs = deps.timeoutMs ?? DOMAIN_APPROVAL_TIMEOUT_MS;
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const pairedPackTtlMs = deps.pairedPackTtlMs ?? DEFAULT_PAIRED_PACK_TTL_MS;
  const inFlightByKey = new Map<string, InFlightGitPushApproval>();
  const inFlightByApprovalId = new Map<string, InFlightGitPushApproval>();
  const pairedPackGrants = new Map<string, number>();
  let closed = false;

  const pairedKeyFor = (
    workspaceId: WorkspaceId,
    executionId: ExecutionId | null,
    targetRepo: string,
  ) => `${workspaceId}:${executionId ?? ""}:${targetRepo}`;

  const grantPairedPack = (
    workspaceId: WorkspaceId,
    executionId: ExecutionId | null,
    targetRepo: string,
  ) => {
    pairedPackGrants.set(
      pairedKeyFor(workspaceId, executionId, targetRepo),
      Date.now() + pairedPackTtlMs,
    );
  };

  const consumePairedPack = (
    workspaceId: WorkspaceId,
    executionId: ExecutionId | null,
    targetRepo: string,
  ): boolean => {
    const key = pairedKeyFor(workspaceId, executionId, targetRepo);
    const expiresAt = pairedPackGrants.get(key);
    if (expiresAt === undefined) return false;
    pairedPackGrants.delete(key);
    return Date.now() <= expiresAt;
  };

  const loadModeAndRememberedCommands = async (
    workspaceId: WorkspaceId,
    asOf: string,
  ): Promise<{
    readonly permissionMode: WorkspacePermissionMode;
    readonly rememberedCommandPatterns: ReadonlyArray<string>;
  }> =>
    Effect.runPromise(
      deps.tx.transact(
        Effect.gen(function* () {
          const modeOpt = yield* deps.workspacePermissions.getMode(workspaceId);
          const permissionMode: WorkspacePermissionMode = Option.isSome(modeOpt)
            ? modeOpt.value.mode
            : "Ask";
          const rules = yield* deps.workspacePermissions.listRules(
            workspaceId,
            {
              ruleKind: "Command",
              asOf,
            },
          );
          const rememberedCommandPatterns = rules
            .map((rule) => rule.targetPattern ?? rule.commandPattern)
            .filter((value): value is string => value !== null);
          return { permissionMode, rememberedCommandPatterns };
        }),
      ),
    );

  const waitForGitPushApproval = (
    key: string,
    input: AuthorizeGitReceivePackInput,
    canonicalCommand: string,
  ): InFlightGitPushApproval => {
    const existing = inFlightByKey.get(key);
    if (existing !== undefined) return existing;

    let wakeResolver: (() => void) | undefined;
    let cancelled = false;
    let entry: InFlightGitPushApproval | undefined;
    let resolvedApprovalId = `cap_gitpush_${randomUUID()}`;
    const wake = () => {
      const fn = wakeResolver;
      wakeResolver = undefined;
      fn?.();
    };
    const cancel = () => {
      cancelled = true;
      wake();
    };

    const promise = (async (): Promise<GitReceivePackAuthorizationOutcome> => {
      if (deps.actionApprovals.putPendingGitPush === undefined) {
        return {
          allowed: false,
          reason: "sandbox/git-push-approval-unavailable",
        };
      }
      const startedAtMs = Date.now();
      const requestedAt = nowFn();
      const expiresAt = new Date(
        Date.parse(requestedAt) + timeoutMs,
      ).toISOString();

      let pendingRecord: UnifiedActionApprovalRecord;
      try {
        pendingRecord = await Effect.runPromise(
          deps.tx.transact(
            deps.actionApprovals.putPendingGitPush({
              approvalId: resolvedApprovalId,
              projectId: input.projectId,
              workspaceId: input.workspaceId,
              executionId: input.executionId,
              targetRepo: input.targetRepo,
              host: input.host,
              repoPath: input.repoPath,
              argumentsJson: JSON.stringify({
                command: canonicalCommand,
                targetRepo: input.targetRepo,
                host: input.host,
                repoPath: input.repoPath,
                service: "git-receive-pack",
              }),
              targetMetadataJson: JSON.stringify({
                kind: "GitReceivePack",
                targetRepo: input.targetRepo,
                host: input.host,
                repoPath: input.repoPath,
                service: "git-receive-pack",
              }),
              requestedAt,
              expiresAt,
            }),
          ),
        );
      } catch {
        return {
          allowed: false,
          reason: "sandbox/git-push-approval-unavailable",
        };
      }

      resolvedApprovalId = pendingRecord.approvalId;
      if (entry !== undefined) {
        inFlightByApprovalId.set(resolvedApprovalId, entry);
      }
      deps.onApprovalCreated?.(pendingRecord);

      try {
        while (!closed && !cancelled) {
          const found = await Effect.runPromise(
            deps.tx.transact(deps.actionApprovals.findById(resolvedApprovalId)),
          ).catch(() => Option.none<UnifiedActionApprovalRecord>());
          if (Option.isNone(found)) {
            return {
              allowed: false,
              reason: "sandbox/git-push-approval-cancelled",
            };
          }
          const current = found.value;
          if (current.state === "Approved" || current.state === "Consumed") {
            if (input.phase === "refs") {
              grantPairedPack(
                input.workspaceId,
                input.executionId,
                input.targetRepo,
              );
            }
            return { allowed: true, source: "ApprovedOnce" };
          }
          if (current.state === "Rejected") {
            return {
              allowed: false,
              reason: "sandbox/git-push-approval-denied",
            };
          }
          if (current.state === "Cancelled") {
            return {
              allowed: false,
              reason: "sandbox/git-push-approval-cancelled",
            };
          }
          if (current.state === "Expired") {
            return {
              allowed: false,
              reason: "sandbox/git-push-approval-timeout",
            };
          }

          const remainingMs = timeoutMs - (Date.now() - startedAtMs);
          if (remainingMs <= 0) {
            if (deps.actionApprovals.expirePendingApproval !== undefined) {
              await Effect.runPromise(
                deps.tx.transact(
                  deps.actionApprovals.expirePendingApproval({
                    approvalId: current.approvalId,
                    expectedRevision: current.revision,
                    expiredAt: nowFn(),
                  }),
                ),
              ).catch(() => undefined);
            }
            return {
              allowed: false,
              reason: "sandbox/git-push-approval-timeout",
            };
          }

          await new Promise<void>((resolveWait) => {
            const delay = Math.min(pollIntervalMs, remainingMs);
            const timer = setTimeout(() => {
              wakeResolver = undefined;
              resolveWait();
            }, delay);
            timer.unref?.();
            wakeResolver = () => {
              clearTimeout(timer);
              resolveWait();
            };
          });
        }
        return {
          allowed: false,
          reason: "sandbox/git-push-approval-cancelled",
        };
      } finally {
        inFlightByKey.delete(key);
        inFlightByApprovalId.delete(resolvedApprovalId);
      }
    })();

    entry = {
      approvalId: resolvedApprovalId,
      promise,
      wake,
      cancel,
    };
    inFlightByKey.set(key, entry);
    return entry;
  };

  const authorize = async (
    input: AuthorizeGitReceivePackInput,
  ): Promise<GitReceivePackAuthorizationOutcome> => {
    if (closed || input.signal?.aborted) {
      return { allowed: false, reason: "sandbox/git-push-approval-cancelled" };
    }
    if (input.isVerificationCopy === true) {
      return {
        allowed: false,
        reason: "sandbox/git-push-denied-in-verification",
      };
    }
    const asOf = nowFn();
    const state = await loadModeAndRememberedCommands(
      input.workspaceId,
      asOf,
    ).catch(() => ({
      permissionMode: "Ask" as WorkspacePermissionMode,
      rememberedCommandPatterns: [] as ReadonlyArray<string>,
    }));

    if (state.permissionMode === "Plan") {
      return { allowed: false, reason: "sandbox/git-push-denied-in-plan-mode" };
    }
    if (state.permissionMode === "Bypass") {
      deps.onBypassAudit?.({
        projectId: input.projectId,
        workspaceId: input.workspaceId,
        executionId: input.executionId,
        host: input.host,
        repoPath: input.repoPath,
        targetRepo: input.targetRepo,
        phase: input.phase,
        occurredAt: asOf,
      });
      return { allowed: true, source: "BypassAudited" };
    }

    const rawCommand = `git push ${input.targetRepo}`;
    const canonicalCommand =
      normalizeShellRememberPattern(rawCommand) ?? rawCommand;
    for (const pattern of state.rememberedCommandPatterns) {
      if (matchesShellRememberPattern(canonicalCommand, pattern)) {
        return { allowed: true, source: "RememberedCommand" };
      }
    }

    if (
      input.phase === "pack" &&
      consumePairedPack(input.workspaceId, input.executionId, input.targetRepo)
    ) {
      return { allowed: true, source: "ApprovedOnce" };
    }

    const key = `${input.workspaceId}:${input.targetRepo}`;
    const inFlight = waitForGitPushApproval(key, input, canonicalCommand);
    if (input.signal === undefined) {
      return inFlight.promise;
    }
    if (input.signal.aborted) {
      return { allowed: false, reason: "sandbox/git-push-approval-cancelled" };
    }
    return new Promise<GitReceivePackAuthorizationOutcome>((resolveOutcome) => {
      const onAbort = () =>
        resolveOutcome({
          allowed: false,
          reason: "sandbox/git-push-approval-cancelled",
        });
      input.signal?.addEventListener("abort", onAbort, { once: true });
      void inFlight.promise.then((outcome) => {
        input.signal?.removeEventListener("abort", onAbort);
        resolveOutcome(outcome);
      });
    });
  };

  return {
    authorize,
    notifyResolved: (approvalId) => {
      const entry = inFlightByApprovalId.get(approvalId);
      if (entry !== undefined) {
        entry.wake();
      } else {
        for (const candidate of inFlightByKey.values()) {
          candidate.wake();
        }
      }
    },
    close: async () => {
      closed = true;
      pairedPackGrants.clear();
      for (const entry of inFlightByKey.values()) {
        entry.cancel();
      }
    },
  };
};
