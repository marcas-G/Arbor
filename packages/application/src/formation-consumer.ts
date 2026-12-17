import {
  isAbsolute,
  relative as relativePath,
  resolve as resolvePath,
} from "node:path";
import type {
  Actor,
  FormationProposalId,
  FormationProposalRecord,
  Principal,
  ProjectId,
  ResourceAddress,
  Workspace,
} from "@arbor/domain";
import { regionContains } from "@arbor/domain";
import type {
  FormationFulfillmentRecord,
  FormationFulfillmentStoreError,
  OwnershipWriteServiceService,
  ProjectEnvironmentPortService,
  TransactionOperationalFailure,
} from "@arbor/ports";
import { resourceRegionComparator } from "@arbor/ports";
import { Effect, Option } from "effect";
import { validateCapabilityCeiling } from "./capability-ceiling.js";
import {
  deriveFormationIds,
  type FormationDelegationApproval,
  formationAssignPlan,
  formationCreatePlan,
  formationInitialPromptPlan,
  hasFormationInitialWork,
} from "./formation-plan.js";
import type { CommandGatewayService } from "./gateway.js";

export interface FormationConsumerDependencies {
  readonly gateway: CommandGatewayService;
  readonly workspaces: {
    readonly findById: (
      workspaceId: import("@arbor/domain").WorkspaceId,
    ) => Effect.Effect<
      Option.Option<import("@arbor/domain").Workspace>,
      unknown,
      never
    >;
  };
  readonly proposals: {
    readonly findById: (
      proposalId: FormationProposalId,
    ) => Effect.Effect<Option.Option<FormationProposalRecord>, unknown, never>;
  };
  readonly fulfillments?: {
    readonly put: (
      record: FormationFulfillmentRecord,
    ) => Effect.Effect<
      void,
      FormationFulfillmentStoreError | TransactionOperationalFailure,
      never
    >;
  };
  readonly ownershipWrite?: Pick<
    OwnershipWriteServiceService,
    "activateDelegatedOwnership"
  > &
    Partial<
      Pick<OwnershipWriteServiceService, "activatePendingWorkspaceResource">
    >;
  readonly environment?: Pick<ProjectEnvironmentPortService, "resolve">;
}

interface DecisionRecordedEvent {
  readonly proposalId: FormationProposalId;
  readonly proposalRevision: number;
  readonly decision: "Approve" | "Reject" | "Modify";
  readonly decidedBy: Actor;
  readonly delegationApproval?: FormationDelegationApproval;
}

const asDecisionEvent = (payload: unknown): DecisionRecordedEvent | null => {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  const candidate = payload as Record<string, unknown>;
  if (
    typeof candidate.proposalId !== "string" ||
    typeof candidate.proposalRevision !== "number" ||
    (candidate.decision !== "Approve" &&
      candidate.decision !== "Reject" &&
      candidate.decision !== "Modify")
  ) {
    return null;
  }
  let delegationApproval: FormationDelegationApproval | undefined;
  if (candidate.delegationApproval !== undefined) {
    const raw = candidate.delegationApproval;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw))
      return null;
    const approval = raw as Record<string, unknown>;
    const integerFields = [
      "formationProposalRevision",
      "expectedParentWorkspaceRevision",
      "expectedChildWorkspaceRevision",
      "expectedParentBoundaryRevision",
      "expectedParentOwnershipRevision",
      "expectedChildOwnershipRevision",
    ];
    if (
      typeof approval.delegationSourceId !== "string" ||
      typeof approval.formationProposalId !== "string" ||
      !Array.isArray(approval.addresses) ||
      typeof approval.causedByCommandId !== "string" ||
      typeof approval.parentWorkspaceId !== "string" ||
      integerFields.some(
        (field) =>
          typeof approval[field] !== "number" ||
          !Number.isSafeInteger(approval[field]) ||
          (approval[field] as number) < 0,
      )
    ) {
      return null;
    }
    delegationApproval = approval as unknown as FormationDelegationApproval;
  }
  return {
    proposalId: candidate.proposalId as FormationProposalId,
    proposalRevision: candidate.proposalRevision,
    decision: candidate.decision,
    decidedBy: candidate.decidedBy as Actor,
    ...(delegationApproval === undefined ? {} : { delegationApproval }),
  };
};

const sameAddresses = (
  left: ReadonlyArray<unknown>,
  right: ReadonlyArray<unknown>,
): boolean => JSON.stringify(left) === JSON.stringify(right);

