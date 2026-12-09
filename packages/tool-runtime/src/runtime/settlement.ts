import type {
  ArtifactServiceService,
  CanonicalToolObservation,
  ClockService,
  PreparedArtifactBlob,
  RecoveryEvidenceStoreService,
  SelectedV39RecoveryEvidence,
  ToolExecutionContext,
  ToolIntent,
  ToolInvocationStoreService,
  ToolObservationEvidenceStoreService,
  ToolRuntimeError,
  TransactionPortService,
} from "@arbor/ports";
import { Effect, Exit, Option } from "effect";
import { matchesAuthenticatedV39Evidence } from "../recovery-binding.js";
import {
  denied,
  getFullObservationText,
  isLeaseFencingRejected,
  operationalFailure,
} from "./errors.js";
import type { makeObservationReplay } from "./recovery/observation-replay.js";
import type {
  PendingReconciliation,
  ToolExecutionResult,
  ToolExecutor,
  ToolRuntimeQualificationProbe,
} from "./types.js";

type Replay = ReturnType<typeof makeObservationReplay>;

/** Own terminal observation selection and persistence, including the P40 winner transaction. */
export const settleToolOutcome = (
  intent: ToolIntent,
  context: ToolExecutionContext,
  executor: ToolExecutor,
  outcome: ToolExecutionResult,
  recoveredToolOutcome: ToolExecutionResult | undefined,
  pendingReconciliation: PendingReconciliation | undefined,
  now: string,
  options: { readonly qualificationProbe?: ToolRuntimeQualificationProbe },
  tx: TransactionPortService,
  clock: ClockService,
  store: ToolInvocationStoreService,
  p39RecoveryEvidence: Option.Option<RecoveryEvidenceStoreService>,
  observationEvidence: Option.Option<ToolObservationEvidenceStoreService>,
  artifactService: Option.Option<ArtifactServiceService>,
  findInvocationFenced: Replay["findInvocationFenced"],
  recordReplayFailure: Replay["recordReplayFailure"],
  replayFailureCode: Replay["replayFailureCode"],
): Effect.Effect<CanonicalToolObservation, ToolRuntimeError> =>
  Effect.gen(function* () {
    if (
      options.qualificationProbe !== undefined &&
      recoveredToolOutcome === undefined &&
      outcome.sandboxProviderUnavailable === undefined
    ) {
      yield* Effect.promise(
        () =>
          options.qualificationProbe?.({
            boundary: "AH7AfterToolEffectBeforeSettlement",
            executionId: context.executionId,
            invocationId: intent.invocationId,
            callRef: intent.callRef,
          }) ?? Promise.resolve(),
      );
    }

    let authenticatedRecoveryEvidence: SelectedV39RecoveryEvidence | undefined;
    if (outcome.settlement._tag === "ReconciledNoEffect") {
      const rejectUnverifiedSelection = (
        cause: unknown,
      ): Effect.Effect<never, ToolRuntimeError> =>
        Effect.fail({
          _tag: "ToolRuntimeOperationalFailure",
          stage: "SettlementJournal",
          effectDisposition: "OutcomeUncertain",
          invocationRef: String(intent.invocationId),
          cause: {
            _tag: "P40AuthenticatedRecoveryEvidenceUnavailable",
            cause,
          },
        });
      if (Option.isNone(p39RecoveryEvidence)) {
        return yield* rejectUnverifiedSelection({
          _tag: "RecoveryEvidenceStoreUnavailable",
        });
      }
      if (
        pendingReconciliation !== undefined &&
        pendingReconciliation.result._tag === "NotOccurred" &&
        outcome.settlement.reconciliationFactRef ===
          pendingReconciliation.selection.factId
      ) {
        // This invocation just recorded the exact RecoveryInput fact.
        // The P4 winner transaction validates the fact/binding/attempt
        // tuple and selects it atomically with the terminal Observation;
        // findSelected is intentionally reserved for replay of an
        // already-selected terminal winner.
      } else {
        const selectedRead = yield* Effect.match(
          tx.transact(
            p39RecoveryEvidence.value.findSelected(intent.invocationId),
          ),
          {
            onFailure: (cause) => ({ ok: false as const, cause }),
            onSuccess: (value) => ({ ok: true as const, value }),
          },
        );
        if (!selectedRead.ok) {
          return yield* rejectUnverifiedSelection(selectedRead.cause);
        }
        if (Option.isNone(selectedRead.value)) {
          return yield* rejectUnverifiedSelection({
            _tag: "SelectedRecoveryEvidenceMissing",
          });
        }
        const selected = selectedRead.value.value;
        if (
          !matchesAuthenticatedV39Evidence({
            selected,
            intent,
            context,
            factId: outcome.settlement.reconciliationFactRef,
          })
        ) {
          return yield* rejectUnverifiedSelection({
            _tag: "SelectedRecoveryEvidenceMismatch",
          });
        }
        authenticatedRecoveryEvidence = selected;
      }
    }

    let resultRef = outcome.resultRef;
    if (
      Option.isNone(observationEvidence) &&
      outcome.settlement._tag === "ReconciledNoEffect"
    ) {
      return yield* Effect.fail<ToolRuntimeError>(
        operationalFailure(
          "SettlementJournal",
          String(intent.invocationId),
        )({
          _tag: "P40ObservationEvidenceStoreUnavailable",
        }),
      );
    }
    const fullArtifactText = getFullObservationText(outcome.observation);
    const storeArtifactOutsideBlobLock = (
      service: ArtifactServiceService,
    ): Effect.Effect<string, ToolRuntimeError> => {
      const bytes = new TextEncoder().encode(fullArtifactText);
      const kind = `tool-result:${intent.toolName}`;
      const producedBy = {
        invocationId: intent.invocationId,
        executionId: context.executionId,
      };
      const mapJournalError = operationalFailure(
        "SettlementJournal",
        String(intent.invocationId),
      );
      if (
        service.prepareBlob !== undefined &&
        service.commitPrepared !== undefined
      ) {
        const prepareBlob = service.prepareBlob;
        const commitPrepared = service.commitPrepared;
        return Effect.gen(function* () {
          const prepared = yield* prepareBlob(bytes).pipe(
            Effect.mapError(mapJournalError),
          );
          const committed = yield* tx
            .transact(commitPrepared(prepared, kind, producedBy, now))
            .pipe(
              Effect.onExit((exit) =>
                Exit.isFailure(exit) ? prepared.cleanup() : Effect.void,
              ),
              Effect.mapError(mapJournalError),
            );
          return String(committed.artifact.artifactId);
        });
      }
      return tx.transact(service.store(bytes, kind, producedBy, now)).pipe(
        Effect.map((artifact) => String(artifact.artifactId)),
        Effect.mapError(mapJournalError),
      );
    };
    if (
      Option.isNone(observationEvidence) &&
      (outcome.settlement._tag === "Success" ||
        outcome.settlement._tag === "ExpectedFailure") &&
      resultRef === null &&
      Option.isSome(artifactService)
    ) {
      resultRef = yield* storeArtifactOutsideBlobLock(artifactService.value);
    }
    let expectedFailureArtifactRef: string | undefined;
    if (
      Option.isSome(observationEvidence) &&
      outcome.settlement._tag === "ExpectedFailure" &&
      outcome.sandboxProviderUnavailable === undefined &&
      resultRef === null &&
      Option.isSome(artifactService) &&
      (outcome.observation.truncated ||
        fullArtifactText !== outcome.observation.text)
    ) {
      // Persist the full unabridged raw output of truncated ExpectedFailure
      // runs (e.g. non-zero test exit codes) to ArtifactService while keeping
      // P40 tool_invocations.result_ref = null for Schema 59 trigger compatibility.
      expectedFailureArtifactRef = yield* storeArtifactOutsideBlobLock(
        artifactService.value,
      );
    }
    const effectiveObservation = (() => {
      if (expectedFailureArtifactRef === undefined) return outcome.observation;
      try {
        const parsed = JSON.parse(outcome.observation.text) as unknown;
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          !Array.isArray(parsed)
        ) {
          const withArtifact = JSON.stringify({
            ...(parsed as Record<string, unknown>),
            fullOutputArtifactId: expectedFailureArtifactRef,
          });
          if (withArtifact.length <= outcome.observation.text.length + 128) {
            return {
              ...outcome.observation,
              text: withArtifact,
            };
          }
        }
      } catch {
        // Non-JSON observation falls back to concise suffix
      }
      const suffix = `\n[fullOutputArtifactId: ${expectedFailureArtifactRef}; use read_artifact to inspect]`;
      return {
        ...outcome.observation,
        text: `${outcome.observation.text}${suffix}`,
      };
    })();

    const settledAt = yield* clock.now();
    if (options.qualificationProbe !== undefined) {
      yield* Effect.promise(
        () =>
          options.qualificationProbe?.({
            boundary: "AH7BeforeToolSettlementTransaction",
            executionId: context.executionId,
            invocationId: intent.invocationId,
            callRef: intent.callRef,
          }) ?? Promise.resolve(),
      );
    }
    if (
      Option.isSome(observationEvidence) &&
      outcome.settlement._tag !== "Denied"
    ) {
      if (context.executionFence === undefined) {
        return yield* Effect.fail<ToolRuntimeError>(
          operationalFailure(
            "SettlementJournal",
            String(intent.invocationId),
          )({
            _tag: "P40ObservationEvidenceFenceUnavailable",
          }),
        );
      }
      const p4Intent = yield* findInvocationFenced(
        intent.invocationId,
        context,
        "SettlementJournal",
      );
      if (Option.isNone(p4Intent)) {
        return yield* Effect.fail<ToolRuntimeError>(
          operationalFailure(
            "SettlementJournal",
            String(intent.invocationId),
          )({
            _tag: "P4IntentMissingAtObservationSettlement",
          }),
        );
      }
      const record = p4Intent.value;
      const invocation = {
        invocationId: record.invocationId,
        executionId: record.executionId,
        workspaceId: record.workspaceId,
        toolName: record.toolName,
        toolVersion: record.toolVersion,
        sideEffectSemantics: record.sideEffectSemantics,
        argumentsJson: record.argumentsJson,
        resolvedRegions: record.resolvedRegions,
        approvalId: record.approvalId,
        intentAt: record.intentAt,
      } as const;
      const candidateObservation: CanonicalToolObservation = (() => {
        switch (outcome.settlement._tag) {
          case "Success":
            return {
              _tag: "Success",
              observation: outcome.observation,
              resultRef,
            };
          case "ExpectedFailure":
            return {
              _tag: "ExpectedFailure",
              observation: effectiveObservation,
              ...(expectedFailureArtifactRef !== undefined
                ? { artifactRef: expectedFailureArtifactRef }
                : {}),
              ...(outcome.sandboxProviderUnavailable === undefined
                ? {}
                : {
                    sandboxProviderUnavailable: {
                      policyRevision:
                        outcome.sandboxProviderUnavailable.policyRevision,
                      policyDigest:
                        outcome.sandboxProviderUnavailable.policyDigest,
                      profile: outcome.sandboxProviderUnavailable.profileId,
                      providerId: outcome.sandboxProviderUnavailable.providerId,
                      providerVersion:
                        outcome.sandboxProviderUnavailable.providerVersion,
                      capabilityRevision:
                        outcome.sandboxProviderUnavailable.capabilityRevision,
                      probeEvidenceRef:
                        outcome.sandboxProviderUnavailable.probeEvidenceRef,
                      failureCode:
                        outcome.sandboxProviderUnavailable.failureCode,
                      effectDisposition: "NoEffect" as const,
                    },
                  }),
            };
          case "Interrupted":
            return { _tag: "Interrupted" };
          case "OutcomeUnknown":
            return {
              _tag: "OutcomeUnknown",
              reconciliationRefs: outcome.settlement.reconciliationRefs,
            };
          case "RuntimeFailure":
            return {
              _tag: "RuntimeFailure",
              cause: outcome.settlement.cause,
            };
          case "ReconciledNoEffect":
            return {
              _tag: "ReconciledNoEffect",
              reasonCode: outcome.settlement.reasonCode,
              reconciliationFactRef: outcome.settlement.reconciliationFactRef,
              observation: outcome.observation,
              resultRef: resultRef ?? "",
            };
        }
      })();
      let preparedResultBlob: PreparedArtifactBlob | undefined;
      let materializedInTx = false;
      if (
        Option.isSome(artifactService) &&
        resultRef === null &&
        (outcome.settlement._tag === "Success" ||
          outcome.settlement._tag === "ReconciledNoEffect") &&
        artifactService.value.prepareBlob !== undefined &&
        artifactService.value.commitPrepared !== undefined
      ) {
        preparedResultBlob = yield* artifactService.value
          .prepareBlob(new TextEncoder().encode(fullArtifactText))
          .pipe(
            Effect.mapError(
              operationalFailure(
                "SettlementJournal",
                String(intent.invocationId),
              ),
            ),
          );
      }
      const candidate = {
        invocation,
        settlement: outcome.settlement,
        resultRef,
        observation: candidateObservation,
        ...(authenticatedRecoveryEvidence === undefined
          ? {}
          : {
              reconciliationSelection: {
                attemptNo: authenticatedRecoveryEvidence.attempt.attemptNo,
                factId: authenticatedRecoveryEvidence.fact.factId,
              },
              authenticatedRecoveryEvidence,
            }),
        ...(pendingReconciliation === undefined
          ? {}
          : {
              reconciliationSelection: pendingReconciliation.selection,
            }),
        ...(Option.isSome(artifactService) && resultRef === null
          ? {
              materializeResultRef: () => {
                if (
                  preparedResultBlob !== undefined &&
                  artifactService.value.commitPrepared !== undefined
                ) {
                  return artifactService.value
                    .commitPrepared(
                      preparedResultBlob,
                      `tool-result:${intent.toolName}`,
                      {
                        invocationId: intent.invocationId,
                        executionId: context.executionId,
                      },
                      now,
                    )
                    .pipe(
                      Effect.map((committed) => {
                        materializedInTx = true;
                        return String(committed.artifact.artifactId);
                      }),
                    );
                }
                return artifactService.value
                  .store(
                    new TextEncoder().encode(fullArtifactText),
                    `tool-result:${intent.toolName}`,
                    {
                      invocationId: intent.invocationId,
                      executionId: context.executionId,
                    },
                    now,
                  )
                  .pipe(Effect.map((artifact) => String(artifact.artifactId)));
              },
            }
          : {}),
        settledAt,
        executionFence: context.executionFence,
        fenceNow: yield* clock.now(),
      } as const;
      const p40Write = yield* Effect.match(
        tx
          .transact(
            Effect.gen(function* () {
              const result =
                yield* observationEvidence.value.settleOrReadWinner(candidate);
              if (
                result._tag === "Applied" &&
                options.qualificationProbe !== undefined
              ) {
                yield* Effect.promise(
                  () =>
                    options.qualificationProbe?.({
                      boundary: "AH7BeforeToolSettlementCommit",
                      executionId: context.executionId,
                      invocationId: intent.invocationId,
                      callRef: intent.callRef,
                    }) ?? Promise.resolve(),
                );
              }
              return result;
            }),
          )
          .pipe(
            Effect.onExit((exit) =>
              preparedResultBlob !== undefined && Exit.isFailure(exit)
                ? preparedResultBlob.cleanup()
                : Effect.void,
            ),
          ),
        {
          onFailure: (cause) => ({ ok: false as const, cause }),
          onSuccess: (value) => ({ ok: true as const, value }),
        },
      );
      if (
        preparedResultBlob !== undefined &&
        (!p40Write.ok || p40Write.value._tag !== "Applied" || !materializedInTx)
      ) {
        yield* preparedResultBlob.cleanup();
      }
      if (!p40Write.ok) {
        if (isLeaseFencingRejected(p40Write.cause)) {
          return yield* Effect.fail<ToolRuntimeError>(p40Write.cause);
        }
        const failureCode = replayFailureCode(p40Write.cause);
        if (failureCode !== undefined) {
          const afterFailure = yield* findInvocationFenced(
            intent.invocationId,
            context,
            "SettlementJournal",
          );
          if (
            (Option.isSome(afterFailure) &&
              afterFailure.value.settlement !== null) ||
            record.settledAt !== null
          ) {
            return yield* recordReplayFailure(
              intent,
              context,
              failureCode,
              yield* clock.now(),
            );
          }
        }
        return yield* Effect.fail<ToolRuntimeError>(
          operationalFailure(
            "SettlementJournal",
            String(intent.invocationId),
          )(p40Write.cause),
        );
      }
      if (
        p40Write.value._tag === "Applied" &&
        options.qualificationProbe !== undefined
      ) {
        yield* Effect.promise(
          () =>
            options.qualificationProbe?.({
              boundary: "AH7AfterToolSettlementCommit",
              executionId: context.executionId,
              invocationId: intent.invocationId,
              callRef: intent.callRef,
            }) ?? Promise.resolve(),
        );
      }
      if (p40Write.value._tag === "ExistingDenied") {
        return denied(p40Write.value.reasonCode);
      }
      return p40Write.value.evidence.observation as CanonicalToolObservation;
    }
    const settlementWrite = yield* Effect.match(
      tx.transact(
        Effect.gen(function* () {
          const fenceNow = yield* clock.now();
          const applied = yield* store.settle(
            intent.invocationId,
            outcome.settlement,
            resultRef,
            settledAt,
            context.executionFence,
            fenceNow,
          );
          if (applied && options.qualificationProbe !== undefined) {
            yield* Effect.promise(
              () =>
                options.qualificationProbe?.({
                  boundary: "AH7BeforeToolSettlementCommit",
                  executionId: context.executionId,
                  invocationId: intent.invocationId,
                  callRef: intent.callRef,
                }) ?? Promise.resolve(),
            );
          }
          return {
            applied,
            current: applied
              ? Option.none()
              : yield* store.findById(intent.invocationId),
          };
        }),
      ),
      {
        onFailure: (cause) => ({ ok: false as const, cause }),
        onSuccess: (value) => ({ ok: true as const, value }),
      },
    );
    if (!settlementWrite.ok) {
      if (
        isLeaseFencingRejected(settlementWrite.cause) &&
        options.qualificationProbe !== undefined
      ) {
        yield* Effect.promise(
          () =>
            options.qualificationProbe?.({
              boundary: "AH7ToolSettlementFenceRejected",
              executionId: context.executionId,
              invocationId: intent.invocationId,
              callRef: intent.callRef,
            }) ?? Promise.resolve(),
        );
      }
      return yield* Effect.fail<ToolRuntimeError>(
        isLeaseFencingRejected(settlementWrite.cause)
          ? settlementWrite.cause
          : operationalFailure(
              "SettlementJournal",
              String(intent.invocationId),
            )(settlementWrite.cause),
      );
    }
    if (!settlementWrite.value.applied) {
      const canonical = settlementWrite.value.current;
      if (
        Option.isSome(canonical) &&
        canonical.value.settlement?._tag === "OutcomeUnknown"
      ) {
        return {
          _tag: "OutcomeUnknown" as const,
          reconciliationRefs: canonical.value.settlement.reconciliationRefs,
        };
      }
      return yield* Effect.fail<ToolRuntimeError>(
        operationalFailure(
          "SettlementJournal",
          String(intent.invocationId),
        )({
          _tag: "ToolInvocationSettlementNotApplied",
          canonicalSettlement: Option.isSome(canonical)
            ? (canonical.value.settlement?._tag ?? "Unsettled")
            : "Missing",
        }),
      );
    }
    if (options.qualificationProbe !== undefined) {
      yield* Effect.promise(
        () =>
          options.qualificationProbe?.({
            boundary: "AH7AfterToolSettlementCommit",
            executionId: context.executionId,
            invocationId: intent.invocationId,
            callRef: intent.callRef,
          }) ?? Promise.resolve(),
      );
    }

    if (
      executor.processCapability === "SandboxProcess" &&
      outcome.sandboxProviderUnavailable !== undefined
    ) {
      return outcome.sandboxProviderUnavailable;
    }

    const observation: CanonicalToolObservation = (() => {
      switch (outcome.settlement._tag) {
        case "Success":
          return {
            _tag: "Success",
            observation: outcome.observation,
            resultRef,
          };
        case "ExpectedFailure":
          return {
            _tag: "ExpectedFailure",
            observation: effectiveObservation,
            ...(expectedFailureArtifactRef !== undefined
              ? { artifactRef: expectedFailureArtifactRef }
              : {}),
          };
        case "Denied":
          return denied(outcome.settlement.reasonCode);
        case "Interrupted":
          return { _tag: "Interrupted" };
        case "OutcomeUnknown":
          return {
            _tag: "OutcomeUnknown",
            reconciliationRefs: outcome.settlement.reconciliationRefs,
          };
        case "RuntimeFailure":
          return {
            _tag: "RuntimeFailure",
            cause: outcome.settlement.cause,
          };
        case "ReconciledNoEffect":
          return {
            _tag: "ReconciledNoEffect",
            reasonCode: outcome.settlement.reasonCode,
            reconciliationFactRef: outcome.settlement.reconciliationFactRef,
            observation: outcome.observation,
            resultRef: resultRef ?? "",
          };
      }
    })();
    return observation;
  });
