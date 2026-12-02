import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import type { InboxViewRes } from "../../../packages/api-contracts/src/index.js";
import {
  parse,
  settlementFingerprint,
  WorkId,
} from "../../../packages/domain/dist/index.js";
import {
  type ExecutableApprovalRecord,
  InboxProjectionStore,
  TransactionPort,
} from "../../../packages/ports/src/index.js";
import {
  canonicalFactRefOfKey,
  deriveInboxView,
  reconcileInbox,
} from "../../../packages/projection-runtime/src/index.js";
import {
  insertEventRow,
  insertExecutionRow,
  insertInboxRow,
  insertMessageRow,
  insertProjectRootRow,
  insertWorkRow,
  insertWorkspaceRow,
  makeProjectionFixtureApp,
  makeProjectionFixtureDeps,
  migrate,
  p10Child,
  p10Project,
  p10Root,
  runProjectionFixture,
  seedCanonical,
  setCurrentWork,
  snapshotDatabase,
} from "../../support/fixture-support.js";

const W_ROOT = parse(WorkId)("wrk_00000000-0000-7000-8000-0000000000c1");
const EXE_SPECIALIST = "exe_00000000-0000-7000-8000-0000000000c1";

const specialistSettlement = {
  _tag: "Completed",
  result: { _tag: "QueryCompleted" },
} as const;

const specialistFingerprint = settlementFingerprint(
  specialistSettlement as never,
);

const seedBase = seedCanonical(
  Effect.gen(function* () {
    yield* insertProjectRootRow(p10Root, p10Project);
    yield* insertWorkspaceRow(
      { workspaceId: p10Root, parentWorkspaceId: null, name: "root" },
      p10Project,
    );
    yield* insertWorkspaceRow(
      { workspaceId: p10Child, parentWorkspaceId: p10Root, name: "child" },
      p10Project,
    );
    yield* insertWorkRow(
      { workId: W_ROOT, workspaceId: p10Root, objective: "inbox" },
      p10Project,
    );
    yield* setCurrentWork(p10Root, W_ROOT);
    // a settled specialist execution of the CHILD workspace — its
    // settlement fact targets the PARENT (root) inbox
    yield* insertExecutionRow(
      {
        executionId: EXE_SPECIALIST,
        workspaceId: p10Child,
        focusWorkId: null,
        settlement: specialistSettlement as never,
        settledAt: "t1",
      },
      p10Project,
    );
    // one journal event so the watermark is observable
    yield* insertEventRow({
      eventId: "evt_00000000-0000-7000-8000-0000000000c1",
      projectId: p10Project,
      eventType: "WorkAssigned",
      payload: { workId: W_ROOT },
      occurredAt: "t1",
    });
  }),
);

/** The no-drift canonical shape: both messages admitted (one consumed),
 * the specialist settlement admitted. */
const seedConsistent = seedCanonical(
  Effect.gen(function* () {
    yield* insertMessageRow({
      messageId: "msg_00000000-0000-7000-8000-0000000000c1",
      senderWorkspaceId: p10Child,
      recipientWorkspaceId: p10Root,
      kind: "Report",
      bodyRef: "blob:r1",
      sentAt: "t2",
    });
    yield* insertInboxRow({
      workspaceId: p10Root,
      entryKey: "msg:msg_00000000-0000-7000-8000-0000000000c1",
      kind: "Message",
      summary: "blob:r1",
      admittedAt: "t2",
    });
    yield* insertMessageRow({
      messageId: "msg_00000000-0000-7000-8000-0000000000c2",
      senderWorkspaceId: p10Child,
      recipientWorkspaceId: p10Root,
      kind: "Query",
      bodyRef: "blob:q1",
      correlationId: "corr-1",
      sentAt: "t3",
    });
    yield* insertInboxRow({
      workspaceId: p10Root,
      entryKey: "msg:msg_00000000-0000-7000-8000-0000000000c2",
      kind: "Message",
      summary: "blob:q1",
      correlationId: "corr-1",
      admittedAt: "t3",
      consumedAt: "t4",
    });
    yield* insertInboxRow({
      workspaceId: p10Root,
      entryKey: `spc:${EXE_SPECIALIST}:${specialistFingerprint}`,
      kind: "SpecialistSettled",
      summary: "specialist settlement",
      admittedAt: "t1",
    });
  }),
);

