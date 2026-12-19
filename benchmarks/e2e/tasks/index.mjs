import { CODING_TASKS } from "./coding.mjs";
import { ENDURANCE_AND_MULTIWS_TASKS } from "./endurance-and-multiws.mjs";
import { VERIFICATION_TASKS } from "./verification.mjs";

export const ALL_E2E_TASKS = [
  ...CODING_TASKS,
  ...VERIFICATION_TASKS,
  ...ENDURANCE_AND_MULTIWS_TASKS,
];

const TIER_RANK = {
  fast: 0,
  standard: 1,
  full: 2,
};

export const E2E_DIMENSIONS = [
  "coding",
  "verification",
  "endurance",
  "multi-workspace",
];

/**
 * Resolve E2E benchmark tasks by tier (`fast` | `standard` | `full`), optional
 * dimension filter, explicit task IDs, and optional limit.
 */
export const selectE2eTasks = ({
  tier = "standard",
  dimensions = [],
  taskIds = [],
  limit,
} = {}) => {
  let selected = [...ALL_E2E_TASKS];
  if (taskIds.length > 0) {
    const byId = new Map(ALL_E2E_TASKS.map((t) => [t.id, t]));
    selected = taskIds.map((id) => {
      const hit = byId.get(id);
      if (!hit) {
        throw new Error(
          `Unknown E2E task id "${id}". Available: ${ALL_E2E_TASKS.map((t) => t.id).join(", ")}`,
        );
      }
      return hit;
    });
  } else {
    const maxRank = TIER_RANK[tier];
    if (maxRank === undefined) {
      throw new Error(
        `Unknown --tier "${tier}". Expected one of: fast, standard, full`,
      );
    }
    selected = selected.filter((t) => TIER_RANK[t.tier] <= maxRank);
  }

  if (dimensions.length > 0) {
    const allowed = new Set(dimensions);
    for (const dim of allowed) {
      if (!E2E_DIMENSIONS.includes(dim)) {
        throw new Error(
          `Unknown dimension "${dim}". Expected one of: ${E2E_DIMENSIONS.join(", ")}`,
        );
      }
    }
    selected = selected.filter((t) => allowed.has(t.dimension));
  }

  if (typeof limit === "number" && limit > 0) {
    selected = selected.slice(0, limit);
  }
  return selected;
};
