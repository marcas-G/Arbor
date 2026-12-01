import { newUuid7 } from "@arbor/application";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  evidenceAction,
  evidenceId,
  input,
  setup,
  toolInvocationId,
  verificationId,
  verificationTurnId,
} from "./verification-control-actions-support.js";

describe("verification control actions — evidence and conclusion validation", () => {
  it("skips only a prior FencingRejected receipt and submits a generation-scoped command", async () => {
    const state = setup({ priorEvidenceReceipt: "fencing" });
    const handler = state.handlers.find(
      (candidate) => candidate.action === "RecordVerificationEvidence",
    );
    await Effect.runPromise(
      handler?.handle(input(evidenceAction, 1, 1)) as Effect.Effect<unknown>,
    );
    expect(state.submitted).toHaveLength(1);
    expect(state.submitted[0]?.commandId).not.toBe(
      `cmd_${newUuid7("record-verification-evidence", `${verificationTurnId}:1`)}`,
    );
  });

  it.each([
    ["non-fencing rejection", { priorEvidenceReceipt: "rejected" as const }],
    [
      "fingerprint mismatch",
      {
        priorEvidenceReceipt: "committed" as const,
        priorEvidenceFingerprintMismatch: true,
      },
    ],
    [
      "canonical effect mismatch",
      {
        priorEvidenceReceipt: "committed" as const,
        priorEvidenceCanonicalMismatch: true,
      },
    ],
  ])(
    "fails closed on prior %s without submitting a replacement command",
    async (_label, options) => {
      const state = setup(options);
      const handler = state.handlers.find(
        (candidate) => candidate.action === "RecordVerificationEvidence",
      );
      const exit = await Effect.runPromise(
        Effect.exit(
          handler?.handle(input(evidenceAction, 1, 1)) as Effect.Effect<
            unknown,
            unknown
          >,
        ),
      );
      expect(exit._tag).toBe("Failure");
      expect(state.submitted).toHaveLength(0);
    },
  );

  it("fails closed when a committed prior receipt has no registered replay validator", async () => {
    const state = setup({
      priorEvidenceReceipt: "committed",
      priorEvidenceValidatorMissing: true,
    });
    const handler = state.handlers.find(
      (candidate) => candidate.action === "RecordVerificationEvidence",
    );
    const exit = await Effect.runPromise(
      Effect.exit(
        handler?.handle(input(evidenceAction, 1, 1)) as Effect.Effect<
          unknown,
          unknown
        >,
      ),
    );
    expect(exit._tag).toBe("Failure");
    expect(state.submitted).toHaveLength(0);
  });

  it("binds evidence identity from the visible terminal ToolResult", async () => {
    const state = setup();
    const handler = state.handlers.find(
      (candidate) => candidate.action === "RecordVerificationEvidence",
    );
    expect(handler).toBeDefined();
    await Effect.runPromise(
      handler?.handle(
        input(
          {
            _tag: "RecordVerificationEvidence",
            criterionId: "focused-test",
            sourceCallRef: "tool-call-1",
          },
          1,
        ),
      ) as Effect.Effect<unknown>,
    );
    const payload = state.submitted[0]?.payload as {
      readonly evidence: Record<string, unknown>;
    };
    expect(payload.evidence).toMatchObject({
      criterionId: "focused-test",
      toolInvocationId,
      observationRef: "observation:1",
      callRef: "tool-call-1",
    });
  });

  it("accepts newest-first ordinal selection while still binding canonical identity", async () => {
    const state = setup();
    const handler = state.handlers.find(
      (candidate) => candidate.action === "RecordVerificationEvidence",
    );
    await Effect.runPromise(
      handler?.handle(
        input(
          {
            _tag: "RecordVerificationEvidence",
            criterionId: "focused-test",
            sourceCallRef: "1",
          },
          1,
        ),
      ) as Effect.Effect<unknown>,
    );
    expect(state.submitted).toHaveLength(1);
    // biome-ignore lint/style/noNonNullAssertion: guarded by length assertion
    const payload = state.submitted[0]!.payload as {
      evidence: Record<string, unknown>;
    };
    expect(payload.evidence).toMatchObject({
      toolInvocationId,
      callRef: "tool-call-1",
    });
  });

  it.each([
    ["Failed", { _tag: "ExpectedFailure" }],
    ["Failed", { _tag: "RuntimeFailure", cause: "tool defect" }],
    ["Interrupted", { _tag: "Interrupted" }],
    [
      "OutcomeUnknown",
      { _tag: "OutcomeUnknown", reconciliationRefs: ["tin:unknown"] },
    ],
  ] as const)(
    "records %s ToolResult as verifier evidence when durable settlement matches",
    async (toolStatus, toolSettlement) => {
      const state = setup({ toolStatus, toolSettlement });
      const handler = state.handlers.find(
        (candidate) => candidate.action === "RecordVerificationEvidence",
      );
      await Effect.runPromise(
        handler?.handle(
          input(
            {
              _tag: "RecordVerificationEvidence",
              criterionId: "focused-test",
              sourceCallRef: "tool-call-1",
            },
            1,
          ),
        ) as Effect.Effect<unknown>,
      );
      expect(state.submitted).toHaveLength(1);
      expect(state.submitted[0]?.payload).toMatchObject({
        evidence: {
          toolInvocationId,
          observationRef: "observation:1",
          callRef: "tool-call-1",
        },
      });
    },
  );

  it("rejects a ToolResult whose model-visible status contradicts durable settlement", async () => {
    const state = setup({
      toolStatus: "Failed",
      toolSettlement: { _tag: "Success" },
    });
    const handler = state.handlers.find(
      (candidate) => candidate.action === "RecordVerificationEvidence",
    );
    const exit = await Effect.runPromise(
      Effect.exit(
        handler?.handle(
          input(
            {
              _tag: "RecordVerificationEvidence",
              criterionId: "focused-test",
              sourceCallRef: "tool-call-1",
            },
            1,
          ),
        ) as Effect.Effect<unknown, unknown>,
      ),
    );
    expect(exit._tag).toBe("Failure");
    expect(state.submitted).toHaveLength(0);
  });

  it("stores exact summary bytes and submits only the returned BlobRef", async () => {
    const state = setup();
    const handler = state.handlers.find(
      (candidate) => candidate.action === "ConcludeVerification",
    );
    expect(handler).toBeDefined();
    const outcome = await Effect.runPromise(
      handler?.handle(
        input(
          {
            _tag: "ConcludeVerification",
            verdict: "Pass",
            criteriaResults: [
              {
                criterionId: "focused-test",
                requirement: "focused test passes",
                required: true,
                verdict: "Pass",
                evidenceRefs: [evidenceId],
              },
            ],
            summary: "Focused verification passed.",
          },
          2,
        ),
      ) as Effect.Effect<unknown>,
    );
    expect(state.readBlob()).toBe("Focused verification passed.");
    expect(state.submitted[0]?.payload).toMatchObject({
      verificationId,
      summaryRef: "blob:summary",
    });
    expect(state.waitClears()).toBe(0);
    expect(outcome).toEqual({
      _tag: "Settle",
      settlement: {
        _tag: "Completed",
        result: {
          _tag: "VerificationConcluded",
          verificationId,
          verdict: "Pass",
        },
      },
    });
  });

  it("replays one conclusion occurrence with one command identity and no synchronous wake", async () => {
    const state = setup();
    const handler = state.handlers.find(
      (candidate) => candidate.action === "ConcludeVerification",
    );
    const invocation = input(
      {
        _tag: "ConcludeVerification",
        verdict: "Pass",
        criteriaResults: [
          {
            criterionId: "focused-test",
            requirement: "focused test passes",
            required: true,
            verdict: "Pass",
            evidenceRefs: [evidenceId],
          },
        ],
        summary: "Focused verification passed.",
      },
      2,
    );
    const first = await Effect.runPromise(
      handler?.handle(invocation) as Effect.Effect<unknown>,
    );
    const replay = await Effect.runPromise(
      handler?.handle(invocation) as Effect.Effect<unknown>,
    );
    expect(replay).toEqual(first);
    expect(state.submitted).toHaveLength(2);
    expect(state.submitted[0]?.commandId).toBe(state.submitted[1]?.commandId);
    expect(state.waitClears()).toBe(0);
  });

  it("never settles when summary verification or the conclusion command fails", async () => {
    const action = input(
      {
        _tag: "ConcludeVerification",
        verdict: "Pass",
        criteriaResults: [
          {
            criterionId: "focused-test",
            requirement: "focused test passes",
            required: true,
            verdict: "Pass",
            evidenceRefs: [evidenceId],
          },
        ],
        summary: "Focused verification passed.",
      },
      2,
    );
    for (const state of [
      setup({ corruptBlobRead: true }),
      setup({ rejectConclusion: true }),
    ]) {
      const handler = state.handlers.find(
        (candidate) => candidate.action === "ConcludeVerification",
      );
      const exit = await Effect.runPromise(
        Effect.exit(handler?.handle(action) as Effect.Effect<unknown, unknown>),
      );
      expect(exit._tag).toBe("Failure");
      expect(state.waitClears()).toBe(0);
    }
  });
});
