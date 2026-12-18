import { spawn, spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BENCH_CACHE_ROOT } from "../lib/tasks.mjs";

const resolveClaudeBinary = () => {
  const localBin = join(
    BENCH_CACHE_ROOT,
    "tools/claude-code/node_modules/.bin/claude",
  );
  if (existsSync(localBin)) return localBin;
  return "claude";
};

const parseClaudeJson = (stdout) => {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Try last non-empty JSON line
    const lines = trimmed.split(/\r?\n/u).reverse();
    for (const line of lines) {
      if (line.trim().startsWith("{")) {
        try {
          return JSON.parse(line.trim());
        } catch {
          // keep trying
        }
      }
    }
    return null;
  }
};

export const claudeCodeAdapter = {
  name: "claude-code",
  version: () => {
    const bin = resolveClaudeBinary();
    const r = spawnSync(bin, ["--version"], { encoding: "utf8" });
    return (r.stdout ?? r.stderr ?? "unknown").trim();
  },

  async run({ repoDir, trialDir, prompt, provider, timeoutSec }) {
    const startMs = Date.now();
    const bin = resolveClaudeBinary();

    const args = [
      "--bare",
      "-p",
      "--dangerously-skip-permissions",
      "--no-session-persistence",
      "--disallowedTools",
      "WebFetch,WebSearch",
      "--output-format",
      "json",
      "--model",
      provider.model,
    ];

    const result = await new Promise((resolveRun) => {
      const child = spawn(bin, args, {
        cwd: repoDir,
        env: {
          ...process.env,
          ANTHROPIC_BASE_URL: provider.anthropicBaseUrl,
          ANTHROPIC_API_KEY: provider.apiKey,
          ANTHROPIC_MODEL: provider.model,
          ANTHROPIC_SMALL_FAST_MODEL: provider.model,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_AUTOUPDATER: "1",
          DISABLE_TELEMETRY: "1",
          DISABLE_ERROR_REPORTING: "1",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
      }, timeoutSec * 1000);

      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });

      child.stdin.write(prompt);
      child.stdin.end();

      child.on("error", (err) => {
        clearTimeout(timer);
        resolveRun({
          code: -1,
          timedOut,
          stdout,
          stderr: `${stderr}\n${err.message}`,
        });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolveRun({ code, timedOut, stdout, stderr });
      });
    });

    writeFileSync(join(trialDir, "claude-stdout.json"), result.stdout, "utf8");
    writeFileSync(join(trialDir, "claude-stderr.log"), result.stderr, "utf8");

    const parsed = parseClaudeJson(result.stdout);
    const rawUsage = parsed?.usage ?? null;
    const inputTokens = rawUsage
      ? Number(rawUsage.input_tokens ?? 0) +
        Number(rawUsage.cache_read_input_tokens ?? 0) +
        Number(rawUsage.cache_creation_input_tokens ?? 0)
      : null;
    const outputTokens = rawUsage ? Number(rawUsage.output_tokens ?? 0) : null;
    const totalTokens =
      inputTokens !== null && outputTokens !== null
        ? inputTokens + outputTokens
        : null;

    const status = result.timedOut
      ? "timeout"
      : result.code === 0 && parsed?.is_error !== true
        ? "ok"
        : "error";

    return {
      status,
      timedOut: result.timedOut,
      durationMs: Date.now() - startMs,
      usage: {
        totalTokens,
        inputTokens,
        outputTokens,
        turns: typeof parsed?.num_turns === "number" ? parsed.num_turns : null,
        costUsd:
          typeof parsed?.total_cost_usd === "number"
            ? parsed.total_cost_usd
            : null,
      },
      extra: {
        exitCode: result.code,
        subtype: parsed?.subtype ?? null,
      },
      error:
        status === "error"
          ? `claude exited ${result.code}: ${(parsed?.result ?? result.stderr).toString().slice(-500)}`
          : null,
    };
  },
};