const approvalRecord = (overrides: Record<string, unknown> = {}) =>
  ({
    approvalId: "approval-7",
    routeKind: "Executable",
    revision: 0,
    state: "Pending",
    projectId: p10Project,
    workspaceId: p10Root,
    executionId: "exe_00000000-0000-7000-8000-000000000007",
    toolName: "shell",
    toolVersion: "2",
    argumentsJson: JSON.stringify({
      target: { mount: "workspace", path: "C:\\private\\deploy.ps1" },
      command: "deploy --token TOP_SECRET",
      password: "DO_NOT_LEAK",
      limit: 3,
      mode: "dry-run",
    }),
    targetResourceSpaceIds: ["space_opaque_7"],
    sideEffectSemantics: "Reconcilable",
    expiresAt: "2026-10-12T03:00:00.000Z",
    actionDigest: "sha256:opaque-digest-7",
    ...overrides,
  }) as unknown as ExecutableApprovalRecord;

const toolDefinition = {
  name: "shell",
  version: "2",
  hash: "shell-v2-hash",
  description: "",
  schemaJson: JSON.stringify({
    type: "object",
    required: ["target", "command", "password", "limit", "mode"],
    properties: {
      target: {
        type: "object",
        required: ["mount", "path"],
        properties: {
          mount: { type: "string" },
          path: { type: "string" },
        },
      },
      command: { type: "string" },
      password: { type: "string", writeOnly: true },
      limit: { type: "integer" },
      mode: { type: "string", enum: ["dry-run", "apply"] },
    },
  }),
  capabilityMetadata: ["shell:exec"],
  sideEffectSemantics: "Reconcilable",
} as const;

const inboxEntry = (entryKey: string, summary = "safe summary") =>
  ({
    recipientWorkspaceId: p10Root,
    entryKey,
    kind: "Governance",
    summary,
    admittedAt: "2026-10-12T02:00:00.000Z",
  }) as const;

const approvalInboxDeps = (
  entryKey: string,
  record: ExecutableApprovalRecord = approvalRecord(),
) => ({
  listUnconsumedInbox: () => Effect.succeed([inboxEntry(entryKey)]),
  journalLastSequence: () => Effect.succeed(9),
  projectIdOfWorkspace: () => Effect.succeed(p10Project),
  findExecutableApproval: (approvalId: string) =>
    Effect.succeed(
      approvalId === record.approvalId ? Option.some(record) : Option.none(),
    ),
  findToolDefinitionHash: () => Effect.succeed(Option.some("shell-v2-hash")),
  resolveToolDefinition: () => Effect.succeed(Option.some(toolDefinition)),
});

