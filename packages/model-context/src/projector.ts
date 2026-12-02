import { ProviderTurnId, parse } from "@arbor/domain";
import type {
  PortableInputItem,
  PortableToolResultStatus,
  SessionEntryRecord,
} from "@arbor/ports";
import {
  decodeReasoningAttachment,
  PROVIDER_REASONING_ATTACHMENT_MEDIA_TYPE,
  reasoningAttachmentAdmissible,
  sha256Hex,
} from "@arbor/ports";
import type { InstructionFragment } from "./prompt.js";

/** BE-P1-11 / CONV-05: Retired the legacy 64-row hard truncation cap.
 * Full uncompacted session history is loaded and compiled against B_history. */
export const SESSION_TIMELINE_ENTRY_LIMIT = Number.MAX_SAFE_INTEGER;

export interface SessionTimelineProjection {
  readonly inputItems: ReadonlyArray<PortableInputItem>;
  readonly contextRefs: ReadonlyArray<string>;
  readonly callRefs: ReadonlyArray<string>;
  readonly frontier: {
    readonly firstSequence: number | null;
    readonly lastSequence: number | null;
  };
  readonly nativeCheckpoint?: {
    readonly sequence: number;
    readonly providerTurnId?: string;
    readonly fromEpoch?: number;
    readonly toEpoch?: number;
    readonly opaqueItemRef?: string;
    readonly bindingFingerprint?: string;
    readonly bindingMatches: boolean;
  };
  readonly instructionFragments: ReadonlyArray<InstructionFragment>;
  readonly reasoningAttachmentRefs?: ReadonlyArray<{
    readonly messageId: string;
    readonly modelRef: string;
    readonly protocolFamily: string;
    readonly bindingFingerprint: string;
    readonly decision: "Preserve" | "Inject" | "DiscardForCompaction";
  }>;
}

export interface ReasoningProjectionBinding {
  readonly modelRef: string;
  readonly protocolFamily: string;
  readonly bindingFingerprint: string;
}

export interface SessionFrontier {
  readonly firstSequence: number | null;
  readonly lastSequence: number | null;
}

export type SessionProjectionDecision =
  | { readonly _tag: "Ready"; readonly projection: SessionTimelineProjection }
  | {
      readonly _tag: "Blocked";
      readonly reason: "UnresolvedInvocation" | "ContradictoryTimeline";
      readonly callRefs: ReadonlyArray<string>;
      readonly closedFrontier: SessionFrontier;
    };

const isFullBindingFingerprint = (value: unknown): value is string =>
  typeof value === "string" && /^p16fp_[0-9a-f]{64}$/.test(value);

const statusOf = (value: unknown): PortableToolResultStatus => {
  switch (value) {
    case "Succeeded":
    case "Failed":
    case "Denied":
    case "Interrupted":
    case "OutcomeUnknown":
      return value;
    default:
      return "Failed";
  }
};

const refOf = (entry: SessionEntryRecord): string =>
  entry.source === undefined
    ? `session:${entry.sequence}`
    : `session:${entry.source.kind}:${entry.source.ref}`;

const isProviderTurnId = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  try {
    parse(ProviderTurnId)(value);
    return true;
  } catch {
    return false;
  }
};

interface TimelineProjectionState {
  readonly inputItems: PortableInputItem[];
  readonly contextRefs: string[];
  readonly callRefs: Set<string>;
  readonly reasoningAttachmentRefs: NonNullable<
    SessionTimelineProjection["reasoningAttachmentRefs"]
  >[number][];
  lastAssistantProviderTurnId: string | undefined;
  nativeCheckpoint: SessionTimelineProjection["nativeCheckpoint"];
}

const projectAssistantMessage = (
  entry: SessionEntryRecord,
  payload: Record<string, unknown>,
  state: TimelineProjectionState,
): void => {
  const providerTurnId = payload.providerTurnId;
  const text = payload.text;
  const finishReason = payload.finishReason;
  if (
    entry.entryKind !== "ModelOutput" ||
    !isProviderTurnId(providerTurnId) ||
    payload.contentRef !== `provider:${providerTurnId}:assistant` ||
    typeof text !== "string" ||
    typeof finishReason !== "string" ||
    entry.source?.kind !== "ProviderTurn" ||
    entry.source.ref !== `${providerTurnId}:assistant` ||
    entry.source.contentHash !==
      sha256Hex(JSON.stringify({ text, finishReason }))
  ) {
    return;
  }
  state.inputItems.push({ _tag: "Message", role: "assistant", text });
  state.contextRefs.push(refOf(entry));
  state.lastAssistantProviderTurnId = providerTurnId;
};

