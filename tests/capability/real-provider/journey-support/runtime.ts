import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { archiveProductionFixtureFailure } from "../../../functional/support/fixture-failure-evidence.js";
import {
  type ProductionFixture,
  type ProductionFixtureSetupProbeEvent,
  startProductionFixture,
} from "../../../functional/support/production-fixture.js";
import { makePublicClient } from "../../../functional/support/public-client.js";
import { removeFunctionalFixtureDirectory } from "../../../functional/support/schema44-bootstrap.js";
import {
  createV39PrivateTestFile,
  makeV39PrivateTestDirectory,
  removeV39PrivateTestDirectory,
} from "../../../support/windows-deployment-qualification.js";
import { readProviderCaptures } from "../provider-response-gate.js";
import type { ProviderResponseGateSelector } from "../provider-response-gate.mjs";
import {
  CAPTURE_ENDPOINT_ENV,
  CAPTURE_FILE_ENV,
  createRealProviderFixtureDaemonSetup,
  type ProviderCapture,
  type RealProviderConfig,
  repositoryRoot,
  type StartedRealProviderFixture,
  validateRealJourneyEvidenceRoot,
  type WorkspaceFileSnapshot,
} from "./config.js";

const safeEndpoint = (endpoint: string): string => {
  const parsed = new URL(endpoint);
  parsed.username = "";
  parsed.password = "";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
};

const fetchHook = fileURLToPath(
  new URL("../provider-fetch-capture-hook.mjs", import.meta.url),
);

/** Starts only the production daemon with its configured real provider.
 * The local scripted-provider endpoint is a fail-closed tripwire, never a fallback. */
export const startRealProviderFixture = async (input: {
  readonly config: RealProviderConfig;
  readonly evidenceRoot: string;
  readonly journeyId: string;
  readonly responseGate?: boolean;
  readonly requiredDaemonEnvironment?: Record<string, string>;
  readonly setupProbe?: (
    event: ProductionFixtureSetupProbeEvent,
  ) => void | Promise<void>;
  readonly onProviderStarted?: (fixture: ProductionFixture) => void;
}): Promise<StartedRealProviderFixture> => {
  const evidenceRoot = validateRealJourneyEvidenceRoot(input.evidenceRoot);
  if (!evidenceRoot.ready) {
    throw new Error(`REAL NOT QUALIFIED: ${evidenceRoot.reason}`);
  }
  const safeJourneyId = input.journeyId
    .replace(/[^A-Za-z0-9_-]/gu, "-")
    .slice(0, 80);
  const privateRunDirectory = makeV39PrivateTestDirectory(
    evidenceRoot.path,
    `real-public-${safeJourneyId}-`,
  );
  const resultsRoot = realpathSync.native(
    resolve(repositoryRoot, ".test-results"),
  );
  const runPathFromResults = relative(resultsRoot, privateRunDirectory);
  const ownsArchiveResultDirectory =
    runPathFromResults === "" ||
    runPathFromResults === ".." ||
    runPathFromResults.startsWith(`..${sep}`) ||
    runPathFromResults.includes(sep);
  const archiveResultDirectory = ownsArchiveResultDirectory
    ? makeV39PrivateTestDirectory(resultsRoot, "real-public-fixture-archive-")
    : privateRunDirectory;
  const evidenceDirectory = makeV39PrivateTestDirectory(
    privateRunDirectory,
    "evidence-",
  );
  const responseGateDirectory = input.responseGate
    ? makeV39PrivateTestDirectory(evidenceDirectory, "response-gate-")
    : undefined;
  const captureFile = join(evidenceDirectory, "provider-captures.jsonl");
  createV39PrivateTestFile(captureFile);
  let fixture: ProductionFixture | undefined;
  const daemonSetup = createRealProviderFixtureDaemonSetup({
    baseDaemonEnvironment: {
      ARBOR_CONFIG: input.config.path,
      ARBOR_MODEL_BASE_URL: "",
      ARBOR_MODEL_NAME: "",
      ARBOR_MODEL_API_KEY_VAR: "",
      [CAPTURE_FILE_ENV]: captureFile,
      [CAPTURE_ENDPOINT_ENV]: safeEndpoint(input.config.endpoint),
      ...(responseGateDirectory === undefined
        ? {}
        : { ARBOR_PUBLIC_S1_RESPONSE_GATE_DIR: responseGateDirectory }),
      NODE_OPTIONS:
        `${process.env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(fetchHook).href}`.trim(),
    },
    ...(input.requiredDaemonEnvironment === undefined
      ? {}
      : { requiredDaemonEnvironment: input.requiredDaemonEnvironment }),
    ...(input.setupProbe === undefined ? {} : { setupProbe: input.setupProbe }),
  });
  try {
    fixture = await startProductionFixture({
      admitWorkspaceDirectory: true,
      preserveDirectoryOnStop: true,
      reply: () => {
        throw new Error(
          "REAL NOT QUALIFIED: scripted provider endpoint received a request",
        );
      },
      daemonEnvironment: daemonSetup.daemonEnvironment,
      setupProbe: daemonSetup.setupProbe,
    });
  } catch (error) {
    const safeError = redactRealProviderDiagnostic(
      error instanceof Error
        ? `${error.name}: ${error.message}`
        : String(error),
    );
    const evidencePath = writeRealProviderStartupFailureEvidence({
      evidenceDirectory,
      captureFile,
      journeyId: input.journeyId,
      config: input.config,
      error: safeError,
    });
    throw new Error(
      `REAL NOT QUALIFIED: production fixture startup failed; private evidence retained at ${evidencePath}; ${safeError}`,
    );
  }
  if (fixture === undefined) {
    throw new Error(
      "REAL NOT QUALIFIED: production fixture returned no process handle",
    );
  }
  input.onProviderStarted?.(fixture);
  return {
    fixture,
    captureFile,
    evidenceDirectory,
    privateRunDirectory,
    archiveResultDirectory,
    ownsArchiveResultDirectory,
    ...(responseGateDirectory === undefined ? {} : { responseGateDirectory }),
  };
};

