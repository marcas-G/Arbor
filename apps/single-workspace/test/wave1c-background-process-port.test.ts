import { ProjectId, parse, WorkspaceId } from "@arbor/domain";
import {
  BackgroundProcessPort,
  TransactionPort,
  TransactionScope,
  TrustedLocalProcessPort,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it } from "vitest";
import {
  sharedBackgroundProcessManager,
  stopAllSharedBackgroundProcesses,
} from "../src/runtime/background-process-manager.js";
import { makeBackgroundProcessPortLayer } from "../src/runtime/background-process-port.js";

const projectId = parse(ProjectId)("prj_01950000-0000-7000-8000-000000000311");
const workspaceId = parse(WorkspaceId)(
  "ws_01950000-0000-7000-8000-000000000312",
);

describe("Wave 1C: BackgroundProcessPort shared registry & fail-closed behavior", () => {
  it("fails closed with unavailable=true when no sandbox runner is bound", async () => {
    const layer = makeBackgroundProcessPortLayer();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const port = yield* BackgroundProcessPort;
        return yield* port.start({
          workspaceId,
          command: "echo hi",
        });
      }).pipe(Effect.provide(layer)),
    );
    expect(result.unavailable).toBe(true);
    expect(result.exitCode).toBe(126);
  });

  it("shares state with sharedBackgroundProcessManager and cleans up via stopAllSharedBackgroundProcesses", async () => {
    let releaseProc: (() => void) | undefined;
    const trustedLayer = Layer.succeed(TrustedLocalProcessPort, {
      run: () =>
        Effect.promise(
          () =>
            new Promise((resolve) => {
              releaseProc = () =>
                resolve({
                  _tag: "Completed" as const,
                  exitCode: 0,
                  stdout: "done\n",
                  stderr: "",
                  timedOut: false,
                  truncated: false,
                });
            }),
        ),
    });

    const layer = Layer.provide(
      makeBackgroundProcessPortLayer({
        allowTrustedLocalForFunctionalTests: true,
      }),
      Layer.mergeAll(
        trustedLayer,
        Layer.succeed(TransactionPort, {
          transact: <A, E, R>(
            body: Effect.Effect<A, E, R | TransactionScope>,
          ) =>
            Effect.provideService(body, TransactionScope, {
              session: { id: "bg-port-tx" },
            }),
        }),
        Layer.succeed(WorkspaceRepository, {
          findById: (id: WorkspaceId) =>
            Effect.succeed(
              id === workspaceId
                ? Option.some({
                    workspaceId,
                    projectId,
                    parentWorkspaceId: null,
                    resourceBoundaryRevision: 0,
                    resourceBoundary: {
                      addresses: [{ _tag: "FileTree", path: "/repo" }],
                    },
                  })
                : Option.none(),
            ),
        } as never),
      ),
    );

    const started = await Effect.runPromise(
      Effect.gen(function* () {
        const port = yield* BackgroundProcessPort;
        return yield* port.start({
          workspaceId,
          command: "pnpm dev",
        });
      }).pipe(Effect.provide(layer)),
    );
    expect(started.unavailable).toBeUndefined();
    expect(started.status).toBe("running");

    const fromShared = sharedBackgroundProcessManager.listForWorkspace(
      String(workspaceId),
    );
    expect(
      fromShared.some(
        (entry) =>
          entry.processId === started.processId && entry.status === "running",
      ),
    ).toBe(true);

    const stoppedCount = stopAllSharedBackgroundProcesses();
    expect(stoppedCount).toBeGreaterThanOrEqual(1);
    releaseProc?.();

    const inspected = await Effect.runPromise(
      Effect.gen(function* () {
        const port = yield* BackgroundProcessPort;
        return yield* port.inspect(workspaceId, started.processId);
      }).pipe(Effect.provide(layer)),
    );
    expect(inspected?.status).toBe("stopped");
  });
});
