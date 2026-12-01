import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Duration, Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  acquireMaintenanceWriterExclusion,
  acquireRuntimeWriterPermit,
  DatabaseWriterLockClient,
  databaseWriterLockLayer,
  releaseDatabaseWriterPermit,
} from "../../../adapters/persistence-sqlite/src/index.js";
import {
  isWindowsPathQualificationEnabled,
  makeP39PrivateTestDirectory,
  p39TestTempRoot,
  removeP39PrivateTestDirectory,
  windowsAclQualificationAvailable,
} from "../../support/windows-deployment-qualification.js";
import {
  awaitContender,
  awaitContenderExit,
  awaitContenderStage,
  competeAcrossProcess,
  killHolder,
  startContender,
  startHolder,
  startReleaseConstructionChild,
  stopHolder,
} from "../support/maintenance-writer-exclusion-helpers.js";

const windowsPathQualificationAvailable = isWindowsPathQualificationEnabled(
  process.platform,
  windowsAclQualificationAvailable(),
);

describe.skipIf(!windowsPathQualificationAvailable)(
  "P39 cross-process SQLite writer exclusion",
  () => {
    it("blocks maintenance while another OS process holds a daemon shared permit", async () => {
      await competeAcrossProcess({
        heldMode: "shared",
        competingMode: "exclusive",
      });
    });

    it("blocks a new daemon while another OS process holds maintenance exclusion", async () => {
      await competeAcrossProcess({
        heldMode: "exclusive",
        competingMode: "shared",
      });
    });

    it("starts the acquire deadline when the Effect runs and can run the same Effect twice", async () => {
      const directory = makeP39PrivateTestDirectory(
        p39TestTempRoot(),
        "arbor-p39-lock-deferred-acquire-",
      );
      const lockFilename = join(directory, "maintenance.sqlite");
      try {
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const client = yield* DatabaseWriterLockClient;
              const acquire = client.acquire("RuntimeShared");
              yield* Effect.sleep(Duration.millis(600));
              const first = yield* acquire;
              yield* client.release(first);
              const second = yield* acquire;
              yield* client.release(second);
            }).pipe(Effect.provide(databaseWriterLockLayer(lockFilename, 500))),
          ),
        );
      } finally {
        removeP39PrivateTestDirectory(directory);
      }
    });

    it("tries a free lock once when the configured wait budget is zero", async () => {
      const directory = makeP39PrivateTestDirectory(
        p39TestTempRoot(),
        "arbor-p39-lock-zero-budget-free-",
      );
      const lockFilename = join(directory, "maintenance.sqlite");
      try {
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const client = yield* DatabaseWriterLockClient;
              const permit = yield* client.acquire("RuntimeShared");
              yield* client.release(permit);
            }).pipe(Effect.provide(databaseWriterLockLayer(lockFilename, 0))),
          ),
        );
      } finally {
        removeP39PrivateTestDirectory(directory);
      }
    });

    it("refuses a contended zero-budget lock without retrying", async () => {
      const directory = makeP39PrivateTestDirectory(
        p39TestTempRoot(),
        "arbor-p39-lock-zero-budget-busy-",
      );
      const lockFilename = join(directory, "maintenance.sqlite");
      let holder: ChildProcessWithoutNullStreams | undefined;
      let contender: ReturnType<typeof startContender> | undefined;
      try {
        holder = await startHolder(lockFilename, "exclusive");
        contender = startContender(lockFilename, "shared", 0);
        await awaitContenderStage(contender, "LAYER_READY", 15_000);
        contender.stdin.end("acquire\n");
        const observation = await awaitContender(contender);
        contender = undefined;
        expect(observation.result).toMatchObject({
          _tag: "AcquireFailed",
          code: "P39_WRITER_LOCK_ACQUIRE_FAILED",
          timerFired: false,
        });
        expect(observation.result.elapsedMs).toBeLessThan(500);
      } finally {
        if (contender !== undefined && contender.exitCode === null) {
          const exited = new Promise<void>((resolveExit) => {
            contender?.once("exit", () => resolveExit());
          });
          contender.kill();
          await exited;
        }
        if (holder !== undefined) await stopHolder(holder);
        removeP39PrivateTestDirectory(directory);
      }
    });

    it("keeps a constructed-but-unrun release tracked for layer shutdown", async () => {
      const directory = makeP39PrivateTestDirectory(
        p39TestTempRoot(),
        "arbor-p39-release-effect-construction-",
      );
      const lockFilename = join(directory, "maintenance.sqlite");
      let holder: ReturnType<typeof startReleaseConstructionChild> | undefined;
      let contender: ReturnType<typeof startContender> | undefined;
      try {
        holder = startReleaseConstructionChild(lockFilename);
        await awaitContenderStage(holder, "LAYER_CLOSED", 5_000);
        contender = startContender(lockFilename, "exclusive", 250);
        await awaitContenderStage(contender, "LAYER_READY", 15_000);
        contender.stdin.end("acquire\n");
        const observation = await awaitContender(contender);
        contender = undefined;
        expect(observation.result).toMatchObject({
          _tag: "Acquired",
          released: true,
        });
        holder.stdin.end("exit\n");
        await awaitContenderExit(holder);
        holder = undefined;
      } finally {
        if (contender !== undefined && contender.exitCode === null) {
          const exited = new Promise<void>((resolveExit) => {
            contender?.once("exit", () => resolveExit());
          });
          contender.kill();
          await exited;
        }
        if (holder !== undefined && holder.exitCode === null) {
          const exited = new Promise<void>((resolveExit) => {
            holder?.once("exit", () => resolveExit());
          });
          holder.kill();
          await exited;
        }
        removeP39PrivateTestDirectory(directory);
      }
    });

    it("retains same-layer shared permits until each matching release", async () => {
      const directory = makeP39PrivateTestDirectory(
        p39TestTempRoot(),
        "arbor-p39-same-layer-permits-",
      );
      const lockFilename = join(directory, "maintenance.sqlite");
      let phase = "before layer execution";
      try {
        try {
          await Effect.runPromise(
            Effect.scoped(
              Effect.gen(function* () {
                const client = yield* DatabaseWriterLockClient;
                phase = "first RuntimeShared acquire";
                const first = yield* client.acquire("RuntimeShared");
                phase = "second RuntimeShared acquire";
                const second = yield* client.acquire("RuntimeShared");

                let timerFired = false;
                const timer = setTimeout(() => {
                  timerFired = true;
                }, 25);
                phase = "first MaintenanceExclusive acquire";
                const blockedByBoth = yield* Effect.result(
                  client.acquire("MaintenanceExclusive"),
                );
                clearTimeout(timer);
                expect(blockedByBoth._tag).toBe("Failure");
                if (blockedByBoth._tag === "Failure") {
                  expect(blockedByBoth.failure._tag).toBe(
                    "DatabaseWriterLockFailure",
                  );
                  if (
                    blockedByBoth.failure._tag === "DatabaseWriterLockFailure"
                  ) {
                    expect(blockedByBoth.failure.code).toBe(
                      "P39_WRITER_LOCK_ACQUIRE_FAILED",
                    );
                  }
                }
                expect(timerFired).toBe(true);

                phase = "release first RuntimeShared permit";
                yield* client.release(first);
                phase = "second MaintenanceExclusive acquire";
                const blockedBySecond = yield* Effect.result(
                  client.acquire("MaintenanceExclusive"),
                );
                expect(blockedBySecond._tag).toBe("Failure");
                phase = "release second RuntimeShared permit";
                yield* client.release(second);

                phase = "final MaintenanceExclusive acquire";
                const exclusive = yield* client.acquire("MaintenanceExclusive");
                phase = "release final MaintenanceExclusive permit";
                yield* client.release(exclusive);
              }).pipe(
                Effect.provide(databaseWriterLockLayer(lockFilename, 1_000)),
              ),
            ),
          );
        } catch (cause) {
          throw new Error(
            `P39 same-layer permit failure during ${phase}; lock=${lockFilename}; cause=${String(cause)}`,
          );
        }
      } finally {
        removeP39PrivateTestDirectory(directory);
      }
    });

    it("keeps the event loop responsive and acquires when maintenance releases before the deadline", async () => {
      const directory = makeP39PrivateTestDirectory(
        p39TestTempRoot(),
        "arbor-p39-lock-early-release-",
      );
      const lockFilename = join(directory, "maintenance.sqlite");
      let holder: ChildProcessWithoutNullStreams | undefined;
      let contender: ReturnType<typeof startContender> | undefined;
      let releaseTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        contender = startContender(lockFilename, "shared", 5_000);
        await awaitContenderStage(contender, "LAYER_READY", 15_000);
        holder = await startHolder(lockFilename, "exclusive");
        const heldProcess = holder;
        const releaseHolder = new Promise<void>(
          (resolveRelease, rejectRelease) => {
            releaseTimer = setTimeout(() => {
              void stopHolder(heldProcess).then(() => {
                holder = undefined;
                resolveRelease();
              }, rejectRelease);
            }, 125);
          },
        );
        contender.stdin.end("acquire\n");
        const observation = await awaitContender(contender);
        contender = undefined;
        await releaseHolder;
        expect(observation.result).toMatchObject({
          _tag: "Acquired",
          released: true,
          timerFired: true,
        });
        expect(observation.result.elapsedMs).toBeLessThan(5_000);
      } finally {
        if (releaseTimer !== undefined) clearTimeout(releaseTimer);
        if (contender !== undefined && contender.exitCode === null) {
          const exited = new Promise<void>((resolveExit) => {
            contender?.once("exit", () => resolveExit());
          });
          contender.kill();
          await exited;
        }
        if (holder !== undefined) await stopHolder(holder);
        removeP39PrivateTestDirectory(directory);
      }
    });

    it("cancels a pending retry, closes its connection, then permits a fresh acquisition", async () => {
      const directory = makeP39PrivateTestDirectory(
        p39TestTempRoot(),
        "arbor-p39-lock-cancel-",
      );
      const lockFilename = join(directory, "maintenance.sqlite");
      let holder: ChildProcessWithoutNullStreams | undefined;
      let contender: ReturnType<typeof startContender> | undefined;
      try {
        contender = startContender(lockFilename, "shared", 10_000, 125);
        await awaitContenderStage(contender, "LAYER_READY", 15_000);
        holder = await startHolder(lockFilename, "exclusive");
        contender.stdin.end("acquire\n");
        const observation = await awaitContender(contender);
        contender = undefined;
        expect(observation.result).toMatchObject({
          _tag: "Cancelled",
          timerFired: true,
        });

        await stopHolder(holder);
        holder = undefined;
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const permit = yield* acquireRuntimeWriterPermit();
              yield* releaseDatabaseWriterPermit(permit);
            }).pipe(
              Effect.provide(databaseWriterLockLayer(lockFilename, 1_000)),
            ),
          ),
        );
      } finally {
        if (contender !== undefined && contender.exitCode === null) {
          const exited = new Promise<void>((resolveExit) => {
            contender?.once("exit", () => resolveExit());
          });
          contender.kill();
          await exited;
        }
        if (holder !== undefined) await stopHolder(holder);
        removeP39PrivateTestDirectory(directory);
      }
    });

    it("does not retry a non-busy invalid lock database", async () => {
      const directory = makeP39PrivateTestDirectory(
        p39TestTempRoot(),
        "arbor-p39-lock-invalid-schema-",
      );
      const lockFilename = join(directory, "maintenance.sqlite");
      let contender: ReturnType<typeof startContender> | undefined;
      const invalid = new DatabaseSync(lockFilename);
      try {
        invalid.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)");
      } finally {
        invalid.close();
      }
      try {
        contender = startContender(lockFilename, "shared", 1_000);
        await awaitContenderStage(contender, "LAYER_READY", 15_000);
        contender.stdin.end("acquire\n");
        const observation = await awaitContender(contender);
        contender = undefined;
        expect(observation.result).toMatchObject({
          _tag: "AcquireFailed",
          errorTag: "SqliteAdapterError",
          timerFired: false,
        });
        expect(observation.result.errorMessage).toContain("unsupported schema");
        expect(observation.result.elapsedMs).toBeLessThan(500);
      } finally {
        if (contender !== undefined && contender.exitCode === null) {
          const exited = new Promise<void>((resolveExit) => {
            contender?.once("exit", () => resolveExit());
          });
          contender.kill();
          await exited;
        }
        removeP39PrivateTestDirectory(directory);
      }
    });

    it("releases a crashed daemon's shared permit through the SQLite VFS handle", async () => {
      const directory = makeP39PrivateTestDirectory(
        p39TestTempRoot(),
        "arbor-p39-lock-crash-",
      );
      const lockFilename = join(directory, "maintenance.sqlite");
      let child: ChildProcessWithoutNullStreams | undefined;
      try {
        await Effect.runPromise(
          Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                child = yield* Effect.promise(() =>
                  startHolder(lockFilename, "shared"),
                );
                const holder = child;
                if (holder === undefined) {
                  return yield* Effect.fail(
                    new Error("lock holder was not started"),
                  );
                }
                yield* Effect.promise(() => killHolder(holder));
                const permit = yield* acquireMaintenanceWriterExclusion();
                yield* releaseDatabaseWriterPermit(permit);
              }),
              databaseWriterLockLayer(lockFilename, 1000),
            ),
          ),
        );
      } finally {
        if (child !== undefined) await stopHolder(child);
        removeP39PrivateTestDirectory(directory);
      }
    });
  },
);