export const makeDeadlinePublicClient = (
  fixture: ProductionFixture,
  deadlineAt: number,
) => makePublicClient(fixture.baseUrl, { deadlineAt });

export const startedProviderRequests = (
  captures: ReadonlyArray<ProviderCapture>,
): ReadonlyArray<ProviderCapture> =>
  captures.filter((capture) => capture.event === "request-start");

export type ProviderRequestBodyEvent = Extract<
  ProviderCapture["event"],
  | "response-complete"
  | "response-held"
  | "response-released"
  | "response-capture-failed"
  | "request-failed"
>;

export interface BoundProviderRequestEvidence {
  readonly _tag: "Bound";
  readonly requestId: string;
  readonly request: Record<string, unknown>;
  readonly requestStart: ProviderCapture & { readonly event: "request-start" };
  readonly bodyEvents: ReadonlyArray<
    ProviderCapture & {
      readonly event: ProviderRequestBodyEvent;
      readonly request: Record<string, unknown>;
    }
  >;
}

export interface InvalidProviderRequestEvidence {
  readonly _tag: "Invalid";
  readonly requestId: string;
  readonly reason:
    | "MissingRequestStart"
    | "DuplicateRequestStart"
    | "RequestStartContainsBody"
    | "MissingRequestBody"
    | "DuplicateBodyEvent"
    | "ConflictingRequestBody"
    | "ConflictingRequestMetadata";
}

export type ProviderRequestEvidence =
  | BoundProviderRequestEvidence
  | InvalidProviderRequestEvidence;

const PROVIDER_REQUEST_BODY_EVENTS = new Set<ProviderRequestBodyEvent>([
  "response-complete",
  "response-held",
  "response-released",
  "response-capture-failed",
  "request-failed",
]);

/** Joins body-bearing Provider evidence to one exact bodyless request-start.
 * Ambiguous, duplicate, or conflicting evidence is returned as Invalid. */
