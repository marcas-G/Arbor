import { MessageId, parse, WorkspaceId } from "@arbor/domain";
import type { ToolInvocation } from "@arbor/model-context";
import { Effect } from "effect";
import {
  hasOnlyControlFields,
  invalidControlArguments,
  parseControlField,
  stringList,
} from "./control-decode-shared.js";
import type {
  AgentAction,
  ControlToolDecodeError,
  ControlToolInvocation,
} from "./control-types.js";

type ProposeChildProposal = Extract<
  AgentAction,
  { readonly _tag: "ProposeChildWorkspace" }
>["proposal"];

const decodeProposalResponsibilityScope = (
  toolName: string,
  rawScope: unknown,
): Effect.Effect<
  ProposeChildProposal["responsibilityScope"],
  ControlToolDecodeError
> => {
  if (rawScope === undefined) return Effect.succeed(undefined);
  if (
    typeof rawScope !== "object" ||
    rawScope === null ||
    Array.isArray(rawScope)
  ) {
    return invalidControlArguments(
      toolName,
      "responsibilityScope must be an object",
    );
  }
  const scope = rawScope as Record<string, unknown>;
  const globs = stringList(scope.allowedWriteGlobs);
  if (
    !hasOnlyControlFields(scope, ["allowedWriteGlobs"]) ||
    globs === null ||
    globs.length === 0 ||
    globs.length > 64 ||
    globs.some((glob) => glob.trim().length === 0 || glob.length > 512)
  ) {
    return invalidControlArguments(
      toolName,
      "responsibilityScope.allowedWriteGlobs must contain 1 to 64 non-empty glob strings",
    );
  }
  return Effect.succeed({
    allowedWriteGlobs: globs.map((glob) => glob.trim()),
  });
};

const decodeProposalFormationDepthHint = (
  toolName: string,
  rawHint: unknown,
): Effect.Effect<
  ProposeChildProposal["formationDepthHint"],
  ControlToolDecodeError
> => {
  if (rawHint === undefined) return Effect.succeed(undefined);
  if (rawHint !== "Single" && rawHint !== "Recursive") {
    return invalidControlArguments(
      toolName,
      'formationDepthHint must be "Single" or "Recursive"',
    );
  }
  return Effect.succeed(rawHint);
};

const decodeProposalPlannedSubdivisions = (
  toolName: string,
  rawSubdivisions: unknown,
): Effect.Effect<
  ProposeChildProposal["plannedSubdivisions"],
  ControlToolDecodeError
> => {
  if (rawSubdivisions === undefined) return Effect.succeed(undefined);
  const subdivisions = stringList(rawSubdivisions);
  if (
    subdivisions === null ||
    subdivisions.length > 8 ||
    subdivisions.some((item) => item.trim().length === 0 || item.length > 160)
  ) {
    return invalidControlArguments(
      toolName,
      "plannedSubdivisions must be an array of at most 8 non-empty short labels",
    );
  }
  return Effect.succeed(subdivisions.map((item) => item.trim()));
};

const decodeProposalSupersedesIds = (
  toolName: string,
  rawIds: unknown,
): Effect.Effect<
  ProposeChildProposal["supersedesProposalIds"],
  ControlToolDecodeError
> => {
  if (rawIds === undefined) return Effect.succeed(undefined);
  const ids = stringList(rawIds);
  if (ids === null || ids.length > 8) {
    return invalidControlArguments(
      toolName,
      "supersedesProposalIds must be an array of at most 8 proposal IDs (fpr_...)",
    );
  }
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    const trimmed = raw.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > 128 ||
      !trimmed.startsWith("fpr_") ||
      trimmed.length <= 4
    ) {
      return invalidControlArguments(
        toolName,
        'supersedesProposalIds entries must be non-empty "fpr_..." proposal IDs of at most 128 characters',
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      deduped.push(trimmed);
    }
  }
  return Effect.succeed(deduped.length > 0 ? deduped : undefined);
};

const decodeProposalInitialWork = (
  toolName: string,
  rawWork: unknown,
): Effect.Effect<
  ProposeChildProposal["initialWork"],
  ControlToolDecodeError
