import {
  type EffectiveFileChange,
  type ExecutorHandoffReport,
  INLINE_MAX_BYTES,
  recordWarmFileMutation,
  recordWarmFileRead,
  type VerifiedFactEntry,
  type WarmDCacheState,
} from "@arbor/domain";
import { previewPayloadBytes } from "@arbor/model-context";
import {
  type AssertionCheckerPortService,
  type BlobStoreError,
  type PortableInputItem,
  type SemanticCpuStoreError,
  sha256Hex,
  type TransactionOperationalFailure,
  type TransactionPortService,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { enforceExecutorReportGate } from "./register-and-blob.js";
import { runDeterministicTransform } from "./transform-ops.js";
import {
  type ExecuteSemanticStepDependencies,
  type ExecutorToolExecutionResult,
  extractTargetPath,
  MUTATING_FILE_TOOL_NAMES,
  parseJsonObject,
  type WarmExecutorToolCall,
} from "./warm-executor-types.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });
const DEFAULT_READ_BLOB_MAX_BYTES = 16_384;
const HARD_READ_BLOB_MAX_BYTES = 65_536;
const MAX_TRANSFORM_BLOB_BYTES = 16 * 1024 * 1024;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/iu;

const extractBlobIdCandidate = (value: unknown): string | null => {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("blob:")) {
      const hex = trimmed.slice(5).trim();
      return hex.length > 0 ? hex : null;
    }
    if (SHA256_HEX_RE.test(trimmed)) return trimmed;
    return null;
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const obj = value as {
      readonly blobId?: unknown;
      readonly blob_id?: unknown;
    };
    if (typeof obj.blobId === "string" && obj.blobId.trim().length > 0) {
      return obj.blobId.trim().replace(/^blob:/u, "");
    }
    if (typeof obj.blob_id === "string" && obj.blob_id.trim().length > 0) {
      return obj.blob_id.trim().replace(/^blob:/u, "");
    }
  }
  return null;
};

const hydrateTransformOperand = (
  value: unknown,
  blobs: ExecuteSemanticStepDependencies<unknown>["blobs"],
): Effect.Effect<unknown> =>
  Effect.gen(function* () {
    const blobId = extractBlobIdCandidate(value);
    if (blobId === null) return value;
    const bytes = yield* Effect.match(blobs.get(blobId), {
      onSuccess: (data) => data,
      onFailure: () => null,
    });
    if (bytes === null) return value;
    if (bytes.byteLength > MAX_TRANSFORM_BLOB_BYTES) {
      return decoder.decode(bytes.subarray(0, MAX_TRANSFORM_BLOB_BYTES));
    }
    return decoder.decode(bytes);
  });

const withPinTx = <A, E>(
  tx: TransactionPortService | undefined,
  effect: Effect.Effect<A, E, TransactionScope>,
): Effect.Effect<A, E | TransactionOperationalFailure> =>
  Effect.gen(function* () {
    const ambient = yield* Effect.serviceOption(TransactionScope);
    if (Option.isSome(ambient)) {
      return yield* Effect.provideService(
        effect,
        TransactionScope,
        ambient.value,
      );
    }
    if (tx !== undefined) {
      return yield* tx.transact(effect);
    }
    return yield* Effect.provideService(effect, TransactionScope, {
      session: { id: "inline" },
    });
  });

export interface WarmStepMutableTrackers {
  dCache: WarmDCacheState;
  toolCallsCount: number;
  failedRetryCount: number;
  hasErrorChurn: boolean;
  readonly executorTurns: () => number;
  readonly effectiveChanges: EffectiveFileChange[];
  readonly verifiedFacts: VerifiedFactEntry[];
  readonly failedNotes: string[];
  readonly blobRefs: Array<{
    readonly blobId: string;
    readonly kind: string;
    readonly label: string;
  }>;
}

export type SingleToolDispatchOutcome =
  | {
      readonly kind: "Result";
      readonly item: Extract<
        PortableInputItem,
        { readonly _tag: "ToolResult" }
      >;
    }
  | {
      readonly kind: "ApprovalRequired";
      readonly approvalId: string;
      readonly summary: string;
    }
  | {
      readonly kind: "RejectedByHuman";
      readonly feedback: string;
    };

const tryParseInlineJsonObject = (
  raw: string,
): Record<string, unknown> | null => {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Plain text output.
  }
  return null;
};

