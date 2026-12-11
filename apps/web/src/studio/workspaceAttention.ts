import type { AttentionRow, TreeViewNode } from "@arbor/api-contracts";

export interface DirectWorkspaceAttention {
  readonly directActionRequired: number;
  readonly directAttention: number;
  readonly childActionRequired: number;
  readonly childAttention: number;
}

/**
 * Computes direct vs descendant-only attention per workspace so parent nodes
 * do not visually double-count child workspace issues.
 */
export function computeDirectAttentionMap(
  nodes: ReadonlyArray<TreeViewNode>,
  attentionRows?: ReadonlyArray<AttentionRow> | undefined,
): ReadonlyMap<string, DirectWorkspaceAttention> {
  const result = new Map<string, DirectWorkspaceAttention>();

  if (attentionRows !== undefined) {
    const directActionByWs = new Map<string, number>();
    const directAttnByWs = new Map<string, number>();
    for (const row of attentionRows) {
      const wsId = String(row.targetWorkspaceId);
      if (row.severity === "ActionRequired") {
        directActionByWs.set(wsId, (directActionByWs.get(wsId) ?? 0) + 1);
      } else {
        directAttnByWs.set(wsId, (directAttnByWs.get(wsId) ?? 0) + 1);
      }
    }
    for (const node of nodes) {
      const wsId = String(node.workspaceId);
      const directActionRequired = directActionByWs.get(wsId) ?? 0;
      const directAttention = directAttnByWs.get(wsId) ?? 0;
      result.set(wsId, {
        directActionRequired,
        directAttention,
        childActionRequired: Math.max(
          0,
          node.subtreeAttention.actionRequired - directActionRequired,
        ),
        childAttention: Math.max(
          0,
          node.subtreeAttention.attention - directAttention,
        ),
      });
    }
    return result;
  }

  const childrenActionSum = new Map<string, number>();
  const childrenAttnSum = new Map<string, number>();
  for (const node of nodes) {
    if (node.parentWorkspaceId !== null) {
      const parentId = String(node.parentWorkspaceId);
      childrenActionSum.set(
        parentId,
        (childrenActionSum.get(parentId) ?? 0) +
          node.subtreeAttention.actionRequired,
      );
      childrenAttnSum.set(
        parentId,
        (childrenAttnSum.get(parentId) ?? 0) + node.subtreeAttention.attention,
      );
    }
  }
  for (const node of nodes) {
    const wsId = String(node.workspaceId);
    const childActionRequired = childrenActionSum.get(wsId) ?? 0;
    const childAttention = childrenAttnSum.get(wsId) ?? 0;
    result.set(wsId, {
      directActionRequired: Math.max(
        0,
        node.subtreeAttention.actionRequired - childActionRequired,
      ),
      directAttention: Math.max(
        0,
        node.subtreeAttention.attention - childAttention,
      ),
      childActionRequired,
      childAttention,
    });
  }
  return result;
}

/**
 * Sums subtree action-required counts across root node(s) only so child items
 * rolled up into root are never counted twice.
 */
export function sumRootSubtreeActionRequired(
  nodes: ReadonlyArray<TreeViewNode>,
): number {
  const roots = nodes.filter((node) => node.parentWorkspaceId === null);
  if (roots.length > 0) {
    return roots.reduce(
      (sum, node) => sum + node.subtreeAttention.actionRequired,
      0,
    );
  }
  const ids = new Set(nodes.map((node) => String(node.workspaceId)));
  const topLevel = nodes.filter(
    (node) =>
      node.parentWorkspaceId === null ||
      !ids.has(String(node.parentWorkspaceId)),
  );
  return topLevel.reduce(
    (sum, node) => sum + node.subtreeAttention.actionRequired,
    0,
  );
}

export function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1)}k`;
  }
  return String(tokens);
}