> => {
  if (rawWork === undefined) return Effect.succeed(undefined);
  const work =
    typeof rawWork === "object" && rawWork !== null && !Array.isArray(rawWork)
      ? (rawWork as Record<string, unknown>)
      : null;
  const constraints = work === null ? null : stringList(work.constraints);
  if (
    work === null ||
    !hasOnlyControlFields(work, [
      "objective",
      "why",
      "constraints",
      "completionExpectation",
      "verificationMission",
    ]) ||
    typeof work.objective !== "string" ||
    work.objective.length === 0 ||
    typeof work.why !== "string" ||
    work.why.length === 0 ||
    constraints === null ||
    typeof work.completionExpectation !== "string" ||
    work.completionExpectation.length === 0
  ) {
    return invalidControlArguments(
      toolName,
      "initialWork must carry objective, why, constraints, completionExpectation, verificationMission",
    );
  }
  const mission =
    typeof work.verificationMission === "object" &&
    work.verificationMission !== null &&
    !Array.isArray(work.verificationMission)
      ? (work.verificationMission as Record<string, unknown>)
      : null;
  const riskRequirements =
    mission === null ? null : stringList(mission.riskRequirements);
  const rawCriteria = mission?.criteria;
  if (
    mission === null ||
    !hasOnlyControlFields(mission, ["goal", "criteria", "riskRequirements"]) ||
    typeof mission.goal !== "string" ||
    mission.goal.length === 0 ||
    riskRequirements === null ||
    !Array.isArray(rawCriteria) ||
    rawCriteria.length === 0 ||
    rawCriteria.some(
      (criterion) =>
        typeof criterion !== "object" ||
        criterion === null ||
        Array.isArray(criterion) ||
        !hasOnlyControlFields(criterion as Record<string, unknown>, [
          "criterionId",
          "requirement",
          "required",
        ]) ||
        typeof (criterion as Record<string, unknown>).criterionId !==
          "string" ||
        ((criterion as Record<string, unknown>).criterionId as string)
          .length === 0 ||
        typeof (criterion as Record<string, unknown>).requirement !==
          "string" ||
        ((criterion as Record<string, unknown>).requirement as string)
          .length === 0 ||
        typeof (criterion as Record<string, unknown>).required !== "boolean",
    ) ||
    !rawCriteria.some(
      (criterion) => (criterion as Record<string, unknown>).required === true,
    )
  ) {
    return invalidControlArguments(
      toolName,
      "verificationMission must carry a non-empty goal, at least one required criterion, and riskRequirements",
    );
  }
  const criteria = rawCriteria.map(
    (criterion) =>
      criterion as {
        readonly criterionId: string;
        readonly requirement: string;
        readonly required: boolean;
      },
  );
  return Effect.succeed({
    objective: work.objective,
    why: work.why,
    constraints,
    completionExpectation: work.completionExpectation,
    verificationMission: {
      goal: mission.goal,
      criteria,
      riskRequirements,
    },
  });
};