const projectAttachmentRef = (
  entry: SessionEntryRecord,
  payload: Record<string, unknown>,
  state: TimelineProjectionState,
  reasoningBinding: ReasoningProjectionBinding | undefined,
  reasoningAttachmentBlobs: ReadonlyMap<string, Uint8Array>,
): void => {
  if (payload.mediaType !== PROVIDER_REASONING_ATTACHMENT_MEDIA_TYPE) {
    state.lastAssistantProviderTurnId = undefined;
    return;
  }
  const providerTurnId = payload.providerTurnId;
  const ref = payload.ref;
  if (
    entry.entryKind !== "ModelOutput" ||
    !isProviderTurnId(providerTurnId) ||
    providerTurnId !== state.lastAssistantProviderTurnId ||
    typeof ref !== "string" ||
    ref.length === 0 ||
    payload.trust !== "DataOnly" ||
    entry.source?.kind !== "ProviderTurnReasoning" ||
    entry.source.ref !== `${providerTurnId}:reasoning` ||
    entry.source.contentHash !== sha256Hex(JSON.stringify(payload))
  ) {
    return;
  }
  const bytes = reasoningAttachmentBlobs.get(ref);
  const attachment =
    bytes === undefined ? undefined : decodeReasoningAttachment(bytes);
  if (attachment === undefined) return;
  const inject =
    reasoningBinding !== undefined &&
    isFullBindingFingerprint(reasoningBinding.bindingFingerprint) &&
    reasoningAttachmentAdmissible(attachment, reasoningBinding);
  state.reasoningAttachmentRefs.push({
    messageId: providerTurnId,
    modelRef: attachment.modelRef,
    protocolFamily: attachment.protocolFamily,
    bindingFingerprint: attachment.bindingFingerprint,
    decision: inject ? "Inject" : "Preserve",
  });
  if (inject) {
    state.inputItems.push({
      _tag: "ReasoningAttachment",
      providerTurnId: providerTurnId as never,
      modelRef: attachment.modelRef,
      protocolFamily: attachment.protocolFamily,
      bindingFingerprint: attachment.bindingFingerprint,
      opaquePayload: attachment.opaquePayload,
    });
    state.contextRefs.push(refOf(entry));
  }
};

const safeNonNegativeInteger = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;

