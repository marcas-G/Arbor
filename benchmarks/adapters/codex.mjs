import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const parseCodexJsonl = (stdout) => {
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let turns = 0;
  let toolCalls = 0;
  let sawUsage = false;

  for (const line of stdout.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const ev = JSON.parse(trimmed);
      if (ev.type === "turn.completed") {
        turns += 1;
        if (ev.usage && typeof ev.usage === "object") {
          sawUsage = true;
          inputTokens += Number(ev.usage.input_tokens ?? 0);
          cachedInputTokens += Number(ev.usage.cached_input_tokens ?? 0);
          outputTokens += Number(ev.usage.output_tokens ?? 0);
        }
      } else if (
        ev.type === "item.completed" &&
        (ev.item?.type === "command_execution" ||
          ev.item?.type === "function_call" ||
          ev.item?.type === "mcp_tool_call")
      ) {
        toolCalls += 1;
      }
    } catch {
      // ignore non-JSON lines
    }
  }

  return {
    totalTokens: sawUsage ? inputTokens + outputTokens : null,
    inputTokens: sawUsage ? inputTokens : null,
    cachedInputTokens: sawUsage ? cachedInputTokens : null,
    outputTokens: sawUsage ? outputTokens : null,
    turns: turns > 0 ? turns : null,
    toolCalls,
  };
};

export const codexAdapter = {
  name: "codex",
  version: () => {
    const r = spawnSync("codex", ["--version"], { encoding: "utf8" });
    return (r.stdout ?? r.stderr ?? "unknown").trim();
  },

  async run({ repoDir, trialDir, prompt, provider, timeoutSec }) {
    const startMs = Date.now();
    const codexHome = join(trialDir, "codex-home");
    mkdirSync(codexHome, { recursive: true, mode: 0o700 });

    const args = [
      "exec",
      "--ephemeral",
      "--ignore-user-config",
      "--ignore-rules",
      "--dangerously-bypass-approvals-and-sandbox",
      "--skip-git-repo-check",
      "--json",
      "-C",
      repoDir,
      "-m",
      provider.model,
      "-c",
      'model_provider="bench"',
      "-c",
      'model_providers.bench.name="bench"',
      "-c",
      `model_providers.bench.base_url="${provider.codexBaseUrl}"`,
      "-c",
      'model_providers.bench.env_key="OPENAI_API_KEY"',
      "-c",
      'model_providers.bench.wire_api="responses"',
      "-c",
      `model_reasoning_effort="${provider.reasoningEffort}"`,
      "-c",
      'web_search="disabled"',
      "-",
    ];

    const result = await new Promise((resolveRun) => {
      const child = spawn("codex", args, {
        cwd: repoDir,
        env: {
          ...process.env,
          CODEX_HOME: codexHome,
          OPENAI_API_KEY: provider.apiKey,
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

    writeFileSync(join(trialDir, "codex-stdout.jsonl"), result.stdout, "utf8");
    writeFileSync(join(trialDir, "codex-stderr.log"), result.stderr, "utf8");

    const parsed = parseCodexJsonl(result.stdout);
    const status = result.timedOut
      ? "timeout"
      : result.code === 0
        ? "ok"
        : "error";

    return {
      status,
      timedOut: result.timedOut,
      durationMs: Date.now() - startMs,
      usage: {
        totalTokens: parsed.totalTokens,
        inputTokens: parsed.inputTokens,
        cachedInputTokens: parsed.cachedInputTokens,
        outputTokens: parsed.outputTokens,
        turns: parsed.turns,
      },
      extra: {
        exitCode: result.code,
        toolCalls: parsed.toolCalls,
      },
      error:
        status === "error"
          ? `codex exited ${result.code}: ${result.stderr.slice(-500)}`
          : null,
    };
  },
};