export const providerRequestEvidence = (
  captures: ReadonlyArray<ProviderCapture>,
  requestId: string,
): ProviderRequestEvidence => {
  const matching = captures.filter(
    (capture) => capture.requestId === requestId,
  );
  const starts = matching.filter(
    (
      capture,
    ): capture is ProviderCapture & { readonly event: "request-start" } =>
      capture.event === "request-start",
  );
  if (starts.length === 0) {
    return { _tag: "Invalid", requestId, reason: "MissingRequestStart" };
  }
  if (starts.length !== 1) {
    return { _tag: "Invalid", requestId, reason: "DuplicateRequestStart" };
  }
  const requestStart = starts[0];
  if (requestStart === undefined || requestStart.request !== undefined) {
    return { _tag: "Invalid", requestId, reason: "RequestStartContainsBody" };
  }

  const bodyRecords = matching.filter((capture) =>
    PROVIDER_REQUEST_BODY_EVENTS.has(capture.event as ProviderRequestBodyEvent),
  );
  if (bodyRecords.some((capture) => capture.request === undefined)) {
    return { _tag: "Invalid", requestId, reason: "MissingRequestBody" };
  }
  if (bodyRecords.length === 0) {
    return { _tag: "Invalid", requestId, reason: "MissingRequestBody" };
  }
  const bodyEventCounts = new Map<string, number>();
  for (const capture of bodyRecords) {
    const count = (bodyEventCounts.get(capture.event) ?? 0) + 1;
    bodyEventCounts.set(capture.event, count);
    if (count > 1) {
      return { _tag: "Invalid", requestId, reason: "DuplicateBodyEvent" };
    }
  }

  const firstBody = bodyRecords[0];
  if (firstBody?.request === undefined) {
    return { _tag: "Invalid", requestId, reason: "MissingRequestBody" };
  }
  const canonicalBody = JSON.stringify(firstBody.request);
  for (const capture of bodyRecords) {
    if (
      capture.request === undefined ||
      JSON.stringify(capture.request) !== canonicalBody
    ) {
      return { _tag: "Invalid", requestId, reason: "ConflictingRequestBody" };
    }
    if (
      capture.processId !== requestStart.processId ||
      capture.sequence !== requestStart.sequence ||
      capture.method !== requestStart.method ||
      capture.path !== requestStart.path
    ) {
      return {
        _tag: "Invalid",
        requestId,
        reason: "ConflictingRequestMetadata",
      };
    }
  }
  return {
    _tag: "Bound",
    requestId,
    request: firstBody.request,
    requestStart,
    bodyEvents: bodyRecords as BoundProviderRequestEvidence["bodyEvents"],
  };
};

/** Identifies request IDs only from body-bearing event payloads, then requires
 * an exact, unambiguous request-start join for every selected Provider call. */
export const providerRequestsMatching = (
  captures: ReadonlyArray<ProviderCapture>,
  predicate: (request: Record<string, unknown>) => boolean,
): ReadonlyArray<ProviderRequestEvidence> => {
  const requestIds = new Set(
    captures
      .filter(
        (capture) =>
          PROVIDER_REQUEST_BODY_EVENTS.has(
            capture.event as ProviderRequestBodyEvent,
          ) &&
          capture.request !== undefined &&
          predicate(capture.request),
      )
      .map((capture) => capture.requestId),
  );
  return [...requestIds].map((requestId) =>
    providerRequestEvidence(captures, requestId),
  );
};

export const armProviderResponseGate = (
  run: StartedRealProviderFixture,
  selector?: ProviderResponseGateSelector,
): void => {
  if (run.responseGateDirectory === undefined) {
    throw new Error(
      "response gate was not enabled for this real-provider fixture",
    );
  }
  if (selector !== undefined) updateProviderResponseGateSelector(run, selector);
  createV39PrivateTestFile(join(run.responseGateDirectory, "armed"));
};

