import type { ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import { expect } from "vitest";
import { closeServerBounded } from "../../functional/support/daemon-process-lifecycle.js";
import type { createCurrentSchemaTestDatabaseFactory } from "../../support/schema44-database.js";
import { type startProvider, waitFor } from "./s1-s4-provider-support.js";

export const TOKEN = "scenario-black-box-token";
export const LOCAL_READ_TOKEN = "scenario-local-read-token";
export const HUMAN = "user:scenario-black-box";

export interface S1S4ScenarioState {
  directory: string;
  databaseFile: string;
  projectId: string;
  rootWorkspaceId: string;
  httpPort: number;
  base: string;
  provider: Awaited<ReturnType<typeof startProvider>> | undefined;
  daemon: ChildProcess | undefined;
  readonly daemonErrors: string[];
  readonly daemonMarkers: string[];
  readonly daemonLifecycleDiagnostics: string[];
  databaseFactory:
    | Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>
    | undefined;
  databaseFixture:
    | { readonly databaseFilename: string; cleanup: () => void }
    | undefined;
  rootSessionId: string;
  childWorkspaceId: string;
  workId: string;
}

export const s1s4State: S1S4ScenarioState = {
  directory: "",
  databaseFile: "",
  projectId: "",
  rootWorkspaceId: "",
  httpPort: 0,
  base: "",
  provider: undefined,
  daemon: undefined,
  daemonErrors: [],
  daemonMarkers: [],
  daemonLifecycleDiagnostics: [],
  databaseFactory: undefined,
  databaseFixture: undefined,
  rootSessionId: "",
  childWorkspaceId: "",
  workId: "",
};

export const readProjectProfileSelection = async () => {
  const response = await fetch(`${s1s4State.base}/project-resources`, {
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${LOCAL_READ_TOKEN}`,
    },
  });
  const result = (await response.json()) as {
    readonly ok: boolean;
    readonly body?: {
      readonly profiles?: ReadonlyArray<{
        readonly resourceProfileRef: string;
        readonly version: string;
        readonly available: boolean;
      }>;
    };
  };
  if (!response.ok || !result.ok) {
    throw new Error(`project profile catalog unavailable: ${response.status}`);
  }
  const available = result.body?.profiles?.filter(
    (profile) => profile.available,
  );
  if (available?.length !== 1 || available[0] === undefined) {
    throw new Error("expected one available host Project Profile");
  }
  return {
    _tag: "Profile" as const,
    resourceProfileRef: available[0].resourceProfileRef,
    version: available[0].version,
  };
};

export const expectExternalOriginDenied = async (
  projectId: string,
  commandType: string,
  payload: unknown,
  buildEnvelope: (
    projectId: string,
    commandType: string,
    payload: unknown,
  ) => unknown,
  buildHeaders: () => Record<string, string>,
) => {
  const response = await fetch(`${s1s4State.base}/commands`, {
    method: "POST",
    headers: buildHeaders(),
    body: JSON.stringify(buildEnvelope(projectId, commandType, payload)),
  });
  const result = (await response.json()) as {
    readonly ok: boolean;
    readonly problem?: {
      readonly code?: string;
      readonly safeDetails?: { readonly reason?: string };
    };
  };
  expect(response.status).toBe(403);
  expect(result).toMatchObject({
    ok: false,
    problem: {
      code: "authority/denied",
      safeDetails: { reason: `UnsupportedOrigin:${commandType}` },
    },
  });
};

export interface DaemonReadinessProbe {
  readonly status: number | null;
  readonly problemCode: string | null;
  readonly transportError: "fetch-failed" | null;
}

export const readDaemonReadiness = async (): Promise<DaemonReadinessProbe> => {
  try {
    const response = await fetch(`${s1s4State.base}/views/readiness-probe`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${LOCAL_READ_TOKEN}`,
      },
      body: "{}",
    });
    let problemCode: string | null = null;
    try {
      const payload = (await response.json()) as {
        readonly problem?: { readonly code?: unknown };
      };
      const candidate = payload.problem?.code;
      if (
        typeof candidate === "string" &&
        /^transport\/[a-z-]+$/u.test(candidate)
      ) {
        problemCode = candidate;
      }
    } catch {
      // Readiness diagnostics deliberately retain no response body.
    }
    return { status: response.status, problemCode, transportError: null };
  } catch {
    return {
      status: null,
      problemCode: null,
      transportError: "fetch-failed",
    };
  }
};

export const waitForDaemonReady = async (
  timeoutMs = 30_000,
  errorDetail?: () => string,
) => {
  try {
    return await waitFor(
      readDaemonReadiness,
      (probe) =>
        probe.status === 404 && probe.problemCode === "transport/unknown-view",
      timeoutMs,
    );
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; ${errorDetail?.() ?? ""}`,
      { cause: error },
    );
  }
};

export const cleanupScenarioBody = async (deps: {
  readonly stopDaemon: (child: ChildProcess | undefined) => Promise<void>;
  readonly processSnapshot: (child: ChildProcess | undefined) => string;
}) => {
  const failures: Array<unknown> = [];
  try {
    await deps.stopDaemon(s1s4State.daemon);
  } catch (error) {
    failures.push(error);
  }
  try {
    if (s1s4State.provider !== undefined) {
      await closeServerBounded(s1s4State.provider.server);
      s1s4State.daemonLifecycleDiagnostics.push(
        `s1s4State.provider stop completed: port=${s1s4State.provider.port}; listening=${s1s4State.provider.server.listening}`,
      );
    }
  } catch (error) {
    const diagnostic = `s1s4State.provider stop failed; port=${String(s1s4State.provider?.port)}; ${error instanceof Error ? error.message : String(error)}`;
    s1s4State.daemonErrors.push(diagnostic);
    failures.push(new Error(diagnostic, { cause: error }));
  }
  try {
    s1s4State.databaseFixture?.cleanup();
  } catch (error) {
    failures.push(error);
  }
  try {
    if (s1s4State.directory !== undefined) {
      rmSync(s1s4State.directory, {
        recursive: true,
        force: true,
        maxRetries: 3,
      });
    }
  } catch (error) {
    failures.push(error);
  }
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      `black-box scenario cleanup failed; ${deps.processSnapshot(s1s4State.daemon)}`,
    );
  }
};

export const createPublicProject = async (
  runCommand: (
    projectId: string,
    commandType: string,
    payload: unknown,
  ) => Promise<unknown>,
) => {
  const resourceSelection = await readProjectProfileSelection();
  await runCommand(s1s4State.projectId, "CreateProject", {
    name: "Scenario black-box",
    revision: 0,
    projectPolicy: { delegationCeiling: 1 },
    projectPolicyRevision: 0,
    defaultConfiguration: {},
    environmentRef: "local",
    rootWorkspaceId: s1s4State.rootWorkspaceId,
    primarySession: { sessionId: s1s4State.rootSessionId, contextEpoch: 0 },
    rootWorkspace: {
      name: "root",
      responsibilityDefinition: {
        purpose: "black-box root",
        ownedResponsibilities: [],
        obligations: [],
        includes: [],
        excludes: [],
        interfaces: [],
      },
      responsibilityRevision: 0,
      resourceSelection,
      agentBinding: {
        _tag: "ResponsibilityBoundAgentBinding",
        workspaceId: s1s4State.rootWorkspaceId,
      },
      workspacePolicy: { delegationCeiling: 1 },
      workspacePolicyRevision: 0,
      revision: 0,
    },
  });
};
