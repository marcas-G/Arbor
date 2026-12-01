import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { expect } from "vitest";
import {
  makeP39PrivateTestDirectory,
  p39TestTempRoot,
  removeP39PrivateTestDirectory,
  windowsTestEnvironment,
} from "../../support/windows-deployment-qualification.js";

const childModule = resolve(
  "tests/functional/support/database-writer-lock-child.mjs",
);
export const contenderModule = resolve(
  "tests/functional/support/database-writer-lock-contender.mjs",
);
const sameLayerContenderModule = resolve(
  "tests/functional/support/same-layer-lock-contender.mjs",
);
const releaseConstructionModule = resolve(
  "tests/functional/support/release-construction-child.mjs",
);

export const startHolder = async (
  lockFilename: string,
  mode: "shared" | "exclusive",
): Promise<ChildProcessWithoutNullStreams> => {
  const child = spawn(process.execPath, [childModule, lockFilename, mode], {
    cwd: process.cwd(),
    stdio: ["pipe", "pipe", "pipe"],
    env: windowsTestEnvironment(),
  });
  let output = "";
  const ready = new Promise<void>((resolveReady, rejectReady) => {
    const timeout = setTimeout(
      () => rejectReady(new Error(`lock holder did not start: ${output}`)),
      10_000,
    );
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      if (output.includes("READY\n")) {
        clearTimeout(timeout);
        resolveReady();
      }
    });
    child.stderr.on("data", (chunk: string) => {
      output += chunk;
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      rejectReady(error);
    });
    child.once("exit", (code) => {
      if (!output.includes("READY\n")) {
        clearTimeout(timeout);
        rejectReady(new Error(`lock holder exited ${code}: ${output}`));
      }
    });
  });
  await ready;
  return child;
};

const stopHolderPromises = new WeakMap<
  ChildProcessWithoutNullStreams,
  Promise<void>
>();

export const stopHolder = (
  child: ChildProcessWithoutNullStreams,
): Promise<void> => {
  const existing = stopHolderPromises.get(child);
  if (existing !== undefined) return existing;
  const stopping = (async () => {
    if (
      child.exitCode !== null ||
      child.signalCode !== null ||
      child.stdin.destroyed ||
      child.stdin.writableEnded ||
      !child.stdin.writable
    ) {
      return;
    }
    const exited = new Promise<void>((resolveExit) => {
      child.once("exit", () => resolveExit());
    });
    const brokenPipe = new Promise<void>((resolvePipe, rejectPipe) => {
      child.stdin.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "EPIPE") resolvePipe();
        else rejectPipe(error);
      });
    });
    try {
      child.stdin.write("release\n");
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "EPIPE"
      ) {
        return;
      }
      throw error;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolveExit) => {
      timer = setTimeout(() => {
        child.kill();
        resolveExit();
      }, 5000);
    });
    await Promise.race([exited, brokenPipe.then(() => exited), timeout]);
    if (timer !== undefined) clearTimeout(timer);
  })();
  stopHolderPromises.set(child, stopping);
  return stopping;
};

export const killHolder = async (
  child: ChildProcessWithoutNullStreams,
): Promise<void> => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolveExit) => {
    child.once("exit", () => resolveExit());
  });
  child.kill();
  await exited;
};

const contenderOutput = new WeakMap<
  ReturnType<typeof startContender>,
  { stdout: string; stderr: string }
>();

export const startReleaseConstructionChild = (lockFilename: string) => {
  const child = spawn(
    process.execPath,
    [releaseConstructionModule, lockFilename],
    {
      cwd: process.cwd(),
      stdio: ["pipe", "pipe", "pipe"],
      env: windowsTestEnvironment(),
    },
  );
  const output = { stdout: "", stderr: "" };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    output.stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    output.stderr += chunk;
  });
  contenderOutput.set(child, output);
  return child;
};

export const startContender = (
  lockFilename: string,
  mode: "shared" | "exclusive",
  timeoutMs: number,
  cancelAfterMs?: number,
  module = contenderModule,
) => {
  const child = spawn(
    process.execPath,
    module === sameLayerContenderModule
      ? [module, lockFilename, mode]
      : [
          module,
          lockFilename,
          mode,
          String(timeoutMs),
          ...(cancelAfterMs === undefined ? [] : [String(cancelAfterMs)]),
        ],
    {
      cwd: process.cwd(),
      stdio: ["pipe", "pipe", "pipe"],
      env: windowsTestEnvironment(),
    },
  );
  const output = { stdout: "", stderr: "" };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    output.stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    output.stderr += chunk;
  });
  contenderOutput.set(child, output);
  return child;
};

export const awaitContenderStage = async (
  child: ReturnType<typeof startContender>,
  stage: string,
  deadlineMs: number,
) => {
  const output = contenderOutput.get(child);
  if (output === undefined) throw new Error("P39 contender output missing");
  if (output.stdout.includes(`${stage}\n`)) return;
  await new Promise<void>((resolveReady, rejectReady) => {
    const onData = () => {
      if (output.stdout.includes(`${stage}\n`)) {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        resolveReady();
      }
    };
    const timer = setTimeout(() => {
      child.kill();
      rejectReady(
        new Error(
          `P39 contender did not reach ${stage} within ${deadlineMs}ms; progress=${output.stdout}; stderr=${output.stderr}`,
        ),
      );
    }, deadlineMs);
    child.stdout.on("data", onData);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      child.stdout.off("data", onData);
      rejectReady(
        new Error(
          `P39 contender exited before ${stage}: code=${String(code)} signal=${String(signal)}; progress=${output.stdout}; stderr=${output.stderr}`,
        ),
      );
    });
  });
};

