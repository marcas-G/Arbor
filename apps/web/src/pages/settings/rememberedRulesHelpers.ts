import type {
  Problem,
  TreeViewNode,
  WorkspaceDetailRes,
} from "@arbor/api-contracts";
import { fetchView } from "../../api/transport.js";
import { capabilityLabel } from "../../commands/forms/GrantPermissionForm.js";
import type { TranslateFn } from "../../i18n/types.js";

export interface RememberedGrantItem {
  readonly permissionGrantId: string;
  readonly workspaceName?: string | undefined;
  readonly subjectKind?:
    | "HumanPrincipal"
    | "WorkspaceAgent"
    | "Execution"
    | undefined;
  readonly subjectRef: string;
  readonly capability: string;
  readonly target: string;
  readonly expiresAt?: string | null | undefined;
}

const GRANT_ID_PATTERN = /^pgr_[A-Za-z0-9_-]+$/;

export function extractServerGrants(
  detail:
    | WorkspaceDetailRes
    | { readonly permissionGrants?: unknown }
    | undefined,
  workspaceName: string,
): ReadonlyArray<RememberedGrantItem> {
  if (detail == null || typeof detail !== "object") {
    return [];
  }
  const permissionGrants: unknown = Reflect.get(detail, "permissionGrants");
  const rememberedGrants: unknown = Reflect.get(detail, "rememberedGrants");
  const rawList = Array.isArray(permissionGrants)
    ? permissionGrants
    : Array.isArray(rememberedGrants)
      ? rememberedGrants
      : [];
  const out: RememberedGrantItem[] = [];
  for (const item of rawList) {
    if (typeof item !== "object" || item === null) continue;
    const entry = item as Record<string, unknown>;
    const id = entry.permissionGrantId;
    const capability = entry.capability;
    const target = entry.target;
    if (
      typeof id !== "string" ||
      !GRANT_ID_PATTERN.test(id) ||
      typeof capability !== "string" ||
      typeof target !== "string"
    ) {
      continue;
    }
    const subject = entry.subject as Record<string, unknown> | undefined;
    const subjectKind =
      subject?._tag === "HumanPrincipal" ||
      subject?._tag === "WorkspaceAgent" ||
      subject?._tag === "Execution"
        ? subject._tag
        : undefined;
    const subjectRef =
      typeof entry.subjectRef === "string"
        ? entry.subjectRef
        : typeof subject?.workspaceId === "string"
          ? subject.workspaceId
          : typeof subject?.executionId === "string"
            ? subject.executionId
            : typeof subject?.principal === "string"
              ? subject.principal
              : "";
    out.push({
      permissionGrantId: id,
      workspaceName,
      subjectKind,
      subjectRef,
      capability,
      target,
      expiresAt:
        typeof entry.expiresAt === "string" || entry.expiresAt === null
          ? entry.expiresAt
          : null,
    });
  }
  return out;
}

export function readableCapability(capability: string, t: TranslateFn): string {
  if (capability === "fs:write") {
    return t(
      "governance.permissionsSelfHeal.rememberedRules.capabilityFsWrite",
    );
  }
  if (capability === "shell:exec") {
    return t(
      "governance.permissionsSelfHeal.rememberedRules.capabilityShellExec",
    );
  }
  return capabilityLabel(capability, t);
}

export const fetchWorkspaceDetail = async (
  workspaceId: TreeViewNode["workspaceId"],
  token: string | null,
  signal: AbortSignal,
  onUnauthenticated: (problem: Problem) => void,
): Promise<WorkspaceDetailRes> => {
  const outcome = await fetchView(
    "workspace-detail",
    { workspaceId },
    { token, signal, onUnauthenticated },
  );
  if (!outcome.ok) {
    throw outcome.problem;
  }
  return outcome.dto;
};
