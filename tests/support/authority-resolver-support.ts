import { join } from "node:path";
import { Effect, Layer } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  layer,
  PermissionGrantRepositoryLive,
  TransactionPortLive,
} from "../../adapters/persistence-sqlite/src/index.js";
import {
  type AuthorityDecisionInput,
  AuthorityResolverPort,
  AuthorityResolverPortLive,
  type InvocationDecisionInput,
} from "../../packages/application/src/authority-resolver.js";
import {
  Actor,
  CommandId,
  type CommandSubmissionContext,
  ExecutionId,
  makeProjectPolicy,
  type PermissionGrant,
  PermissionGrantId,
  type PermissionGrantLifecycle,
  Principal,
  ProjectId,
  parse,
  SemanticRequestFingerprint,
  type VerificationId,
  type WorkId,
  WorkspaceId,
} from "../../packages/domain/dist/index.js";
import type {
  PermissionGrantRepository,
  TransactionPort,
} from "../../packages/ports/src/index.js";

export const repoRoot = join(import.meta.dirname, "../..");

export const HUMAN = parse(Principal)("user:governance");
export const AGENT = parse(Principal)("agent:worker");
export const OTHER_AGENT = parse(Principal)("agent:other");
export const PROJECT = parse(ProjectId)(
  "prj_018f2b3c-4d5e-7abc-8def-0123456789c1",
);
export const WORKSPACE = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const OTHER_WORKSPACE = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789a2",
);
export const EXECUTION = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789b1",
);
export const COMMAND = parse(CommandId)(
  "cmd_018f2b3c-4d5e-7abc-8def-0123456789d1",
);
export const OTHER_COMMAND = parse(CommandId)(
  "cmd_018f2b3c-4d5e-7abc-8def-0123456789d2",
);
export const FINGERPRINT = parse(SemanticRequestFingerprint)(
  "fp-authority-resolver",
);
export const OTHER_FINGERPRINT = parse(SemanticRequestFingerprint)(
  "fp-authority-resolver-other",
);
export const GRANT = parse(PermissionGrantId)(
  "pgr_018f2b3c-4d5e-7abc-8def-0123456789e1",
);
export const ACTOR = parse(Actor)("agent:worker");
export const ISSUED_AT = "2026-09-22T00:00:00.000Z";

export const makeGrant = (
  scope: string,
  state: PermissionGrantLifecycle = "Active",
): PermissionGrant => {
  const [capability = scope, target] = scope.split("@", 2);
  return {
    permissionGrantId: GRANT,
    scope,
    issuer: HUMAN,
    lifetime: "PT1H",
    subject: { _tag: "WorkspaceAgent", workspaceId: WORKSPACE },
    capability,
    target: target ?? null,
    validFrom: "2026-09-21T00:00:00.000Z",
    expiresAt: "2026-09-23T00:00:00.000Z",
    revision: 0,
    state,
  };
};

export const externalContext = (
  principal: Principal,
): CommandSubmissionContext => ({
  _tag: "External",
  principal,
});

export const decisionInput = (
  overrides: Partial<AuthorityDecisionInput> = {},
): AuthorityDecisionInput => ({
  principal: AGENT,
  submissionContext: externalContext(AGENT),
  envelope: {
    commandType: "AssignWork",
    commandId: COMMAND,
    projectId: PROJECT,
    actor: ACTOR,
    issuedAt: ISSUED_AT,
    payload: { workspaceId: WORKSPACE },
  },
  semanticRequestFingerprint: FINGERPRINT,
  canonicalFacts: {
    projectId: PROJECT,
    workspace: {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      parentWorkspaceId: null,
    },
  },
  grants: [],
  governance: { authenticatedHumans: [], directParentOf: [] },
  policy: makeProjectPolicy({}),
  ...overrides,
});

export const invocationInput = (
  overrides: Partial<InvocationDecisionInput> = {},
): InvocationDecisionInput => ({
  principal: AGENT,
  workspaceId: WORKSPACE,
  executionId: EXECUTION,
  intent: {
    toolName: "read-file",
    toolVersion: "1",
    argumentsJson: JSON.stringify({ path: "a.txt" }),
    actionDigest: "action-digest-1",
    requestedCapabilities: ["fs.read"],
    resolvedRegions: ["filesystem"],
  },
  controlBasisDigest: "control-basis-1",
  grants: [makeGrant("fs.read")],
  governance: { authenticatedHumans: [], directParentOf: [] },
  policy: makeProjectPolicy({ delegationCeiling: 2, authorityTtlSeconds: 600 }),
  delegationDepth: 0,
  now: ISSUED_AT,
  ...overrides,
});

export const resolveFact = (input: AuthorityDecisionInput) =>
  Effect.gen(function* () {
    const resolver = yield* AuthorityResolverPort;
    return yield* resolver.resolve(input);
  });

export const resolveError = (input: AuthorityDecisionInput) =>
  Effect.flip(resolveFact(input));

export const runResolver = <A>(
  program: Effect.Effect<A, unknown, AuthorityResolverPort>,
): Promise<A> =>
  Effect.runPromise(Effect.provide(program, AuthorityResolverPortLive));

export type AppServices =
  | SqlClient
  | TransactionPort
  | PermissionGrantRepository;

export const makeApp = (): Layer.Layer<AppServices> => {
  const base = layer({ filename: ":memory:" });
  return Layer.mergeAll(
    base,
    Layer.provide(TransactionPortLive, base),
    Layer.provide(PermissionGrantRepositoryLive, base),
  ) as Layer.Layer<AppServices>;
};

export const run = <A>(
  program: Effect.Effect<A, unknown, AppServices>,
): Promise<A> =>
  Effect.runPromise(Effect.scoped(Effect.provide(program, makeApp())));

export const retryAuthorityInput = (
  principal: Principal,
  ownerWorkspaceId: WorkspaceId,
  overrides: Partial<AuthorityDecisionInput> = {},
): AuthorityDecisionInput => ({
  ...decisionInput(),
  principal,
  submissionContext: externalContext(principal),
  envelope: {
    commandType: "RetryVerification",
    commandId: COMMAND,
    projectId: PROJECT,
    actor: ACTOR,
    issuedAt: ISSUED_AT,
    payload: {
      workId: "wrk_018f2b3c-4d5e-7abc-8def-0123456789b2" as WorkId,
      verificationId:
        "ver_018f2b3c-4d5e-7abc-8def-0123456789b3" as VerificationId,
      expectedWorkRevision: 3,
      summaryContent: "reason",
      successorVerificationId:
        "ver_018f2b3c-4d5e-7abc-8def-0123456789b4" as VerificationId,
      verifierExecutionId: EXECUTION,
    },
  },
  canonicalFacts: {
    projectId: PROJECT,
    project: { rootWorkspaceId: WORKSPACE },
    work: {
      workId: "wrk_018f2b3c-4d5e-7abc-8def-0123456789b2",
      projectId: PROJECT,
      workspaceId: ownerWorkspaceId,
      lifecycle: "Open",
      revision: 3,
    },
    retryVerification: {
      verificationId:
        "ver_018f2b3c-4d5e-7abc-8def-0123456789b3" as VerificationId,
      workId: "wrk_018f2b3c-4d5e-7abc-8def-0123456789b2" as WorkId,
      targetWorkRevision: 3,
      state: "Open",
      ownerWorkspaceId,
      verifierExecutions: [
        {
          executionId: EXECUTION,
          projectId: PROJECT,
          workspaceId: ownerWorkspaceId,
          status: "Settled",
          executionBound: true,
          boundToVerification: true,
        },
      ],
    },
  },
  ...overrides,
});