const isPathWithinBase = (baseDir: string, candidatePath: string): boolean => {
  const resolvedBase = resolvePath(baseDir);
  const resolvedCandidate = resolvePath(candidatePath);
  const rel = relativePath(resolvedBase, resolvedCandidate);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  const firstSegment = rel.split(/[/\\]/u)[0];
  return firstSegment !== "..";
};

const resolveParentBaseDir = (
  parent: Pick<Workspace, "isolationRoot" | "resourceBoundary">,
): string | undefined => {
  if (parent.isolationRoot !== undefined) {
    switch (parent.isolationRoot._tag) {
      case "ProjectRootDirect":
        return parent.isolationRoot.hostRealPath.length > 0
          ? parent.isolationRoot.hostRealPath
          : undefined;
      case "IsolatedGitWorktree":
        return parent.isolationRoot.worktreePath.length > 0
          ? parent.isolationRoot.worktreePath
          : undefined;
      case "IsolatedSnapshotCopy":
        return parent.isolationRoot.copyPath.length > 0
          ? parent.isolationRoot.copyPath
          : undefined;
    }
  }
  const absAddress = parent.resourceBoundary.addresses.find(
    (
      addr,
    ): addr is Extract<
      ResourceAddress,
      { readonly _tag: "FileTree" | "GitWorktree" }
    > =>
      (addr._tag === "FileTree" || addr._tag === "GitWorktree") &&
      isAbsolute(addr.path),
  );
  return absAddress?.path;
};

export type AnchorDraftAddressesResult =
  | {
      readonly ok: true;
      readonly parentBaseDir: string | undefined;
      readonly addresses: ReadonlyArray<ResourceAddress>;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly offendingPath: string;
    };

/** Anchor relative FileTree/GitWorktree draft addresses to the parent workspace's
 * physical root (isolationRoot or first absolute parent boundary path), rejecting
 * path traversal outside parentBaseDir. */
export const anchorDraftAddressesToParent = (
  parent: Pick<Workspace, "isolationRoot" | "resourceBoundary">,
  addresses: ReadonlyArray<ResourceAddress>,
): AnchorDraftAddressesResult => {
  const rawBaseDir = resolveParentBaseDir(parent);
  const parentBaseDir =
    rawBaseDir === undefined ? undefined : resolvePath(rawBaseDir);
  const anchored: ResourceAddress[] = [];
  for (const addr of addresses) {
    if (
      (addr._tag === "FileTree" || addr._tag === "GitWorktree") &&
      !isAbsolute(addr.path) &&
      parentBaseDir !== undefined
    ) {
      const resolved = resolvePath(parentBaseDir, addr.path);
      if (!isPathWithinBase(parentBaseDir, resolved)) {
        return {
          ok: false,
          reason: `resource address path "${addr.path}" traverses outside parent workspace root "${parentBaseDir}"`,
          offendingPath: addr.path,
        };
      }
      anchored.push({ ...addr, path: resolved });
    } else {
      anchored.push(addr);
    }
  }
  return { ok: true, parentBaseDir, addresses: anchored };
};

export const isAnchoredBoundaryWithinParent = (
  parent: Pick<Workspace, "isolationRoot" | "resourceBoundary">,
  anchoredAddresses: ReadonlyArray<ResourceAddress>,
  parentBaseDir: string | undefined,
): boolean => {
  const parentAbsFsPaths = parent.resourceBoundary.addresses
    .filter(
      (
        addr,
      ): addr is Extract<
        ResourceAddress,
        { readonly _tag: "FileTree" | "GitWorktree" }
      > =>
        (addr._tag === "FileTree" || addr._tag === "GitWorktree") &&
        isAbsolute(addr.path),
    )
    .map((addr) => resolvePath(addr.path));
  const effectiveFsRoots =
    parentAbsFsPaths.length > 0
      ? parentAbsFsPaths
      : parentBaseDir !== undefined
        ? [resolvePath(parentBaseDir)]
        : [];
  const parentKeys = new Set(
    parent.resourceBoundary.addresses.map((addr) => JSON.stringify(addr)),
  );
  for (const addr of anchoredAddresses) {
    if (addr._tag === "FileTree" || addr._tag === "GitWorktree") {
      if (effectiveFsRoots.length > 0) {
        if (
          !isAbsolute(addr.path) ||
          !effectiveFsRoots.some((root) => isPathWithinBase(root, addr.path))
        ) {
          return false;
        }
      } else if (!parentKeys.has(JSON.stringify(addr))) {
        return false;
      }
    } else if (!parentKeys.has(JSON.stringify(addr))) {
      return false;
    }
  }
  return true;
};

