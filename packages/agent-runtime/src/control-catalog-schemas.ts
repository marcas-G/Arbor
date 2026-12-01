export const WAIT_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  properties: {
    disposition: { enum: ["Yielded", "Blocked"] },
    reason: { type: "string", minLength: 1 },
    request: {
      type: "string",
      minLength: 1,
      maxLength: 2000,
      description:
        "For Blocked, explain the specific change or evidence needed; the Runtime binds the exact denied actions and wake conditions.",
    },
    waitSpec: {
      type: "object",
      additionalProperties: false,
      required: ["mode", "conditions"],
      properties: {
        mode: { const: "Any" },
        conditions: {
          type: "array",
          minItems: 1,
          items: {
            oneOf: [
              {
                type: "object",
                additionalProperties: false,
                required: ["_tag", "dependencyId", "observedRevision"],
                properties: {
                  _tag: { const: "DependencyChanged" },
                  dependencyId: { type: "string", pattern: "^dep_" },
                  observedRevision: { type: "integer", minimum: 0 },
                },
              },
              {
                type: "object",
                additionalProperties: false,
                required: ["_tag", "decisionId", "observedRevision"],
                properties: {
                  _tag: { const: "DecisionChanged" },
                  decisionId: { type: "string", pattern: "^dec_" },
                  observedRevision: { type: "integer", minimum: 0 },
                },
              },
              {
                type: "object",
                additionalProperties: false,
                required: ["_tag", "workId", "targetWorkRevision"],
                properties: {
                  _tag: { const: "VerificationChanged" },
                  workId: { type: "string", pattern: "^wrk_" },
                  targetWorkRevision: { type: "integer", minimum: 0 },
                },
              },
              {
                type: "object",
                additionalProperties: false,
                required: ["_tag", "workspaceId", "observedSequence"],
                properties: {
                  _tag: { const: "InboxAdvanced" },
                  workspaceId: { type: "string", pattern: "^ws_" },
                  observedSequence: { type: "integer", minimum: 0 },
                },
              },
              {
                type: "object",
                additionalProperties: false,
                required: ["_tag", "environmentRef", "observedRevision"],
                properties: {
                  _tag: { const: "EnvironmentChanged" },
                  environmentRef: { type: "string", minLength: 1 },
                  observedRevision: { type: "string", minLength: 1 },
                },
              },
              {
                type: "object",
                additionalProperties: false,
                required: ["_tag", "instant"],
                properties: {
                  _tag: { const: "TimeReached" },
                  instant: { type: "string", format: "date-time" },
                },
              },
              {
                type: "object",
                additionalProperties: false,
                required: ["_tag"],
                properties: { _tag: { const: "Manual" } },
              },
            ],
          },
        },
      },
    },
  },
  required: ["disposition"],
  oneOf: [
    {
      properties: { disposition: { const: "Yielded" } },
      required: ["disposition", "reason", "waitSpec"],
    },
    {
      properties: { disposition: { const: "Blocked" } },
      required: ["disposition", "request"],
    },
  ],
});

export const RESOLVE_WORK_BLOCKER_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["resolutions"],
  properties: {
    resolutions: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["blockerId", "successfulActionRefs"],
        properties: {
          blockerId: { type: "string", pattern: "^[0-9a-f]{64}$" },
          successfulActionRefs: {
            type: "array",
            minItems: 1,
            items: { type: "string", minLength: 1, maxLength: 256 },
          },
        },
      },
    },
  },
});

export const SEND_MESSAGE_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  properties: {
    kind: {
      enum: ["Query", "Reply", "Report", "DecisionRequest"],
    },
    body: { type: "string", minLength: 1 },
    recipientWorkspaceId: { type: "string", minLength: 1 },
    queryMessageId: { type: "string", minLength: 1 },
  },
  required: ["kind", "body"],
});

export const CLAIM_COMPLETION_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  properties: {
    claim: {
      type: "string",
      minLength: 1,
      description:
        "Why the Work is complete: what was produced and how it satisfies the completion expectation.",
    },
  },
  required: ["claim"],
});

