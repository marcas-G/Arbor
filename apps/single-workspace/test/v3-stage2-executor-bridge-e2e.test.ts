import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Principal, ProjectId, parse, WorkspaceId } from "@arbor/domain";
import {
  type CanonicalProviderEvent,
  type PortableModelRequest,
  ProviderPort,
  WorkspaceLongTermMemoryPort,
} from "@arbor/ports";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { FakeProviderLive } from "../../../packages/testkit/src/index.js";
import { createCurrentSchemaTestDatabaseFactory } from "../../../tests/support/schema44-database.js";
import { composeSingleWorkspaceLayerWithOptions } from "../src/composition.js";
import {
  ProductionDaemonService,
  TransportBoundary,
} from "../src/production.js";
import {
  makeProjectResourceProfilePort,
  projectResourceProfilesFromEnvironment,
} from "../src/settings/project-resource-profiles.js";

const PROJECT_ID = parse(ProjectId)("prj_01960000-0000-7000-8000-00000000e201");
const ROOT_WS = parse(WorkspaceId)("ws_01960000-0000-7000-8000-00000000e202");
const HUMAN = parse(Principal)("user:local");

const makeCapturingProviderLayer = (
  turns: ReadonlyArray<ReadonlyArray<CanonicalProviderEvent>>,
  captured: PortableModelRequest[],
) =>
  Layer.provide(
    Layer.effect(
      ProviderPort,
      Effect.gen(function* () {
        const inner = yield* ProviderPort;
        return ProviderPort.of({
          runTurn: (input) => {
            captured.push(input.request);
            return inner.runTurn(input);
          },
        });
      }),
    ),
    FakeProviderLive({ turns }),
  );