export const materializeToolResultItem = <EProvider>(input: {
  readonly call: WarmExecutorToolCall;
  readonly output: unknown;
  readonly kind: string;
  readonly statusOverride?: "Succeeded" | "Failed";
  readonly deps: ExecuteSemanticStepDependencies<EProvider>;
  readonly blobRefs: WarmStepMutableTrackers["blobRefs"];
  readonly invalidationMarkers: ReadonlyArray<string>;
}): Effect.Effect<
  Extract<SingleToolDispatchOutcome, { readonly kind: "Result" }>,
  BlobStoreError | SemanticCpuStoreError | TransactionOperationalFailure
> =>
  Effect.gen(function* () {
    const resultStatus = input.statusOverride ?? ("Succeeded" as const);
    const rawText =
      typeof input.output === "string"
        ? input.output
        : JSON.stringify(input.output);
    const bytes = encoder.encode(rawText);
    const markers =
      input.invalidationMarkers.length > 0
        ? { dCacheInvalidations: input.invalidationMarkers }
        : {};

    if (bytes.byteLength <= INLINE_MAX_BYTES) {
      let payload: string;
      if (typeof input.output === "string") {
        const parsedObj = tryParseInlineJsonObject(rawText);
        if (parsedObj !== null) {
          // Avoid double-JSON-escaping structured tool observations (shell, read, grep, etc.).
          payload =
            input.invalidationMarkers.length > 0
              ? JSON.stringify({ ...parsedObj, ...markers })
              : rawText;
        } else {
          payload =
            input.invalidationMarkers.length > 0
              ? JSON.stringify({ result: input.output, ...markers })
              : JSON.stringify({ text: input.output });
        }
      } else {
        payload =
          input.invalidationMarkers.length > 0
            ? JSON.stringify({ result: input.output, ...markers })
            : rawText;
      }
      return {
        kind: "Result" as const,
        item: {
          _tag: "ToolResult" as const,
          callRef: input.call.callRef,
          toolName: input.call.toolName,
          status: resultStatus,
          outputText: payload,
          observationRef: `exec:${input.call.callRef}`,
          artifactRefs: [],
          truncated: false,
        },
      };
    }

    const blobId = yield* input.deps.blobs.put(bytes);
    if (input.deps.blobPins !== undefined) {
      const pins = input.deps.blobPins;
      yield* withPinTx(
        input.deps.tx,
        pins.pin({
          blobId,
          ownerKind: "REGISTER_SLOT",
          ownerId: `executor:${input.deps.workspaceId}:${input.call.callRef}`,
          workspaceId: input.deps.workspaceId,
          frontierEpoch: input.deps.frontierEpoch,
          trust: {
            trustLevel: "UNTRUSTED_DATA",
            externalTainted:
              input.call.toolName === "fetch" ||
              input.call.toolName === "websearch",
          },
          createdAt: input.deps.now(),
        }),
      );
    }
    input.blobRefs.push({
      blobId,
      kind: input.kind,
      label: `${input.call.toolName}:${input.call.callRef}`,
    });
    const preview = previewPayloadBytes({ kind: input.kind, bytes });
    return {
      kind: "Result" as const,
      item: {
        _tag: "ToolResult" as const,
        callRef: input.call.callRef,
        toolName: input.call.toolName,
        status: resultStatus,
        outputText: JSON.stringify({
          _tag: "BlobRef",
          blobId,
          kind: input.kind,
          sizeBytes: bytes.byteLength,
          preview,
          hint: "Inspect full payload via read_blob(blob_id, offset_bytes, max_bytes) or transform(operator, input='blob:<id>') instead of re-running the tool.",
          ...markers,
        }),
        observationRef: `exec:${input.call.callRef}`,
        artifactRefs: [blobId],
        truncated: true,
      },
    };
  });

const handleExternalOutcome = <EProvider>(input: {
  readonly call: WarmExecutorToolCall;
  readonly parsedArgs: Record<string, unknown>;
  readonly outcome: ExecutorToolExecutionResult;
  readonly isAssertShell: boolean;
  readonly deps: ExecuteSemanticStepDependencies<EProvider>;
  readonly trackers: WarmStepMutableTrackers;
}): Effect.Effect<
  SingleToolDispatchOutcome,
  BlobStoreError | SemanticCpuStoreError | TransactionOperationalFailure
