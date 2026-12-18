import {
  type ExecutionPurpose,
  hashInstructionContent,
  type InstructionFragment,
} from "@arbor/model-context";
import type {
  ModelCapability,
  PortableInputItem,
  ProviderExecutionPolicyOverrides,
  ProviderFailure,
  SecretRef,
} from "@arbor/ports";
import { instructionAssetFragment } from "../../prompt-assets.js";
import type { ModelDecisionOptions } from "../contract.js";

export type RoutingRoleName =
  | "Planning"
  | "Execution"
  | "Subagent"
  | "Compaction"
  | "IndependentVerifier";

const MAX_ACTIVE_PATHS = 64;

const normalizeCandidatePath = (raw: string): string | undefined => {
  const trimmed = raw.trim().replaceAll("\\", "/").replace(/^\.\//u, "");
  if (
    trimmed.length === 0 ||
    trimmed.length > 260 ||
    trimmed.startsWith("/") ||
    trimmed.includes("\0") ||
    trimmed.includes("..")
  ) {
    return undefined;
  }
  return trimmed;
};

const addPath = (set: Set<string>, raw: unknown): void => {
  if (set.size >= MAX_ACTIVE_PATHS || typeof raw !== "string") return;
  const normalized = normalizeCandidatePath(raw);
  if (normalized !== undefined) {
    set.add(normalized);
  }
};

/** Extract workspace-relative file/directory paths mentioned or touched in
 * input items so scoped `.arbor/rules/*.md` rules activate automatically. */
export const extractActivePathsForTurn = (
  inputItems: ReadonlyArray<PortableInputItem>,
): ReadonlyArray<string> => {
  const paths = new Set<string>();
  for (const item of inputItems) {
    if (paths.size >= MAX_ACTIVE_PATHS) break;
    if (item._tag === "ToolCall") {
      try {
        const parsed = JSON.parse(item.argumentsJson) as Record<
          string,
          unknown
        >;
        addPath(paths, parsed.path);
        addPath(paths, parsed.filePath);
        const target = parsed.target as Record<string, unknown> | undefined;
        addPath(paths, target?.path);
        const source = parsed.source as Record<string, unknown> | undefined;
        addPath(paths, source?.path);
        const dest = parsed.destination as Record<string, unknown> | undefined;
        addPath(paths, dest?.path);
        if (Array.isArray(parsed.paths)) {
          for (const entry of parsed.paths) {
            addPath(paths, entry);
          }
        }
      } catch {
        // Ignore unparseable argumentsJson
      }
    } else if (item._tag === "Message" && item.role === "user") {
      const text = item.text;
      for (const match of text.matchAll(
        /(?:^|[\s(`"'[])@?([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\.[A-Za-z0-9]{1,12})/gu,
      )) {
        addPath(paths, match[1]);
      }
    }
  }
  return [...paths];
};

export const routingRoleForTurn = (
  purpose: ExecutionPurpose,
  isPlanWorkspaceTurn: boolean,
): RoutingRoleName => {
  if (purpose === "Verifier") return "IndependentVerifier";
  if (purpose === "ExecutionBoundSpecialist") return "Subagent";
  if (isPlanWorkspaceTurn) return "Planning";
  return "Execution";
};

interface EffectiveRoleTarget {
  readonly modelRef: string;
  readonly capability: ModelCapability;
  readonly providerRef: string | undefined;
  readonly protocolFamily: string | undefined;
  readonly secretRef: SecretRef | undefined;
  readonly executionPolicyOverrides:
    | ProviderExecutionPolicyOverrides
    | undefined;
  readonly bindingFingerprint: string;
  readonly nativeSupported: boolean;
  readonly admissionDeploymentKey: string | undefined;
  readonly admissionIsLocalEndpoint: boolean | undefined;
  readonly routingError: string | undefined;
}

export const routingFailureOf = (reason: string): ProviderFailure => ({
  _tag: "ProviderFailure",
  kind: "RequestRejected",
  taxonomyVersion: "phase1-v2",
  safeDiagnostic: reason,
});

export const compactionTargetFields = (target: EffectiveRoleTarget) => ({
  modelRef: target.modelRef,
  ...(target.secretRef === undefined ? {} : { secretRef: target.secretRef }),
  ...(target.executionPolicyOverrides === undefined
    ? {}
    : { executionPolicyOverrides: target.executionPolicyOverrides }),
  ...(target.admissionDeploymentKey === undefined
    ? {}
    : { admissionDeploymentKey: target.admissionDeploymentKey }),
  ...(target.admissionIsLocalEndpoint === undefined
    ? {}
    : { admissionIsLocalEndpoint: target.admissionIsLocalEndpoint }),
});

export const resolveEffectiveRoleTarget = (params: {
  readonly role: RoutingRoleName;
  readonly baseCapability: ModelCapability;
  readonly defaultBindingFingerprint: string;
  readonly options: Pick<
    ModelDecisionOptions,
    | "resolveTargetForRole"
    | "resolveModelForRole"
    | "providerRef"
    | "protocolFamily"
    | "secretRef"
    | "executionPolicyOverrides"
  >;
}): EffectiveRoleTarget => {
  const { role, baseCapability, defaultBindingFingerprint, options } = params;
  const resolved = options.resolveTargetForRole?.(
    role,
    baseCapability.modelRef,
  );
  if (resolved !== undefined) {
    const modelRef = resolved.modelRef;
    const capability =
      resolved.capability ??
      (modelRef !== baseCapability.modelRef
        ? { ...baseCapability, modelRef }
        : baseCapability);
    const providerRef =
      resolved.providerRef ?? capability.providerRef ?? options.providerRef;
    const protocolFamily = resolved.protocolFamily ?? options.protocolFamily;
    const secretRef =
      resolved.overrideSecretRef === true
        ? resolved.secretRef
        : (resolved.secretRef ?? options.secretRef);
    const executionPolicyOverrides =
      resolved.overrideExecutionPolicyOverrides === true
        ? resolved.executionPolicyOverrides
        : (resolved.executionPolicyOverrides ??
          options.executionPolicyOverrides);
    const bindingFingerprint =
      capability.bindingFingerprint ??
      (modelRef === baseCapability.modelRef
        ? defaultBindingFingerprint
        : `legacy:${providerRef ?? "provider"}:${modelRef}`);
    return {
      modelRef,
      capability,
      providerRef,
      protocolFamily,
      secretRef,
      executionPolicyOverrides,
      bindingFingerprint,
      nativeSupported:
        capability.portableRequestCompatibility?.operationKinds.includes(
          "CompactionNative",
        ) === true,
      admissionDeploymentKey: resolved.admissionDeploymentKey,
      admissionIsLocalEndpoint: resolved.admissionIsLocalEndpoint,
      routingError: resolved.routingError,
    };
  }
  const modelRef =
    options.resolveModelForRole?.(role, baseCapability.modelRef) ??
    baseCapability.modelRef;
  const capability =
    modelRef !== baseCapability.modelRef
      ? { ...baseCapability, modelRef }
      : baseCapability;
  return {
    modelRef,
    capability,
    providerRef: options.providerRef,
    protocolFamily: options.protocolFamily,
    secretRef: options.secretRef,
    executionPolicyOverrides: options.executionPolicyOverrides,
    bindingFingerprint: defaultBindingFingerprint,
    nativeSupported:
      capability.portableRequestCompatibility?.operationKinds.includes(
        "CompactionNative",
      ) === true,
    admissionDeploymentKey: undefined,
    admissionIsLocalEndpoint: undefined,
    routingError: undefined,
  };
};

export interface ExtraPromptFragmentSpec {
  readonly fragment: InstructionFragment;
  readonly contentRef: string;
  readonly text: string;
}

const buildDynamicFragment = (input: {
  readonly identity: string;
  readonly contentRef: string;
  readonly semanticKind: string;
  readonly scope: string;
  readonly authorityRole: InstructionFragment["authorityRole"];
  readonly text: string;
}): ExtraPromptFragmentSpec => ({
  contentRef: input.contentRef,
  text: input.text,
  fragment: instructionAssetFragment(
    input.identity,
    {
      contentRef: input.contentRef,
      revision: 1,
      text: input.text,
      hash: hashInstructionContent(input.text),
      semanticKind: input.semanticKind,
      scope: input.scope,
      authorityRole: input.authorityRole,
    },
    {
      source: "DynamicSurface",
      strength: "Soft",
      compositionMode: "Extend",
      lifetime: "Evictable",
      cacheClass: "TurnDynamic",
    },
  ),
});

export const buildWorkspaceSnapshotFragment = (
  snapshotText: string,
): ExtraPromptFragmentSpec | undefined => {
  const trimmed = snapshotText.trim();
  if (trimmed.length === 0) return undefined;
  return {
    contentRef: `workspace-env-snapshot:v1:${trimmed.length}`,
    text: trimmed,
    fragment: instructionAssetFragment(
      "workspace-environment-snapshot",
      {
        contentRef: `workspace-env-snapshot:v1:${trimmed.length}`,
        revision: 1,
        text: trimmed,
        hash: hashInstructionContent(trimmed),
        semanticKind: "WorkspaceEnvironmentSnapshot",
        scope: "workspace-environment",
        authorityRole: "A4",
      },
      {
        source: "Canonical",
        strength: "Soft",
        compositionMode: "Extend",
        lifetime: "Protected",
        cacheClass: "SemiStable",
      },
    ),
  };
};

export const buildTurnBudgetWarningFragment = (
  turn: number,
  maxTurns: number,
): ExtraPromptFragmentSpec | undefined => {
  if (maxTurns < 4) return undefined;
  const remaining = maxTurns - turn;
  const warnWindow = Math.max(2, Math.min(5, Math.floor(maxTurns * 0.2)));
  if (remaining > warnWindow) return undefined;
  return buildDynamicFragment({
    identity: "turn-budget-soft-warning",
    contentRef: `turn-budget-warning:${turn}:${maxTurns}`,
    semanticKind: "ExecutionBudgetWarning",
    scope: "execution-safety",
    authorityRole: "A3",
    text: `[Execution Budget Notice] Turn ${turn + 1} of ${maxTurns} (${remaining} remaining before hard execution limit). Prioritize essential verification and conclude or escalate cleanly.`,
  });
};

export const buildRepeatedActionWarningFragment = (warning: {
  readonly actionName: string;
  readonly count: number;
}): ExtraPromptFragmentSpec | undefined => {
  if (warning.count < 2) return undefined;
  return buildDynamicFragment({
    identity: "d2-repeated-action-soft-warning",
    contentRef: `d2-repeat-warning:${warning.actionName}:${warning.count}`,
    semanticKind: "RepeatedActionWarning",
    scope: "execution-safety",
    authorityRole: "A3",
    text: `[Loop Protection Notice] Action \`${warning.actionName}\` with identical parameters has already been attempted ${warning.count} time(s) without mutating progress. Inspect the failure cause or choose a different approach before repeating it triggers a D2 safety stop.`,
  });
};

/** Format turn-dynamic budget/loop notices as a tail `<system-reminder>` text
 * appended to conversation input items so the static system prefix remains
 * cache-immutable across turns. */
export const buildTurnDynamicReminderText = (input: {
  readonly turn: number;
  readonly maxTurns?: number;
  readonly repeatedActionWarning?: {
    readonly actionName: string;
    readonly count: number;
  };
}): string | undefined => {
  const lines: string[] = [];
  if (input.maxTurns !== undefined) {
    const budget = buildTurnBudgetWarningFragment(input.turn, input.maxTurns);
    if (budget !== undefined) lines.push(budget.text);
  }
  if (input.repeatedActionWarning !== undefined) {
    const repeat = buildRepeatedActionWarningFragment(
      input.repeatedActionWarning,
    );
    if (repeat !== undefined) lines.push(repeat.text);
  }
  if (lines.length === 0) return undefined;
  return `<system-reminder>\n${lines.join("\n")}\n</system-reminder>`;
};
