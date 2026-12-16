import { CommandGateway } from "@arbor/application";
import { ExecutionId, parse } from "@arbor/domain";
import { runExecution } from "@arbor/execution-runtime";
import {
  type CanonicalProviderEvent,
  type PortableModelRequest,
  ProviderPort,
} from "@arbor/ports";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { FakeProviderLive } from "../../../../packages/testkit/src/index.js";
import { ensureLegacyProjectResourceSourceFixture } from "../../../../tests/support/legacy-project-resource-source.js";
import { admitExecution } from "../../src/loop.js";
import {
  makeProjectResourceProfilePort,
  projectResourceProfilesFromEnvironment,
} from "../../src/settings/project-resource-profiles.js";
import {
  commandId,
  context,
  envelope,
  principal,
  projectPayload,
  sliceAuthority,
  workId,
  workPayload,
  workspaceId,
} from "../slice-acceptance-support.js";

export const makeExecId = (suffix: string) =>
  parse(ExecutionId)(`exe_018f2b3c-4d5e-7abc-8def-0123456789${suffix}`);

export const dispatchTurn = (
  callRef: string,
  goal: string,
): ReadonlyArray<CanonicalProviderEvent> => [
  {
    _tag: "ToolCallProposed",
    callRef,
    toolName: "dispatch_executor",
    argumentsJson: JSON.stringify({ mode: "WarmMain", goal }),
  },
  { _tag: "TurnCompleted", finishReason: "ToolCall" },
];

export const textTurn = (
  text: string,
): ReadonlyArray<CanonicalProviderEvent> => [
  { _tag: "TextDelta", text },
  { _tag: "TurnCompleted", finishReason: "Stop" },
];

export const makeRecordingProvider = (
  turns: ReadonlyArray<ReadonlyArray<CanonicalProviderEvent>>,
  seenRequests: PortableModelRequest[],
) =>
  Layer.provide(
    Layer.effect(
      ProviderPort,
      Effect.gen(function* () {
        const inner = yield* ProviderPort;
        return ProviderPort.of({
          runTurn: (input) => {
            seenRequests.push(input.request);
            return inner.runTurn(input);
          },
        });
      }),
    ),
    FakeProviderLive({ turns }),
  );

export const setupProjectAndWork = (canonicalRoot: string) =>
  Effect.gen(function* () {
    yield* ensureLegacyProjectResourceSourceFixture();
    const projectResourceProfiles = makeProjectResourceProfilePort(
      projectResourceProfilesFromEnvironment({
        ARBOR_PROJECT_ROOT: canonicalRoot,
      }),
    );
    const profile = (yield* projectResourceProfiles.list())[0];
    if (profile === undefined) throw new Error("missing host resource profile");
    const selectedProject = projectPayload({
      _tag: "Profile",
      resourceProfileRef: profile.resourceProfileRef,
      version: profile.version,
    });
    const gateway = yield* CommandGateway;
    yield* gateway.execute(
      envelope("CreateProject", selectedProject, commandId("1")),
      context,
      sliceAuthority("CreateProjectAuthority", selectedProject, commandId("1")),
    );
    yield* gateway.execute(
      envelope("AssignWork", workPayload, commandId("2")),
      context,
      sliceAuthority("AssignWorkAuthority", workPayload, commandId("2")),
    );
  });

export const driveFreshWorkExecution = (executionId: ExecutionId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.unsafe("DELETE FROM work_waits WHERE work_id = ?", [workId]);
    yield* admitExecution(
      workspaceId,
      executionId,
      { _tag: "Work", workId },
      principal,
    );
    return yield* runExecution(
      executionId,
      { _tag: "WorkSelected" },
      principal,
    );
  });
