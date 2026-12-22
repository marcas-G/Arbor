import {
  bindInstructionArgs,
  type CanonicalPacketId,
  type CanonicalRegRef,
  DEFAULT_DREAMING_GUARDRAIL_POLICY,
  decodePacketStages,
  evaluateDreamingEligibility,
  evaluateWorkingNoteStore,
  makeAuditProvenance,
  resolveInstructionEffect,
  validatePacket,
} from "@arbor/domain";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import {
  advanceWorkspaceFrontierAndArchive,
  createFreshWarmExecutorState,
  executeSemanticCpuPacket,
  lowerToolCallsToPacket,
  resolveSemanticCpuOutcomeUnknown,
  runDeterministicTransform,
  runSemanticCpuStartupRecovery,
} from "../src/semantic-cpu/index.js";
import {
  filterToolsForMode,
  isBarrierToolCall,
} from "../src/semantic-cpu/warm-executor-types.js";
import {
  EXE,
  makeInMemoryKernelEnv,
  NOW,
  SES,
  WS,
} from "./support/semantic-cpu-test-harness.js";

describe("Semantic-CPU Domain, Transform, Warm Executor (V3-D11) & Crash Recovery", () => {
  it("validates packets, enforces Plan/Work/Root/shell barriers, single-pass D26 binding & Dreaming guardrails", () => {
    const { packet } = lowerToolCallsToPacket({
      turnSeq: 1,
      packetSeq: 1,
      toolCalls: [
        {
          callRef: "c1",
          toolName: "read",
          argumentsJson: JSON.stringify({ path: "a.ts", dst: "a" }),
        },
        {
          callRef: "c2",
          toolName: "shell",
          argumentsJson: JSON.stringify({ command: "pnpm test", dst: "s" }),
        },
      ],
    });
    expect(
      validatePacket(packet, {
        knownRegs: new Set(),
        permissionMode: "Plan",
      }).ok,
    ).toBe(false);
    expect(
      validatePacket(packet, {
        knownRegs: new Set(),
        permissionMode: "Ask",
      }).ok,
    ).toBe(true);

    const decoded = decodePacketStages(packet);
    expect(decoded.stages).toHaveLength(2);
    expect(decoded.stages[0]?.kind).toBe("PARALLEL_DAG");
    expect(decoded.stages[1]?.kind).toBe("BARRIER");
    if (decoded.stages[1]?.kind === "BARRIER") {
      expect(decoded.stages[1].node.effect.nonIdempotent).toBe(true);
    }

    // D26 single-pass binding: immune to secondary {{injection}}, preserves undeclared $PATH
    const slot = {
      ref: "t1_p1.x" as CanonicalRegRef,
      sourceOp: "read",
      flag: "OK" as const,
      meta: {
        kind: "text",
        sizeBytes: 12,
        ...makeAuditProvenance("TOOL_FS_CONTENT"),
      },
      value: { mode: "INLINE" as const, data: "{{secret}}" },
    };
    const bound = bindInstructionArgs({
      args: {
        cmd: "echo $PATH {{x}}",
        exact: "$x",
      },
      declaredInputs: ["t1_p1.x"],
      currentTurnSeq: 1,
      currentPacketId: "t1_p1" as CanonicalPacketId,
      resolveOperand: (ref) =>
        ref === "t1_p1.x" ? { slot, value: "{{secret}}" } : undefined,
    });
    expect(bound.ok).toBe(true);
    if (bound.ok) {
      expect(bound.bound.cmd).toBe("echo $PATH {{secret}}");
      expect(bound.bound.exact).toBe("{{secret}}");
    }

    // WorkingNotes overwrite invariance & CAS
    const first = evaluateWorkingNoteStore({
      existingEntries: [
        { key: "local_plan", version: 1, status: "ACTIVE", charCount: 20 },
      ],
      key: "local_plan",
      charCount: 30,
      expectedVersion: 1,
    });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.activeCountAfter).toBe(1);
      expect(first.nextVersion).toBe(2);
    }

    // Dreaming default-off invariant (INV-10) & 4 guardrails
    expect(DEFAULT_DREAMING_GUARDRAIL_POLICY.enabled).toBe(false);
    expect(
      evaluateDreamingEligibility({
        policy: DEFAULT_DREAMING_GUARDRAIL_POLICY,
        hasActiveExecution: false,
        idleMs: 60 * 60_000,
        hasNewActivitySinceWatermark: true,
        dailyAutoRunsCompletedToday: 0,
        withinFinOpsBudget: true,
      }),
    ).toEqual({ eligible: false, reason: "Disabled" });
    expect(
      evaluateDreamingEligibility({
        policy: {
          enabled: true,
          minIdleMinutes: 10,
          maxDailyAutoRunsPerWorkspace: 2,
        },
        hasActiveExecution: false,
        idleMs: 11 * 60_000,
        hasNewActivitySinceWatermark: true,
        dailyAutoRunsCompletedToday: 1,
        withinFinOpsBudget: true,
      }),
    ).toEqual({ eligible: true });
    expect(
      evaluateDreamingEligibility({
        policy: {
          enabled: true,
          minIdleMinutes: 10,
          maxDailyAutoRunsPerWorkspace: 2,
        },
        hasActiveExecution: false,
        idleMs: 11 * 60_000,
        hasNewActivitySinceWatermark: true,
        dailyAutoRunsCompletedToday: 2,
        withinFinOpsBudget: true,
      }),
    ).toEqual({ eligible: false, reason: "DailyCapReached" });
  });

  it("runs all 6 deterministic 0-AI transform ops and rejects ReDoS nested quantifiers", () => {
    const sliced = runDeterministicTransform({
      operator: "slice",
      args: { input: "a\nb\nc\nd", start_line: 2, end_line: 3 },
    });
    expect(sliced.ok && (sliced.value as { text: string }).text).toBe("b\nc");

    const grepped = runDeterministicTransform({
      operator: "grep",
      args: { input: "alpha\nbeta\nalpaca", pattern: "^alp" },
    });
    expect(
      grepped.ok && (grepped.value as { matchCount: number }).matchCount,
    ).toBe(2);

    const redos = runDeterministicTransform({
      operator: "grep",
      args: { input: "aaaaaaaaa!", pattern: "(a+)+$" },
    });
    expect(redos.ok).toBe(false);

    const jq = runDeterministicTransform({
      operator: "jq",
      args: { input: '{"items":[{"id":1},{"id":2}]}', path: ".items[].id" },
    });
    expect(jq.ok && jq.value).toEqual([1, 2]);

    const diff = runDeterministicTransform({
      operator: "diff",
      args: { input: "a\nb\nc", secondary_input: "a\nx\nc" },
    });
    expect(diff.ok && (diff.value as { added: number }).added).toBe(1);

    const tmpl = runDeterministicTransform({
      operator: "template",
      args: {
        template: "Hello {{name}} {{other}}",
        variables: { name: "{{other}}", other: "WORLD" },
      },
    });
    expect(tmpl.ok && tmpl.value).toBe("Hello {{other}} WORLD");

    const stats = runDeterministicTransform({
      operator: "stats",
      args: { input: "one two\nthree" },
    });
    expect(
      stats.ok && (stats.value as { lines: number; words: number }),
    ).toMatchObject({ lines: 2, words: 3 });
  });

  it("executes Ring-0 Packet Kernel (4 KiB Blob offload + WorkingNotes zero-copy pin + frontier advance) and Two-Phase Crash Recovery", async () => {
    const env = makeInMemoryKernelEnv();
    await Effect.runPromise(
      env.tx.transact(
        env.runs.upsert({
          executionId: EXE,
          workspaceId: WS,
          sessionId: SES,
          workId: null,
          workRevision: null,
          frontierEpoch: 0,
          contextEpochNumber: 0,
          turnSeq: 1,
          nextPacketSeq: 1,
          warmExecutorSessionId: null,
          warmExecutorEpoch: 0,
          status: "RUNNING",
          consecutiveFormatErrors: 0,
          budgetSpecJson: null,
          budgetUsageJson: "{}",
          suspendedPacketId: null,
          suspendedInstrIndex: null,
          waitTargetKind: null,
          waitCorrelationId: null,
          waitWatchWorkspacesJson: null,
          createdAt: NOW,
          updatedAt: NOW,
        }),
      ),
    );

    const { packet, toolCallRefs } = lowerToolCallsToPacket({
      turnSeq: 1,
      packetSeq: 1,
      toolCalls: [
        {
          callRef: "c_read_big",
          toolName: "read",
          argumentsJson: JSON.stringify({ path: "big.log", dst: "big" }),
        },
        {
          callRef: "c_pin_note",
          toolName: "mem",
          argumentsJson: JSON.stringify({
            action: "STORE",
            key: "log_ref",
            val: "$big",
            inputs: ["big"],
          }),
        },
      ],
    });

    const outcome = await Effect.runPromise(
      executeSemanticCpuPacket({
        packet,
        toolCallRefs,
        warmState: createFreshWarmExecutorState({
          workspaceId: WS,
          frontierEpoch: 0,
        }),
        deps: {
          executionId: EXE,
          workspaceId: WS,
          sessionId: SES,
          frontierEpoch: 0,
          contextEpochNumber: 0,
          providerTurnId: "pt_1",
          permissionMode: "Ask",
          isWorkEpisode: false,
          isRootWorkspace: true,
          tx: env.tx,
          packets: env.packets,
          intents: env.intents,
          registers: env.registers,
          workingNotes: env.workingNotes,
          blobPins: env.blobPins,
          blobs: env.blobs,
          executeCall: () =>
            Effect.succeed({
              ok: true as const,
              kind: "code_text",
              value: "L".repeat(6_000),
            }),
          now: () => NOW,
        },
      }),
    );

    expect(outcome.report.packetFlag).toBe("OK");
    expect(outcome.report.completed[0]?.value.mode).toBe("BLOB_REF");
    const blobId =
      outcome.report.completed[0]?.value.mode === "BLOB_REF"
        ? outcome.report.completed[0].value.blobId
        : "";
    // Pinned by BOTH REGISTER_SLOT and WORKING_NOTE (zero-copy passthrough!)
    expect(
      await Effect.runPromise(env.tx.transact(env.blobPins.countPins(blobId))),
    ).toBe(2);

    // Advance frontier_epoch -> archives notes & registers & releases all pins
    const adv = await Effect.runPromise(
      env.tx.transact(
        advanceWorkspaceFrontierAndArchive({
          workspaceId: WS,
          sessionId: SES,
          archivedAt: NOW,
          runs: env.runs,
          registers: env.registers,
          workingNotes: env.workingNotes,
          blobPins: env.blobPins,
          irqs: env.irqs,
        }),
      ),
    );
    expect(adv.nextFrontierEpoch).toBe(1);
    expect(adv.releasedPins).toBe(2);
    expect(
      await Effect.runPromise(env.tx.transact(env.blobPins.countPins(blobId))),
    ).toBe(0);

    // Simulate crash during non-idempotent shell@3 dispatch -> Phase 1 & Phase 2 Crash Recovery
    await Effect.runPromise(
      env.tx.transact(
        Effect.gen(function* () {
          yield* env.packets.insert({
            executionId: EXE,
            packetId: "t2_p1",
            packetSeq: 1,
            providerTurnId: "pt_2",
            toolCallRefsJson: JSON.stringify(["call_shell_crash"]),
            packetJson: "{}",
            decodePlanJson: "{}",
            status: "EXECUTING",
            reportJson: null,
            createdAt: NOW,
            committedAt: null,
          });
          yield* env.intents.insert({
            executionId: EXE,
            packetId: "t2_p1",
            instructionIndex: 0,
            attempt: 1,
            opcode: "CALL",
            targetName: "shell",
            effectClass: "SIDE_EFFECT",
            nonIdempotent: true,
            argsCanonicalSha256: "c".repeat(64),
            argsSummaryJson: '{"command":"deploy.sh"}',
            status: "INTENT_DISPATCHED",
            toolInvocationId: null,
            approvalId: null,
            commandId: null,
            resultRegRef: null,
            failureJson: null,
            resolvedByPrincipal: null,
            resolvedAt: null,
            createdAt: NOW,
            updatedAt: NOW,
          });
        }),
      ),
    );

    const sweep1 = await Effect.runPromise(
      env.tx.transact(
        runSemanticCpuStartupRecovery({
          now: NOW,
          runs: env.runs,
          packets: env.packets,
          intents: env.intents,
        }),
      ),
    );
    expect(sweep1.newlyBlockedOutcomeUnknown).toHaveLength(1);

    // Second restart sweep MUST be 100% idempotent (0 duplicate newlyBlocked)
    const sweep2 = await Effect.runPromise(
      env.tx.transact(
        runSemanticCpuStartupRecovery({
          now: NOW,
          runs: env.runs,
          packets: env.packets,
          intents: env.intents,
        }),
      ),
    );
    expect(sweep2.newlyBlockedOutcomeUnknown).toHaveLength(0);

    // Phase 2: Human resolves with ReExecute -> closes attempt 1, creates attempt 2 with :a2 callRef
    const run = (
      await Effect.runPromise(env.tx.transact(env.runs.findByExecutionId(EXE)))
    ).pipe(Option.getOrThrow);
    const crashedPacket = (
      await Effect.runPromise(env.tx.transact(env.packets.find(EXE, "t2_p1")))
    ).pipe(Option.getOrThrow);
    const crashedIntent = (
      await Effect.runPromise(
        env.tx.transact(env.intents.listByPacket(EXE, "t2_p1")),
      )
    )[0];
    if (crashedIntent === undefined) {
      throw new Error("missing crashedIntent");
    }

    const reexec = await Effect.runPromise(
      env.tx.transact(
        resolveSemanticCpuOutcomeUnknown({
          run,
          packet: crashedPacket,
          intent: crashedIntent,
          disposition: "ReExecute",
          resolvedByPrincipal: "user:local",
          now: NOW,
          runs: env.runs,
          packets: env.packets,
          intents: env.intents,
          registers: env.registers,
        }),
      ),
    );
    expect(reexec.nextAttempt).toBe(2);
    expect(reexec.nextCallRef).toBe("pt_2:i0:a2");

    // And MarkCompleted closes packet with exact paired tool_call_refs[] & outputUnavailable slot
    const attempt2 = (
      await Effect.runPromise(
        env.tx.transact(env.intents.listByPacket(EXE, "t2_p1")),
      )
    ).find((i) => i.attempt === 2);
    if (attempt2 === undefined) {
      throw new Error("missing attempt2");
    }
    const markDone = await Effect.runPromise(
      env.tx.transact(
        resolveSemanticCpuOutcomeUnknown({
          run,
          packet: crashedPacket,
          intent: attempt2,
          disposition: "MarkCompleted",
          resolvedByPrincipal: "user:local",
          declaredDst: "deploy_res",
          now: NOW,
          runs: env.runs,
          packets: env.packets,
          intents: env.intents,
          registers: env.registers,
        }),
      ),
    );
    expect(markDone.pairedToolResults).toHaveLength(1);
    expect(
      markDone.pairedToolResults[0]?._tag === "ToolResult" &&
        markDone.pairedToolResults[0].callRef === "call_shell_crash",
    ).toBe(true);
    const regSlot = await Effect.runPromise(
      env.tx.transact(env.registers.find(SES, "t2_p1.deploy_res")),
    );
    expect(Option.isSome(regSlot)).toBe(true);
  });

  it("classifies browser@1 as NonIdempotent barrier forbidden in Plan and ParallelReadOnly (#445)", () => {
    for (const tool of ["browser", "browser@1"] as const) {
      expect(
        resolveInstructionEffect({
          op: "CALL",
          tool,
          args: { action: "navigate", url: "https://github.com" },
          dst: "page",
        }),
      ).toEqual({
        effectClass: "SIDE_EFFECT",
        nonIdempotent: true,
        requiresBarrier: true,
        allowedInPlanMode: false,
      });
      expect(
        isBarrierToolCall({
          callRef: "c_browser",
          toolName: tool,
          argumentsJson: "{}",
        }),
      ).toBe(true);
    }

    const browserTool = {
      name: "browser",
      description: "Sandboxed browser",
      schemaJson: "{}",
      version: "1",
      hash: "browser-v1",
      capabilityMetadata: ["shell:exec", "net:read"],
      sideEffectSemantics: "NonIdempotent" as const,
    };
    const readTool = {
      name: "read",
      description: "Read file",
      schemaJson: "{}",
      version: "2",
      hash: "read-v2",
      capabilityMetadata: ["fs:read"],
      sideEffectSemantics: "ReadOnly" as const,
    };
    expect(
      filterToolsForMode({
        mode: "WarmMain",
        availableTools: [readTool, browserTool],
        permissionMode: "Plan",
        networkEnabled: true,
      }).map((t) => t.name),
    ).toEqual(["read"]);
    expect(
      filterToolsForMode({
        mode: "ParallelReadOnly",
        availableTools: [readTool, browserTool],
        permissionMode: "Ask",
        networkEnabled: true,
      }).map((t) => t.name),
    ).toEqual(["read"]);
    expect(
      filterToolsForMode({
        mode: "WarmMain",
        availableTools: [readTool, browserTool],
        permissionMode: "Ask",
        networkEnabled: true,
      }).map((t) => t.name),
    ).toEqual(["read", "browser"]);
  });
});