> =>
  Effect.gen(function* () {
    const { call, parsedArgs, outcome, isAssertShell, deps, trackers } = input;
    if (outcome.status === "ApprovalRequired") {
      return {
        kind: "ApprovalRequired" as const,
        approvalId: outcome.approvalId,
        summary: outcome.summary,
      };
    }
    if (outcome.status === "RejectedByHuman") {
      return {
        kind: "RejectedByHuman" as const,
        feedback: outcome.feedback,
      };
    }
    if (outcome.status === "Failed") {
      trackers.failedRetryCount += 1;
      trackers.hasErrorChurn = true;
      trackers.failedNotes.push(
        `${call.toolName} failed: ${outcome.error.slice(0, 140)}`,
      );
      return {
        kind: "Result" as const,
        item: {
          _tag: "ToolResult" as const,
          callRef: call.callRef,
          toolName: call.toolName,
          status: "Failed" as const,
          outputText: JSON.stringify({ error: outcome.error }),
          observationRef: `exec:${call.callRef}`,
          artifactRefs: [],
          truncated: false,
        },
      };
    }

    const invalidationMarkers: string[] = [];
    if (outcome.readFile !== undefined) {
      trackers.dCache = recordWarmFileRead(trackers.dCache, {
        path: outcome.readFile.path,
        contentHash: outcome.readFile.contentHash,
        turn: trackers.executorTurns(),
      });
    } else if (call.toolName === "read") {
      const readPath = extractTargetPath(parsedArgs);
      if (readPath !== null) {
        const contentText =
          typeof outcome.output === "string"
            ? outcome.output
            : JSON.stringify(outcome.output);
        trackers.dCache = recordWarmFileRead(trackers.dCache, {
          path: readPath,
          contentHash: sha256Hex(contentText),
          turn: trackers.executorTurns(),
        });
      }
    }

    if (outcome.mutatedFile !== undefined) {
      trackers.effectiveChanges.push(outcome.mutatedFile);
      const mut = recordWarmFileMutation(trackers.dCache, {
        path: outcome.mutatedFile.path,
        newContentHash: outcome.mutatedFile.contentHash,
        turn: trackers.executorTurns(),
      });
      trackers.dCache = mut.state;
      if (mut.invalidationMarker !== null) {
        invalidationMarkers.push(mut.invalidationMarker);
      }
    } else if (MUTATING_FILE_TOOL_NAMES.has(call.toolName)) {
      const mutPath = extractTargetPath(parsedArgs);
      if (mutPath !== null) {
        const hash = sha256Hex(
          `${call.argumentsJson}:${JSON.stringify(outcome.output)}`,
        );
        const action: EffectiveFileChange["action"] =
          call.toolName === "delete"
            ? "deleted"
            : call.toolName === "move"
              ? "moved"
              : call.toolName === "write"
                ? "created"
                : "modified";
        trackers.effectiveChanges.push({
          path: mutPath,
          contentHash: hash,
          action,
        });
        const mut = recordWarmFileMutation(trackers.dCache, {
          path: mutPath,
          newContentHash: hash,
          turn: trackers.executorTurns(),
        });
        trackers.dCache = mut.state;
        if (mut.invalidationMarker !== null) {
          invalidationMarkers.push(mut.invalidationMarker);
        }
      }
    }

    if (isAssertShell && outcome.commandExitNonZero === true) {
      trackers.failedRetryCount += 1;
      trackers.hasErrorChurn = true;
      trackers.failedNotes.push("assert(shell_command) FAIL (non-zero exit)");
      return yield* materializeToolResultItem({
        call,
        output: outcome.output,
        kind: outcome.kind ?? "shell_output",
        statusOverride: "Failed",
        deps,
        blobRefs: trackers.blobRefs,
        invalidationMarkers,
      });
    }

    if (outcome.verifiedFact !== undefined) {
      trackers.verifiedFacts.push(outcome.verifiedFact);
    } else if (isAssertShell) {
      trackers.verifiedFacts.push({ summary: "assert(shell_command) PASS" });
    }

    return yield* materializeToolResultItem({
      call,
      output: outcome.output,
      kind:
        outcome.kind ??
        (call.toolName === "shell" ? "shell_output" : "code_text"),
      deps,
      blobRefs: trackers.blobRefs,
      invalidationMarkers,
    });
  });

export const dispatchWarmToolCall = <EProvider>(input: {
  readonly call: WarmExecutorToolCall;
  readonly isBarrier: boolean;
  readonly assertionChecker: AssertionCheckerPortService;
  readonly deps: ExecuteSemanticStepDependencies<EProvider>;
  readonly trackers: WarmStepMutableTrackers;
}): Effect.Effect<
  SingleToolDispatchOutcome,
  | EProvider
  | BlobStoreError
  | SemanticCpuStoreError
  | TransactionOperationalFailure
