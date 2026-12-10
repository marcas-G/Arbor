import type {
  OsEnforcedSandboxProcessPolicy,
  SandboxHandle,
  SandboxProcessPortService,
} from "@arbor/ports";
import { Effect } from "effect";

export interface PreflightCommandResult {
  readonly command: string;
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly stdoutExcerpt: string;
  readonly stderrExcerpt: string;
  readonly durationMs: number;
}

export interface VerificationPreflightSummary {
  readonly allPassed: boolean;
  readonly results: ReadonlyArray<PreflightCommandResult>;
  readonly formattedEvidence: string;
}

const MAX_EXCERPT_CHARS = 2400;

const clipTail = (text: string, maxChars = MAX_EXCERPT_CHARS): string => {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `...[truncated ${trimmed.length - maxChars} chars]...\n${trimmed.slice(-maxChars)}`;
};

/**
 * Phase 0 deterministic verification pre-flight: executes declared verification
 * commands directly inside the prepared isolated verification sandbox via
 * `SandboxProcessPort` with zero LLM tokens, short-circuiting on the first
 * failure so producers can rework immediately with tool-bound evidence.
 */
export const runVerificationPreflight = (input: {
  readonly commands: ReadonlyArray<string>;
  readonly policy: OsEnforcedSandboxProcessPolicy;
  readonly handle: SandboxHandle;
  readonly sandboxProcess: SandboxProcessPortService;
  readonly timeoutMs?: number;
  readonly mountRef?: string;
  readonly ambientEnvironment?: NodeJS.ProcessEnv;
}): Effect.Effect<VerificationPreflightSummary, never> =>
  Effect.gen(function* () {
    const results: PreflightCommandResult[] = [];
    const timeoutMs = input.timeoutMs ?? 60_000;
    const mountRef = input.mountRef ?? "workspace";
    let allPassed = true;

    for (const command of input.commands) {
      const startedAt = Date.now();
      const outcome = yield* Effect.match(
        input.sandboxProcess.run({
          policy: input.policy,
          handle: input.handle,
          executable: "bash",
          args: ["-lc", command],
          cwd: { mount: mountRef, path: "." },
          ambientEnvironment: input.ambientEnvironment ?? {},
          timeoutMs,
        }),
        {
          onFailure: (err) => ({
            _tag: "Failed" as const,
            reason:
              typeof err === "object" && err !== null && "_tag" in err
                ? String((err as { readonly _tag: unknown })._tag)
                : "SandboxProcessFailure",
          }),
          onSuccess: (ok) => ok,
        },
      );
      const durationMs = Date.now() - startedAt;
      if (outcome._tag === "Completed") {
        const entry: PreflightCommandResult = {
          command,
          exitCode: outcome.exitCode,
          timedOut: outcome.timedOut,
          stdoutExcerpt: clipTail(outcome.stdout),
          stderrExcerpt: clipTail(outcome.stderr),
          durationMs,
        };
        results.push(entry);
        if (outcome.exitCode !== 0 || outcome.timedOut) {
          allPassed = false;
          break;
        }
      } else {
        const failureLabel =
          outcome._tag === "Unavailable" ? outcome.failureCode : outcome.reason;
        results.push({
          command,
          exitCode: -1,
          timedOut: false,
          stdoutExcerpt: "",
          stderrExcerpt: `Preflight command failed at sandbox boundary: ${failureLabel}`,
          durationMs,
        });
        allPassed = false;
        break;
      }
    }

    const lines = [
      `[Phase 0 Deterministic Verification Pre-flight: ${allPassed ? "ALL PASSED" : "FAILED"}]`,
      ...results.map((r, idx) =>
        [
          `${idx + 1}. \`${r.command}\` -> exitCode=${r.exitCode}${r.timedOut ? " (TIMED OUT)" : ""} (${r.durationMs}ms)`,
          ...(r.stdoutExcerpt.length > 0
            ? [`stdout:\n${r.stdoutExcerpt}`]
            : []),
          ...(r.stderrExcerpt.length > 0
            ? [`stderr:\n${r.stderrExcerpt}`]
            : []),
        ].join("\n"),
      ),
    ];

    return {
      allPassed,
      results,
      formattedEvidence: lines.join("\n\n"),
    };
  });
