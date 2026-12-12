export const WAIT_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  properties: {
    disposition: {
      type: "string",
      enum: ["Yielded", "Blocked"],
      description:
        "Use Yielded with reason and waitSpec, or Blocked with request.",
    },
    reason: {
      type: "string",
      minLength: 1,
      description: "Required when disposition is Yielded.",
    },
    request: {
      type: "string",
      minLength: 1,
      maxLength: 2000,
      description:
        "Required when disposition is Blocked. Explain the specific change, decision, or permission needed.",
    },
    blockerCategory: {
      type: "string",
      enum: ["AuthorityBlocked", "ContractConflict", "TrialExhausted"],
      description:
        "Optional when disposition is Blocked. Use AuthorityBlocked (default) after a tool permission/sandbox denial, ContractConflict when requirements/interfaces conflict, or TrialExhausted after multiple distinct local approaches failed.",
    },
    triedSummary: {
      type: "string",
      minLength: 1,
      maxLength: 2000,
      description:
        "Required when blockerCategory is ContractConflict or TrialExhausted: summarize the conflicting evidence or the distinct approaches already tried and falsified.",
    },
    waitSpec: {
      type: "object",
      additionalProperties: false,
      description: "Required when disposition is Yielded.",
      required: ["mode", "conditions"],
      properties: {
        mode: { type: "string", enum: ["Any"] },
        conditions: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["_tag"],
            properties: {
              _tag: {
                type: "string",
                enum: [
                  "DependencyChanged",
                  "DecisionChanged",
                  "VerificationChanged",
                  "InboxAdvanced",
                  "EnvironmentChanged",
                  "TimeReached",
                  "Manual",
                ],
              },
              dependencyId: { type: "string", pattern: "^dep_" },
              decisionId: { type: "string", pattern: "^dec_" },
              workId: { type: "string", pattern: "^wrk_" },
              workspaceId: { type: "string", pattern: "^ws_" },
              targetWorkRevision: { type: "integer", minimum: 0 },
              observedRevision: {
                description:
                  "Integer revision for DependencyChanged/DecisionChanged, or string revision for EnvironmentChanged.",
              },
              observedSequence: {
                type: "integer",
                minimum: 0,
                description:
                  "Optional for InboxAdvanced; when omitted, Runtime binds the Workspace's current inbox sequence automatically.",
              },
              environmentRef: { type: "string", minLength: 1 },
              instant: { type: "string", format: "date-time" },
            },
          },
        },
      },
    },
  },
  required: ["disposition"],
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
    allowOutOfScopeIntegration: {
      type: "boolean",
      description:
        "Set true only after explicit review when integrating Child changes outside its assigned ResponsibilityScope (bounded by Parent's own scope ceiling).",
    },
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
        includes: {
          type: "array",
          items: { type: "string" },
          description:
            "Clean repo-relative path/glob patterns only (no prose).",
        },
        excludes: {
          type: "array",
          items: { type: "string" },
          description: "Clean repo-relative excluded path/glob patterns only.",
        },
        interfaces: { type: "array", items: { type: "string" } },
      },
    },
    resourceBoundaryDraft: {
      type: "object",
      additionalProperties: false,
      required: ["addresses"],
      description: "Subsystem FileTree paths (Runtime isolates automatically).",
      properties: {
        addresses: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["_tag", "path"],
            properties: {
              _tag: { enum: ["FileTree"] },
              path: { type: "string", minLength: 1 },
            },
          },
        },
      },
    },
    responsibilityScope: {
      type: "object",
      additionalProperties: false,
      required: ["allowedWriteGlobs"],
      description:
        "Explicit repo-relative write glob ceiling for the child workspace (must stay within parent's scope).",
      properties: {
        allowedWriteGlobs: {
          type: "array",
          minItems: 1,
          maxItems: 64,
          items: { type: "string", minLength: 1, maxLength: 512 },
        },
      },
    },
    formationDepthHint: {
      type: "string",
      enum: ["Single", "Recursive"],
      description:
        "Use Single for leaf domain workspaces or Recursive when this domain workspace will subdivide L2+ children autonomously.",
    },
    plannedSubdivisions: {
      type: "array",
      maxItems: 8,
      items: { type: "string", minLength: 1, maxLength: 160 },
      description:
        "Short labels of planned L2+ child domains when formationDepthHint is Recursive.",
    },
    supersedesProposalIds: {
      type: "array",
      items: { type: "string", minLength: 1, maxLength: 128 },
      maxItems: 8,
      description:
        "Optional IDs of existing Pending formation proposals from this workspace (fpr_...) to supersede and replace when revising, splitting, or merging proposals after human feedback.",
    },
    resourceOwnershipDelegation: {
      type: "object",
      additionalProperties: false,
      required: ["addresses"],
      description:
        "Optional write delegation (normally omitted for isolated children).",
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
              _tag: { enum: ["FileTree"] },
              path: { type: "string", minLength: 1, maxLength: 4096 },
            },
          },
        },
      },
    },
    initialPrompt: {
      type: "string",
      minLength: 1,
      maxLength: 8192,
      description:
        "Preferred initial child conversation directive (over initialWork).",
    },
    initialWork: {
      type: "object",
      additionalProperties: false,
      description:
        "Optional legacy Open Work contract for explicit Work-based verification workflows; prefer initialPrompt for unified child conversation execution.",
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
    agentProfile: {
      type: "string",
      minLength: 1,
      maxLength: 128,
      description:
        "Optional custom read-only subagent role profile name from .arbor/agents/*.md.",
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

export const ASK_QUESTION_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["questions"],
  properties: {
    questions: {
      type: "array",
      minItems: 1,
      maxItems: 4,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "question", "options"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 64 },
          question: { type: "string", minLength: 1, maxLength: 500 },
          multiSelect: { type: "boolean" },
          options: {
            type: "array",
            minItems: 2,
            maxItems: 8,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["label"],
              properties: {
                label: { type: "string", minLength: 1, maxLength: 160 },
                description: { type: "string", maxLength: 300 },
                recommended: { type: "boolean" },
              },
            },
          },
        },
      },
    },
  },
});

export const SPAWN_AGENT_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["mission"],
  properties: {
    mission: {
      type: "string",
      minLength: 1,
      maxLength: 4000,
      description:
        "Clear, bounded read-only investigation or verification question for the subagent to answer.",
    },
    agentProfile: {
      type: "string",
      minLength: 1,
      maxLength: 128,
      description:
        "Optional custom subagent profile name from .arbor/agents or global agent roots.",
    },
    constraints: {
      type: "array",
      maxItems: 20,
      items: { type: "string", minLength: 1, maxLength: 500 },
      description:
        "Optional read-only scope boundaries or focus instructions for the subagent.",
    },
  },
});
