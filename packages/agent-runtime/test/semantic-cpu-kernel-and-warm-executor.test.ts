import {
  bindInstructionArgs,
  type CanonicalPacketId,
  type CanonicalRegRef,
  type CpuBlobPinOwnerKind,
  decodePacketStages,
  ExecutionId,
  evaluateDreamingEligibility,
  evaluateWorkingNoteStore,
  INLINE_MAX_BYTES,
  makeAuditProvenance,
  parse,
  SessionId,
  validatePacket,
  WorkspaceId,
} from "@arbor/domain";
import {
  type BlobStorePortService,
  type CpuBlobPinRecord,
  type CpuBlobPinStoreService,
  type CpuInstructionIntentRecord,
  type CpuIntentStoreService,
  type CpuIrqRecord,
  type CpuIrqStoreService,
  type CpuPacketRecord,
  type CpuPacketStoreService,
  type CpuRegisterRecord,
  type CpuRegisterStoreService,
  type CpuRunRecord,
  type CpuRunStoreService,
  type CpuWorkingNoteRecord,
  type CpuWorkingNotesStoreService,
  type ModelFacingToolDefinition,
  type PortableModelRequestV2,
  sha256Hex,
  type TransactionPortService,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Option, Stream } from "effect";
import { describe, expect, it } from "vitest";
import {
  advanceWorkspaceFrontierAndArchive,
  createFreshWarmExecutorState,
  executeSemanticCpuPacket,
  lowerToolCallsToPacket,
  resolveSemanticCpuOutcomeUnknown,
  runDeterministicTransform,
  runSemanticCpuStartupRecovery,
  runSemanticExecutorStep,
  type WarmExecutorTurnOutput,
} from "../src/semantic-cpu/index.js";

const WS = parse(WorkspaceId)("ws_01960000-0000-7000-8000-000000001001");
const SES = parse(SessionId)("ses_01960000-0000-7000-8000-000000001002");
const EXE = parse(ExecutionId)("exe_01960000-0000-7000-8000-000000001003");
const NOW = "2026-12-16T16:30:00.000Z";