export const updateProviderResponseGateSelector = (
  run: StartedRealProviderFixture,
  selector: ProviderResponseGateSelector,
): void => {
  if (run.responseGateDirectory === undefined) {
    throw new Error(
      "response gate was not enabled for this real-provider fixture",
    );
  }
  const selectorPath = join(run.responseGateDirectory, "selector.json");
  const temporarySelectorPath = join(
    run.responseGateDirectory,
    `selector-${randomUUID()}.tmp`,
  );
  createV39PrivateTestFile(temporarySelectorPath);
  try {
    writeFileSync(temporarySelectorPath, `${JSON.stringify(selector)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(temporarySelectorPath, selectorPath);
  } catch (error) {
    try {
      rmSync(temporarySelectorPath, { force: true });
    } catch {
      // Preserve the selector update failure; this is a disposable private gate path.
    }
    throw error;
  }
};

export const releaseProviderResponse = (
  run: StartedRealProviderFixture,
  requestId: string,
): void => {
  if (
    run.responseGateDirectory === undefined ||
    !/^[0-9a-f-]{36}$/iu.test(requestId)
  ) {
    throw new Error("invalid private response-gate release target");
  }
  createV39PrivateTestFile(
    join(run.responseGateDirectory, `release-${requestId}`),
  );
};

export const finishRealProviderFixture = async (
  run: StartedRealProviderFixture,
  requestedStatus: "PASS" | "FAIL",
): Promise<{
  readonly status: "PASS" | "FAIL";
  readonly error?: string;
  readonly fixtureRetained: boolean;
}> => {
  let status = requestedStatus;
  let error: string | undefined;
  try {
    await run.fixture.stop();
    if (!run.fixture.daemonsExited()) {
      throw new Error("fixture stop returned while a daemon remained alive");
    }
    if (status === "PASS")
      removeFunctionalFixtureDirectory(run.fixture.directory);
  } catch (failure) {
    status = "FAIL";
    error = redactRealProviderDiagnostic(
      failure instanceof Error ? failure.message : String(failure),
    );
  }
  if (
    status === "PASS" &&
    run.ownsArchiveResultDirectory &&
    readdirSync(run.archiveResultDirectory).length === 0
  ) {
    removeV39PrivateTestDirectory(run.archiveResultDirectory);
  }
  if (status === "FAIL" && run.fixture.daemonsExited()) {
    try {
      run.fixtureArchiveDirectory = archiveProductionFixtureFailure({
        fixture: run.fixture,
        resultDirectory: run.archiveResultDirectory,
        artifactPrefix: "retained-fixture",
        evidence: {
          schemaVersion: "arbor-real-public-fixture-failure-v1",
          status: "FAIL",
          captureFile: run.captureFile,
          evidenceDirectory: run.evidenceDirectory,
          daemonExited: run.fixture.daemonsExited(),
          daemonErrors: run.fixture.daemonErrors.map(
            redactRealProviderDiagnostic,
          ),
        },
      });
    } catch (failure) {
      const archiveError = redactRealProviderDiagnostic(
        failure instanceof Error ? failure.message : String(failure),
      );
      error = error === undefined ? archiveError : `${error}; ${archiveError}`;
    }
  }
  return {
    status,
    ...(error === undefined ? {} : { error }),
    fixtureRetained:
      status === "FAIL" &&
      run.fixtureArchiveDirectory !== undefined &&
      existsSync(run.fixtureArchiveDirectory),
  };
};

const MAX_EVIDENCE_BYTES = 4 * 1024 * 1024;

const toBoundedUtf8Bytes = (text: string): Uint8Array => {
  const raw = Buffer.from(text, "utf8");
  const length = Math.min(raw.length, MAX_EVIDENCE_BYTES);
  const out = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    out[index] = (raw[index] ?? 0) & 0xff;
  }
  return out;
};

export const writeRealProviderEvidence = (input: {
  readonly run: StartedRealProviderFixture;
  readonly journeyId: string;
  readonly config: RealProviderConfig;
  readonly status: "PASS" | "FAIL";
  readonly state: unknown;
  readonly error?: string;
}): string => {
  const outputPath = join(
    input.run.evidenceDirectory,
    `${input.journeyId}-${new Date().toISOString().replaceAll(":", "-")}.json`,
  );
  createV39PrivateTestFile(outputPath);
  const serialized = `${JSON.stringify(
    {
      schemaVersion: "arbor-real-public-journey-evidence-v1",
      journeyId: input.journeyId,
      recordedAt: new Date().toISOString(),
      status: input.status,
      providerMode: "REAL",
      provider: {
        configPath: input.config.path,
        deploymentId: input.config.deploymentId,
        modelRef: input.config.modelRef,
        wireModelName: input.config.wireModelName,
        secretStoreKind: input.config.secretKind,
        credentialsRecorded: false,
      },
      fixture: {
        directory:
          input.run.fixtureArchiveDirectory ?? input.run.fixture.directory,
        databaseFile: input.run.fixtureArchiveDirectory
          ? join(
              input.run.fixtureArchiveDirectory,
              basename(input.run.fixture.databaseFile),
            )
          : input.run.fixture.databaseFile,
        workspaceDirectory: input.run.fixtureArchiveDirectory
          ? join(
              input.run.fixtureArchiveDirectory,
              basename(input.run.fixture.workspaceDirectory),
            )
          : input.run.fixture.workspaceDirectory,
        daemonExited: input.run.fixture.daemonsExited(),
        daemonErrors: input.run.fixture.daemonErrors.map(
          redactRealProviderDiagnostic,
        ),
      },
      captureFile: input.run.captureFile,
      captures: readProviderCaptures(input.run.captureFile),
      state: input.state,
      ...(input.error === undefined
        ? {}
        : { error: redactRealProviderDiagnostic(input.error) }),
    },
    null,
    2,
  )}\n`;
  writeFileSync(`${outputPath}`, toBoundedUtf8Bytes(serialized), {
    mode: 0o600,
  });
  return outputPath;
};

export const writeRealProviderStartupFailureEvidence = (input: {
  readonly evidenceDirectory: string;
  readonly captureFile: string;
  readonly journeyId: string;
  readonly config: RealProviderConfig;
  readonly error: string;
}): string => {
  const outputPath = join(
    input.evidenceDirectory,
    `${input.journeyId}-startup-failure-${new Date().toISOString().replaceAll(":", "-")}.json`,
  );
  createV39PrivateTestFile(outputPath);
  writeFileSync(
    outputPath,
    `${JSON.stringify(
      {
        schemaVersion: "arbor-real-public-journey-evidence-v1",
        journeyId: input.journeyId,
        recordedAt: new Date().toISOString(),
        status: "FAIL",
        providerMode: "REAL",
        provider: {
          configPath: input.config.path,
          deploymentId: input.config.deploymentId,
          modelRef: input.config.modelRef,
          wireModelName: input.config.wireModelName,
          secretStoreKind: input.config.secretKind,
          credentialsRecorded: false,
        },
        fixture: null,
        captureFile: input.captureFile,
        captures: readProviderCaptures(input.captureFile),
        error: redactRealProviderDiagnostic(input.error),
      },
      null,
      2,
    )}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  return outputPath;
};

export const redactRealProviderDiagnostic = (text: string): string =>
  text
    .replace(/bearer\s+[^\s,;]+/giu, "Bearer [REDACTED]")
    .replace(/sk-[A-Za-z0-9_-]{12,}/gu, "[REDACTED]")
    .replace(
      /((?:api[_-]?key|secret|credential|token)["']?\s*[:=]\s*["']?)[^"'\s,;]+/giu,
      "$1[REDACTED]",
    )
    .slice(0, 8_000);

export const repositoryBuildAssets = (): ReadonlyArray<string> => {
  const repositoryRoot = resolve(
    fileURLToPath(new URL("../../../..", import.meta.url)),
  );
  return [
    [
      "apps/single-workspace/dist/main.js",
      resolve(repositoryRoot, "apps/single-workspace/dist/main.js"),
    ],
    [
      "apps/web/dist/index.html",
      resolve(repositoryRoot, "apps/web/dist/index.html"),
    ],
  ]
    .filter(([, path]) => !existsSync(path as string))
    .map(([label]) => label as string);
};

export const captureWorkspaceSnapshot = (
  workspaceDirectory: string,
): WorkspaceFileSnapshot => {
  const entries: Record<string, WorkspaceFileSnapshot["entries"][string]> = {};
  const visit = (directory: string, relativeDirectory: string): void => {
    for (const name of readdirSync(directory).sort()) {
      const absolutePath = join(directory, name);
      const relativePath =
        relativeDirectory.length === 0 ? name : `${relativeDirectory}/${name}`;
      let fd: number;
      try {
        fd = openSync(
          absolutePath,
          fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
        );
      } catch (error) {
        if (
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === "ELOOP"
        ) {
          throw new Error(`workspace snapshot refuses symlink ${relativePath}`);
        }
        throw error;
      }
      let isDirectory = false;
      try {
        const stat = fstatSync(fd);
        if (stat.isDirectory()) {
          entries[relativePath] = { kind: "directory" };
          isDirectory = true;
        } else if (stat.isFile()) {
          const bytes = readFileSync(fd);
          entries[relativePath] = {
            kind: "file",
            size: bytes.length,
            sha256: createHash("sha256").update(bytes).digest("hex"),
            bytesBase64: bytes.toString("base64"),
          };
        } else {
          throw new Error(
            `workspace snapshot refuses non-file entry ${relativePath}`,
          );
        }
      } finally {
        closeSync(fd);
      }
      if (isDirectory) {
        visit(absolutePath, relativePath);
      }
    }
  };
  visit(workspaceDirectory, "");
  return { entries };
};
