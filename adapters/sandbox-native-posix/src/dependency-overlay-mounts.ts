import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, normalize, relative, resolve, sep } from "node:path";
import type { SandboxReadOnlyDependencyOverlay } from "@arbor/ports";
import { findHostSocketInDirectories } from "./host-mount-socket-guard.js";

export const ALLOWED_DEPENDENCY_DIR_NAMES: ReadonlySet<string> = new Set([
  "node_modules",
  ".venv",
  "venv",
  "target",
]);

const MAX_DEPENDENCY_OVERLAYS = 64;

const within = (root: string, candidate: string): boolean => {
  const path = relative(root, candidate);
  return (
    path === "" ||
    (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path))
  );
};

const pathDepth = (targetPath: string): number =>
  normalize(targetPath)
    .split(/[/\\]+/u)
    .filter((segment) => segment.length > 0).length;

const normalizeOverlayRelativePath = (raw: string): string | undefined => {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.includes("\0") ||
    raw.includes("\\") ||
    raw.startsWith("/") ||
    raw.endsWith("/")
  ) {
    return undefined;
  }
  const segments = raw.split("/");
  if (
    segments.some(
      (segment) => segment.length === 0 || segment === "." || segment === "..",
    )
  ) {
    return undefined;
  }
  const last = segments[segments.length - 1];
  if (last === undefined || !ALLOWED_DEPENDENCY_DIR_NAMES.has(last)) {
    return undefined;
  }
  return segments.join("/");
};

export interface ValidatedMountRoot {
  readonly ref: string;
  readonly root: string;
  readonly access: "ReadOnly" | "ReadWrite";
}

export type DependencyOverlayResolution =
  | { readonly _tag: "Ok"; readonly argvArgs: ReadonlyArray<string> }
  | {
      readonly _tag: "Unavailable";
      readonly failureCode: "HostSocketInMount" | "InvalidDependencyOverlay";
    };

export const resolveValidatedDependencyOverlays = (input: {
  readonly overlays:
    | ReadonlyArray<SandboxReadOnlyDependencyOverlay>
    | undefined;
  readonly roots: ReadonlyArray<ValidatedMountRoot>;
}): DependencyOverlayResolution => {
  if (input.overlays === undefined || input.overlays.length === 0) {
    return { _tag: "Ok", argvArgs: [] };
  }
  if (input.overlays.length > MAX_DEPENDENCY_OVERLAYS) {
    return { _tag: "Unavailable", failureCode: "InvalidDependencyOverlay" };
  }
  const deduped = new Map<
    string,
    {
      readonly mountRef: string;
      readonly relativePath: string;
      readonly hostPath: string;
      readonly mountPoint: string;
    }
  >();

  for (const overlay of input.overlays) {
    const matchedRoot = input.roots.find(
      (root) => root.ref === overlay.mountRef,
    );
    if (matchedRoot === undefined) {
      return { _tag: "Unavailable", failureCode: "InvalidDependencyOverlay" };
    }
    const rel = normalizeOverlayRelativePath(overlay.relativePath);
    if (rel === undefined) {
      return { _tag: "Unavailable", failureCode: "InvalidDependencyOverlay" };
    }
    if (!isAbsolute(overlay.hostPath) || overlay.hostPath.includes("\0")) {
      return { _tag: "Unavailable", failureCode: "InvalidDependencyOverlay" };
    }
    let canonicalHost: string;
    try {
      const hostStat = lstatSync(overlay.hostPath);
      if (!hostStat.isDirectory() || hostStat.isSymbolicLink()) {
        return {
          _tag: "Unavailable",
          failureCode: "InvalidDependencyOverlay",
        };
      }
      canonicalHost = realpathSync.native(overlay.hostPath);
    } catch {
      return { _tag: "Unavailable", failureCode: "InvalidDependencyOverlay" };
    }
    if (canonicalHost !== overlay.hostPath) {
      return { _tag: "Unavailable", failureCode: "InvalidDependencyOverlay" };
    }
    if (
      findHostSocketInDirectories([canonicalHost], {
        failClosedOnUnreadable: true,
      }) !== undefined
    ) {
      return { _tag: "Unavailable", failureCode: "HostSocketInMount" };
    }

    // Read-only mounts cannot have synthetic mountpoints created inside them at runtime.
    if (matchedRoot.access === "ReadOnly") {
      try {
        const existingTarget = resolve(matchedRoot.root, rel);
        const st = lstatSync(existingTarget);
        const canonicalTarget = realpathSync.native(existingTarget);
        if (
          !st.isDirectory() ||
          st.isSymbolicLink() ||
          !within(matchedRoot.root, canonicalTarget)
        ) {
          continue;
        }
      } catch {
        continue;
      }
    }

    const key = `${overlay.mountRef}:${rel}`;
    if (!deduped.has(key)) {
      deduped.set(key, {
        mountRef: overlay.mountRef,
        relativePath: rel,
        hostPath: canonicalHost,
        mountPoint: `/arbor/mounts/${overlay.mountRef}/${rel}`,
      });
    }
  }

  const ordered = [...deduped.values()].sort(
    (a, b) =>
      pathDepth(a.mountPoint) - pathDepth(b.mountPoint) ||
      a.mountPoint.localeCompare(b.mountPoint),
  );
  const argvArgs: string[] = [];
  for (const item of ordered) {
    argvArgs.push("--ro-bind", item.hostPath, item.mountPoint);
  }
  return { _tag: "Ok", argvArgs };
};
