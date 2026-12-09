import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { WorkspaceId } from "@arbor/domain";
import { Effect } from "effect";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/iu;
const MAX_UPLOAD_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const MAX_WORKSPACE_MEDIA_BYTES = 4 * 1024 * 1024;

const readBoundedFileByFd = (
  filePath: string,
  maxBytes: number,
): Uint8Array | undefined => {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size <= 0 || stats.size > maxBytes) {
      return undefined;
    }
    const buf = Buffer.allocUnsafe(stats.size);
    let offset = 0;
    while (offset < stats.size) {
      const bytesRead = readSync(fd, buf, offset, stats.size - offset, offset);
      if (bytesRead <= 0) {
        break;
      }
      offset += bytesRead;
    }
    if (offset !== stats.size) {
      return undefined;
    }
    return buf;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failures during cleanup.
      }
    }
  }
};

export const makeAttachmentBlobLoader =
  (blobDir: string | undefined) =>
  (sha256: string): Uint8Array | undefined => {
    if (blobDir === undefined || !SHA256_HEX_RE.test(sha256)) {
      return undefined;
    }
    const candidate = join(blobDir, sha256.toLowerCase());
    return readBoundedFileByFd(candidate, MAX_UPLOAD_ATTACHMENT_BYTES);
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
        const bytes = readBoundedFileByFd(
          candidateReal,
          MAX_WORKSPACE_MEDIA_BYTES,
        );
        if (bytes === undefined) {
          return undefined;
        }
        const digest = createHash("sha256").update(bytes).digest("hex");
        if (digest !== expectedSha256.toLowerCase()) {
          return undefined;
        }
        return bytes;
      } catch {
        return undefined;
      }
    });
