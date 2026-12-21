import { randomUUID } from "node:crypto";
import {
  type ControlledNetworkAllowSource,
  DOMAIN_APPROVAL_TIMEOUT_MS,
  type ExecutionId,
  evaluateControlledNetworkDomain,
  type NetworkPolicyV1,
  normalizeControlledNetworkHostname,
  type Principal,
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

export type DomainEgressAuthorizationOutcome =
  | {
      readonly allowed: true;
      readonly source:
        | ControlledNetworkAllowSource
        | "ApprovedOnce"
        | "ApprovedAndRemembered";
    }
  | {
      readonly allowed: false;
      readonly reason: string;
    };

export interface DomainEgressBypassAuditEvent {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly executionId: ExecutionId | null;
  readonly hostname: string;
  readonly port: number;
  readonly initiator: "sandbox-proxy" | "fetch";
  readonly occurredAt: string;
}

export interface DomainEgressCoordinatorDependencies {
  readonly tx: TransactionPortService;
  readonly actionApprovals: Pick<
    ActionApprovalStoreService,
    | "findById"
    | "putPendingDomain"
    | "expirePendingDomain"
    | "cancelAllPendingDomain"
  >;
  readonly workspacePermissions: Pick<
    WorkspacePermissionStoreService,
    "getMode" | "listRules"
  >;
  readonly now?: () => string;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly presetDomains?: ReadonlyArray<string>;
  readonly onBypassAudit?: (event: DomainEgressBypassAuditEvent) => void;
  readonly onApprovalCreated?: (record: UnifiedActionApprovalRecord) => void;
}

export interface AuthorizeDomainEgressInput {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly executionId: ExecutionId | null;
  readonly hostname: string;
  readonly port: number;
  readonly initiator: "sandbox-proxy" | "fetch";
  readonly networkPolicy: NetworkPolicyV1;
  readonly isVerificationCopy?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface DomainEgressCoordinator {
  readonly authorize: (
    input: AuthorizeDomainEgressInput,
  ) => Promise<DomainEgressAuthorizationOutcome>;
  readonly notifyResolved: (approvalId: string) => void;
  readonly close: () => Promise<void>;
}

const DEFAULT_POLL_INTERVAL_MS = 200;

interface InFlightDomainApproval {
  readonly approvalId: string;
  readonly promise: Promise<DomainEgressAuthorizationOutcome>;
  readonly wake: () => void;
  readonly cancel: () => void;
}

/**
 * Shared runtime coordinator for `Restricted` controlled-network domain checks
 * and interactive `Domain` approvals (`domains/03 §3.3`).
 *
 * Used identically by `network-proxy-broker-v2` (HTTPS CONNECT + Git Smart HTTP)
 * and `fetch@1` so preset domains, ledger destinations, workspace-local
 * remembered domains, concurrent approval coalescing, 300s timeout, and Bypass
 * auditing stay 100% consistent across both paths.
 */
export const createDomainEgressCoordinator = (
  deps: DomainEgressCoordinatorDependencies,
): DomainEgressCoordinator => {
  const nowFn = deps.now ?? (() => new Date().toISOString());
  const timeoutMs = deps.timeoutMs ?? DOMAIN_APPROVAL_TIMEOUT_MS;
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const inFlightByKey = new Map<string, InFlightDomainApproval>();
  const inFlightByApprovalId = new Map<string, InFlightDomainApproval>();
  let closed = false;

  const loadWorkspacePolicyState = async (
    workspaceId: WorkspaceId,
    asOf: string,
    isVerificationCopy: boolean,
  ): Promise<{
    readonly permissionMode: WorkspacePermissionMode;
    readonly rememberedDomains: ReadonlyArray<string>;
  }> =>
    Effect.runPromise(
      deps.tx.transact(
        Effect.gen(function* () {
          const modeOpt = yield* deps.workspacePermissions.getMode(workspaceId);
          const permissionMode: WorkspacePermissionMode = Option.isSome(modeOpt)
            ? modeOpt.value.mode
            : "Ask";
          if (isVerificationCopy) {
            return { permissionMode, rememberedDomains: [] };
          }
          const rules = yield* deps.workspacePermissions.listRules(
            workspaceId,
            {
              ruleKind: "Domain",
              asOf,
            },
          );
          const rememberedDomains = rules
            .map((rule) => rule.targetPattern ?? rule.commandPattern)
            .filter((value): value is string => value !== null);
          return { permissionMode, rememberedDomains };
        }),
      ),
    );

  const waitForDomainApproval = (
    key: string,
    input: AuthorizeDomainEgressInput,
    canonicalHost: string,
  ): InFlightDomainApproval => {
    const existing = inFlightByKey.get(key);
    if (existing !== undefined) return existing;

    let wakeResolver: (() => void) | undefined;
    let cancelled = false;
    let entry: InFlightDomainApproval | undefined;
    let resolvedApprovalId = `dap_${randomUUID()}`;
    const wake = () => {
      const fn = wakeResolver;
      wakeResolver = undefined;
      fn?.();
    };
    const cancel = () => {
      cancelled = true;
      wake();
    };

    const promise = (async (): Promise<DomainEgressAuthorizationOutcome> => {
      const startedAtMs = Date.now();
      const requestedAt = nowFn();
      const expiresAt = new Date(
        Date.parse(requestedAt) + timeoutMs,
      ).toISOString();

      let pendingRecord: UnifiedActionApprovalRecord;
      try {
        pendingRecord = await Effect.runPromise(
          deps.tx.transact(
            deps.actionApprovals.putPendingDomain({
              approvalId: resolvedApprovalId,
              projectId: input.projectId,
              workspaceId: input.workspaceId,
              executionId: input.executionId,
              targetDomain: canonicalHost,
              argumentsJson: JSON.stringify({
                host: canonicalHost,
                port: input.port,
                initiator: input.initiator,
              }),
              targetMetadataJson: JSON.stringify({
                host: canonicalHost,
                port: input.port,
                initiator: input.initiator,
              }),
              requestedAt,
              expiresAt,
            }),
          ),
        );
      } catch {
        return {
          allowed: false,
          reason: "sandbox/domain-approval-unavailable",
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
              reason: "sandbox/domain-approval-cancelled",
            };
          }
          const current = found.value;
          if (current.state === "Approved" || current.state === "Consumed") {
            return { allowed: true, source: "ApprovedOnce" };
          }
          if (current.state === "Rejected") {
            return { allowed: false, reason: "sandbox/domain-approval-denied" };
          }
          if (current.state === "Cancelled") {
            return {
              allowed: false,
              reason: "sandbox/domain-approval-cancelled",
            };
          }
          if (current.state === "Expired") {
            return {
              allowed: false,
              reason: "sandbox/domain-approval-timeout",
            };
          }

          const elapsedMs = Date.now() - startedAtMs;
          const remainingMs = timeoutMs - elapsedMs;
          if (remainingMs <= 0) {
            if (deps.actionApprovals.expirePendingDomain !== undefined) {
              await Effect.runPromise(
                deps.tx.transact(
                  deps.actionApprovals.expirePendingDomain({
                    approvalId: current.approvalId,
                    expectedRevision: current.revision,
                    expiredAt: nowFn(),
                  }),
                ),
              ).catch(() => undefined);
            }
            return {
              allowed: false,
              reason: "sandbox/domain-approval-timeout",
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
        return { allowed: false, reason: "sandbox/domain-approval-cancelled" };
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
    input: AuthorizeDomainEgressInput,
  ): Promise<DomainEgressAuthorizationOutcome> => {
    if (closed || input.signal?.aborted) {
      return { allowed: false, reason: "sandbox/domain-approval-cancelled" };
    }
    const canonicalHost = normalizeControlledNetworkHostname(input.hostname);
    if (canonicalHost === null) {
      return { allowed: false, reason: "sandbox/network-denied" };
    }
    const asOf = nowFn();
    const isVerificationCopy = input.isVerificationCopy === true;
    const state = await loadWorkspacePolicyState(
      input.workspaceId,
      asOf,
      isVerificationCopy,
    ).catch(() => ({
      permissionMode: "Ask" as WorkspacePermissionMode,
      rememberedDomains: [] as ReadonlyArray<string>,
    }));

    const decision = evaluateControlledNetworkDomain({
      hostname: canonicalHost,
      networkMode: input.networkPolicy.mode,
      ledgerDestinations: input.networkPolicy.destinations,
      rememberedDomains: state.rememberedDomains,
      permissionMode: state.permissionMode,
      presetDomains: deps.presetDomains,
      isVerificationCopy,
    });

    if (decision._tag === "Allow") {
      if (decision.source === "BypassAudited") {
        deps.onBypassAudit?.({
          projectId: input.projectId,
          workspaceId: input.workspaceId,
          executionId: input.executionId,
          hostname: canonicalHost,
          port: input.port,
          initiator: input.initiator,
          occurredAt: asOf,
        });
      }
      return { allowed: true, source: decision.source };
    }
    if (decision._tag === "Deny") {
      return { allowed: false, reason: "sandbox/network-denied" };
    }

    const key = `${input.workspaceId}:${canonicalHost}`;
    const inFlight = waitForDomainApproval(key, input, canonicalHost);
    if (input.signal === undefined) {
      return inFlight.promise;
    }
    if (input.signal.aborted) {
      return { allowed: false, reason: "sandbox/domain-approval-cancelled" };
    }
    return new Promise<DomainEgressAuthorizationOutcome>((resolveOutcome) => {
      const onAbort = () =>
        resolveOutcome({
          allowed: false,
          reason: "sandbox/domain-approval-cancelled",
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
      for (const entry of inFlightByKey.values()) {
        entry.cancel();
      }
      if (deps.actionApprovals.cancelAllPendingDomain !== undefined) {
        await Effect.runPromise(
          deps.tx.transact(
            deps.actionApprovals.cancelAllPendingDomain({
              cancelledAt: nowFn(),
              cancelledBy: "system:daemon" as Principal,
              cancellationReason: "Daemon shutdown",
            }),
          ),
        ).catch(() => undefined);
      }
    },
  };
};
