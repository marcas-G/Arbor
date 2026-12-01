import type { WorkId, WorkSealing } from "@arbor/domain";
import { Context, type Effect, type Option } from "effect";
import type { WorkSealingStoreError } from "./errors.js";
import type { TransactionScope } from "./session.js";

export interface WorkSealingStoreService {
  readonly findByWorkId: (
    workId: WorkId,
  ) => Effect.Effect<
    Option.Option<WorkSealing>,
    WorkSealingStoreError,
    TransactionScope
  >;
  readonly sealWork: (input: {
    readonly workId: WorkId;
    readonly sealing: WorkSealing;
  }) => Effect.Effect<void, WorkSealingStoreError, TransactionScope>;
  readonly markReplacedByWork: (input: {
    readonly sealedWorkId: WorkId;
    readonly replacementWorkId: WorkId;
  }) => Effect.Effect<void, WorkSealingStoreError, TransactionScope>;
}

export class WorkSealingStore extends Context.Service<
  WorkSealingStore,
  WorkSealingStoreService
>()("arbor/WorkSealingStore") {}
