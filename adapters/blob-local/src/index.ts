import { createHash, randomUUID } from "node:crypto";
import {
  close,
  constants,
  fstat,
  fsync,
  openSync,
  read,
  readFile,
  type Stats,
} from "node:fs";
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  rename,
  unlink,
} from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { type BlobStoreError, BlobStorePort } from "@arbor/ports";
import { Effect, Layer, Stream } from "effect";

const STREAM_CHUNK_BYTES = 64 * 1024;
const closeFd = promisify(close);
const fstatFd = promisify(fstat);
const fsyncFd = promisify(fsync);
const readFd = promisify(read);
const readFileFd = promisify(readFile);

/** Compatibility default for standalone compositions. Production selects a
 * database-specific directory with makeBlobStorePortLive instead. */
export const defaultBlobRoot = (): string => {
  const xdg = process.env.XDG_DATA_HOME;
  return join(
    xdg !== undefined && isAbsolute(xdg)
      ? xdg
      : join(homedir(), ".local", "share"),
    "Arbor",
    "blobs",
  );
};

const digest = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");
const failure = (cause: unknown): BlobStoreError => ({
  _tag: "BlobStoreError",
  cause,
});

const syncDirectory = async (directory: string): Promise<void> => {
  if (process.platform === "win32") return;
  const parentFd = openSync(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY,
  );
  try {
    await fsyncFd(parentFd);
  } finally {
    await closeFd(parentFd);
  }
};

const isOwnedRegularFile = (stat: Stats): boolean =>
  stat.isFile() &&
  (process.getuid === undefined || stat.uid === process.getuid());