export const ASSIGN_WORK_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: [
    "objective",
    "why",
    "constraints",
    "completionExpectation",
    "verificationMission",
    "reason",
  ],
  properties: {
    targetWorkspaceRef: {
      type: "string",
      minLength: 1,
      description:
        "Omit for the current Workspace; otherwise use an opaque ref returned by list_workspaces/read_workspace.",
    },
    objective: { type: "string", minLength: 1 },
    why: { type: "string", minLength: 1 },
    constraints: { type: "array", items: { type: "string" } },
    completionExpectation: { type: "string", minLength: 1 },
    reason: {
      type: "string",
      minLength: 1,
      description: "Why this Work is being assigned now.",
    },
    verificationMission: {
      type: "object",
      additionalProperties: false,
      required: ["goal", "criteria", "riskRequirements"],
      properties: {
        goal: { type: "string", minLength: 1 },
        criteria: {
          type: "array",
          minItems: 1,
          contains: {
            type: "object",
            required: ["required"],
            properties: { required: { const: true } },
          },
          items: {
            type: "object",
            additionalProperties: false,
            required: ["criterionId", "requirement", "required"],
            properties: {
              criterionId: { type: "string", minLength: 1 },
              requirement: { type: "string", minLength: 1 },
              required: { type: "boolean" },
            },
          },
        },
        riskRequirements: {
          type: "array",
          items: { type: "string" },
        },
      },
    },
  },
});

export const LIST_WORKSPACES_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  properties: {
    cursor: { type: "string", minLength: 1 },
    query: { type: "string", minLength: 1 },
  },
});

export const READ_WORKSPACE_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["workspaceRef"],
  properties: {
    workspaceRef: { type: "string", minLength: 1 },
  },
});

export const ACCEPT_RESULT_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["resultRef"],
  properties: {
    resultRef: { type: "string", pattern: "^rref_" },
  },
});

export const ALLOCATE_WORKSPACE_SANDBOX_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["targetWorkspaceRef", "profile", "networkPolicy", "expiresAt"],
  properties: {
    targetWorkspaceRef: {
      type: "string",
      minLength: 1,
      description:
        "Exact direct-child ref returned by list_workspaces/read_workspace.",
    },
    profile: { enum: ["ReadOnly", "WorkspaceWrite"] },
    networkPolicy: {
      type: "object",
      additionalProperties: false,
      required: ["version", "mode", "destinations"],
      properties: {
        version: { const: 1 },
        mode: { enum: ["Disabled", "Restricted", "Enabled"] },
        destinations: {
          type: "array",
          maxItems: 64,
          items: { type: "string" },
        },
      },
    },
    expiresAt: {
      type: ["string", "null"],
      description:
        "Explicit expiry, or null for persistent authority; cannot outlive the Parent's authority.",
    },
  },
});

export const UPDATE_PLAN_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["items"],
  properties: {
    items: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["itemId", "text", "status"],
        properties: {
          itemId: { type: "string", minLength: 1 },
          text: { type: "string", minLength: 1 },
          status: {
            enum: ["Pending", "InProgress", "Completed", "Blocked"],
          },
        },
      },
    },
  },
});

export const SELECT_CURRENT_WORK_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["workId"],
  properties: {
    workId: { type: "string", pattern: "^wrk_" },
  },
});

export const PROPOSE_CHILD_WORKSPACE_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  properties: {
    name: {
      type: "string",
      minLength: 1,
      description: "Stable short name for the proposed child workspace.",
    },
    rationale: {
      type: "string",
      minLength: 1,
      description:
        "Why this responsibility should be a long-lived child workspace rather than local work.",
    },
    responsibilityDraft: {
      type: "object",
      additionalProperties: false,
      required: ["purpose"],
      properties: {
        purpose: { type: "string", minLength: 1 },
        ownedResponsibilities: { type: "array", items: { type: "string" } },
        obligations: { type: "array", items: { type: "string" } },
        includes: { type: "array", items: { type: "string" } },
        excludes: { type: "array", items: { type: "string" } },
        interfaces: { type: "array", items: { type: "string" } },
      },
    },
    resourceBoundaryDraft: {
      type: "object",
      additionalProperties: false,
      required: ["addresses"],
      properties: {
        addresses: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["_tag", "path"],
            properties: {
              _tag: { enum: ["FileTree", "GitWorktree"] },
              path: { type: "string", minLength: 1 },
            },
          },
        },
      },
    },
    resourceOwnershipDelegation: {
      type: "object",
      additionalProperties: false,
      required: ["addresses"],
      description:
        "Optional explicit Parent-to-Child write-ownership delegation. Addresses may be canonical subregions within resourceBoundaryDraft; Runtime proves containment during activation. Omitted means the Child is formed without write ownership.",
      properties: {
        addresses: {
          type: "array",
          minItems: 1,
          maxItems: 16,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["_tag", "path"],
            properties: {
              _tag: { enum: ["FileTree", "GitWorktree"] },
              path: { type: "string", minLength: 1, maxLength: 4096 },
            },
          },
        },
      },
    },
    initialWork: {
      type: "object",
      additionalProperties: false,
      required: [
        "objective",
        "why",
        "constraints",
        "completionExpectation",
        "verificationMission",
      ],
      properties: {
        objective: { type: "string", minLength: 1 },
        why: { type: "string", minLength: 1 },
        constraints: { type: "array", items: { type: "string" } },
        completionExpectation: { type: "string", minLength: 1 },
        verificationMission: {
          type: "object",
          additionalProperties: false,
          required: ["goal", "criteria", "riskRequirements"],
          properties: {
            goal: { type: "string", minLength: 1 },
            criteria: {
              type: "array",
              minItems: 1,
              contains: {
                type: "object",
                required: ["required"],
                properties: { required: { const: true } },
              },
              items: {
                type: "object",
                additionalProperties: false,
                required: ["criterionId", "requirement", "required"],
                properties: {
                  criterionId: { type: "string", minLength: 1 },
                  requirement: { type: "string", minLength: 1 },
                  required: { type: "boolean" },
                },
              },
            },
            riskRequirements: {
              type: "array",
              items: { type: "string" },
            },
          },
        },
      },
    },
  },
  required: [
    "name",
    "rationale",
    "responsibilityDraft",
    "resourceBoundaryDraft",
  ],
});