describe("Arbor v3.0 Stage 2 — Live Planner -> Warm Executor Bridge E2E", () => {
  let factory:
    | Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>
    | undefined;
  let fixture: ReturnType<NonNullable<typeof factory>["create"]> | undefined;

  beforeAll(async () => {
    factory = await createCurrentSchemaTestDatabaseFactory({
      prefix: ".arbor-v3-s2-e2e-",
    });
  }, 120_000);

  beforeEach(() => {
    if (factory === undefined) throw new Error("factory missing");
    fixture = factory.create();
  });

  afterEach(() => {
    fixture?.cleanup();
    fixture = undefined;
  }, 120_000);

  afterAll(() => {
    factory?.cleanup();
    factory = undefined;
  }, 120_000);

  it("enforces pure Planner surface, injects Seg 2 MEMORY.md + WorkingNotes, executes via Warm Executor with Ask-mode pause/resume in-place", async () => {
    if (fixture === undefined) throw new Error("fixture missing");
    const targetFile = join(fixture.directory, "v3-semantic-cpu.txt");
    const capturedRequests: PortableModelRequest[] = [];

    // Scripted dual-LLM sequence:
    // Turn 0 (Planner): mem(STORE) + dispatch_executor(WarmMain)
    // Turn 1 (Warm Executor inner turn 1): write(v3-semantic-cpu.txt) -> triggers Ask-mode ApprovalRequired!
    // --- Human approves inline ExecutableApproval ---
    // Turn 2 (Warm Executor resumed IN-PLACE on same warmEpoch): read(v3-semantic-cpu.txt)
    // Turn 3 (Warm Executor inner turn 3): crisp factual report
    // Turn 4 (Planner turn 2): receives Seg 2 (with WorkingNote!) + ExecutorHandoffReport -> replies to human!
    const turns: ReadonlyArray<ReadonlyArray<CanonicalProviderEvent>> = [
      [
        {
          _tag: "ToolCallProposed",
          callRef: "p_mem_1",
          toolName: "mem",
          argumentsJson: JSON.stringify({
            action: "STORE",
            key: "active_goal",
            val: "Create v3-semantic-cpu.txt through Warm Executor",
          }),
        },
        {
          _tag: "ToolCallProposed",
          callRef: "p_disp_1",
          toolName: "dispatch_executor",
          argumentsJson: JSON.stringify({
            mode: "WarmMain",
            goal: "Create v3-semantic-cpu.txt with 'hello v3' and verify it by reading back",
          }),
        },
        { _tag: "TurnCompleted", finishReason: "ToolCall" },
      ],
      [
        {
          _tag: "ToolCallProposed",
          callRef: "ex_write_1",
          toolName: "write",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "v3-semantic-cpu.txt" },
            content: "hello v3\n",
          }),
        },
        { _tag: "TurnCompleted", finishReason: "ToolCall" },
      ],
      [
        {
          _tag: "ToolCallProposed",
          callRef: "ex_read_2",
          toolName: "read",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "v3-semantic-cpu.txt" },
          }),
        },
        { _tag: "TurnCompleted", finishReason: "ToolCall" },
      ],
      [
        {
          _tag: "TextDelta",
          text: "Wrote v3-semantic-cpu.txt and verified content 'hello v3'.",
        },
        { _tag: "TurnCompleted", finishReason: "Stop" },
      ],
      [
        {
          _tag: "TextDelta",
          text: "Done! v3-semantic-cpu.txt was created and verified via the Warm Semantic Executor.",
        },
        { _tag: "TurnCompleted", finishReason: "Stop" },
      ],
    ];

    const app = composeSingleWorkspaceLayerWithOptions(
      {
        databaseFile: fixture.databaseFilename,
        projectId: PROJECT_ID,
        projectResourceProfiles: makeProjectResourceProfilePort(
          projectResourceProfilesFromEnvironment({
            ARBOR_PROJECT_ROOT: dirname(fixture.databaseFilename),
            ARBOR_PROJECT_PROFILE_VERSION: "1",
          }),
        ),
      },
      {
        providerLayer: makeCapturingProviderLayer(turns, capturedRequests),
      },
    );

    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const boundary = yield* TransportBoundary;
          const ltm = yield* WorkspaceLongTermMemoryPort;
          const daemon = yield* ProductionDaemonService;
          const sql = yield* SqlClient;

          const createRes = yield* boundary.submission.submit(
            HUMAN,
            { _tag: "External", principal: HUMAN },
            {
              commandType: "CreateProject",
              commandId: "cmd_01960000-0000-7000-8000-00000000e201",
              projectId: PROJECT_ID,
              actor: "user:local",
              issuedAt: "2026-12-16T10:00:00.000Z",
              payload: {
                name: "v3-e2e-project",
                revision: 0,
                projectPolicy: {},
                projectPolicyRevision: 0,
                defaultConfiguration: {},
                environmentRef: "env:local",
                rootWorkspaceId: ROOT_WS,
                primarySession: {
                  sessionId: "ses_01960000-0000-7000-8000-00000000e202",
                  contextEpoch: 0,
                },
                rootWorkspace: {
                  name: "root",
                  responsibilityDefinition: {
                    purpose: "Arbor v3 live E2E test",
                    ownedResponsibilities: [],
                    obligations: [],
                    includes: [],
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
                    workspaceId: ROOT_WS,
                  },
                  workspacePolicy: {},
                  workspacePolicyRevision: 0,
                  revision: 0,
                },
              },
            },
          );
          expect(createRes).toMatchObject({
            ok: true,
            body: { resolution: "Committed" },
          });

          // Seed Workspace Long-Term Memory (MEMORY.md) before first turn.
          yield* ltm.writeIndex(
            ROOT_WS,
            "# Workspace Memory\n- Always verify written files with read.\n",
          );

          // Grant fs:write on Root Workspace (fixture has no host bwrap qualification).
          yield* boundary.submission.submit(
            HUMAN,
            { _tag: "External", principal: HUMAN },
            {
              commandType: "GrantPermission",
              commandId: "cmd_01960000-0000-7000-8000-00000000e205",
              projectId: PROJECT_ID,
              actor: "user:local",
              issuedAt: "2026-12-16T10:00:00.500Z",
              payload: {
                permissionGrantId: "pgr_01960000-0000-7000-8000-00000000e205",
                issuer: "user:local",
                subject: { _tag: "WorkspaceAgent", workspaceId: ROOT_WS },
                capability: "fs:write",
                target: ROOT_WS,
                expiresAt: "2099-01-01T00:00:00.000Z",
              },
            },
          );

          // Submit human message.
          yield* boundary.submission.submit(
            HUMAN,
            { _tag: "External", principal: HUMAN },
            {
              commandType: "SubmitHumanMessage",
              commandId: "cmd_01960000-0000-7000-8000-00000000e210",
              projectId: PROJECT_ID,
              actor: "user:local",
              issuedAt: "2026-12-16T10:00:01.000Z",
              payload: {
                messageId: "msg_01960000-0000-7000-8000-00000000e210",
                targetWorkspaceId: ROOT_WS,
                bodyRef: "Please create v3-semantic-cpu.txt",
              },
            },
          );

          // Tick 1: Planner calls mem + dispatch_executor -> Warm Executor calls write -> pauses in Ask mode!
          yield* daemon.daemon.conversationTick;

          const pendingApprovals = yield* sql.unsafe<{
            readonly approval_id: string;
            readonly revision: number;
          }>(
            "SELECT approval_id, revision FROM action_approvals WHERE workspace_id = ? AND route_kind = 'Executable' AND state = 'Pending'",
            [ROOT_WS],
          );
          if (pendingApprovals.length !== 1) {
            const entries = yield* sql.unsafe<{
              readonly entry_kind: string;
              readonly payload_json: string;
            }>("SELECT entry_kind, payload_json FROM session_entries");
            throw new Error(
              `Expected 1 pending approval, got ${pendingApprovals.length}. entries=${entries.map((e) => `${e.entry_kind}:${e.payload_json}`).join(" | ")}`,
            );
          }
          expect(pendingApprovals).toHaveLength(1);

          // Approve the inline write action.
          const pending = pendingApprovals[0];
          if (pending === undefined)
            throw new Error("missing pending approval");
          const approveRes = yield* boundary.submission.submit(
            HUMAN,
            { _tag: "External", principal: HUMAN },
            {
              commandType: "ResolveExecutableApproval",
              commandId: "cmd_01960000-0000-7000-8000-00000000e220",
              projectId: PROJECT_ID,
              actor: "user:local",
              issuedAt: "2026-12-16T10:00:02.000Z",
              payload: {
                approvalId: pending.approval_id,
                expectedRevision: pending.revision,
                decision: "Approve",
                reason: "Allow Warm Executor write",
              },
            },
          );
          expect(approveRes).toMatchObject({
            ok: true,
            body: { resolution: "Committed" },
          });

          // Tick 2: Resumes Warm Executor IN-PLACE on exact same warmEpoch -> writes file, reads back, completes Planner reply!
          yield* daemon.daemon.conversationTick;
        }),
        app,
      ),
    );

    // 1. Real file written to disk by Warm Executor!
    expect(readFileSync(targetFile, "utf8")).toBe("hello v3\n");

    // 2. Captured 5 total turns: Planner(0), Exec(1), Exec-resumed(2), Exec-final(3), Planner(4).
    expect(capturedRequests).toHaveLength(5);

    const plannerTurn0 = capturedRequests[0];
    const execTurn1 = capturedRequests[1];
    const execTurn2 = capturedRequests[2];
    const plannerTurn2 = capturedRequests[4];

    if (
      plannerTurn0?.requestVersion !== 2 ||
      execTurn1?.requestVersion !== 2 ||
      execTurn2?.requestVersion !== 2 ||
      plannerTurn2?.requestVersion !== 2
    ) {
      throw new Error("Expected PortableModelRequestV2");
    }

    // 3. Planner receives ZERO raw FS/shell tools and DOES receive dispatch_executor/mem/workspace_memory_read/wait_external.
    const plannerToolNames = plannerTurn0.toolDefinitions.map((t) => t.name);
    expect(plannerToolNames).toContain("dispatch_executor");
    expect(plannerToolNames).toContain("mem");
    expect(plannerToolNames).toContain("workspace_memory_read");
    expect(plannerToolNames).toContain("wait_external");
    expect(plannerToolNames).not.toContain("write");
    expect(plannerToolNames).not.toContain("read");
    expect(plannerToolNames).not.toContain("shell");

    // 4. Planner Turn 0 receives Seg 2 MEMORY.md with cacheBreakpoint=true & non-canonical trust.
    const seg2Turn0 = plannerTurn0.instructions.find(
      (i) => i.slotId === "semantic-cpu-seg2-epoch-frozen",
    );
    expect(seg2Turn0).toBeDefined();
    expect(seg2Turn0?.cacheBreakpoint).toBe(true);
    expect(seg2Turn0?.trust).toBe("ImportedArtifact");
    expect(seg2Turn0?.text).toContain("Always verify written files with read.");

    // 5. Warm Executor receives raw workspace tools (`write`, `read`, `transform`, `assert`) and keeps exact same promptCacheKey across Ask-mode pause/resume!
    const execToolNames = execTurn1.toolDefinitions.map((t) => t.name);
    expect(execToolNames).toContain("write");
    expect(execToolNames).toContain("read");
    expect(execToolNames).toContain("transform");
    expect(execToolNames).toContain("assert");
    expect(execTurn1.promptCacheKey).toMatch(/^arbor:warm:/);
    expect(execTurn2.promptCacheKey).toBe(execTurn1.promptCacheKey);

    // 6. Planner Turn 2 receives the WorkingNote written in Turn 0 inside Seg 2!
    const seg2Turn2 = plannerTurn2.instructions.find(
      (i) => i.slotId === "semantic-cpu-seg2-epoch-frozen",
    );
    expect(seg2Turn2?.text).toContain("active_goal");
    expect(seg2Turn2?.text).toContain(
      "Create v3-semantic-cpu.txt through Warm Executor",
    );
  }, 60_000);

  it("keeps WarmMain A0 system prompt byte-identical across changing scopes and exposes 32768 output ceiling", async () => {
    if (fixture === undefined) throw new Error("fixture missing");
    const capturedRequests: PortableModelRequest[] = [];

    // Turn 0 (Planner): dispatch_executor with scope ["src/a.ts"]
    // Turn 1 (WarmMain dispatch #1): finishes cleanly
    // Turn 2 (Planner): dispatch_executor with DIFFERENT scope ["src/b.ts"]
    // Turn 3 (WarmMain dispatch #2): finishes cleanly
    // Turn 4 (Planner): final human reply
    const turns: ReadonlyArray<ReadonlyArray<CanonicalProviderEvent>> = [
      [
        {
          _tag: "ToolCallProposed",
          callRef: "p_disp_scope_1",
          toolName: "dispatch_executor",
          argumentsJson: JSON.stringify({
            mode: "WarmMain",
            goal: "Inspect module A",
            scope: ["src/a.ts"],
          }),
        },
        { _tag: "TurnCompleted", finishReason: "ToolCall" },
      ],
      [
        { _tag: "TextDelta", text: "Module A checked." },
        { _tag: "TurnCompleted", finishReason: "Stop" },
      ],
      [
        {
          _tag: "ToolCallProposed",
          callRef: "p_disp_scope_2",
          toolName: "dispatch_executor",
          argumentsJson: JSON.stringify({
            mode: "WarmMain",
            goal: "Inspect module B",
            scope: ["src/b.ts"],
          }),
        },
        { _tag: "TurnCompleted", finishReason: "ToolCall" },
      ],
      [
        { _tag: "TextDelta", text: "Module B checked." },
        { _tag: "TurnCompleted", finishReason: "Stop" },
      ],
      [
        { _tag: "TextDelta", text: "Both modules checked cleanly." },
        { _tag: "TurnCompleted", finishReason: "Stop" },
      ],
    ];

    const app = composeSingleWorkspaceLayerWithOptions(
      {
        databaseFile: fixture.databaseFilename,
        projectId: PROJECT_ID,
        projectResourceProfiles: makeProjectResourceProfilePort(
          projectResourceProfilesFromEnvironment({
            ARBOR_PROJECT_ROOT: dirname(fixture.databaseFilename),
            ARBOR_PROJECT_PROFILE_VERSION: "1",
          }),
        ),
      },
      {
        providerLayer: makeCapturingProviderLayer(turns, capturedRequests),
      },
    );

    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const boundary = yield* TransportBoundary;
          const daemon = yield* ProductionDaemonService;

          yield* boundary.submission.submit(
            HUMAN,
            { _tag: "External", principal: HUMAN },
            {
              commandType: "CreateProject",
              commandId: "cmd_01960000-0000-7000-8000-00000000e301",
              projectId: PROJECT_ID,
              actor: "user:local",
              issuedAt: "2026-12-17T02:00:00.000Z",
              payload: {
                name: "v3-scope-cache-project",
                revision: 0,
                projectPolicy: {},
                projectPolicyRevision: 0,
                defaultConfiguration: {},
                environmentRef: "env:local",
                rootWorkspaceId: ROOT_WS,
                primarySession: {
                  sessionId: "ses_01960000-0000-7000-8000-00000000e302",
                  contextEpoch: 0,
                },
                rootWorkspace: {
                  name: "root",
                  responsibilityDefinition: {
                    purpose: "Verify cross-dispatch WarmMain KV cache prefix",
                    ownedResponsibilities: [],
                    obligations: [],
                    includes: [],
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
                    workspaceId: ROOT_WS,
                  },
                  workspacePolicy: {},
                  workspacePolicyRevision: 0,
                  revision: 0,
                },
              },
            },
          );

          yield* boundary.submission.submit(
            HUMAN,
            { _tag: "External", principal: HUMAN },
            {
              commandType: "SubmitHumanMessage",
              commandId: "cmd_01960000-0000-7000-8000-00000000e303",
              projectId: PROJECT_ID,
              actor: "user:local",
              issuedAt: "2026-12-17T02:00:01.000Z",
              payload: {
                messageId: "msg_01960000-0000-7000-8000-00000000e303",
                targetWorkspaceId: ROOT_WS,
                bodyRef: "Check modules A and B sequentially.",
              },
            },
          );

          yield* daemon.daemon.conversationTick;
        }),
        app,
      ),
    );

    expect(capturedRequests).toHaveLength(5);
    const plannerTurn0 = capturedRequests[0];
    const execDispatch1 = capturedRequests[1];
    const execDispatch2 = capturedRequests[3];
    if (
      plannerTurn0?.requestVersion !== 2 ||
      execDispatch1?.requestVersion !== 2 ||
      execDispatch2?.requestVersion !== 2
    ) {
      throw new Error("Expected PortableModelRequestV2");
    }

    // 1. Both Planner and WarmMain get full 32768 output ceiling headroom (no 8192/16384 truncation).
    expect(plannerTurn0.budget.maxOutputTokens).toBe(32768);
    expect(execDispatch1.budget.maxOutputTokens).toBe(32768);
    expect(execDispatch2.budget.maxOutputTokens).toBe(32768);

    // 2. WarmMain A0 system instruction is 100% byte-identical across dispatches with different scopes.
    expect(execDispatch1.instructions).toEqual(execDispatch2.instructions);
    expect(execDispatch1.instructions[0]?.text).not.toContain("src/a.ts");
    expect(execDispatch2.instructions[0]?.text).not.toContain("src/b.ts");
    expect(execDispatch2.promptCacheKey).toBe(execDispatch1.promptCacheKey);

    // 3. Dispatch 2 strictly extends Dispatch 1's append-only inputItems prefix and carries scope in user message.
    expect(
      execDispatch2.inputItems.slice(0, execDispatch1.inputItems.length),
    ).toEqual(execDispatch1.inputItems);
    const dispatch1Prompt = execDispatch1.inputItems[0];
    const dispatch2Prompt = execDispatch2.inputItems.at(-1);
    expect(
      dispatch1Prompt?._tag === "Message" &&
        dispatch1Prompt.text.includes("Focus scope: src/a.ts"),
    ).toBe(true);
    expect(
      dispatch2Prompt?._tag === "Message" &&
        dispatch2Prompt.text.includes("Focus scope: src/b.ts"),
    ).toBe(true);
  }, 60_000);
});