const projectCompactionCheckpoint = (
  entry: SessionEntryRecord,
  payload: Record<string, unknown>,
  state: TimelineProjectionState,
  latestCheckpointSequence: number | undefined,
  bindingFingerprint: string | undefined,
  nativeSupported: boolean,
): void => {
  state.lastAssistantProviderTurnId = undefined;
  if (entry.sequence !== latestCheckpointSequence) return;
  if (payload.implementation === "ProviderNative") {
    const source = entry.source;
    const providerTurnId =
      source?.kind === "CompactionTurn" && source.ref.length > 0
        ? source.ref
        : undefined;
    const fromEpoch = safeNonNegativeInteger(payload.fromEpoch);
    const toEpoch = safeNonNegativeInteger(payload.toEpoch);
    const opaqueItemRef =
      typeof payload.opaqueItemRef === "string" &&
      payload.opaqueItemRef.length > 0
        ? payload.opaqueItemRef
        : undefined;
    const checkpointBindingFingerprint = isFullBindingFingerprint(
      payload.bindingFingerprint,
    )
      ? payload.bindingFingerprint
      : undefined;
    const bindingMatches =
      providerTurnId !== undefined &&
      fromEpoch !== undefined &&
      toEpoch !== undefined &&
      toEpoch === fromEpoch + 1 &&
      opaqueItemRef !== undefined &&
      checkpointBindingFingerprint !== undefined &&
      nativeSupported &&
      isFullBindingFingerprint(bindingFingerprint) &&
      checkpointBindingFingerprint === bindingFingerprint;
    state.nativeCheckpoint = {
      sequence: entry.sequence,
      ...(providerTurnId === undefined ? {} : { providerTurnId }),
      ...(fromEpoch === undefined ? {} : { fromEpoch }),
      ...(toEpoch === undefined ? {} : { toEpoch }),
      ...(opaqueItemRef === undefined ? {} : { opaqueItemRef }),
      ...(checkpointBindingFingerprint === undefined
        ? {}
        : { bindingFingerprint: checkpointBindingFingerprint }),
      bindingMatches,
    };
    if (bindingMatches) {
      state.inputItems.push({
        _tag: "CompactionCheckpoint",
        implementation: "ProviderNative",
        fromEpoch: fromEpoch as never,
        toEpoch: toEpoch as never,
        retainedFrontierRef: String(payload.retainedFrontierRef ?? ""),
        opaqueItemRef: opaqueItemRef as string,
        bindingFingerprint: checkpointBindingFingerprint as string,
      });
      state.contextRefs.push(refOf(entry));
    }
    return;
  }
  if (
    payload.implementation !== "Summary" ||
    typeof payload.summaryText !== "string"
  ) {
    return;
  }
  state.inputItems.push({
    _tag: "Message",
    role: "system",
    text: `[Continuation checkpoint]\n${payload.summaryText}`,
  });
  state.contextRefs.push(refOf(entry));
};