export const SPAWN_SPECIALIST_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  properties: {
    mission: {
      type: "string",
      minLength: 1,
      description:
        "The bounded, specialist-only subtask for the temporary execution.",
    },
    constraints: {
      type: "array",
      items: { type: "string" },
      description: "Optional constraints the specialist must respect.",
    },
  },
  required: ["mission"],
});

export const DECLARE_DEPENDENCY_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  properties: {
    producerBinding: {
      oneOf: [
        {
          type: "object",
          additionalProperties: false,
          required: ["_tag"],
          properties: { _tag: { const: "AnyProducer" } },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["_tag", "workspaceId"],
          properties: {
            _tag: { const: "WorkspaceBound" },
            workspaceId: { type: "string", pattern: "^ws_" },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["_tag", "workId"],
          properties: {
            _tag: { const: "WorkBound" },
            workId: { type: "string", pattern: "^wrk_" },
          },
        },
      ],
    },
    expectedDeliverable: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "requiredArtifactRoles"],
      properties: {
        kind: { type: "string", minLength: 1 },
        requiredArtifactRoles: { type: "array", items: { type: "string" } },
      },
    },
  },
  required: ["producerBinding", "expectedDeliverable"],
});

export const PRODUCE_DELIVERABLE_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["kind", "artifacts"],
  properties: {
    kind: { type: "string", minLength: 1 },
    artifacts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["role", "artifactId"],
        properties: {
          role: { type: "string", minLength: 1 },
          artifactId: { type: "string", pattern: "^art_" },
        },
      },
    },
  },
});

export const DELIVER_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["deliverableId", "summary"],
  properties: {
    deliverableId: { type: "string", pattern: "^del_" },
    summary: { type: "string", minLength: 1, maxLength: 4096 },
  },
});

export const RECORD_VERIFICATION_EVIDENCE_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["criterionId", "sourceCallRef"],
  properties: {
    criterionId: { type: "string", minLength: 1 },
    sourceCallRef: {
      type: "string",
      minLength: 1,
      description:
        "Selector for a successful executable ToolResult visible in this verifier session: copy its exact callRef, or use a newest-first ordinal ('1' = most recent). Runtime binds canonical identity.",
    },
  },
});

export const CONCLUDE_VERIFICATION_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["verdict", "criteriaResults", "summary"],
  properties: {
    verdict: { enum: ["Pass", "Fail", "Unknown"] },
    criteriaResults: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "criterionId",
          "requirement",
          "required",
          "verdict",
          "evidenceRefs",
        ],
        properties: {
          criterionId: { type: "string", minLength: 1 },
          requirement: { type: "string", minLength: 1 },
          required: { type: "boolean" },
          verdict: { enum: ["Pass", "Fail", "Unknown"] },
          evidenceRefs: {
            type: "array",
            minItems: 1,
            items: { type: "string", pattern: "^evd_" },
          },
        },
      },
    },
    summary: { type: "string", minLength: 1 },
  },
});
