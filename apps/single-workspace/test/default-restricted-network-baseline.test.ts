import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AuthorityResolverPort,
  CommandGateway,
  CommandHandlerRegistry,
  decodeExternalCommand,
  resolveCurrentWorkspaceSandboxAuthorization,
  semanticRequestFingerprint,
} from "@arbor/application";
import {
  Actor,
  CommandId,
  type CommandReceipt,
  type CommandSubmissionContext,
  ExecutionId,
  effectiveWorkspaceSshAgentForwarding,
  type NetworkPolicyV1,
  networkBrokerControlsV2ForMode,
  Principal,
  ProjectId,
  parse,
  SessionId,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import {
  ActionApprovalStore,
  Clock,
  TransactionPort,
  WorkspacePermissionStore,
  WorkspaceRepository,
  WorkspaceSandboxAuthorizationStore,
} from "@arbor/ports";
import { buildBwrapPlan } from "@arbor/sandbox-native-posix";
import { Effect, ManagedRuntime, Option } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  type CurrentSchemaTestDatabaseFactory,
  createCurrentSchemaTestDatabaseFactory,
} from "../../../tests/support/schema44-database.js";
import { buildSingleWorkspaceLayer } from "../src/index.js";
import { makeProjectResourceProfilePort } from "../src/settings/project-resource-profiles.js";
import { makeFallibleRepositoryInputsLoader } from "../src/transport/composition/repository-inputs-loader.js";
import { createDomainEgressCoordinator } from "../src/transport/domain-egress-coordinator.js";
import { openNetworkProxyBrokerV2 } from "../src/transport/network-proxy-broker-v2.js";
import {
  createMockConnectSocket,
  sendProxyRaw,
} from "./controlled-network-domain-approvals-support.js";

const projectId = parse(ProjectId)("prj_01960000-0000-7000-8000-000000004241");
const rootId = parse(WorkspaceId)("ws_01960000-0000-7000-8000-000000004242");
const childId = parse(WorkspaceId)("ws_01960000-0000-7000-8000-000000004243");
const rootSessionId = parse(SessionId)(
  "ses_01960000-0000-7000-8000-000000004244",
);
const childSessionId = parse(SessionId)(
  "ses_01960000-0000-7000-8000-000000004245",
);
const humanPrincipal = parse(Principal)("user:local");
const humanActor = parse(Actor)("user:local");
const governance = {
  authenticatedHumans: [humanPrincipal],
  directParentOf: [],
};
const humanContext: CommandSubmissionContext = {
  _tag: "External",
  principal: humanPrincipal,
};

let seq = 1;
const nextCmdId = () =>
  parse(CommandId)(
    `cmd_01960000-0000-7000-8000-${String(seq++).padStart(12, "0")}`,
  );

const tempDirs: string[] = [];
const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

