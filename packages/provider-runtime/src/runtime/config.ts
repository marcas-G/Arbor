import type {
  ProviderExecutionPolicyOverrides,
  ProviderFailure,
  ProviderPortService,
  ProviderRuntimeExecutionPolicy,
  SecretRef,
  SecretStorePortService,
} from "@arbor/ports";

export interface ProviderRuntimeConfig {
  readonly systemDefault?: ProviderRuntimeExecutionPolicy;
  readonly providerDefault?: Partial<ProviderRuntimeExecutionPolicy>;
  /**
   * Optional per-turn resolved ProviderPort supplied by a multi-deployment
   * registry at the Composition Root. When absent, ProviderRuntime uses the
   * default layer-injected ProviderPort.
   */
  readonly providerPort?: ProviderPortService | undefined;
  /**
   * Optional per-turn resolved SecretStorePort paired with `providerPort`.
   * When absent, ProviderRuntime uses the default layer-injected SecretStorePort.
   */
  readonly secretStore?: SecretStorePortService | undefined;
  /**
   * Optional per-turn resolved SecretRef. When `overrideSecretRef` is true,
   * this value replaces `input.secretRef` (including clearing it to `undefined`
   * for keyless loopback deployments so cloud credentials never leak).
   */
  readonly secretRef?: SecretRef | undefined;
  readonly overrideSecretRef?: boolean | undefined;
  /**
   * Optional per-turn deployment executionPolicyOverrides. When
   * `overrideExecutionPolicyOverrides` is true, this replaces
   * `input.executionPolicyOverrides` so routed turns always enforce the target
   * deployment's own timeouts/retry policy.
   */
  readonly executionPolicyOverrides?:
    | ProviderExecutionPolicyOverrides
    | undefined;
  readonly overrideExecutionPolicyOverrides?: boolean | undefined;
  /**
   * Gate C `03` §1.2/§1.3 (INV-C1-2): the adapter's declared usage
   * capabilities, supplied by the Composition Root from the resolved
   * binding's ProviderProfile. An adapter that declares
   * `reportsCacheTokens: false` must never emit cache token values —
   * violations fail the attempt closed.
   */
  readonly adapterUsageConstraints?: {
    readonly reportsCacheTokens: boolean;
  };
  /**
   * Gate C `03` §2.1 (C2): the binding identity a continuation checkpoint
   * must carry to be resumable; absent = legacy checkpoints are rejected
   * (stale continuation, never silently replayed).
   */
  readonly continuationBinding?: {
    readonly adapterId: string;
    readonly bindingFingerprint: string;
  };
  /**
   * Optional deployment admission defaults supplied by the Composition Root.
   * Used transparently when a ProviderAdmission service is present in context.
   */
  readonly admission?: {
    readonly deploymentKey?: string | undefined;
    readonly isLocalEndpoint?: boolean | undefined;
    readonly queueWaitTimeoutMs?: number | undefined;
  };
  /** Explicit process-local crash qualification seam. Production Composition
   * leaves it absent; it is never sourced from a request or env var. */
  readonly qualificationProbe?: (
    event:
      | {
          readonly boundary:
            | "AH12BeforeSuccessCommit"
            | "AH12AfterSuccessCommit";
          readonly providerTurnId: string;
          readonly attemptNo: number;
        }
      | {
          readonly boundary:
            | "AH18BeforeSummaryTurnCommit"
            | "AH18AfterSummaryTurnCommit";
          readonly providerTurnId: string;
          readonly executionId: string;
        }
      | {
          readonly boundary: "AH18AfterSummaryRetryableFailureCommit";
          readonly providerTurnId: string;
          readonly executionId: string;
          readonly attemptNo: number;
          readonly failureKind: ProviderFailure["kind"];
        }
      | {
          readonly boundary:
            | "RAI-DG02BeforeFinalAttemptSettlementCommit"
            | "RAI-DG02AfterFinalAttemptSettlementCommit";
          readonly providerTurnId: string;
          readonly attemptNo: number;
          readonly failureKind: ProviderFailure["kind"];
        },
  ) => Promise<void>;
}