export const decodeChildWorkspaceProposal = (
  invocation: ToolInvocation,
  object: Record<string, unknown>,
): Effect.Effect<ProposeChildProposal, ControlToolDecodeError> =>
  Effect.gen(function* () {
    if (
      !hasOnlyControlFields(object, [
        "name",
        "rationale",
        "responsibilityDraft",
        "resourceBoundaryDraft",
        "responsibilityScope",
        "resourceOwnershipDelegation",
        "initialPrompt",
        "requireVerification",
        "initialWork",
        "formationDepthHint",
        "plannedSubdivisions",
        "supersedesProposalIds",
      ]) ||
      typeof object.name !== "string" ||
      object.name.length === 0 ||
      typeof object.rationale !== "string" ||
      object.rationale.length === 0
    ) {
      return yield* invalidControlArguments(
        invocation.toolName,
        "invalid ProposeChildWorkspace arguments",
      );
    }
    const draft =
      typeof object.responsibilityDraft === "object" &&
      object.responsibilityDraft !== null &&
      !Array.isArray(object.responsibilityDraft)
        ? (object.responsibilityDraft as Record<string, unknown>)
        : null;
    if (
      draft === null ||
      !hasOnlyControlFields(draft, [
        "purpose",
        "ownedResponsibilities",
        "obligations",
        "includes",
        "excludes",
        "interfaces",
      ]) ||
      typeof draft.purpose !== "string" ||
      draft.purpose.length === 0
    ) {
      return yield* invalidControlArguments(
        invocation.toolName,
        "responsibilityDraft must carry a non-empty purpose and closed fields",
      );
    }
    const listOr = (key: string): ReadonlyArray<string> | null =>
      draft[key] === undefined ? [] : stringList(draft[key]);
    const owned = listOr("ownedResponsibilities");
    const obligations = listOr("obligations");
    const includes = listOr("includes");
    const excludes = listOr("excludes");
    const interfaces = listOr("interfaces");
    if (
      owned === null ||
      obligations === null ||
      includes === null ||
      excludes === null ||
      interfaces === null
    ) {
      return yield* invalidControlArguments(
        invocation.toolName,
        "responsibilityDraft lists must be string arrays",
      );
    }
    const boundary =
      typeof object.resourceBoundaryDraft === "object" &&
      object.resourceBoundaryDraft !== null &&
      !Array.isArray(object.resourceBoundaryDraft)
        ? (object.resourceBoundaryDraft as Record<string, unknown>)
        : null;
    if (boundary === null || !hasOnlyControlFields(boundary, ["addresses"])) {
      return yield* invalidControlArguments(
        invocation.toolName,
        "resourceBoundaryDraft must carry addresses",
      );
    }
    const rawAddresses = boundary.addresses;
    if (
      !Array.isArray(rawAddresses) ||
      rawAddresses.length === 0 ||
      rawAddresses.some(
        (item) =>
          typeof item !== "object" ||
          item === null ||
          Array.isArray(item) ||
          !hasOnlyControlFields(item as Record<string, unknown>, [
            "_tag",
            "path",
          ]) ||
          ((item as Record<string, unknown>)._tag !== "FileTree" &&
            (item as Record<string, unknown>)._tag !== "GitWorktree") ||
          typeof (item as Record<string, unknown>).path !== "string" ||
          ((item as Record<string, unknown>).path as string).length === 0,
      )
    ) {
      return yield* invalidControlArguments(
        invocation.toolName,
        "resource addresses must be FileTree/GitWorktree with a path",
      );
    }
    const addresses = rawAddresses.map(
      (item) =>
        item as {
          readonly _tag: "FileTree" | "GitWorktree";
          readonly path: string;
        },
    );
    const responsibilityScope = yield* decodeProposalResponsibilityScope(
      invocation.toolName,
      object.responsibilityScope,
    );
    const formationDepthHint = yield* decodeProposalFormationDepthHint(
      invocation.toolName,
      object.formationDepthHint,
    );
    const plannedSubdivisions = yield* decodeProposalPlannedSubdivisions(
      invocation.toolName,
      object.plannedSubdivisions,
    );
    const supersedesProposalIds = yield* decodeProposalSupersedesIds(
      invocation.toolName,
      object.supersedesProposalIds,
    );
    let resourceOwnershipDelegation:
      | { readonly addresses: ReadonlyArray<(typeof addresses)[number]> }
      | undefined;
    if (object.resourceOwnershipDelegation !== undefined) {
      const rawDelegation = object.resourceOwnershipDelegation;
      if (
        typeof rawDelegation !== "object" ||
        rawDelegation === null ||
        Array.isArray(rawDelegation)
      ) {
        return yield* invalidControlArguments(
          invocation.toolName,
          "resourceOwnershipDelegation must be an object",
        );
      }
      const delegation = rawDelegation as Record<string, unknown>;
      if (
        !hasOnlyControlFields(delegation, ["addresses"]) ||
        !Array.isArray(delegation.addresses) ||
        delegation.addresses.length === 0 ||
        delegation.addresses.length > 16
      ) {
        return yield* invalidControlArguments(
          invocation.toolName,
          "resourceOwnershipDelegation.addresses must contain 1 to 16 approved boundary addresses",
        );
      }
      const identity = (item: unknown): string | null => {
        if (typeof item !== "object" || item === null || Array.isArray(item))
          return null;
        const value = item as Record<string, unknown>;
        return value._tag === "FileTree" || value._tag === "GitWorktree"
          ? typeof value.path === "string" && value.path.length <= 4096
            ? `${value._tag}:${value.path}`
            : null
          : null;
      };
      const delegatedIdentities = delegation.addresses.map(identity);
      if (
        delegatedIdentities.some((value) => value === null) ||
        new Set(delegatedIdentities).size !== delegatedIdentities.length
      ) {
        return yield* invalidControlArguments(
          invocation.toolName,
          "ownership delegation must contain unique bounded addresses; canonical boundary containment is enforced during activation",
        );
      }
      resourceOwnershipDelegation = {
        addresses: delegation.addresses as ReadonlyArray<
          (typeof addresses)[number]
        >,
      };
    }
    let initialPrompt: string | undefined;
    if (object.initialPrompt !== undefined) {
      if (
        typeof object.initialPrompt !== "string" ||
        object.initialPrompt.trim().length === 0 ||
        object.initialPrompt.length > 8192
      ) {
        return yield* invalidControlArguments(
          invocation.toolName,
          "initialPrompt must be a non-empty string of at most 8192 characters",
        );
      }
      initialPrompt = object.initialPrompt;
    }
    let requireVerification: boolean | undefined;
    if (object.requireVerification !== undefined) {
      if (typeof object.requireVerification !== "boolean") {
        return yield* invalidControlArguments(
          invocation.toolName,
          "requireVerification must be a boolean",
        );
      }
      requireVerification = object.requireVerification;
    }
    const initialWork = yield* decodeProposalInitialWork(
      invocation.toolName,
      object.initialWork,
    );
    return {
      name: object.name,
      rationale: object.rationale,
      responsibilityDraft: {
        purpose: draft.purpose,
        ownedResponsibilities: owned,
        obligations,
        includes,
        excludes,
        interfaces,
      },
      resourceBoundaryDraft: { addresses },
      ...(responsibilityScope === undefined ? {} : { responsibilityScope }),
      ...(resourceOwnershipDelegation === undefined
        ? {}
        : { resourceOwnershipDelegation }),
      ...(initialPrompt === undefined ? {} : { initialPrompt }),
      ...(requireVerification === undefined ? {} : { requireVerification }),
      ...(initialWork === undefined ? {} : { initialWork }),
      ...(formationDepthHint === undefined ? {} : { formationDepthHint }),
      ...(plannedSubdivisions === undefined ? {} : { plannedSubdivisions }),
      ...(supersedesProposalIds === undefined ? {} : { supersedesProposalIds }),
    };
  });