describe("Inbox view (01 §1 InboxViewReq/Res; P9 05 §3.2)", () => {
  it("unconsumed entries carry the read-time journal watermark; consumed entries stay canonical but leave the view", async () => {
    await runProjectionFixture(
      Effect.gen(function* () {
        yield* migrate;
        yield* seedBase;
        yield* seedConsistent;
        const deps = yield* makeProjectionFixtureDeps();
        const before = yield* snapshotDatabase();

        const view: InboxViewRes = yield* deriveInboxView(
          p10Root,
          deps.inboxView,
        );
        expect(view.unconsumed).toEqual([
          {
            entryKey: `spc:${EXE_SPECIALIST}:${specialistFingerprint}`,
            kind: "SpecialistSettled",
            summary: "specialist settlement",
            watermark: 1,
          },
          {
            entryKey: "msg:msg_00000000-0000-7000-8000-0000000000c1",
            kind: "Message",
            summary: "blob:r1",
            watermark: 1,
          },
        ]);

        const after = yield* snapshotDatabase();
        expect(after).toBe(before);
      }),
      makeProjectionFixtureApp(),
    );
  });

  it("projects a readable Executable target, preserves paths/commands, and masks inline secrets and sensitive fields", async () => {
    const entryKey = "eap:approval-7:0";
    const deps = {
      ...approvalInboxDeps(entryKey),
      listUnconsumedInbox: () =>
        Effect.succeed([
          inboxEntry(
            entryKey,
            JSON.stringify({
              arguments: "C:\\private\\deploy.ps1",
              token: "TOP_SECRET",
            }),
          ),
        ]),
    };
    const view = await Effect.runPromise(deriveInboxView(p10Root, deps));
    expect(view.unconsumed[0]?.summary).toBe(
      "Executable approval requires review",
    );
    expect(view.unconsumed[0]?.target).toEqual({
      kind: "ExecutableApproval",
      approvalId: "approval-7",
      revision: 0,
      executionId: "exe_00000000-0000-7000-8000-000000000007",
      toolName: "shell",
      toolVersion: "2",
      validatedArgumentsPreview:
        '{"target":{"mount":"workspace","path":"C:\\\\private\\\\deploy.ps1"},"command":"deploy --token [redacted]","password":"[redacted]","limit":3,"mode":"dry-run"}',
      targetResourceSpaceIds: ["space_opaque_7"],
      capabilities: ["shell:exec"],
      sideEffectSemantics: "Reconcilable",
      expiresAt: "2026-10-12T03:00:00.000Z",
      actionDigest: "sha256:opaque-digest-7",
      inspectable: true,
      command: "deploy --token [redacted]",
      outboundTargets: [],
      riskTags: ["shell-exec"],
      maskedSummary: "shell: deploy --token [redacted]",
    });
    const firstTarget = view.unconsumed[0]?.target;
    expect(firstTarget?.kind).toBe("ExecutableApproval");
    if (firstTarget?.kind === "ExecutableApproval") {
      const parsedPreview = JSON.parse(
        firstTarget.validatedArgumentsPreview,
      ) as {
        readonly target: { readonly path: string };
        readonly command: string;
      };
      expect(parsedPreview.target.path).toBe("C:\\private\\deploy.ps1");
      expect(parsedPreview.command).toBe("deploy --token [redacted]");
    }
    expect(JSON.stringify(view)).not.toContain("TOP_SECRET");
    expect(JSON.stringify(view)).not.toContain("DO_NOT_LEAK");
  });

  it("masks all inline secret carriers while keeping cwd, target.path, outboundTargets, and riskTags visible", async () => {
    const skToken = `sk-${"a".repeat(24)}`;
    const ghpToken = `ghp_${"b".repeat(24)}`;
    const shellSchema = JSON.stringify({
      type: "object",
      required: ["command", "cwd", "apiKey"],
      properties: {
        command: { type: "string" },
        cwd: {
          type: "object",
          required: ["mount", "path"],
          properties: {
            mount: { type: "string" },
            path: { type: "string" },
          },
        },
        apiKey: { type: "string" },
        headers: {
          type: "object",
          properties: {
            authorization: { type: "string" },
            custom: { type: "string" },
          },
        },
      },
    });
    const command = [
      "curl -H 'Authorization: Bearer SECRET_BEARER_VALUE'",
      "-H 'X-Api-Key: SECRET_HEADER_KEY'",
      "-H 'Cookie: session=SECRET_COOKIE_VAL'",
      "--api-key=FLAG_EQ_SECRET",
      `GITHUB_TOKEN=${ghpToken}`,
      `${skToken}`,
      "https://alice:hunter2@registry.npmjs.org/pkg?token=URL_QUERY_SECRET&page=1",
      "&& git push origin main",
    ].join(" ");
    const record = approvalRecord({
      argumentsJson: JSON.stringify({
        command,
        cwd: { mount: "workspace", path: "packages/core" },
        apiKey: "SENSITIVE_FIELD_SECRET",
        headers: {
          authorization: "Bearer NESTED_BEARER",
          custom: "safe-header-value",
        },
      }),
    });
    const deps = {
      ...approvalInboxDeps("eap:approval-7:0", record),
      resolveToolDefinition: () =>
        Effect.succeed(
          Option.some({ ...toolDefinition, schemaJson: shellSchema }),
        ),
    };

    const view = await Effect.runPromise(deriveInboxView(p10Root, deps));
    const target = view.unconsumed[0]?.target;
    expect(target?.kind).toBe("ExecutableApproval");
    if (target?.kind === "ExecutableApproval") {
      expect(target.inspectable).toBe(true);
      expect(target.cwd).toBe("workspace:packages/core");
      expect(target.command).toContain("curl");
      expect(target.command).toContain("git push origin main");
      expect(target.command).toContain("[redacted]");
      expect(target.outboundTargets).toEqual([
        "https://registry.npmjs.org/pkg?token=[redacted]&page=1",
      ]);
      expect(target.riskTags).toContain("shell-exec");
      expect(target.riskTags).toContain("outbound-network");
      expect(target.riskTags).toContain("git-push");
      expect(target.validatedArgumentsPreview).toContain("safe-header-value");
    }
    const serialized = JSON.stringify(view);
    for (const secret of [
      "SECRET_BEARER_VALUE",
      "SECRET_HEADER_KEY",
      "SECRET_COOKIE_VAL",
      "FLAG_EQ_SECRET",
      ghpToken,
      skToken,
      "hunter2",
      "URL_QUERY_SECRET",
      "SENSITIVE_FIELD_SECRET",
      "NESTED_BEARER",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("truncates oversized write/patch payloads and arrays without failing 503", async () => {
    const writeSchema = JSON.stringify({
      type: "object",
      required: ["target", "content"],
      properties: {
        target: {
          type: "object",
          required: ["mount", "path"],
          properties: {
            mount: { type: "string" },
            path: { type: "string" },
          },
        },
        content: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
      },
    });
    const record = approvalRecord({
      toolName: "write",
      toolVersion: "1",
      argumentsJson: JSON.stringify({
        target: { mount: "workspace", path: "src/large-file.ts" },
        content: `${"A".repeat(4096)} --token SECRET_AT_END`,
        tags: Array.from({ length: 25 }, (_, i) => `tag-${i}`),
      }),
    });
    const deps = {
      ...approvalInboxDeps("eap:approval-7:0", record),
      resolveToolDefinition: () =>
        Effect.succeed(
          Option.some({
            ...toolDefinition,
            name: "write",
            version: "1",
            schemaJson: writeSchema,
          }),
        ),
    };

    const view = await Effect.runPromise(deriveInboxView(p10Root, deps));
    const target = view.unconsumed[0]?.target;
    expect(target?.kind).toBe("ExecutableApproval");
    if (target?.kind === "ExecutableApproval") {
      expect(target.inspectable).toBe(true);
      expect(target.validatedArgumentsPreview.length).toBeLessThanOrEqual(1024);
      expect(target.validatedArgumentsPreview).toContain("src/large-file.ts");
      expect(target.validatedArgumentsPreview).toContain("[truncated]");
      expect(target.validatedArgumentsPreview).not.toContain("SECRET_AT_END");
    }
  });

  it("marks malformed argumentsJson as inspectable: false instead of crashing with 503", async () => {
    const deps = approvalInboxDeps(
      "eap:approval-7:0",
      approvalRecord({ argumentsJson: "{malformed-json" }),
    );
    const view = await Effect.runPromise(deriveInboxView(p10Root, deps));
    const target = view.unconsumed[0]?.target;
    expect(target?.kind).toBe("ExecutableApproval");
    if (target?.kind === "ExecutableApproval") {
      expect(target.inspectable).toBe(false);
      expect(target.validatedArgumentsPreview.length).toBeGreaterThan(0);
    }
  });

  it("keeps __proto__ inert and marks dangerous own keys as inspectable: false", async () => {
    const argumentsJson = '{"__proto__":{"polluted":"safe"},"mode":"dry-run"}';
    const schemaJson =
      '{"type":"object","required":["__proto__","mode"],"properties":{"__proto__":{"type":"object","required":["polluted"],"properties":{"polluted":{"type":"string","enum":["safe"]}}},"mode":{"type":"string","enum":["dry-run"]}}}';
    const deps = {
      ...approvalInboxDeps(
        "eap:approval-7:0",
        approvalRecord({ argumentsJson }),
      ),
      resolveToolDefinition: () =>
        Effect.succeed(Option.some({ ...toolDefinition, schemaJson })),
    };

    const view = await Effect.runPromise(deriveInboxView(p10Root, deps));
    expect(view.unconsumed[0]?.target).toMatchObject({
      inspectable: false,
      validatedArgumentsPreview:
        "[uninspectable: arguments contain disallowed keys or exceed maximum nesting depth]",
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("does not resolve a Control cap target or infer an approval from Inbox summary text", async () => {
    let approvalLookups = 0;
    const deps = {
      ...approvalInboxDeps("cap:approval-7:0"),
      listUnconsumedInbox: () =>
        Effect.succeed([
          inboxEntry(
            "cap:approval-7:0",
            '{"kind":"ExecutableApproval","approvalId":"approval-7","revision":0}',
          ),
          inboxEntry(
            "msg:message-7",
            '{"kind":"ExecutableApproval","approvalId":"approval-7","revision":0}',
          ),
        ]),
      findExecutableApproval: (approvalId: string) => {
        approvalLookups += 1;
        return Effect.succeed(
          approvalId === "approval-7"
            ? Option.some(approvalRecord())
            : Option.none(),
        );
      },
    };
    const view = await Effect.runPromise(deriveInboxView(p10Root, deps));
    expect(approvalLookups).toBe(0);
    expect(view.unconsumed.map((entry) => entry.target)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("fails closed when an eap key revision does not match its proven Executable approval", async () => {
    await expect(
      Effect.runPromise(
        deriveInboxView(p10Root, approvalInboxDeps("eap:approval-7:1")),
      ),
    ).rejects.toMatchObject({
      _tag: "ProjectionReadFailure",
      cause: { _tag: "ExecutableApprovalReviewUnavailable" },
    });
  });

  it("fails closed when the current same-name/version catalog hash differs from the originating manifest", async () => {
    const deps = {
      ...approvalInboxDeps("eap:approval-7:0"),
      findToolDefinitionHash: () => Effect.succeed(Option.some("hash-A")),
      resolveToolDefinition: () =>
        Effect.succeed(Option.some({ ...toolDefinition, hash: "hash-B" })),
    };
    await expect(
      Effect.runPromise(deriveInboxView(p10Root, deps)),
    ).rejects.toMatchObject({
      _tag: "ProjectionReadFailure",
      cause: { _tag: "ExecutableApprovalReviewUnavailable" },
    });
  });

  it("fails closed without a durable manifest hash proof and returns no approval target", async () => {
    const deps = {
      ...approvalInboxDeps("eap:approval-7:0"),
      findToolDefinitionHash: () => Effect.succeed(Option.none()),
    };
    const result = await Effect.runPromise(
      Effect.exit(deriveInboxView(p10Root, deps)),
    );
    expect(result._tag).toBe("Failure");
  });
});

describe("Inbox state reconciliation (04 §2 — audit face)", () => {
  it("consistent state reports zero drift; the audit pass never writes", async () => {
    await runProjectionFixture(
      Effect.gen(function* () {
        yield* migrate;
        yield* seedBase;
        yield* seedConsistent;
        const deps = yield* makeProjectionFixtureDeps();
        const before = yield* snapshotDatabase();

        const report = yield* reconcileInbox(p10Root, deps.inboxReconcile);
        expect(report.drift).toEqual([]);
        expect(report.repairHints).toEqual([]);

        const after = yield* snapshotDatabase();
        expect(after).toBe(before);
      }),
      makeProjectionFixtureApp(),
    );
  });

  it("drift fixtures: missing / extra / duplicated shapes produce the exact report with P6-path-only repair hints", async () => {
    await runProjectionFixture(
      Effect.gen(function* () {
        yield* migrate;
        yield* seedBase;
        // MISSING: canonical message with no inbox row
        yield* insertMessageRow({
          messageId: "msg_00000000-0000-7000-8000-0000000000c9",
          senderWorkspaceId: p10Child,
          recipientWorkspaceId: p10Root,
          kind: "Report",
          bodyRef: "blob:r9",
          sentAt: "t9",
        });
        // EXTRA: inbox row over the audited key space with no canonical
        // message behind it
        yield* insertInboxRow({
          workspaceId: p10Root,
          entryKey: "msg:msg_00000000-0000-7000-8000-00000000dead",
          kind: "Message",
          summary: "orphan",
          admittedAt: "t8",
        });
        // DUPLICATED: one specialist execution marked twice (two
        // fingerprints), canonical fact = fp1 only
        yield* insertInboxRow({
          workspaceId: p10Root,
          entryKey: `spc:${EXE_SPECIALIST}:${specialistFingerprint}`,
          kind: "SpecialistSettled",
          summary: "specialist settlement",
          admittedAt: "t1",
        });
        yield* insertInboxRow({
          workspaceId: p10Root,
          entryKey: `spc:${EXE_SPECIALIST}:corrupted-fingerprint`,
          kind: "SpecialistSettled",
          summary: "stale duplicate",
          admittedAt: "t1",
        });
        // out-of-scope key space: HumanInput/Governance rows are
        // command-side maintained — never reported by this audit
        yield* insertInboxRow({
          workspaceId: p10Root,
          entryKey: "steer:wrk_x:1",
          kind: "HumanInput",
          summary: "steer",
          admittedAt: "t2",
        });
        const deps = yield* makeProjectionFixtureDeps();
        const before = yield* snapshotDatabase();

        const report = yield* reconcileInbox(p10Root, deps.inboxReconcile);

        // deterministic order: kind:entryKey (DuplicateFact < ExtraEntry
        // < MissingEntry alphabetically; '_' sorts before 'c')
        const duplicateMembers = `spc:${EXE_SPECIALIST}:${specialistFingerprint}, spc:${EXE_SPECIALIST}:corrupted-fingerprint`;
        expect(report.drift).toEqual([
          {
            kind: "DuplicateFact",
            workspaceId: p10Root,
            entryKey: `spc:${EXE_SPECIALIST}:${specialistFingerprint}`,
            canonicalFactRef: `specialist-settlement:${EXE_SPECIALIST}`,
            detail: `canonical fact specialist-settlement:${EXE_SPECIALIST} is marked 2 times (${duplicateMembers})`,
          },
          {
            kind: "DuplicateFact",
            workspaceId: p10Root,
            entryKey: `spc:${EXE_SPECIALIST}:corrupted-fingerprint`,
            canonicalFactRef: `specialist-settlement:${EXE_SPECIALIST}`,
            detail: `canonical fact specialist-settlement:${EXE_SPECIALIST} is marked 2 times (${duplicateMembers})`,
          },
          {
            kind: "ExtraEntry",
            workspaceId: p10Root,
            entryKey: "msg:msg_00000000-0000-7000-8000-00000000dead",
            canonicalFactRef:
              "message:msg_00000000-0000-7000-8000-00000000dead",
            detail:
              "inbox row msg:msg_00000000-0000-7000-8000-00000000dead matches no canonical message:msg_00000000-0000-7000-8000-00000000dead fact",
          },
          {
            kind: "MissingEntry",
            workspaceId: p10Root,
            entryKey: "msg:msg_00000000-0000-7000-8000-0000000000c9",
            canonicalFactRef:
              "message:msg_00000000-0000-7000-8000-0000000000c9",
            detail:
              "canonical fact message:msg_00000000-0000-7000-8000-0000000000c9 has no inbox row",
          },
        ]);

        // repair hints point ONLY at the P6 admission/consumption paths
        for (const hint of report.repairHints) {
          expect(
            hint.via === "P6InboxAdmission" ||
              hint.via === "P6InboxConsumption",
          ).toBe(true);
        }
        const admit = report.repairHints.find(
          (hint) => hint.action === "admit",
        );
        expect(admit?.entry).toEqual({
          recipientWorkspaceId: p10Root,
          entryKey: "msg:msg_00000000-0000-7000-8000-0000000000c9",
          kind: "Message",
          summary: "blob:r9",
          correlationId: undefined,
          admittedAt: "t9",
        });

        // canonical rows untouched by the audit pass itself
        const after = yield* snapshotDatabase();
        expect(after).toBe(before);

        // --- operator-triggered repair via the P6 faces only ---
        const inbox = yield* InboxProjectionStore;
        const txPort = yield* TransactionPort;
        yield* txPort.transact(
          Effect.gen(function* () {
            for (const hint of report.repairHints) {
              if (hint.action === "admit" && hint.entry !== undefined) {
                yield* inbox.admitUpsert(hint.entry);
              }
              if (hint.action === "review" || hint.action === "consume") {
                for (const key of hint.entryKey
                  .split(",")
                  .map((entryKey) => entryKey.trim())) {
                  yield* inbox.markConsumed(p10Root, key);
                }
              }
            }
          }),
        );

        // convergence: the same audit now reports zero drift
        const converged = yield* reconcileInbox(p10Root, deps.inboxReconcile);
        expect(converged.drift).toEqual([]);
      }),
      makeProjectionFixtureApp(),
    );
  });

  it("canonicalFactRefOfKey parses the two audited key spaces only", () => {
    expect(canonicalFactRefOfKey("msg:msg_1")).toBe("message:msg_1");
    expect(canonicalFactRefOfKey("spc:exe_1:fp")).toBe(
      "specialist-settlement:exe_1",
    );
    expect(canonicalFactRefOfKey("steer:wrk_1:2")).toBeNull();
    expect(canonicalFactRefOfKey("dec:prp_1:1:Approve")).toBeNull();
  });
});
