import { describe, expect, it } from "vitest";
import {
  DEFAULT_WORKSPACE_PERMISSION_MODE,
  type OutcomeUnknownDisposition,
  ProjectId,
  parse,
  permissionModeRank,
  permissionModeWithinCeiling,
  resolveEffectiveWorkspacePermissionMode,
  WorkspaceId,
  type WorkspacePermissionMode,
} from "../src/index.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789a1");
const rootId = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789a2");
const childId = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789a3");
const grandchildId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789a4",
);

describe("workspace permission mode domain semantics", () => {
  it("defaults to Ask and orders Plan < Ask < Bypass", () => {
    expect(DEFAULT_WORKSPACE_PERMISSION_MODE).toBe("Ask");
    expect(permissionModeRank("Plan")).toBeLessThan(permissionModeRank("Ask"));
    expect(permissionModeRank("Ask")).toBeLessThan(
      permissionModeRank("Bypass"),
    );
    expect(permissionModeWithinCeiling("Plan", "Ask")).toBe(true);
    expect(permissionModeWithinCeiling("Ask", "Ask")).toBe(true);
    expect(permissionModeWithinCeiling("Bypass", "Ask")).toBe(false);
    expect(permissionModeWithinCeiling("Ask", "Plan")).toBe(false);
  });

  it("caps child effective mode by parent effective ceiling across ancestors", () => {
    const modes: ReadonlyArray<
      readonly [
        WorkspacePermissionMode,
        WorkspacePermissionMode,
        WorkspacePermissionMode,
      ]
    > = [
      ["Plan", "Bypass", "Plan"],
      ["Ask", "Bypass", "Ask"],
      ["Bypass", "Bypass", "Bypass"],
    ];
    for (const [parentMode, childMode, expectedEffective] of modes) {
      const resolved = resolveEffectiveWorkspacePermissionMode({
        projectId,
        workspaceId: grandchildId,
        lineage: [
          {
            workspaceId: rootId,
            parentWorkspaceId: null,
            mode: parentMode,
          },
          {
            workspaceId: childId,
            parentWorkspaceId: rootId,
            mode: "Bypass",
          },
          {
            workspaceId: grandchildId,
            parentWorkspaceId: childId,
            mode: childMode,
          },
        ],
      });
      expect(resolved.effectiveMode).toBe(expectedEffective);
      expect(resolved.parentEffectiveCeiling).toBe(parentMode);
    }
  });

  it("surfaces humanLocked and sandboxRevoked locks cleanly", () => {
    const resolved = resolveEffectiveWorkspacePermissionMode({
      projectId,
      workspaceId: childId,
      lineage: [
        {
          workspaceId: rootId,
          parentWorkspaceId: null,
          mode: "Bypass",
        },
        {
          workspaceId: childId,
          parentWorkspaceId: rootId,
          mode: "Plan",
          humanLocked: true,
          sandboxRevoked: true,
        },
      ],
    });
    expect(resolved.configuredMode).toBe("Plan");
    expect(resolved.effectiveMode).toBe("Plan");
    expect(resolved.humanLocked).toBe(true);
    expect(resolved.sandboxRevoked).toBe(true);
  });

  it("supports the three explicit OutcomeUnknown dispositions", () => {
    const values: ReadonlyArray<OutcomeUnknownDisposition> = [
      "MarkCompleted",
      "Abandon",
      "ReExecute",
    ];
    expect(values).toHaveLength(3);
  });
});
