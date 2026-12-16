import type {
  AuditProvenance,
  BlobRefPayload,
  CanonicalPacketId,
  CanonicalRegRef,
  RegisterSlot,
  RegRef,
} from "./ir.js";

const CANONICAL_REF_RE = /^t\d+_(?:p\d+|irq\d+)\.[A-Za-z_][A-Za-z0-9_-]*$/u;
const PACKET_SCOPED_REF_RE = /^p\d+\.[A-Za-z_][A-Za-z0-9_-]*$/u;
const LOCAL_REG_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/u;
const TEMPLATE_TOKEN_RE = /\{\{([A-Za-z0-9_.-]+)\}\}/gu;

export const isCanonicalRegRef = (value: string): value is CanonicalRegRef =>
  CANONICAL_REF_RE.test(value);

export const canonicalizeRegRef = (
  ref: RegRef,
  currentTurnSeq: number,
  currentPacketId: CanonicalPacketId,
): CanonicalRegRef | null => {
  if (CANONICAL_REF_RE.test(ref)) {
    return ref as CanonicalRegRef;
  }
  if (PACKET_SCOPED_REF_RE.test(ref)) {
    return `t${currentTurnSeq}_${ref}` as CanonicalRegRef;
  }
  if (LOCAL_REG_RE.test(ref)) {
    return `${currentPacketId}.${ref}` as CanonicalRegRef;
  }
  return null;
};

export interface ResolvedRegisterOperand {
  readonly slot: RegisterSlot;
  readonly value: unknown;
}

export interface BindArgsResultOk {
  readonly ok: true;
  readonly bound: Record<string, unknown>;
  readonly referencedSlots: ReadonlyArray<RegisterSlot>;
  readonly provenance: ReadonlyArray<AuditProvenance>;
}

export interface BindArgsResultError {
  readonly ok: false;
  readonly missingRef: string;
}

export type BindArgsResult = BindArgsResultOk | BindArgsResultError;

const slotToBlobRefPayload = (slot: RegisterSlot): BlobRefPayload | null => {
  if (slot.value.mode !== "BLOB_REF") return null;
  return {
    _tag: "BlobRef",
    blobId: slot.value.blobId,
    kind: slot.meta.kind,
    sizeBytes: slot.meta.sizeBytes,
    preview: slot.value.preview,
    trust: {
      trustLevel: slot.meta.trustLevel,
      sourceKind: slot.meta.sourceKind,
      externalTainted: slot.meta.externalTainted,
      ...(slot.meta.originTag !== undefined
        ? { originTag: slot.meta.originTag }
        : {}),
    },
  };
};

const formatInterpolatedValue = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    value === null
  ) {
    return String(value);
  }
  return JSON.stringify(value);
};

/**
 * Single-pass non-recursive register binding (V3 / D26):
 * - Only identifiers declared in `declaredInputs` are eligible for binding
 *   (protects undeclared shell/text literals like `$PATH` or `$100`).
 * - Exact leaf match `"$name"` replaces with the original typed value
 *   (or zero-copy `BlobRefPayload` when `preserveBlobRef === true`).
 * - String interpolation `"{{name}}"` runs in a single pass with zero
 *   recursive re-expansion (immune to secondary template injection).
 */
export const bindInstructionArgs = (input: {
  readonly args: Record<string, unknown>;
  readonly declaredInputs?: ReadonlyArray<RegRef>;
  readonly currentTurnSeq: number;
  readonly currentPacketId: CanonicalPacketId;
  readonly resolveOperand: (
    canonicalRef: CanonicalRegRef,
  ) => ResolvedRegisterOperand | undefined;
  readonly preserveBlobRef?: boolean;
}): BindArgsResult => {
  const declaredMap = new Map<string, ResolvedRegisterOperand>();
  const referencedByRef = new Map<CanonicalRegRef, RegisterSlot>();

  for (const rawRef of input.declaredInputs ?? []) {
    const canonical = canonicalizeRegRef(
      rawRef,
      input.currentTurnSeq,
      input.currentPacketId,
    );
    if (canonical === null) {
      return { ok: false, missingRef: rawRef };
    }
    const operand = input.resolveOperand(canonical);
    if (operand === undefined) {
      return { ok: false, missingRef: rawRef };
    }
    declaredMap.set(rawRef, operand);
    declaredMap.set(canonical, operand);
    if (canonical.startsWith(`${input.currentPacketId}.`)) {
      declaredMap.set(
        canonical.slice(input.currentPacketId.length + 1),
        operand,
      );
    }
    referencedByRef.set(canonical, operand.slot);
  }

  if (declaredMap.size === 0) {
    return {
      ok: true,
      bound: input.args,
      referencedSlots: [],
      provenance: [],
    };
  }

  const bindValue = (value: unknown): unknown => {
    if (typeof value === "string") {
      if (value.startsWith("$")) {
        const key = value.slice(1);
        const exact = declaredMap.get(key);
        if (exact !== undefined) {
          if (input.preserveBlobRef === true) {
            const payload = slotToBlobRefPayload(exact.slot);
            if (payload !== null) return payload;
          }
          return exact.value;
        }
      }
      if (!value.includes("{{")) return value;
      return value.replace(TEMPLATE_TOKEN_RE, (fullMatch, token: string) => {
        const matched = declaredMap.get(token);
        if (matched === undefined) return fullMatch;
        return formatInterpolatedValue(matched.value);
      });
    }
    if (Array.isArray(value)) {
      return value.map((entry) => bindValue(entry));
    }
    if (typeof value === "object" && value !== null) {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        out[key] = bindValue(entry);
      }
      return out;
    }
    return value;
  };

  const bound = bindValue(input.args) as Record<string, unknown>;
  const referencedSlots = [...referencedByRef.values()];
  const provenance: AuditProvenance[] = referencedSlots.map((slot) => ({
    trustLevel: slot.meta.trustLevel,
    sourceKind: slot.meta.sourceKind,
    externalTainted: slot.meta.externalTainted,
    ...(slot.meta.originTag !== undefined
      ? { originTag: slot.meta.originTag }
      : {}),
  }));
  return { ok: true, bound, referencedSlots, provenance };
};