> =>
  Effect.gen(function* () {
    const { call, isBarrier, assertionChecker, deps, trackers } = input;
    trackers.toolCallsCount += 1;
    deps.onExecutorProgress?.({
      phase: "tool",
      detail: `${call.toolName} (${call.callRef})`,
    });
    const parsedArgs = parseJsonObject(call.argumentsJson);

    if (call.toolName === "read_blob") {
      const rawId =
        typeof parsedArgs.blob_id === "string"
          ? parsedArgs.blob_id
          : typeof parsedArgs.blobId === "string"
            ? parsedArgs.blobId
            : "";
      const blobId = rawId.trim().replace(/^blob:/u, "");
      if (blobId.length === 0) {
        return {
          kind: "Result" as const,
          item: {
            _tag: "ToolResult" as const,
            callRef: call.callRef,
            toolName: "read_blob",
            status: "Failed" as const,
            outputText: JSON.stringify({
              error: "INVALID_ARGUMENTS",
              detail: "read_blob requires a non-empty blob_id",
            }),
            observationRef: `exec:${call.callRef}`,
            artifactRefs: [],
            truncated: false,
          },
        };
      }
      const allBytes = yield* Effect.match(deps.blobs.get(blobId), {
        onSuccess: (data) => data,
        onFailure: () => null,
      });
      if (allBytes === null) {
        return {
          kind: "Result" as const,
          item: {
            _tag: "ToolResult" as const,
            callRef: call.callRef,
            toolName: "read_blob",
            status: "Failed" as const,
            outputText: JSON.stringify({
              error: "BLOB_NOT_FOUND",
              detail: `Blob ${blobId} was not found in store`,
            }),
            observationRef: `exec:${call.callRef}`,
            artifactRefs: [],
            truncated: false,
          },
        };
      }
      const offsetBytes =
        typeof parsedArgs.offset_bytes === "number" &&
        Number.isFinite(parsedArgs.offset_bytes) &&
        parsedArgs.offset_bytes >= 0
          ? Math.floor(parsedArgs.offset_bytes)
          : 0;
      const requestedMax =
        typeof parsedArgs.max_bytes === "number" &&
        Number.isFinite(parsedArgs.max_bytes) &&
        parsedArgs.max_bytes > 0
          ? Math.floor(parsedArgs.max_bytes)
          : DEFAULT_READ_BLOB_MAX_BYTES;
      const maxBytes = Math.min(HARD_READ_BLOB_MAX_BYTES, requestedMax);
      const start = Math.min(offsetBytes, allBytes.byteLength);
      const end = Math.min(allBytes.byteLength, start + maxBytes);
      const slice = allBytes.subarray(start, end);
      return {
        kind: "Result" as const,
        item: {
          _tag: "ToolResult" as const,
          callRef: call.callRef,
          toolName: "read_blob",
          status: "Succeeded" as const,
          outputText: JSON.stringify({
            blobId,
            totalBytes: allBytes.byteLength,
            offsetBytes: start,
            returnedBytes: slice.byteLength,
            hasMore: end < allBytes.byteLength,
            text: decoder.decode(slice),
          }),
          observationRef: `exec:${call.callRef}`,
          artifactRefs: [blobId],
          truncated: end < allBytes.byteLength,
        },
      };
    }

    if (call.toolName === "transform") {
      const operator =
        typeof parsedArgs.operator === "string"
          ? (parsedArgs.operator as
              | "slice"
              | "grep"
              | "jq"
              | "diff"
              | "template"
              | "stats")
          : "stats";
      const hydratedInput = yield* hydrateTransformOperand(
        parsedArgs.input,
        deps.blobs,
      );
      const hydratedSecondary =
        parsedArgs.secondary_input !== undefined
          ? yield* hydrateTransformOperand(
              parsedArgs.secondary_input,
              deps.blobs,
            )
          : undefined;
      const hydratedArgs: Record<string, unknown> = {
        ...parsedArgs,
        input: hydratedInput,
        ...(hydratedSecondary !== undefined
          ? { secondary_input: hydratedSecondary }
          : {}),
      };
      const res = runDeterministicTransform({ operator, args: hydratedArgs });
      if (!res.ok) {
        trackers.failedRetryCount += 1;
        trackers.hasErrorChurn = true;
        trackers.failedNotes.push(
          `transform(${operator}) failed: ${res.detail}`,
        );
        return {
          kind: "Result" as const,
          item: {
            _tag: "ToolResult" as const,
            callRef: call.callRef,
            toolName: call.toolName,
            status: "Failed" as const,
            outputText: JSON.stringify({
              error: res.reason,
              detail: res.detail,
            }),
            observationRef: `exec:${call.callRef}`,
            artifactRefs: [],
            truncated: false,
          },
        };
      }
      return yield* materializeToolResultItem({
        call,
        output: res.value,
        kind: res.kind,
        deps,
        blobRefs: trackers.blobRefs,
        invalidationMarkers: [],
      });
    }

    if (call.toolName === "assert") {
      const checker =
        typeof parsedArgs.checker === "string"
          ? parsedArgs.checker
          : "non_empty";
      if (checker === "shell_command") {
        if (deps.permissionMode === "Plan") {
          trackers.failedRetryCount += 1;
          trackers.hasErrorChurn = true;
          return {
            kind: "Result" as const,
            item: {
              _tag: "ToolResult" as const,
              callRef: call.callRef,
              toolName: "assert",
              status: "Denied" as const,
              outputText: JSON.stringify({
                error: "POLICY_DENIED",
                detail:
                  "shell_command assert is strictly forbidden in Plan mode",
              }),
              observationRef: `exec:${call.callRef}`,
              artifactRefs: [],
              truncated: false,
            },
          };
        }
        const cmd =
          typeof parsedArgs.command === "string" ? parsedArgs.command : "";
        const rawCwd =
          typeof parsedArgs.cwd === "object" &&
          parsedArgs.cwd !== null &&
          !Array.isArray(parsedArgs.cwd)
            ? parsedArgs.cwd
            : { mount: "workspace", path: "." };
        const shellOutcome = yield* deps.invokeTool({
          callRef: call.callRef,
          toolName: "shell",
          argumentsJson: JSON.stringify({ command: cmd, cwd: rawCwd }),
          isBarrier: true,
        });
        return yield* handleExternalOutcome({
          call,
          parsedArgs,
          outcome: shellOutcome,
          isAssertShell: true,
          deps,
          trackers,
        });
      }
      const checkRes = yield* Effect.promise(() =>
        assertionChecker.checkStatic({ checker, inputs: {}, args: parsedArgs }),
      );
      if (checkRes.passed) {
        trackers.verifiedFacts.push({
          summary: `assert(${checker}) PASS: ${checkRes.summary}`,
        });
      } else {
        trackers.failedRetryCount += 1;
        trackers.hasErrorChurn = true;
        trackers.failedNotes.push(
          `assert(${checker}) FAIL: ${checkRes.summary}`,
        );
      }
      return {
        kind: "Result" as const,
        item: {
          _tag: "ToolResult" as const,
          callRef: call.callRef,
          toolName: "assert",
          status: checkRes.passed
            ? ("Succeeded" as const)
            : ("Failed" as const),
          outputText: JSON.stringify(checkRes),
          observationRef: `exec:${call.callRef}`,
          artifactRefs: [],
          truncated: false,
        },
      };
    }

    const outcome = yield* deps.invokeTool({
      callRef: call.callRef,
      toolName: call.toolName,
      argumentsJson: call.argumentsJson,
      isBarrier,
    });
    return yield* handleExternalOutcome({
      call,
      parsedArgs,
      outcome,
      isAssertShell: false,
      deps,
      trackers,
    });
  });

