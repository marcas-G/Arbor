import type {
  ResourceAddressPayload,
  WorkspaceDetailRes,
} from "@arbor/api-contracts";

const GLOB_META_RE = /[*?[\]{}]/u;

/**
 * Strips glob wildcards (`/**`, `/*`, `*.ts`, `{a,b}`, etc.) from an include
 * pattern to yield a clean repo-relative directory prefix suitable for a
 * `FileTree` resource address. Rejects parent-directory traversal (`..`).
 */
export function globToCleanFileTreePath(raw: string): string | null {
  const normalized = raw.trim().replace(/\\/gu, "/");
  if (normalized.length === 0) return null;

  const isAbs = normalized.startsWith("/");
  const rawSegments = normalized.split("/");
  const cleanSegments: string[] = [];

  for (const segment of rawSegments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      return null;
    }
    if (GLOB_META_RE.test(segment)) {
      break;
    }
    cleanSegments.push(segment);
  }

  if (cleanSegments.length === 0) {
    return isAbs ? "/" : ".";
  }
  return isAbs ? `/${cleanSegments.join("/")}` : cleanSegments.join("/");
}

const isValidBoundaryAddress = (addr: ResourceAddressPayload): boolean => {
  if (addr._tag === "FileTree" || addr._tag === "GitWorktree") {
    const trimmed = addr.path.trim();
    return trimmed.length > 0 && !GLOB_META_RE.test(trimmed);
  }
  if (addr._tag === "DatabaseNamespace") {
    return addr.namespace.trim().length > 0;
  }
  return addr.address.trim().length > 0;
};

/**
 * Derives valid non-empty `resourceBoundaryDraft.addresses` for a `Modify`
 * formation decision. Never returns an empty array and never puts raw glob
 * wildcards into `FileTree.path`.
 */
export function deriveModifiedBoundaryAddresses(input: {
  readonly includes?: ReadonlyArray<string> | undefined;
  readonly parentDetail?: WorkspaceDetailRes | undefined;
}): ReadonlyArray<ResourceAddressPayload> {
  const derivedPaths: string[] = [];
  const seen = new Set<string>();

  for (const pattern of input.includes ?? []) {
    const clean = globToCleanFileTreePath(pattern);
    if (clean !== null && !seen.has(clean)) {
      seen.add(clean);
      derivedPaths.push(clean);
    }
  }

  if (derivedPaths.length > 0) {
    return derivedPaths.map((path) => ({
      _tag: "FileTree" as const,
      path,
    }));
  }

  const parentAddresses = (input.parentDetail?.boundary?.addresses ?? [])
    .map((addr) => addr as ResourceAddressPayload)
    .filter(isValidBoundaryAddress);
  if (parentAddresses.length > 0) {
    return parentAddresses;
  }

  return [{ _tag: "FileTree", path: "." }];
}
