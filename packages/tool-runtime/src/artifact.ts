import { createHash } from "node:crypto";
import {
  ArtifactId,
  type ExecutionId,
  parse,
  type ToolInvocationId,
} from "@arbor/domain";
import {
  type Artifact,
  type ArtifactError,
  ArtifactMetadataRepository,
  ArtifactService,
  type ArtifactServiceService,
  BlobStorePort,
  type PreparedArtifactBlob,
  TransactionPort,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";

const artifactIdFromHash = (hash: string) =>
  parse(ArtifactId)(
    `art_${hash.slice(0, 8)}-${hash.slice(8, 12)}-7${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`,
  );

/** P4 `07` §4; DID v1.8 §7.8. Coordinates blob bytes + control-DB metadata. */
export const ArtifactServiceLive: Layer.Layer<
  ArtifactService,
  never,
  BlobStorePort | ArtifactMetadataRepository
> = Layer.effect(
  ArtifactService,
  Effect.gen(function* () {
    const blobs = yield* BlobStorePort;
    const metadata = yield* ArtifactMetadataRepository;
    const txOpt = yield* Effect.serviceOption(TransactionPort);
    const failure = (cause: unknown): ArtifactError => ({
      _tag: "ArtifactError",
      cause,
    });
    const buildArtifact = (
      prepared: {
        readonly blobRef: string;
        readonly artifactId: ArtifactId;
        readonly byteSize: number;
      },
      kind: string,
      producedBy: {
        readonly invocationId?: ToolInvocationId;
        readonly executionId?: ExecutionId;
      },
      createdAt: string,
    ): Artifact => ({
      artifactId: prepared.artifactId,
      kind,
      blobRef: prepared.blobRef,
      byteSize: prepared.byteSize,
      contentHash: prepared.blobRef,
      invocationId: producedBy.invocationId ?? null,
      executionId: producedBy.executionId ?? null,
      createdAt,
    });
    const prepareBlob: NonNullable<ArtifactServiceService["prepareBlob"]> = (
      bytes,
    ) =>
      Effect.gen(function* () {
        const blobRef = yield* blobs.put(bytes);
        const artifactId = artifactIdFromHash(blobRef);
        const cleanup = (): Effect.Effect<void, never> => {
          const deleteBlob = blobs.delete;
          if (deleteBlob === undefined) return Effect.void;
          if (Option.isSome(txOpt)) {
            return txOpt.value.transact(metadata.findById(artifactId)).pipe(
              Effect.flatMap((existing) =>
                Option.isNone(existing) ? deleteBlob(blobRef) : Effect.void,
              ),
              Effect.ignore,
            );
          }
          return deleteBlob(blobRef).pipe(Effect.ignore);
        };
        const prepared: PreparedArtifactBlob = {
          blobRef,
          artifactId,
          byteSize: bytes.byteLength,
          cleanup,
        };
        return prepared;
      }).pipe(Effect.mapError(failure));
    const commitPrepared: NonNullable<
      ArtifactServiceService["commitPrepared"]
    > = (prepared, kind, producedBy, createdAt) =>
      Effect.gen(function* () {
        yield* TransactionScope;
        const existing = yield* metadata.findById(prepared.artifactId);
        if (Option.isSome(existing)) {
          return { artifact: existing.value, inserted: false };
        }
        const artifact = buildArtifact(prepared, kind, producedBy, createdAt);
        yield* metadata.insert(artifact);
        return { artifact, inserted: true };
      }).pipe(Effect.mapError(failure));

    return ArtifactService.of({
      prepareBlob,
      commitPrepared,
      store: (bytes, kind, producedBy, createdAt) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const expectedId = artifactIdFromHash(
            createHash("sha256").update(bytes).digest("hex"),
          );
          const preExisting = yield* metadata.findById(expectedId);
          if (Option.isSome(preExisting)) {
            return preExisting.value;
          }
          const blobRef = yield* blobs.put(bytes);
          const artifactId = artifactIdFromHash(blobRef);
          const existing = yield* metadata.findById(artifactId);
          if (Option.isSome(existing)) {
            return existing.value;
          }
          const artifact = buildArtifact(
            { blobRef, artifactId, byteSize: bytes.byteLength },
            kind,
            producedBy,
            createdAt,
          );
          yield* metadata
            .insert(artifact)
            .pipe(
              Effect.onError(() =>
                blobs.delete === undefined
                  ? Effect.void
                  : blobs.delete(blobRef).pipe(Effect.ignore),
              ),
            );
          return artifact;
        }).pipe(Effect.mapError(failure)),
      load: (artifactId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const found = yield* metadata.findById(artifactId);
          if (Option.isNone(found)) {
            return Option.none();
          }
          const bytes = yield* blobs.get(found.value.blobRef);
          return Option.some(bytes);
        }).pipe(Effect.mapError(failure)),
    });
  }),
);