const makeInMemoryKernelEnv = () => {
  const blobMap = new Map<string, Uint8Array>();
  const blobs: BlobStorePortService = {
    put: (bytes) =>
      Effect.sync(() => {
        const id = sha256Hex(Buffer.from(bytes).toString("utf8"));
        blobMap.set(id, bytes);
        return id;
      }),
    get: (ref) =>
      Effect.sync(() => {
        const found = blobMap.get(ref);
        if (found === undefined) throw new Error(`missing blob ${ref}`);
        return found;
      }),
    stream: (ref) => Stream.fromEffect(blobs.get(ref)),
  };

  let frontierEpoch = 0;
  let intentSeq = 0;
  const runMap = new Map<string, CpuRunRecord>();
  const packetMap = new Map<string, CpuPacketRecord>();
  const intentList: CpuInstructionIntentRecord[] = [];
  const registerMap = new Map<string, CpuRegisterRecord>();
  const noteMap = new Map<string, CpuWorkingNoteRecord>();
  const pinMap = new Map<string, CpuBlobPinRecord>();
  const irqMap = new Map<string, CpuIrqRecord>();

  const runs: CpuRunStoreService = {
    upsert: (rec) =>
      Effect.sync(() => {
        runMap.set(rec.executionId, rec);
      }),
    findByExecutionId: (id) =>
      Effect.sync(() => Option.fromNullishOr(runMap.get(id))),
    findActiveByWorkspace: (wsId) =>
      Effect.sync(() =>
        [...runMap.values()].filter((r) => r.workspaceId === wsId),
      ),
    listByStatuses: (statuses) =>
      Effect.sync(() =>
        [...runMap.values()].filter((r) => statuses.includes(r.status)),
      ),
    nextTurnSeqForSession: () => Effect.succeed(1),
    getWorkspaceFrontierEpoch: () => Effect.sync(() => frontierEpoch),
    advanceWorkspaceFrontierEpoch: () =>
      Effect.sync(() => {
        frontierEpoch += 1;
        return frontierEpoch;
      }),
  };

  const packets: CpuPacketStoreService = {
    insert: (rec) =>
      Effect.sync(() => {
        packetMap.set(`${rec.executionId}:${rec.packetId}`, rec);
      }),
    updateStatus: (inp) =>
      Effect.sync(() => {
        const key = `${inp.executionId}:${inp.packetId}`;
        const prev = packetMap.get(key);
        if (prev !== undefined) {
          packetMap.set(key, {
            ...prev,
            status: inp.status,
            ...(inp.reportJson !== undefined
              ? { reportJson: inp.reportJson }
              : {}),
            ...(inp.committedAt !== undefined
              ? { committedAt: inp.committedAt }
              : {}),
          });
        }
      }),
    find: (e, p) =>
      Effect.sync(() => Option.fromNullishOr(packetMap.get(`${e}:${p}`))),
    listOpenByExecution: (e) =>
      Effect.sync(() =>
        [...packetMap.values()].filter(
          (p) => p.executionId === e && p.status !== "REPORT_COMMITTED",
        ),
      ),
  };

  const intents: CpuIntentStoreService = {
    insert: (rec) =>
      Effect.sync(() => {
        intentSeq += 1;
        const full: CpuInstructionIntentRecord = { ...rec, seq: intentSeq };
        intentList.push(full);
        return full;
      }),
    updateStatus: (inp) =>
      Effect.sync(() => {
        const idx = intentList.findIndex(
          (i) =>
            i.executionId === inp.executionId &&
            i.packetId === inp.packetId &&
            i.instructionIndex === inp.instructionIndex &&
            i.attempt === inp.attempt,
        );
        const prev = idx >= 0 ? intentList[idx] : undefined;
        if (prev !== undefined) {
          intentList[idx] = {
            ...prev,
            status: inp.status,
            ...(inp.approvalId !== undefined
              ? { approvalId: inp.approvalId }
              : {}),
            ...(inp.resultRegRef !== undefined
              ? { resultRegRef: inp.resultRegRef }
              : {}),
            ...(inp.failureJson !== undefined
              ? { failureJson: inp.failureJson }
              : {}),
            ...(inp.resolvedByPrincipal !== undefined
              ? { resolvedByPrincipal: inp.resolvedByPrincipal }
              : {}),
            ...(inp.resolvedAt !== undefined
              ? { resolvedAt: inp.resolvedAt }
              : {}),
            updatedAt: inp.updatedAt,
          };
        }
      }),
    listByPacket: (e, p) =>
      Effect.sync(() =>
        intentList.filter((i) => i.executionId === e && i.packetId === p),
      ),
    listUnfinished: (e) =>
      Effect.sync(() =>
        intentList.filter(
          (i) =>
            (e === undefined || i.executionId === e) &&
            (i.status === "INTENT_PENDING" ||
              i.status === "AWAITING_APPROVAL" ||
              i.status === "INTENT_DISPATCHED" ||
              i.status === "OUTCOME_UNKNOWN"),
        ),
      ),
  };

  const registers: CpuRegisterStoreService = {
    insert: (rec) =>
      Effect.sync(() => {
        registerMap.set(`${rec.sessionId}:${rec.regRef}`, rec);
      }),
    find: (s, r) =>
      Effect.sync(() => Option.fromNullishOr(registerMap.get(`${s}:${r}`))),
    listActive: (s, f) =>
      Effect.sync(() =>
        [...registerMap.values()].filter(
          (r) =>
            r.sessionId === s && r.frontierEpoch === f && r.archivedAt === null,
        ),
      ),
    archiveUpToFrontier: (s, maxF, at) =>
      Effect.sync(() => {
        let count = 0;
        for (const [k, v] of registerMap.entries()) {
          if (
            v.sessionId === s &&
            v.frontierEpoch <= maxF &&
            v.archivedAt === null
          ) {
            registerMap.set(k, { ...v, archivedAt: at });
            count += 1;
          }
        }
        return count;
      }),
  };

  const workingNotes: CpuWorkingNotesStoreService = {
    upsert: (rec) =>
      Effect.sync(() => {
        noteMap.set(
          `${rec.sessionId}:${rec.frontierEpoch}:${rec.noteKey}`,
          rec,
        );
      }),
    find: (s, f, k) =>
      Effect.sync(() => Option.fromNullishOr(noteMap.get(`${s}:${f}:${k}`))),
    listByFrontier: (s, f) =>
      Effect.sync(() =>
        [...noteMap.values()].filter(
          (n) => n.sessionId === s && n.frontierEpoch === f,
        ),
      ),
    archiveUpToFrontier: (s, maxF, at) =>
      Effect.sync(() => {
        let count = 0;
        for (const [k, v] of noteMap.entries()) {
          if (
            v.sessionId === s &&
            v.frontierEpoch <= maxF &&
            v.status !== "ARCHIVED"
          ) {
            noteMap.set(k, { ...v, status: "ARCHIVED", updatedAt: at });
            count += 1;
          }
        }
        return count;
      }),
  };

  const blobPins: CpuBlobPinStoreService = {
    pin: (rec) =>
      Effect.sync(() => {
        pinMap.set(`${rec.blobId}:${rec.ownerKind}:${rec.ownerId}`, rec);
      }),
    unpinOwner: (ownerKind: CpuBlobPinOwnerKind, ownerId: string) =>
      Effect.sync(() => {
        let count = 0;
        for (const [k, v] of pinMap.entries()) {
          if (v.ownerKind === ownerKind && v.ownerId === ownerId) {
            pinMap.delete(k);
            count += 1;
          }
        }
        return count;
      }),
    releaseByFrontier: (wsId, maxF) =>
      Effect.sync(() => {
        let count = 0;
        for (const [k, v] of pinMap.entries()) {
          if (v.workspaceId === wsId && v.frontierEpoch <= maxF) {
            pinMap.delete(k);
            count += 1;
          }
        }
        return count;
      }),
    releaseByWorkspace: (wsId) =>
      Effect.sync(() => {
        let count = 0;
        for (const [k, v] of pinMap.entries()) {
          if (v.workspaceId === wsId) {
            pinMap.delete(k);
            count += 1;
          }
        }
        return count;
      }),
    countPins: (blobId) =>
      Effect.sync(
        () => [...pinMap.values()].filter((p) => p.blobId === blobId).length,
      ),
    listPinnedBlobIds: () =>
      Effect.sync(() => [
        ...new Set([...pinMap.values()].map((p) => p.blobId)),
      ]),
  };

  const irqs: CpuIrqStoreService = {
    enqueueIdempotent: (rec) =>
      Effect.sync(() => {
        const dup = [...irqMap.values()].find(
          (i) =>
            i.workspaceId === rec.workspaceId && i.dedupKey === rec.dedupKey,
        );
        if (dup !== undefined) return { inserted: false, record: dup };
        irqMap.set(rec.irqId, rec);
        return { inserted: true, record: rec };
      }),
    listPending: (wsId, f) =>
      Effect.sync(() =>
        [...irqMap.values()]
          .filter(
            (i) =>
              i.workspaceId === wsId &&
              i.status === "PENDING" &&
              (f === undefined || i.originFrontierEpoch === f),
          )
          .sort((a, b) => a.priority - b.priority),
      ),
    markConsumed: (inp) =>
      Effect.sync(() => {
        const prev = irqMap.get(inp.irqId);
        if (prev !== undefined) {
          irqMap.set(inp.irqId, {
            ...prev,
            status: "CONSUMED",
            consumedAt: inp.consumedAt,
          });
        }
      }),
    cancelUpToFrontier: (wsId, maxF) =>
      Effect.sync(() => {
        let count = 0;
        for (const [k, v] of irqMap.entries()) {
          if (
            v.workspaceId === wsId &&
            v.originFrontierEpoch <= maxF &&
            v.status === "PENDING"
          ) {
            irqMap.set(k, { ...v, status: "CANCELLED" });
            count += 1;
          }
        }
        return count;
      }),
  };

  const tx: TransactionPortService = {
    transact: (eff) =>
      Effect.provideService(eff, TransactionScope, {
        _tag: "TransactionScope",
      } as never),
  };

  return {
    blobs,
    blobMap,
    runs,
    packets,
    intents,
    registers,
    workingNotes,
    blobPins,
    irqs,
    tx,
    runMap,
    packetMap,
    intentList,
    registerMap,
    noteMap,
    pinMap,
  };
};