export const awaitContenderPhase = async (
  child: ReturnType<typeof startContender>,
  phase: string,
  deadlineMs = 5_000,
) => {
  const output = contenderOutput.get(child);
  if (output === undefined) throw new Error("P39 contender output missing");
  const readResult = () => {
    for (const line of output.stdout.split(/\r?\n/u)) {
      if (!line.startsWith("{")) continue;
      try {
        const result = JSON.parse(line) as {
          phase?: string;
          _tag: string;
          code?: string;
          elapsedMs?: number;
          timerFired?: boolean;
        };
        if (result.phase === phase) return result;
      } catch {
        // Ignore non-JSON diagnostic fragments.
      }
    }
    return undefined;
  };
  const existing = readResult();
  if (existing !== undefined) return existing;
  return new Promise<NonNullable<ReturnType<typeof readResult>>>(
    (resolvePhase, rejectPhase) => {
      const onData = () => {
        const result = readResult();
        if (result === undefined) return;
        clearTimeout(timer);
        child.stdout.off("data", onData);
        resolvePhase(result);
      };
      const timer = setTimeout(() => {
        child.kill();
        rejectPhase(
          new Error(
            `P39 contender phase ${phase} exceeded ${deadlineMs}ms; progress=${output.stdout}; stderr=${output.stderr}`,
          ),
        );
      }, deadlineMs);
      child.stdout.on("data", onData);
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        const result = readResult();
        if (result !== undefined) resolvePhase(result);
        else {
          rejectPhase(
            new Error(
              `P39 contender exited before phase ${phase}: code=${String(code)} signal=${String(signal)}; progress=${output.stdout}`,
            ),
          );
        }
      });
    },
  );
};

export const awaitContenderExit = async (
  child: ReturnType<typeof startContender>,
  deadlineMs = 2_000,
) => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolveExit) => {
    child.once("close", () => resolveExit());
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    exited,
    new Promise<void>((resolveExit) => {
      timer = setTimeout(() => {
        child.kill();
        resolveExit();
      }, deadlineMs);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
};

export const awaitContender = async (
  child: ReturnType<typeof startContender>,
  deadlineMs = 5_000,
) => {
  const output = contenderOutput.get(child);
  if (output === undefined) throw new Error("P39 contender output missing");
  const closed = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolveExit, rejectExit) => {
    child.once("error", rejectExit);
    child.once("close", (code, signal) => resolveExit({ code, signal }));
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      child.kill();
      reject(
        new Error(
          `P39 contender exceeded ${deadlineMs}ms external deadline; progress=${output.stdout}; stderr=${output.stderr}`,
        ),
      );
    }, deadlineMs);
  });
  try {
    const exit = await Promise.race([closed, timedOut]);
    if (exit.code !== 0) {
      throw new Error(
        `P39 contender exited ${String(exit.code)} signal=${String(exit.signal)}; progress=${output.stdout}; stderr=${output.stderr}`,
      );
    }
    const resultLine = output.stdout
      .split(/\r?\n/u)
      .find((line) => line.startsWith("{"));
    if (resultLine === undefined) {
      throw new Error(
        `P39 contender emitted no result; progress=${output.stdout}`,
      );
    }
    return {
      output: output.stdout,
      result: JSON.parse(resultLine) as {
        _tag: string;
        code?: string;
        errorTag?: string;
        errorMessage?: string;
        elapsedMs?: number;
        released?: boolean;
        timerFired?: boolean;
      },
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

export const competeAcrossProcess = async (input: {
  readonly heldMode: "shared" | "exclusive";
  readonly competingMode: "shared" | "exclusive";
}) => {
  const directory = makeP39PrivateTestDirectory(
    p39TestTempRoot(),
    "arbor-database-writer-lock-",
  );
  const lockFilename = join(directory, "maintenance.sqlite");
  let child: ChildProcessWithoutNullStreams | undefined;
  let contender: ReturnType<typeof startContender> | undefined;
  try {
    contender = startContender(
      lockFilename,
      input.competingMode,
      250,
      undefined,
      sameLayerContenderModule,
    );
    await awaitContenderStage(contender, "LAYER_READY", 15_000);
    child = await startHolder(lockFilename, input.heldMode);
    contender.stdin.write("acquire\n");
    const firstAttempt = await awaitContenderPhase(contender, "first");
    expect(firstAttempt).toMatchObject({
      _tag: "AcquireFailed",
      code: "P39_WRITER_LOCK_ACQUIRE_FAILED",
      timerFired: true,
    });

    const holder = child;
    await stopHolder(holder);
    child = undefined;
    contender.stdin.write("retry\n");
    const secondAttempt = await awaitContenderPhase(contender, "second");
    expect(secondAttempt).toMatchObject({
      _tag: "Acquired",
      timerFired: false,
    });
    contender.stdin.end();
    await awaitContenderExit(contender);
    contender = undefined;
  } finally {
    if (contender !== undefined && contender.exitCode === null) {
      const exited = new Promise<void>((resolveExit) => {
        contender?.once("exit", () => resolveExit());
      });
      contender.kill();
      await exited;
    }
    if (child !== undefined) await stopHolder(child);
    removeP39PrivateTestDirectory(directory);
  }
};