export const projectSessionTimeline = (
  entries: ReadonlyArray<SessionEntryRecord>,
  bindingFingerprint?: string,
  nativeSupported = false,
  reasoningBinding?: ReasoningProjectionBinding,
  reasoningAttachmentBlobs: ReadonlyMap<string, Uint8Array> = new Map(),
): SessionTimelineProjection => {
  const state: TimelineProjectionState = {
    inputItems: [],
    contextRefs: [],
    callRefs: new Set<string>(),
    reasoningAttachmentRefs: [],
    lastAssistantProviderTurnId: undefined,
    nativeCheckpoint: undefined,
  };
  const latestCheckpoint = entries
    .filter((entry) => {
      if (typeof entry.payload !== "object" || entry.payload === null) {
        return false;
      }
      return (
        (entry.payload as Record<string, unknown>)._tag ===
        "CompactionCheckpoint"
      );
    })
    .at(-1);
  for (const entry of entries) {
    if (typeof entry.payload !== "object" || entry.payload === null) continue;
    const payload = entry.payload as Record<string, unknown>;
    switch (payload._tag) {
      case "UserMessage": {
        state.lastAssistantProviderTurnId = undefined;
        const source = payload.source as Record<string, unknown> | undefined;
        if (source?.kind === "HumanConversation") break;
        if (typeof payload.text !== "string") break;
        state.inputItems.push({
          _tag: "Message",
          role: "user",
          text: payload.text,
        });
        state.contextRefs.push(refOf(entry));
        break;
      }
      case "AssistantMessage":
        projectAssistantMessage(entry, payload, state);
        break;
      case "AttachmentRef":
        projectAttachmentRef(
          entry,
          payload,
          state,
          reasoningBinding,
          reasoningAttachmentBlobs,
        );
        break;
      case "ToolCall":
        if (
          typeof payload.callRef !== "string" ||
          typeof payload.toolRef !== "string" ||
          typeof payload.argumentsJson !== "string"
        ) {
          break;
        }
        state.inputItems.push({
          _tag: "ToolCall",
          callRef: payload.callRef,
          toolName: payload.toolRef,
          argumentsJson: payload.argumentsJson,
        });
        state.callRefs.add(payload.callRef);
        state.contextRefs.push(refOf(entry));
        break;
      case "ToolResult":
        state.lastAssistantProviderTurnId = undefined;
        if (typeof payload.callRef !== "string") break;
        state.inputItems.push({
          _tag: "ToolResult",
          callRef: payload.callRef,
          toolName: String(payload.toolName ?? "unknown"),
          status: statusOf(payload.status),
          outputText: String(payload.outputText ?? ""),
          observationRef: String(payload.observationRef ?? refOf(entry)),
          artifactRefs: Array.isArray(payload.artifactRefs)
            ? payload.artifactRefs.map(String)
            : [],
          truncated: payload.truncated === true,
        });
        state.callRefs.add(payload.callRef);
        state.contextRefs.push(refOf(entry));
        break;
      case "ControlResult":
        state.lastAssistantProviderTurnId = undefined;
        if (typeof payload.callRef !== "string") break;
        state.inputItems.push({
          _tag: "ControlResult",
          callRef: payload.callRef,
          actionKind: String(payload.actionKind ?? "unknown"),
          status: statusOf(payload.status),
          outputText: String(payload.outputText ?? ""),
          observationRef: String(payload.observationRef ?? refOf(entry)),
          canonicalRefs: Array.isArray(payload.canonicalRefs)
            ? payload.canonicalRefs.map(String)
            : [],
        });
        state.callRefs.add(payload.callRef);
        state.contextRefs.push(refOf(entry));
        break;
      case "ContextUpdate":
        state.lastAssistantProviderTurnId = undefined;
        state.inputItems.push({
          _tag: "ContextUpdate",
          sourceRef: String(payload.sourceRef ?? refOf(entry)),
          revision: Number(payload.revision ?? 0),
          updateKind:
            payload.updateKind === "Replace" || payload.updateKind === "Revoke"
              ? payload.updateKind
              : "Full",
          text: String(payload.text ?? ""),
        });
        state.contextRefs.push(refOf(entry));
        break;
      case "CompactionCheckpoint":
        projectCompactionCheckpoint(
          entry,
          payload,
          state,
          latestCheckpoint?.sequence,
          bindingFingerprint,
          nativeSupported,
        );
        break;
      default: {
        state.lastAssistantProviderTurnId = undefined;
        if (entry.entryKind !== "Observation") break;
        const observation = payload.observation as
          | Record<string, unknown>
          | undefined;
        if (typeof observation?.text !== "string") break;
        state.inputItems.push({
          _tag: "Message",
          role: "tool",
          text: observation.text,
        });
        state.contextRefs.push(refOf(entry));
      }
    }
  }
  return {
    inputItems: state.inputItems,
    contextRefs: state.contextRefs,
    callRefs: [...state.callRefs],
    frontier: {
      firstSequence: entries[0]?.sequence ?? null,
      lastSequence: entries.at(-1)?.sequence ?? null,
    },
    ...(state.nativeCheckpoint === undefined
      ? {}
      : { nativeCheckpoint: state.nativeCheckpoint }),
    ...(state.reasoningAttachmentRefs.length === 0
      ? {}
      : { reasoningAttachmentRefs: state.reasoningAttachmentRefs }),
    // Projected Session data is always data-only. Canonical instructions are
    // assembled by their owning source and cannot emerge from Timeline text.
    instructionFragments: [],
  };
};

const payloadOf = (
  entry: SessionEntryRecord,
): Record<string, unknown> | undefined =>
  typeof entry.payload === "object" && entry.payload !== null
    ? (entry.payload as Record<string, unknown>)
    : undefined;

const closedFrontierBefore = (
  entries: ReadonlyArray<SessionEntryRecord>,
  sequence: number,
): SessionFrontier => {
  const before = entries.filter((entry) => entry.sequence < sequence);
  return {
    firstSequence: before[0]?.sequence ?? null,
    lastSequence: before.at(-1)?.sequence ?? null,
  };
};

/** P17 Session Context Gate: only a causally closed invocation timeline may
 * become Provider input. Parallel results may complete out of order; identity
 * is the stable callRef, never adjacency or text inference. */