const sampleTools: ReadonlyArray<ModelFacingToolDefinition> = [
  {
    name: "read",
    version: "2",
    hash: "h_read",
    description: "Read file",
    schemaJson: "{}",
    capabilityMetadata: ["fs:read"],
    sideEffectSemantics: "ReadOnly",
  },
  {
    name: "edit",
    version: "1",
    hash: "h_edit",
    description: "Edit file",
    schemaJson: "{}",
    capabilityMetadata: ["fs:write"],
    sideEffectSemantics: "Idempotent",
  },
  {
    name: "shell",
    version: "3",
    hash: "h_shell",
    description: "Run shell",
    schemaJson: "{}",
    capabilityMetadata: ["shell:exec"],
    sideEffectSemantics: "NonIdempotent",
  },
  {
    name: "fetch",
    version: "1",
    hash: "h_fetch",
    description: "Fetch web",
    schemaJson: "{}",
    capabilityMetadata: ["net:read"],
    sideEffectSemantics: "ReadOnly",
  },
];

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

    // Dreaming 4 guardrails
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

  it("enforces Append-Only D-Cache invalidation, Clean Commit vs Dirty-Step Flush, 75% Watermark Yield, In-Place Approval Resume & 4 KiB Report Gate", async () => {
    const env = makeInMemoryKernelEnv();
    const capturedRequests: PortableModelRequestV2[] = [];

    // 1. Clean Commit + Append-Only D-Cache invalidation (zero historical prefix mutation!)
    let turnIdx = 0;
    const step1Turns: WarmExecutorTurnOutput[] = [
      {
        text: "Reading foo.ts",
        toolCalls: [
          {
            callRef: "c_read",
            toolName: "read",
            argumentsJson: JSON.stringify({ path: "foo.ts" }),
          },
        ],
      },
      {
        text: "Editing foo.ts",
        toolCalls: [
          {
            callRef: "c_edit",
            toolName: "edit",
            argumentsJson: JSON.stringify({ path: "foo.ts", newText: "v2" }),
          },
        ],
      },
      {
        text: "Updated foo.ts cleanly.",
        toolCalls: [],
      },
    ];

    const step1 = await Effect.runPromise(
      env.tx.transact(
        runSemanticExecutorStep({
          request: { mode: "WarmMain", goal: "Read and fix foo.ts" },
          warmState: createFreshWarmExecutorState({
            workspaceId: WS,
            frontierEpoch: 0,
          }),
          deps: {
            workspaceId: WS,
            frontierEpoch: 0,
            modelRef: "deepseek-v4-flash",
            contextWindowTokens: 100_000,
            maxOutputTokens: 2048,
            permissionMode: "Ask",
            networkEnabled: false,
            systemInstructions: [
              { slotId: "sys", authorityRole: "A0", text: "WarmExecutor" },
            ],
            availableTools: sampleTools,
            invokeModel: (req) =>
              Effect.sync(() => {
                capturedRequests.push(req);
                const next = step1Turns[turnIdx++];
                if (next === undefined) throw new Error("unexpected turn");
                return next;
              }),
            invokeTool: ({ toolName }) =>
              Effect.succeed(
                toolName === "read"
                  ? {
                      status: "Succeeded" as const,
                      output: "export const a = 1;",
                      readFile: { path: "foo.ts", contentHash: "11111111aaaa" },
                    }
                  : {
                      status: "Succeeded" as const,
                      output: "ok",
                      mutatedFile: {
                        path: "foo.ts",
                        contentHash: "22222222bbbb",
                        action: "modified" as const,
                      },
                    },
              ),
            blobs: env.blobs,
            blobPins: env.blobPins,
            now: () => NOW,
          },
        }),
      ),
    );

    expect(step1.report.status).toBe("OK");
    expect(step1.report.flushedDirtyTrace).toBe(false);
    // Prefix byte-stability: earlier read ToolResult MUST NOT be mutated; edit ToolResult appends D-CACHE marker
    const readResItem = step1.nextWarmState.messages.find(
      (m) => m._tag === "ToolResult" && m.callRef === "c_read",
    );
    const editResItem = step1.nextWarmState.messages.find(
      (m) => m._tag === "ToolResult" && m.callRef === "c_edit",
    );
    expect(
      readResItem?._tag === "ToolResult" &&
        readResItem.outputText.includes("export const a = 1;"),
    ).toBe(true);
    expect(
      editResItem?._tag === "ToolResult" &&
        editResItem.outputText.includes("[D-CACHE INVALIDATED: foo.ts"),
    ).toBe(true);
    const checkpointK = step1.nextWarmState.messages.length;

    // 2. Dirty-Step Pipeline Flush (>= 6 tool calls & >= 2 failed retries) rolls back to checkpointK and appends 3-part summary
    let dirtyTurn = 0;
    const step2 = await Effect.runPromise(
      env.tx.transact(
        runSemanticExecutorStep({
          request: { mode: "WarmMain", goal: "Fix tricky test" },
          warmState: step1.nextWarmState,
          deps: {
            workspaceId: WS,
            frontierEpoch: 0,
            modelRef: "deepseek-v4-flash",
            contextWindowTokens: 100_000,
            maxOutputTokens: 2048,
            permissionMode: "Ask",
            networkEnabled: false,
            systemInstructions: [
              { slotId: "sys", authorityRole: "A0", text: "WarmExecutor" },
            ],
            availableTools: sampleTools,
            invokeModel: () =>
              Effect.sync(() => {
                dirtyTurn += 1;
                if (dirtyTurn <= 6) {
                  return {
                    text: "",
                    toolCalls: [
                      {
                        callRef: `dirty_${dirtyTurn}`,
                        toolName: "shell",
                        argumentsJson: JSON.stringify({
                          command: `attempt ${dirtyTurn}`,
                        }),
                      },
                    ],
                  };
                }
                return { text: "Finally fixed after retries.", toolCalls: [] };
              }),
            invokeTool: ({ callRef }) =>
              Effect.succeed(
                callRef === "dirty_1" || callRef === "dirty_2"
                  ? { status: "Failed" as const, error: "bad approach X" }
                  : {
                      status: "Succeeded" as const,
                      output: "pass",
                      verifiedFact: { summary: "unit tests passed" },
                    },
              ),
            blobs: env.blobs,
            blobPins: env.blobPins,
            now: () => NOW,
          },
        }),
      ),
    );
    expect(step2.report.flushedDirtyTrace).toBe(true);
    // Exact pre-step checkpoint K preserved byte-for-byte + 1 compact 3-part Commit summary!
    expect(step2.nextWarmState.messages.length).toBe(checkpointK + 1);
    expect(step2.nextWarmState.messages.slice(0, checkpointK)).toEqual(
      step1.nextWarmState.messages,
    );
    const commitMsg = step2.nextWarmState.messages[checkpointK];
    expect(
      commitMsg?._tag === "ContextUpdate" &&
        commitMsg.text.includes("Avoid repeating:") &&
        commitMsg.text.includes("bad approach X"),
    ).toBe(true);

    // 3. No artificial 12-turn cap + 75% mid-step natural watermark graceful handoff
    let smoothTurn = 0;
    const step3 = await Effect.runPromise(
      env.tx.transact(
        runSemanticExecutorStep({
          request: { mode: "WarmMain", goal: "Large refactor across 15 files" },
          warmState: createFreshWarmExecutorState({
            workspaceId: WS,
            frontierEpoch: 0,
          }),
          deps: {
            workspaceId: WS,
            frontierEpoch: 0,
            modelRef: "deepseek-v4-flash",
            contextWindowTokens: 10_000,
            maxOutputTokens: 1024,
            permissionMode: "Bypass",
            networkEnabled: false,
            systemInstructions: [
              { slotId: "sys", authorityRole: "A0", text: "WarmExecutor" },
            ],
            availableTools: sampleTools,
            invokeModel: () =>
              Effect.sync(() => {
                smoothTurn += 1;
                return {
                  text: "",
                  observedInputTokens: smoothTurn * 550,
                  observedOutputTokens: 50,
                  toolCalls: [
                    {
                      callRef: `big_${smoothTurn}`,
                      toolName: "edit",
                      argumentsJson: JSON.stringify({
                        path: `f${smoothTurn}.ts`,
                      }),
                    },
                  ],
                };
              }),
            invokeTool: () =>
              Effect.succeed({ status: "Succeeded" as const, output: "ok" }),
            blobs: env.blobs,
            blobPins: env.blobPins,
            now: () => NOW,
          },
        }),
      ),
    );
    // Ran > 12 turns (proving zero 12-turn artificial hard cap!) then gracefully yielded at >= 75% (7500/10000)
    expect(smoothTurn).toBeGreaterThanOrEqual(13);
    expect(step3.report.status).toBe("YIELDED_WATERMARK");
    expect(step3.report.resetAfterStep).toBe(true);
    expect(step3.nextWarmState.messages).toHaveLength(0);
    expect(step3.nextWarmState.warmEpoch).toBe(1);

    // 4. In-place Ask approval pause & resume preserves warm cache
    let pausedCalls = 0;
    const pausedStep = await Effect.runPromise(
      env.tx.transact(
        runSemanticExecutorStep({
          request: { mode: "WarmMain", goal: "Push branch" },
          warmState: step1.nextWarmState,
          deps: {
            workspaceId: WS,
            frontierEpoch: 0,
            modelRef: "deepseek-v4-flash",
            contextWindowTokens: 100_000,
            maxOutputTokens: 1024,
            permissionMode: "Ask",
            networkEnabled: false,
            systemInstructions: [
              { slotId: "sys", authorityRole: "A0", text: "WarmExecutor" },
            ],
            availableTools: sampleTools,
            invokeModel: () =>
              Effect.succeed({
                text: "Running git push",
                toolCalls: [
                  {
                    callRef: "c_push",
                    toolName: "shell",
                    argumentsJson: JSON.stringify({ command: "git push" }),
                  },
                ],
              }),
            invokeTool: () => {
              pausedCalls += 1;
              return Effect.succeed({
                status: "ApprovalRequired" as const,
                approvalId: "apr_1",
                summary: "git push",
              });
            },
            blobs: env.blobs,
            blobPins: env.blobPins,
            now: () => NOW,
          },
        }),
      ),
    );
    expect(pausedCalls).toBe(1);
    expect(pausedStep.suspendedApprovalId).toBe("apr_1");
    expect(pausedStep.nextWarmState.pausedApproval?.approvalId).toBe("apr_1");
    expect(pausedStep.nextWarmState.messages.length).toBeGreaterThan(
      checkpointK,
    );

    const resumedStep = await Effect.runPromise(
      env.tx.transact(
        runSemanticExecutorStep({
          request: {
            mode: "WarmMain",
            goal: "Push branch",
            resumeApprovedCall: { approvalId: "apr_1", decision: "Approved" },
          },
          warmState: pausedStep.nextWarmState,
          deps: {
            workspaceId: WS,
            frontierEpoch: 0,
            modelRef: "deepseek-v4-flash",
            contextWindowTokens: 100_000,
            maxOutputTokens: 1024,
            permissionMode: "Ask",
            networkEnabled: false,
            systemInstructions: [
              { slotId: "sys", authorityRole: "A0", text: "WarmExecutor" },
            ],
            availableTools: sampleTools,
            invokeModel: () =>
              Effect.succeed({ text: "Push succeeded!", toolCalls: [] }),
            invokeTool: () =>
              Effect.succeed({
                status: "Succeeded" as const,
                output: "pushed",
              }),
            blobs: env.blobs,
            blobPins: env.blobPins,
            now: () => NOW,
          },
        }),
      ),
    );
    expect(resumedStep.report.status).toBe("OK");
    expect(resumedStep.nextWarmState.pausedApproval).toBeUndefined();

    // 5. Deterministic 4 KiB Report Gate offloads oversized summary to .blobs
    const hugeStep = await Effect.runPromise(
      env.tx.transact(
        runSemanticExecutorStep({
          request: { mode: "PureExtract", goal: "Summarize" },
          warmState: createFreshWarmExecutorState({
            workspaceId: WS,
            frontierEpoch: 0,
          }),
          deps: {
            workspaceId: WS,
            frontierEpoch: 0,
            modelRef: "deepseek-v4-flash",
            contextWindowTokens: 100_000,
            maxOutputTokens: 1024,
            permissionMode: "Ask",
            networkEnabled: false,
            systemInstructions: [
              { slotId: "sys", authorityRole: "A0", text: "Extract" },
            ],
            availableTools: sampleTools,
            invokeModel: (req) => {
              expect(req.toolChoice).toBe("none");
              expect(req.toolDefinitions).toHaveLength(0);
              return Effect.succeed({
                text: "X".repeat(8000),
                toolCalls: [],
              });
            },
            invokeTool: () =>
              Effect.succeed({ status: "Succeeded" as const, output: "n/a" }),
            blobs: env.blobs,
            blobPins: env.blobPins,
            now: () => NOW,
          },
        }),
      ),
    );
    expect(
      Buffer.byteLength(hugeStep.serializedReportJson, "utf8"),
    ).toBeLessThanOrEqual(INLINE_MAX_BYTES);
    expect(hugeStep.offloadedReportBlobId).toBeDefined();
    expect(
      hugeStep.report.blobRefs.some((b) => b.label === "full_executor_report"),
    ).toBe(true);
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
});