export const gateExecutorHandoffReport = <EProvider>(
  report: ExecutorHandoffReport,
  deps: ExecuteSemanticStepDependencies<EProvider>,
  ownerSuffix: string,
): Effect.Effect<
  {
    readonly report: ExecutorHandoffReport;
    readonly serializedReportJson: string;
    readonly offloadedReportBlobId?: string;
  },
  BlobStoreError | SemanticCpuStoreError | TransactionOperationalFailure
> => {
  if (deps.blobPins !== undefined) {
    const pins = deps.blobPins;
    return withPinTx(
      deps.tx,
      enforceExecutorReportGate({
        report,
        workspaceId: deps.workspaceId,
        frontierEpoch: deps.frontierEpoch,
        ownerId: `exec_report:${deps.workspaceId}:${ownerSuffix}`,
        createdAt: deps.now(),
        blobs: deps.blobs,
        blobPins: pins,
      }),
    ).pipe(
      Effect.map((gated) => ({
        report: gated.report,
        serializedReportJson: gated.serializedJson,
        ...(gated.offloadedBlobId !== undefined
          ? { offloadedReportBlobId: gated.offloadedBlobId }
          : {}),
      })),
    );
  }
  return Effect.succeed({
    report,
    serializedReportJson: JSON.stringify(report),
  });
};