/** P6 `01` §4.2 (D1): the approve consumer turns a DecisionRecorded
 * governance fact into the canonical CreateChildWorkspace (+ AssignWork)
 * commands — governance fact and canonical mutation remain two steps.
 * Command ids are deterministic f(proposalId, revision); at-least-once
 * redelivery replays the same receipts (DID §5.4). */
export const runFormationConsumer = (
  events: ReadonlyArray<{
    readonly eventType: string;
    readonly payload: unknown;
    readonly eventId: string;
    readonly occurredAt: string;
  }>,
  dependencies: FormationConsumerDependencies,
  projectId: ProjectId,
): Effect.Effect<ReadonlyArray<string>, unknown> =>
  Effect.gen(function* () {
    const executed: string[] = [];
    for (const event of events) {
      if (event.eventType !== "DecisionRecorded") {
        continue;
      }
      const decision = asDecisionEvent(event.payload);
      if (decision === null || decision.decision !== "Approve") {
        continue;
      }
      const found = yield* dependencies.proposals.findById(decision.proposalId);
      if (Option.isNone(found)) {
        console.error(
          "[formation-consumer] approved decision without a proposal:",
          String(decision.proposalId),
        );
        continue;
      }
      const snapshot = found.value;
      if (
        snapshot.state !== "Approved" ||
        snapshot.revision !== decision.proposalRevision
      ) {
        console.error(
          "[formation-consumer] decision does not bind the current Approved proposal revision:",
          String(decision.proposalId),
          snapshot.state,
          `event revision ${decision.proposalRevision}`,
          `current revision ${snapshot.revision}`,
        );
        continue;
      }
      const proposedDelegation = snapshot.proposal.resourceOwnershipDelegation;
      if (
        (proposedDelegation === undefined) !==
          (decision.delegationApproval === undefined) ||
        (proposedDelegation !== undefined &&
          decision.delegationApproval !== undefined &&
          (decision.delegationApproval.formationProposalId !==
            snapshot.proposalId ||
            decision.delegationApproval.formationProposalRevision !==
              decision.proposalRevision ||
            decision.delegationApproval.parentWorkspaceId !==
              snapshot.parentWorkspaceId ||
            decision.delegationApproval.approvedBy !== decision.decidedBy ||
            decision.delegationApproval.delegationSourceId !==
              `formation:${snapshot.proposalId}:${decision.proposalRevision}` ||
            !sameAddresses(
              decision.delegationApproval.addresses,
              proposedDelegation.addresses,
            )))
      ) {
        console.error(
          "[formation-consumer] exact approved delegation evidence does not match the proposal:",
          String(decision.proposalId),
        );
        if (dependencies.fulfillments !== undefined) {
          const ids = deriveFormationIds(
            snapshot.proposalId,
            snapshot.revision,
          );
          yield* dependencies.fulfillments.put({
            proposalId: snapshot.proposalId,
            proposalRevision: snapshot.revision,
            expectedChildWorkspaceId: ids.workspaceId,
            expectedInitialWorkId: hasFormationInitialWork(snapshot.proposal)
              ? ids.workId
              : null,
            state: "Blocked",
            typedBlock: "FormationDelegationApprovalEvidenceInvalid",
            lastAttemptAt: event.occurredAt ?? new Date().toISOString(),
            revision: 2,
          });
        }
        continue;
      }
      const parent = yield* dependencies.workspaces.findById(
        snapshot.parentWorkspaceId,
      );
      if (Option.isNone(parent)) {
        console.error(
          "[formation-consumer] unknown parent workspace:",
          String(snapshot.parentWorkspaceId),
        );
        continue;
      }
      const ids = deriveFormationIds(snapshot.proposalId, snapshot.revision);
      const attemptedAt = event.occurredAt ?? new Date().toISOString();
      const fulfillment = (
        state: FormationFulfillmentRecord["state"],
        revision: number,
        typedBlock: string | null = null,
      ): FormationFulfillmentRecord => ({
        proposalId: snapshot.proposalId,
        proposalRevision: snapshot.revision,
        expectedChildWorkspaceId: ids.workspaceId,
        expectedInitialWorkId: hasFormationInitialWork(snapshot.proposal)
          ? ids.workId
          : null,
        state,
        typedBlock,
        lastAttemptAt: attemptedAt,
        revision,
      });
      const recordBoundaryBlocked = () =>
        dependencies.fulfillments === undefined
          ? Effect.void
          : dependencies.fulfillments.put(
              fulfillment(
                "Blocked",
                2,
                "FormationBoundaryOutsideParentCeiling",
              ),
            );

      const anchored = anchorDraftAddressesToParent(
        parent.value,
        snapshot.proposal.resourceBoundaryDraft.addresses,
      );
      if (!anchored.ok) {
        console.error(
          "[formation-consumer] relative resource boundary draft traverses outside parent root:",
          String(snapshot.proposalId),
          anchored.reason,
        );
        yield* recordBoundaryBlocked();
        continue;
      }
      // The gated path re-checks the ceiling at execution time too: the
      // parent boundary may have moved since admission (P6 `03` §2).
      let canonicalBoundarySubsetVerified = false;
      if (dependencies.environment !== undefined) {
        const [resolvedParent, resolvedDraft] = yield* Effect.all(
          [
            dependencies.environment.resolve(
              projectId,
              parent.value.resourceBoundary.addresses,
            ),
            dependencies.environment.resolve(projectId, anchored.addresses),
          ],
          { concurrency: 1 },
        );
        canonicalBoundarySubsetVerified =
          resolvedParent.observedEnvironmentRevision ===
            resolvedDraft.observedEnvironmentRevision &&
          resolvedDraft.regions.every((draftRegion) =>
            resolvedParent.regions.some((parentRegion) =>
              regionContains(
                parentRegion,
                draftRegion,
                resourceRegionComparator,
              ),
            ),
          );
        if (!canonicalBoundarySubsetVerified) {
          console.error(
            "[formation-consumer] canonical resource boundary draft escapes parent boundary:",
            String(snapshot.proposalId),
          );
          yield* recordBoundaryBlocked();
          continue;
        }
      } else if (anchored.parentBaseDir !== undefined) {
        canonicalBoundarySubsetVerified = isAnchoredBoundaryWithinParent(
          parent.value,
          anchored.addresses,
          anchored.parentBaseDir,
        );
        if (!canonicalBoundarySubsetVerified) {
          console.error(
            "[formation-consumer] anchored resource boundary draft escapes parent boundary:",
            String(snapshot.proposalId),
          );
          yield* recordBoundaryBlocked();
          continue;
        }
      }
      const ceilingError = validateCapabilityCeiling({
        parentBoundary: parent.value.resourceBoundary,
        draftBoundary: {
          ...snapshot.proposal.resourceBoundaryDraft,
          addresses: anchored.addresses,
        },
        canonicalBoundarySubsetVerified,
      });
      if (ceilingError !== null) {
        console.error(
          "[formation-consumer] capability ceiling rejected the draft:",
          JSON.stringify(ceilingError).slice(0, 220),
        );
        yield* recordBoundaryBlocked();
        continue;
      }
      const principal = decision.decidedBy as unknown as Principal;
      if (dependencies.fulfillments !== undefined) {
        yield* dependencies.fulfillments.put(
          fulfillment("PendingApplication", 1),
        );
      }
      const create = formationCreatePlan({
        snapshot,
        ids,
        projectId,
        actor: decision.decidedBy,
        principal,
        ...(decision.delegationApproval === undefined
          ? {}
          : { ownershipDelegationApproval: decision.delegationApproval }),
      });
      const createReceipt = yield* dependencies.gateway.execute(
        {
          commandType: "CreateChildWorkspace",
          commandId: ids.createCommandId,
          projectId,
          actor: decision.decidedBy,
          issuedAt: event.occurredAt,
          causationRef: event.eventId,
          payload: create.payload,
        },
        {
          _tag: "System",
          principal,
          causationRef: `formation-consumer:${event.eventId}`,
        },
        create.authority,
      );
      if (createReceipt.resolution._tag !== "Committed") {
        if (dependencies.fulfillments !== undefined) {
          yield* dependencies.fulfillments.put(
            fulfillment(
              "Blocked",
              2,
              JSON.stringify(createReceipt.resolution).slice(0, 300),
            ),
          );
        }
        continue;
      }
      executed.push("CreateChildWorkspace");
      if (dependencies.fulfillments !== undefined) {
        yield* dependencies.fulfillments.put(
          fulfillment("WorkspaceCreated", 2),
        );
      }
      if (decision.delegationApproval !== undefined) {
        if (dependencies.ownershipWrite === undefined) {
          if (dependencies.fulfillments !== undefined) {
            yield* dependencies.fulfillments.put(
              fulfillment(
                "Blocked",
                3,
                "DelegatedOwnershipActivationServiceUnavailable",
              ),
            );
          }
          continue;
        }
        const activated = yield* Effect.match(
          dependencies.ownershipWrite.activateDelegatedOwnership({
            projectId,
            childWorkspaceId: ids.workspaceId,
            childResourceBoundaryRevision:
              create.payload.resourceBoundaryRevision,
            delegationSourceId: decision.delegationApproval.delegationSourceId,
          }),
          {
            onFailure: (error) => {
              const tag =
                typeof error === "object" &&
                error !== null &&
                "_tag" in error &&
                typeof error._tag === "string"
                  ? error._tag
                  : "UnknownActivationFailure";
              console.error(
                "[formation-consumer] delegated resource activation remains pending:",
                String(snapshot.proposalId),
                tag,
              );
              return false;
            },
            onSuccess: () => true,
          },
        );
        if (!activated) continue;
        executed.push("ActivateDelegatedOwnership");
      } else if (
        dependencies.ownershipWrite?.activatePendingWorkspaceResource !==
        undefined
      ) {
        const activatePending =
          dependencies.ownershipWrite.activatePendingWorkspaceResource;
        const createdChild = yield* Effect.match(
          dependencies.workspaces.findById(ids.workspaceId),
          {
            onFailure: () => Option.none(),
            onSuccess: (value) => value,
          },
        );
        if (Option.isSome(createdChild)) {
          yield* Effect.match(
            activatePending(
              projectId,
              ids.workspaceId,
              createdChild.value.resourceBoundaryRevision,
              createdChild.value.resourceBoundary.addresses,
            ),
            {
              onFailure: () => undefined,
              onSuccess: () => undefined,
            },
          );
        }
      }

      const assign = formationAssignPlan({
        snapshot,
        ids,
        projectId,
        actor: decision.decidedBy,
        principal,
      });
      if (assign !== null) {
        const assignReceipt = yield* dependencies.gateway.execute(
          {
            commandType: "AssignWork",
            commandId: ids.assignCommandId,
            projectId,
            actor: decision.decidedBy,
            issuedAt: event.occurredAt,
            causationRef: event.eventId,
            payload: assign.payload,
          },
          {
            _tag: "System",
            principal,
            causationRef: `formation-consumer:${event.eventId}`,
          },
          assign.authority,
        );
        if (assignReceipt.resolution._tag === "Committed") {
          executed.push("AssignWork");
          if (dependencies.fulfillments !== undefined) {
            yield* dependencies.fulfillments.put(fulfillment("Applied", 3));
          }
        } else if (dependencies.fulfillments !== undefined) {
          yield* dependencies.fulfillments.put(
            fulfillment(
              "Blocked",
              3,
              JSON.stringify(assignReceipt.resolution).slice(0, 300),
            ),
          );
        }
      } else {
        const initialPrompt = formationInitialPromptPlan({
          snapshot,
          ids,
          projectId,
        });
        if (initialPrompt !== null) {
          const promptReceipt = yield* dependencies.gateway.execute(
            {
              commandType: "SubmitHumanMessage",
              commandId: ids.initialPromptCommandId,
              projectId,
              actor: initialPrompt.actor,
              issuedAt: event.occurredAt,
              causationRef: event.eventId,
              payload: initialPrompt.payload,
            },
            {
              _tag: "System",
              principal: initialPrompt.principal,
              causationRef: `formation-consumer:${event.eventId}`,
            },
            initialPrompt.authority,
          );
          if (promptReceipt.resolution._tag === "Committed") {
            executed.push("SubmitHumanMessage");
            if (dependencies.fulfillments !== undefined) {
              yield* dependencies.fulfillments.put(fulfillment("Applied", 3));
            }
          } else if (dependencies.fulfillments !== undefined) {
            yield* dependencies.fulfillments.put(
              fulfillment(
                "Blocked",
                3,
                JSON.stringify(promptReceipt.resolution).slice(0, 300),
              ),
            );
          }
        } else if (dependencies.fulfillments !== undefined) {
          yield* dependencies.fulfillments.put(fulfillment("Applied", 3));
        }
      }
    }
    return executed;
  });