/** P4 `07`: durable content bytes, independent of SQLite metadata. */
export const makeBlobStorePortLive = (
  directory: string,
  options: { readonly legacyRoot?: string } = {},
): Layer.Layer<BlobStorePort> => {
  const root = resolve(directory);
  return Layer.sync(BlobStorePort, () => {
    const pathFor = (ref: string): string => {
      if (!/^[a-f0-9]{64}$/u.test(ref)) {
        throw new Error("invalid content-addressed blob reference");
      }
      return join(root, ref);
    };
    const validateRoot = async (): Promise<void> => {
      const directoryStat = await lstat(root);
      if (
        !directoryStat.isDirectory() ||
        (process.getuid !== undefined &&
          directoryStat.uid !== process.getuid()) ||
        (process.platform !== "win32" && (directoryStat.mode & 0o077) !== 0)
      ) {
        throw new Error(
          "blob directory must be private and owned by the current user",
        );
      }
    };
    const readVerified = async (
      filename: string,
      ref: string,
    ): Promise<Uint8Array> => {
      const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await fstatFd(fd);
        if (!isOwnedRegularFile(stat)) {
          throw new Error(
            "blob is not a regular file owned by the current user",
          );
        }
        const bytes = await readFileFd(fd);
        if (digest(bytes) !== ref) {
          throw new Error("blob content hash mismatch");
        }
        return new Uint8Array(bytes);
      } finally {
        await closeFd(fd);
      }
    };
    const writeAtomically = async (
      target: string,
      bytes: Uint8Array,
    ): Promise<void> => {
      const temporary = join(root, `.pending-${randomUUID()}`);
      const handle = await open(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
      let closed = false;
      try {
        let offset = 0;
        while (offset < bytes.byteLength) {
          const { bytesWritten } = await handle.write(
            bytes,
            offset,
            bytes.byteLength - offset,
          );
          offset += bytesWritten;
        }
        await handle.sync();
        await handle.close();
        closed = true;
        await rename(temporary, target);
        // On Linux, persisting the file alone does not persist its directory entry.
        await syncDirectory(root);
      } finally {
        if (!closed) {
          await handle.close().catch(() => undefined);
        }
        await unlink(temporary).catch(() => undefined);
      }
    };
    const existingTargetVerified = async (
      target: string,
      expectedBytesLength: number,
    ): Promise<boolean> => {
      let fd: number;
      try {
        fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return false;
        }
        throw error;
      }
      try {
        const stat = await fstatFd(fd);
        if (!isOwnedRegularFile(stat)) {
          throw new Error(
            "blob is not a regular file owned by the current user",
          );
        }
        return stat.size === expectedBytesLength;
      } finally {
        await closeFd(fd);
      }
    };
    const put = async (bytes: Uint8Array): Promise<string> => {
      await mkdir(root, { recursive: true, mode: 0o700 });
      await validateRoot();
      const ref = digest(bytes);
      const target = pathFor(ref);
      if (await existingTargetVerified(target, bytes.byteLength)) {
        return ref;
      }
      await writeAtomically(target, bytes);
      return ref;
    };
    const get = async (ref: string): Promise<Uint8Array> => {
      const target = pathFor(ref);
      try {
        await validateRoot();
        return await readVerified(target, ref);
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== "ENOENT" ||
          options.legacyRoot === undefined
        ) {
          throw error;
        }
        // Existing installations referenced the shared temporary store. Copy only
        // the requested, owned, hash-verified content; never remove the source.
        const legacy = await lstat(options.legacyRoot);
        if (
          !legacy.isDirectory() ||
          (process.getuid !== undefined && legacy.uid !== process.getuid())
        ) {
          throw new Error("invalid legacy blob directory");
        }
        const bytes = await readVerified(join(options.legacyRoot, ref), ref);
        await put(bytes);
        return bytes;
      }
    };
    const remove = async (ref: string): Promise<void> => {
      const target = pathFor(ref);
      await validateRoot();
      try {
        await unlink(target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
    };
    const streamChunks = async function* (
      ref: string,
    ): AsyncGenerator<Uint8Array> {
      const target = pathFor(ref);
      await validateRoot();
      let fd: number;
      let promotingFromLegacy = false;
      try {
        fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW);
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== "ENOENT" ||
          options.legacyRoot === undefined
        ) {
          throw error;
        }
        const legacy = await lstat(options.legacyRoot);
        if (
          !legacy.isDirectory() ||
          (process.getuid !== undefined && legacy.uid !== process.getuid())
        ) {
          throw new Error("invalid legacy blob directory");
        }
        fd = openSync(
          join(options.legacyRoot, ref),
          constants.O_RDONLY | constants.O_NOFOLLOW,
        );
        promotingFromLegacy = true;
      }
      const temporary = promotingFromLegacy
        ? join(root, `.pending-${randomUUID()}`)
        : undefined;
      let tempHandle: FileHandle | undefined;
      let tempClosed = false;
      try {
        const stat = await fstatFd(fd);
        if (!isOwnedRegularFile(stat)) {
          throw new Error(
            "blob is not a regular file owned by the current user",
          );
        }
        if (temporary !== undefined) {
          tempHandle = await open(
            temporary,
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
            0o600,
          );
        }
        const hasher = createHash("sha256");
        const chunkBuffer = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
        while (true) {
          const { bytesRead } = await readFd(
            fd,
            chunkBuffer,
            0,
            STREAM_CHUNK_BYTES,
            null,
          );
          if (bytesRead === 0) break;
          const chunk = new Uint8Array(chunkBuffer.subarray(0, bytesRead));
          hasher.update(chunk);
          if (tempHandle !== undefined) {
            let offset = 0;
            while (offset < chunk.byteLength) {
              const { bytesWritten } = await tempHandle.write(
                chunk,
                offset,
                chunk.byteLength - offset,
              );
              offset += bytesWritten;
            }
          }
          yield chunk;
        }
        if (hasher.digest("hex") !== ref) {
          throw new Error("blob content hash mismatch");
        }
        if (tempHandle !== undefined && temporary !== undefined) {
          await tempHandle.sync();
          await tempHandle.close();
          tempClosed = true;
          await rename(temporary, target);
          await syncDirectory(root);
        }
      } finally {
        if (tempHandle !== undefined && !tempClosed) {
          await tempHandle.close().catch(() => undefined);
        }
        if (temporary !== undefined) {
          await unlink(temporary).catch(() => undefined);
        }
        await closeFd(fd).catch(() => undefined);
      }
    };
    return BlobStorePort.of({
      put: (bytes) =>
        Effect.tryPromise({ try: () => put(bytes), catch: failure }),
      get: (ref) => Effect.tryPromise({ try: () => get(ref), catch: failure }),
      stream: (ref) =>
        Stream.suspend(() =>
          Stream.fromAsyncIterable(streamChunks(ref), failure),
        ),
      delete: (ref) =>
        Effect.tryPromise({ try: () => remove(ref), catch: failure }),
    });
  });
};

export const BlobStorePortLive: Layer.Layer<BlobStorePort> =
  makeBlobStorePortLive(defaultBlobRoot());