export const decideSessionProjection = (
  entries: ReadonlyArray<SessionEntryRecord>,
  bindingFingerprint?: string,
  nativeSupported = false,
  reasoningBinding?: ReasoningProjectionBinding,
  reasoningAttachmentBlobs: ReadonlyMap<string, Uint8Array> = new Map(),
): SessionProjectionDecision => {
  let adjacentAssistantProviderTurnId: string | undefined;
  for (const entry of entries) {
    const payload = payloadOf(entry);
    if (payload?._tag === "AssistantMessage") {
      adjacentAssistantProviderTurnId = isProviderTurnId(payload.providerTurnId)
        ? payload.providerTurnId
        : undefined;
      continue;
    }
    if (
      payload?._tag === "AttachmentRef" &&
      payload.mediaType === PROVIDER_REASONING_ATTACHMENT_MEDIA_TYPE
    ) {
      const providerTurnId = payload.providerTurnId;
      if (
        !isProviderTurnId(providerTurnId) ||
        providerTurnId !== adjacentAssistantProviderTurnId ||
        entry.entryKind !== "ModelOutput" ||
        payload.trust !== "DataOnly" ||
        entry.source?.kind !== "ProviderTurnReasoning" ||
        entry.source.ref !== `${providerTurnId}:reasoning` ||
        entry.source.contentHash !== sha256Hex(JSON.stringify(payload))
      ) {
        return {
          _tag: "Blocked",
          reason: "ContradictoryTimeline",
          callRefs: [],
          closedFrontier: closedFrontierBefore(entries, entry.sequence),
        };
      }
      adjacentAssistantProviderTurnId = undefined;
      continue;
    }
    adjacentAssistantProviderTurnId = undefined;
  }
  const calls = new Map<
    string,
    { readonly sequence: number; readonly toolName: string }
  >();
  const results = new Map<string, number>();
  for (const entry of entries) {
    const payload = payloadOf(entry);
    if (payload === undefined) continue;
    if (
      payload._tag === "AttachmentRef" &&
      payload.mediaType === PROVIDER_REASONING_ATTACHMENT_MEDIA_TYPE
    ) {
      const ref = typeof payload.ref === "string" ? payload.ref : "";
      const bytes = reasoningAttachmentBlobs.get(ref);
      if (
        ref.length === 0 ||
        bytes === undefined ||
        decodeReasoningAttachment(bytes) === undefined
      ) {
        return {
          _tag: "Blocked",
          reason: "ContradictoryTimeline",
          callRefs: [],
          closedFrontier: closedFrontierBefore(entries, entry.sequence),
        };
      }
      continue;
    }
    if (payload._tag === "ToolCall") {
      if (
        typeof payload.callRef !== "string" ||
        typeof payload.toolRef !== "string" ||
        calls.has(payload.callRef) ||
        results.has(payload.callRef)
      ) {
        const callRef = String(payload.callRef ?? "unknown");
        return {
          _tag: "Blocked",
          reason: "ContradictoryTimeline",
          callRefs: [callRef],
          closedFrontier: closedFrontierBefore(entries, entry.sequence),
        };
      }
      calls.set(payload.callRef, {
        sequence: entry.sequence,
        toolName: payload.toolRef,
      });
      continue;
    }
    if (payload._tag !== "ToolResult" && payload._tag !== "ControlResult") {
      continue;
    }
    const callRef = String(payload.callRef ?? "unknown");
    const call = calls.get(callRef);
    const resultToolName =
      payload._tag === "ToolResult"
        ? String(payload.toolName ?? "unknown")
        : String(payload.actionKind ?? "unknown");
    if (
      typeof payload.callRef !== "string" ||
      call === undefined ||
      results.has(callRef) ||
      call.toolName !== resultToolName
    ) {
      return {
        _tag: "Blocked",
        reason: "ContradictoryTimeline",
        callRefs: [callRef],
        closedFrontier: closedFrontierBefore(entries, entry.sequence),
      };
    }
    results.set(callRef, entry.sequence);
  }

  const unresolved = [...calls.entries()]
    .filter(([callRef]) => !results.has(callRef))
    .sort((left, right) => left[1].sequence - right[1].sequence);
  if (unresolved.length > 0) {
    const first = unresolved[0] as (typeof unresolved)[number];
    return {
      _tag: "Blocked",
      reason: "UnresolvedInvocation",
      callRefs: unresolved.map(([callRef]) => callRef),
      closedFrontier: closedFrontierBefore(entries, first[1].sequence),
    };
  }
  return {
    _tag: "Ready",
    projection: projectSessionTimeline(
      entries,
      bindingFingerprint,
      nativeSupported,
      reasoningBinding,
      reasoningAttachmentBlobs,
    ),
  };
};
