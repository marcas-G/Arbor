import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { WorkspaceId } from "@arbor/domain";
import { Effect } from "effect";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/iu;
const MAX_UPLOAD_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const MAX_WORKSPACE_MEDIA_BYTES = 4 * 1024 * 1024;

export const makeAttachmentBlobLoader =
  (blobDir: string | undefined) =>
  (sha256: string): Uint8Array | undefined => {
    if (blobDir === undefined || !SHA256_HEX_RE.test(sha256)) {
      return undefined;
    }
    const candidate = join(blobDir, sha256.toLowerCase());
    if (!existsSync(candidate)) {
      return undefined;
    }
    try {
      const info = lstatSync(candidate);
      if (
        !info.isFile() ||
        info.isSymbolicLink() ||
        info.size <= 0 ||
        info.size > MAX_UPLOAD_ATTACHMENT_BYTES
      ) {
        return undefined;
      }
      return readFileSync(candidate);
    } catch {
      return undefined;
    }
  };

export const makeWorkspaceMediaBlobLoader =
  (
    resolveRoot: (
      workspaceId: WorkspaceId,
    ) => Effect.Effect<string | undefined>,
  ) =>
  (
    workspaceId: WorkspaceId,
    relativePath: string,
    expectedSha256: string,
  ): Effect.Effect<Uint8Array | undefined> =>
    Effect.gen(function* () {
      if (
        !SHA256_HEX_RE.test(expectedSha256) ||
        relativePath.length === 0 ||
        isAbsolute(relativePath)
      ) {
        return undefined;
      }
      const root = yield* resolveRoot(workspaceId);
      if (root === undefined) {
        return undefined;
      }
      try {
        const rootReal = realpathSync(root);
        const candidateReal = realpathSync(resolve(rootReal, relativePath));
        if (
          candidateReal !== rootReal &&
          !candidateReal.startsWith(`${rootReal}${sep}`)
        ) {
          return undefined;
        }
        const stats = statSync(candidateReal);
        if (
          !stats.isFile() ||
          stats.size <= 0 ||
          stats.size > MAX_WORKSPACE_MEDIA_BYTES
        ) {
          return undefined;
        }
        const bytes = readFileSync(candidateReal);
        const digest = createHash("sha256").update(bytes).digest("hex");
        if (digest !== expectedSha256.toLowerCase()) {
          return undefined;
        }
        return bytes;
      } catch {
        return undefined;
      }
    });