export const decodeSendMessageControl = (
  invocation: ToolInvocation,
  object: Record<string, unknown>,
): Effect.Effect<ControlToolInvocation, ControlToolDecodeError> =>
  Effect.gen(function* () {
    const kind = object.kind;
    const body = object.body;
    if (
      !hasOnlyControlFields(object, [
        "kind",
        "body",
        "recipientWorkspaceId",
        "queryMessageId",
      ]) ||
      (kind !== "Query" &&
        kind !== "Reply" &&
        kind !== "Report" &&
        kind !== "DecisionRequest") ||
      typeof body !== "string" ||
      body.length === 0
    ) {
      return yield* invalidControlArguments(
        invocation.toolName,
        "invalid SendMessage arguments",
      );
    }
    if (
      kind === "Query" &&
      (typeof object.recipientWorkspaceId !== "string" ||
        object.recipientWorkspaceId.length === 0)
    ) {
      return yield* invalidControlArguments(
        invocation.toolName,
        "Query requires recipientWorkspaceId",
      );
    }
    const recipientWorkspaceId =
      object.recipientWorkspaceId === undefined
        ? undefined
        : parseControlField(
            invocation.toolName,
            parse(WorkspaceId),
            object.recipientWorkspaceId,
          );
    const queryMessageId =
      object.queryMessageId === undefined
        ? undefined
        : parseControlField(
            invocation.toolName,
            parse(MessageId),
            object.queryMessageId,
          );
    if (
      (object.recipientWorkspaceId !== undefined &&
        recipientWorkspaceId === null) ||
      (object.queryMessageId !== undefined && queryMessageId === null)
    ) {
      return yield* invalidControlArguments(
        invocation.toolName,
        "target identity is malformed",
      );
    }
    return {
      invocation,
      action: {
        _tag: "SendMessage",
        kind,
        body,
        ...(recipientWorkspaceId !== undefined && recipientWorkspaceId !== null
          ? { recipientWorkspaceId }
          : {}),
        ...(queryMessageId !== undefined && queryMessageId !== null
          ? { queryMessageId }
          : {}),
      },
    };
  });

export const decodeProposeChildWorkspaceControl = (
  invocation: ToolInvocation,
  object: Record<string, unknown>,
): Effect.Effect<ControlToolInvocation, ControlToolDecodeError> =>
  Effect.gen(function* () {
    const proposal = yield* decodeChildWorkspaceProposal(invocation, object);
    return {
      invocation,
      action: {
        _tag: "ProposeChildWorkspace",
        proposal,
      },
    };
  });