describe("V4-S1 default Restricted network baseline (#424 / INV-12 / S0.4)", () => {
  let dbFactory: CurrentSchemaTestDatabaseFactory;

  beforeAll(async () => {
    dbFactory = await createCurrentSchemaTestDatabaseFactory();
  }, 120_000);

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  afterAll(() => {
    dbFactory?.cleanup();
  });

  it("initializes CreateProject and CreateChildWorkspace with WorkspaceWrite × Restricted (sshAgentForwarding=false) and requires explicit Human grant for Enabled", async () => {
    const dbFixture = dbFactory.create();
    const repoDir = makeTempDir("arbor-default-restricted-repo-");
    const appLayer = buildSingleWorkspaceLayer({
      databaseFile: dbFixture.databaseFilename,
      governance,
      processExecutionMode: "NativeOsSupportedOnly",
      nativeOsSupportedTupleAvailable: true,
      projectResourceProfiles: makeProjectResourceProfilePort([
        {
          resourceProfileRef: "project-root",
          version: "1",
          displayName: "Project Root",
          directory: repoDir,
        },
      ]),
    });
    const runtime = ManagedRuntime.make(appLayer);
    const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      runtime.runPromise(effect as never) as Promise<A>;

    const submit = async (
      commandType: string,
      payload: Record<string, unknown>,
      options?: {
        readonly skipExternalDecode?: boolean;
        readonly explicitAuthority?:
          | {
              readonly _tag: "CreateChildWorkspaceAuthority";
              readonly parentWorkspaceId: WorkspaceId;
            }
          | {
              readonly _tag: "WorkspaceSandboxAuthorizationAuthority";
              readonly workspaceId: WorkspaceId;
              readonly commandKind: "AuthorizeWorkspaceSandbox";
              readonly source: {
                readonly kind: "Parent";
                readonly parentWorkspaceId: WorkspaceId;
                readonly parentAuthorizationRevision: number;
                readonly parentExecutionId: ExecutionId;
              };
            };
      },
    ): Promise<CommandReceipt<unknown, unknown>> =>
      run(
        Effect.gen(function* () {
          const clock = yield* Clock;
          const resolver = yield* AuthorityResolverPort;
          const gateway = yield* CommandGateway;
          const registry = yield* CommandHandlerRegistry;
          const loadInputs =
            yield* makeFallibleRepositoryInputsLoader(governance);
          const issuedAt = yield* clock.now();
          const handler = Option.getOrThrow(registry.lookup(commandType));
          const envelope = {
            commandId: nextCmdId(),
            commandType,
            projectId,
            actor: humanActor,
            issuedAt,
            payload,
          };
          if (options?.skipExternalDecode !== true) {
            const decoded = decodeExternalCommand({
              ...envelope,
              actor: String(humanActor),
            });
            if (!decoded.ok) {
              throw new Error(`Decode failed: ${JSON.stringify(decoded)}`);
            }
          }
          const fingerprint = semanticRequestFingerprint({
            commandType: commandType as never,
            projectId,
            actor: humanActor,
            schemaVersion: handler.schemaVersion,
            payload,
          });
          if (options?.explicitAuthority !== undefined) {
            return yield* gateway.execute(envelope as never, humanContext, {
              ...options.explicitAuthority,
              principal: humanPrincipal,
              commandId: envelope.commandId,
              semanticRequestFingerprint: fingerprint,
              projectId,
            } as never);
          }
          const loaded = yield* loadInputs(envelope as never);
          const authority = yield* resolver.resolve({
            envelope: envelope as never,
            principal: humanPrincipal,
            submissionContext: humanContext,
            semanticRequestFingerprint: fingerprint,
            canonicalFacts: loaded.canonicalFacts,
            grants: loaded.grants,
            governance: loaded.governance,
            policy: loaded.policy,
          });
          return yield* gateway.execute(
            envelope as never,
            humanContext,
            authority,
          );
        }),
      );

    try {
      const createProjectReceipt = await submit("CreateProject", {
        name: "Default Restricted Project",
        revision: 0,
        rootWorkspaceId: rootId,
        projectPolicy: {},
        projectPolicyRevision: 0,
        defaultConfiguration: {},
        environmentRef: "env:local",
        rootWorkspace: {
          name: "Root",
          responsibilityDefinition: {
            purpose: "Own repo",
            ownedResponsibilities: ["Maintain repository"],
            obligations: [],
            includes: ["src/**"],
            excludes: [],
            interfaces: [],
          },
          responsibilityRevision: 0,
          resourceSelection: {
            _tag: "Profile",
            resourceProfileRef: "project-root",
            version: "1",
          },
          agentBinding: {
            _tag: "ResponsibilityBoundAgentBinding",
            workspaceId: rootId,
          },
          workspacePolicy: {},
          workspacePolicyRevision: 0,
          revision: 0,
        },
        primarySession: {
          sessionId: rootSessionId,
          contextEpoch: 0,
        },
      });
      if (createProjectReceipt.resolution._tag !== "Committed") {
        throw new Error(
          `CreateProject rejected: ${JSON.stringify(createProjectReceipt)}`,
        );
      }

      const resolveAuth = (wsId: WorkspaceId) =>
        run(
          Effect.gen(function* () {
            const tx = yield* TransactionPort;
            const workspaces = yield* WorkspaceRepository;
            const authorizations = yield* WorkspaceSandboxAuthorizationStore;
            const clock = yield* Clock;
            const now = yield* clock.now();
            return yield* tx.transact(
              resolveCurrentWorkspaceSandboxAuthorization(
                { workspaces, authorizations },
                { projectId, workspaceId: wsId, now },
              ),
            );
          }),
        );

      const rootAuth = await resolveAuth(rootId);
      expect(rootAuth._tag).toBe("Authorized");
      if (rootAuth._tag !== "Authorized") throw new Error("root unauthorized");
      expect(rootAuth.authorization.origin).toEqual({
        kind: "SystemInitialization",
      });
      expect(rootAuth.authorization.profile).toBe("WorkspaceWrite");
      expect(rootAuth.authorization.providerId).toBe("linux-bwrap");
      expect(rootAuth.authorization.networkPolicy).toEqual({
        version: 1,
        mode: "Restricted",
        destinations: [],
      });
      expect(effectiveWorkspaceSshAgentForwarding(rootAuth.authorization)).toBe(
        false,
      );

      // Child workspace also initializes with WorkspaceWrite × Restricted
      const createChildReceipt = await submit(
        "CreateChildWorkspace",
        {
          workspaceId: childId,
          parentWorkspaceId: rootId,
          name: "Child",
          responsibilityDefinition: {
            purpose: "Implement feature",
            ownedResponsibilities: ["Build feature"],
            obligations: [],
            includes: ["src/feature/**"],
            excludes: [],
            interfaces: [],
          },
          responsibilityRevision: 0,
          resourceBoundary: {
            basisResponsibilityRevision: 0,
            addresses: [],
          },
          resourceBoundaryRevision: 0,
          agentBinding: {
            _tag: "ResponsibilityBoundAgentBinding",
            workspaceId: childId,
          },
          workspacePolicy: {},
          workspacePolicyRevision: 0,
          revision: 0,
          primarySession: {
            sessionId: childSessionId,
            contextEpoch: 0,
          },
        },
        {
          skipExternalDecode: true,
          explicitAuthority: {
            _tag: "CreateChildWorkspaceAuthority",
            parentWorkspaceId: rootId,
          },
        },
      );
      if (createChildReceipt.resolution._tag !== "Committed") {
        throw new Error(
          `CreateChildWorkspace rejected: ${JSON.stringify(createChildReceipt)}`,
        );
      }

      const childAuth = await resolveAuth(childId);
      expect(childAuth._tag).toBe("Authorized");
      if (childAuth._tag !== "Authorized") {
        throw new Error("child unauthorized");
      }
      expect(childAuth.authorization.origin).toEqual({
        kind: "SystemInitialization",
      });
      expect(childAuth.authorization.networkPolicy).toEqual({
        version: 1,
        mode: "Restricted",
        destinations: [],
      });
      expect(
        effectiveWorkspaceSshAgentForwarding(childAuth.authorization),
      ).toBe(false);

      // Verify INV-12 / S0.4 enforcement against the exact default networkPolicy:
      // blocks host loopback, RFC1918 private network, cloud metadata, and HTTP :80
      // while allowing preset HTTPS :443.
      const defaultPolicy: NetworkPolicyV1 =
        rootAuth.authorization.networkPolicy;
      const services = await run(
        Effect.gen(function* () {
          return {
            tx: yield* TransactionPort,
            actionApprovals: yield* ActionApprovalStore,
            workspacePermissions: yield* WorkspacePermissionStore,
          };
        }),
      );
      const coordinator = createDomainEgressCoordinator({
        tx: services.tx,
        actionApprovals: services.actionApprovals,
        workspacePermissions: services.workspacePermissions,
      });
      const broker = await openNetworkProxyBrokerV2(defaultPolicy, {
        upstreamProxy: null,
        resolveAll: async (host) => {
          if (host === "loopback.test") return ["127.0.0.1"];
          if (host === "private.test") return ["10.0.0.12"];
          if (host === "metadata.test") return ["169.254.169.254"];
          return ["104.16.25.34"];
        },
        connect: () => createMockConnectSocket("HTTPS-OK") as never,
        authorizeConnect: ({ hostname, port, signal }) =>
          coordinator.authorize({
            projectId,
            workspaceId: rootId,
            executionId: null,
            hostname,
            port,
            initiator: "sandbox-proxy",
            networkPolicy: defaultPolicy,
            signal,
          }),
      });
      try {
        // Preset public HTTPS :443 passes
        expect(
          await sendProxyRaw(
            broker.socketPath,
            "CONNECT registry.npmjs.org:443 HTTP/1.1\r\nHost: registry.npmjs.org:443\r\n\r\n",
          ),
        ).toContain("200 Connection Established");

        // Plaintext HTTP :80 denied (even for preset domain)
        expect(
          await sendProxyRaw(
            broker.socketPath,
            "GET http://registry.npmjs.org/effect HTTP/1.1\r\nHost: registry.npmjs.org\r\n\r\n",
          ),
        ).toContain("403 Forbidden");

        // Host loopback, RFC1918 private IP, and cloud metadata denied
        for (const blockedTarget of [
          "127.0.0.1:443",
          "localhost:443",
          "10.0.0.1:443",
          "192.168.1.1:443",
          "169.254.169.254:443",
        ]) {
          expect(
            await sendProxyRaw(
              broker.socketPath,
              `CONNECT ${blockedTarget} HTTP/1.1\r\nHost: ${blockedTarget}\r\n\r\n`,
            ),
          ).toContain("403 Forbidden");
        }
        // Verify bwrap plan for the default Restricted policy enforces --unshare-net
        // and mounts the real V2 broker socket without host network access.
        const wsDir = realpathSync.native(
          makeTempDir("arbor-bwrap-default-restricted-"),
        );
        const toolPath = join(wsDir, "tool");
        writeFileSync(toolPath, "#!/bin/sh\nexit 0\n");
        const plan = buildBwrapPlan({
          policy: {
            kind: "OsEnforcedProcessPolicyV2",
            profile: "WorkspaceWrite",
            providerId: "linux-bwrap",
            providerVersion: "test",
            capabilityRevision: "1",
            boundary: "OsEnforced",
            executionId: parse(ExecutionId)(
              "exe_01960000-0000-7000-8000-000000004249",
            ),
            episodeBinding: {
              _tag: "WorkEpisode",
              workId: parse(WorkId)("wrk_01960000-0000-7000-8000-000000004248"),
              targetWorkRevision: parse(WorkRevision)(1),
            },
            sandboxHandleId: "sbx_default_restricted",
            policyRevision: 1,
            enforcementRuleSetDigest: "a".repeat(64),
            qualificationEvidenceRef: `blob:sha256:${"b".repeat(64)}`,
            policyDigest: "c".repeat(64),
            admittedMounts: [
              { ref: "workspace", rootPath: wsDir, access: "ReadWrite" },
            ],
            networkPolicy: defaultPolicy,
            networkBrokerControls: networkBrokerControlsV2ForMode("Restricted"),
            environmentAllowlist: [],
            limits: {
              wallTimeMs: 30_000,
              stdoutBytes: 65_536,
              stderrBytes: 65_536,
              processCount: 32,
              memoryBytes: 256 * 1024 * 1024,
              cpuTimeMs: 10_000,
            },
            auditRefs: [],
          },
          handle: {
            handleId: "sbx_default_restricted",
            rootPath: wsDir,
            mounts: [
              {
                ref: "workspace",
                rootPath: wsDir,
                access: "ReadWrite",
                region: {} as never,
              },
            ],
            writableRegions: [],
          },
          networkBroker: broker,
          executable: toolPath,
          args: [],
          cwd: { mount: "workspace", path: "." },
          ambientEnvironment: {},
        });
        expect(plan._tag).toBe("Ready");
        if (plan._tag === "Ready") {
          expect(plan.argv).toContain("--unshare-net");
          expect(plan.argv).not.toContain("--share-net");
        }
      } finally {
        await broker.close();
        await coordinator.close();
      }

      // Parent on default Restricted baseline cannot widen Child to Enabled
      const parentWidenChildReceipt = await submit(
        "AuthorizeWorkspaceSandbox",
        {
          workspaceId: childId,
          expectedAuthorizationRevision:
            childAuth.authorization.authorizationRevision,
          expectedResourceBoundaryRevision:
            childAuth.authorization.resourceBoundaryRevision,
          expectedWorkspacePolicyRevision:
            childAuth.authorization.workspacePolicyRevision,
          profile: "WorkspaceWrite",
          providerId: "linux-bwrap",
          networkPolicy: { version: 1, mode: "Enabled", destinations: [] },
          sshAgentForwarding: false,
          expiresAt: null,
          source: {
            kind: "Parent",
            expectedParentAuthorizationRevision:
              rootAuth.authorization.authorizationRevision,
          },
        },
        {
          skipExternalDecode: true,
          explicitAuthority: {
            _tag: "WorkspaceSandboxAuthorizationAuthority",
            workspaceId: childId,
            commandKind: "AuthorizeWorkspaceSandbox",
            source: {
              kind: "Parent",
              parentWorkspaceId: rootId,
              parentAuthorizationRevision:
                rootAuth.authorization.authorizationRevision,
              parentExecutionId: parse(ExecutionId)(
                "exe_01960000-0000-7000-8000-000000004249",
              ),
            },
          },
        },
      );
      expect(parentWidenChildReceipt.resolution._tag).toBe("TerminalRejected");

      // Explicit Human grant can still widen root to Enabled when desired
      const widenReceipt = await submit("AuthorizeWorkspaceSandbox", {
        workspaceId: rootId,
        expectedAuthorizationRevision:
          rootAuth.authorization.authorizationRevision,
        expectedResourceBoundaryRevision:
          rootAuth.authorization.resourceBoundaryRevision,
        expectedWorkspacePolicyRevision:
          rootAuth.authorization.workspacePolicyRevision,
        profile: "WorkspaceWrite",
        providerId: "linux-bwrap",
        networkPolicy: { version: 1, mode: "Enabled", destinations: [] },
        sshAgentForwarding: false,
        expiresAt: null,
        source: { kind: "Human" },
      });
      expect(widenReceipt.resolution._tag).toBe("Committed");
      const widened = await resolveAuth(rootId);
      expect(widened._tag).toBe("Authorized");
      if (widened._tag === "Authorized") {
        expect(widened.authorization.networkPolicy.mode).toBe("Enabled");
      }
    } finally {
      await runtime.dispose();
      dbFixture.cleanup();
    }
  });
});
