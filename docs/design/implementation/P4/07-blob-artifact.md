# P4 — 07 Blob / Artifact

**Authority:** DID v1.8 §7.8; SD v1.3 §6.6.
**Status:** DRAFT (first draft for contract review).

## 1. Separation (DID §7.8)

- `BlobStorePort` owns **content bytes** only: `put` / `get` / `stream`.
- `ArtifactMetadataRepository` owns Control-DB metadata.
- `ArtifactService` coordinates the two; no adapter cross-accesses SQLite.

## 2. BlobStorePort

```ts
interface BlobStorePortService {
  readonly put: (bytes: Uint8Array) => Effect.Effect<BlobRef, BlobStoreError>;
  readonly get: (ref: BlobRef) => Effect.Effect<Uint8Array, BlobStoreError>;
  readonly stream: (ref: BlobRef) => Stream.Stream<Uint8Array, BlobStoreError>;
}

type BlobRef = string;   // content-addressed
```

## 3. Artifact domain + metadata

```ts
interface Artifact {
  readonly artifactId: ArtifactId;
  readonly kind: string;
  readonly blobRef: BlobRef;
  readonly byteSize: number;
  readonly contentHash: string;
  readonly producedBy: { readonly invocationId: ToolInvocationId } | { readonly executionId: ExecutionId };
  readonly createdAt: string;
}

interface ArtifactMetadataRepositoryService {
  readonly insert: (artifact: Artifact) => Effect.Effect<void, ArtifactMetadataError, TransactionScope>;
  readonly findById: (artifactId: ArtifactId) => Effect.Effect<Option.Option<Artifact>, ArtifactMetadataError, TransactionScope>;
}
```

DDL:

```sql
CREATE TABLE artifacts (
  artifact_id   TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,
  blob_ref      TEXT NOT NULL,
  byte_size     INTEGER NOT NULL,
  content_hash  TEXT NOT NULL,
  invocation_id TEXT,
  execution_id  TEXT,
  created_at    TEXT NOT NULL
);
```

## 4. ArtifactService

```ts
interface ArtifactServiceService {
  readonly store: (bytes: Uint8Array, kind: string, producedBy: Artifact["producedBy"]) =>
    Effect.Effect<Artifact, ArtifactError>;
  readonly load: (artifactId: ArtifactId) => Effect.Effect<Option.Option<Uint8Array>, ArtifactError>;
}
```

- `store` writes the blob then the metadata row; a crash between leaves an
  orphan blob (garbage-collectable), never a dangling metadata row.
- Tool results above the bounded-observation size use `resultRef` (`01` §4).

## 5. Bounded observation

```text
raw result bytes -> ArtifactService.store -> Artifact reference
model sees -> BoundedObservation { text, truncated }   (SD §6.6)
```

Accepted AH7-DG-01/P40 keeps these as separate durable values: the bounded
Observation is the inline immutable `tool_invocations` v1 evidence body; a
`result_ref`/`CanonicalToolObservation.resultRef` remains an ArtifactRef only.
For P39 `ReconciledNoEffect`, the same distinction applies: P39 proof fact
`evidence_ref`, P39 NotOccurred fact `result_ref=NULL`, P4 terminal ArtifactRef,
and P3 bounded-payload hash are not interchangeable. P4 Artifact content must
never be used after settlement to reconstruct missing Observation `text` or
`truncated`; P4 fails closed instead. A transaction rollback may leave the
existing P4-permitted unreferenced content-addressed blob, but no committed
Artifact metadata or terminal result ref.

## 6. Must Not Decide

- No concrete blob backend/layout or size thresholds (implementation/empirical).
- No retention policy for artifacts (later phase).
- No projection/UI artifact views (P10).

## v1.0.0 backend contract alignment supplement (B1–B6)

Accepted under `ACCEPT_V1_BACKEND_CONTRACT_ALIGNMENT`; proposal SHA-256 `9d1e225fb06d585622efb8be45e3ed8d0d84282d1141605993515b66d9ad53c0`.

This supplement owns only the `v1.0.0` backend contract clauses (B1–B6) assigned to this document. It aligns upgrade baselines, Linux Workspace Network V2 + local preview, 12 built-in tools, 4 native provider adapters, dual-axis 3-tier permissions + `OutcomeUnknown` non-replay, and Linux release deliverables without modifying `P13/**`, `P14/**`, or `apps/web/**`.

##### 6.4 P4 Blob 存储与路径收敛（归属 P4/07）

1. **禁止 `/tmp` 持久与临时生产依赖（`KP-019`、`B1`）**：
   - `BlobStorePort` 在生产组合根中必须绑定至单一运行时上下文派生的 `${ARBOR_BLOB_DIR}`（默认 `${ARBOR_DATA_DIR}/.blobs`），严禁使用 `/tmp/arbor-blobs` 或任何 `/tmp` 兼容回退路径。
   - 新增缺失 Blob 完整性扫描与定向恢复诊断支撑：能够识别缺失或摘要不匹配的 Blob 引用，避免静默返回空内容或掩盖数据损坏。
