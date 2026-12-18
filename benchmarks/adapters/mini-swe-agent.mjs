import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BENCH_CACHE_ROOT, SWEBENCH_PRO_ROOT } from "../lib/tasks.mjs";

const resolveMiniBinary = () => {
  const localBin = join(BENCH_CACHE_ROOT, "tools/mini-swe-venv/bin/mini");
  if (existsSync(localBin)) return localBin;
  return "mini";
};

const extractMiniStats = (trajPath) => {
  if (!existsSync(trajPath))
    return { usage: { totalTokens: null, turns: null }, exitStatus: null };
  try {
    const data = JSON.parse(readFileSync(trajPath, "utf8"));
    const stats = data?.info?.model_stats ?? {};
    let inputTokens = 0;
    let outputTokens = 0;
    let sawTokens = false;

    const messages = Array.isArray(data?.messages) ? data.messages : [];
    for (const msg of messages) {
      const u = msg?.extra?.response?.usage ?? msg?.extra?.usage;
      if (u && typeof u === "object") {
        sawTokens = true;
        inputTokens += Number(u.prompt_tokens ?? u.input_tokens ?? 0);
        outputTokens += Number(u.completion_tokens ?? u.output_tokens ?? 0);
      }
    }

    return {
      usage: {
        totalTokens: sawTokens ? inputTokens + outputTokens : null,
        inputTokens: sawTokens ? inputTokens : null,
        outputTokens: sawTokens ? outputTokens : null,
        turns:
          typeof stats.api_calls === "number"
            ? stats.api_calls
            : messages.filter((m) => m?.role === "assistant").length || null,
        costUsd:
          typeof stats.instance_cost === "number" ? stats.instance_cost : null,
      },
      exitStatus: data?.info?.exit_status ?? null,
    };
  } catch {
    return { usage: { totalTokens: null, turns: null }, exitStatus: null };
  }
};

export const miniSweAgentAdapter = {
  name: "mini-swe-agent",
  version: () => {
    const py = join(BENCH_CACHE_ROOT, "tools/mini-swe-venv/bin/python");
    const r = spawnSync(
      existsSync(py) ? py : "python3",
      [
        "-c",
        "import importlib.metadata as m; print('mini-swe-agent ' + m.version('mini-swe-agent'))",
      ],
      { encoding: "utf8" },
    );
    return (r.stdout ?? r.stderr ?? "unknown").trim();
  },

  async run({ repoDir, trialDir, prompt, provider, timeoutSec }) {
    const startMs = Date.now();
    const bin = resolveMiniBinary();
    const baseYamlPath = join(
      SWEBENCH_PRO_ROOT,
      "tooling/configs/mini_toolcall.yaml",
    );
    const trajPath = join(trialDir, "mini-trajectory.json");
    const overrideYamlPath = join(trialDir, "mini-override.yaml");
    const miniConfigDir = join(trialDir, "mini-config");
    mkdirSync(miniConfigDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(miniConfigDir, ".env"), "MSWEA_CONFIGURED=true\n", {
      mode: 0o600,
    });

    const litellmModel = `openai/${provider.model}`;
    const overrideYaml = [
      "agent:",
      "  mode: yolo",
      "  step_limit: 80",
      "  cost_limit: 0.0",
      "model:",
      `  model_name: ${JSON.stringify(litellmModel)}`,
      "  cost_tracking: ignore_errors",
      "  model_kwargs:",
      `    api_base: ${JSON.stringify(provider.openaiBaseUrl)}`,
      "    drop_params: true",
      "",
    ].join("\n");
    writeFileSync(overrideYamlPath, overrideYaml, "utf8");

    const args = [
      "--yolo",
      "--exit-immediately",
      "--cost-limit",
      "0",
      "-c",
      baseYamlPath,
      "-c",
      overrideYamlPath,
      "-m",
      litellmModel,
      "-t",
      prompt,
      "-o",
      trajPath,
    ];

    const result = await new Promise((resolveRun) => {
      const child = spawn(bin, args, {
        cwd: repoDir,
        env: {
          ...process.env,
          OPENAI_API_KEY: provider.apiKey,
          OPENAI_API_BASE: provider.openaiBaseUrl,
          MSWEA_CONFIGURED: "true",
          MSWEA_GLOBAL_CONFIG_DIR: miniConfigDir,
          MSWEA_COST_TRACKING: "ignore_errors",
          MSWEA_SILENT_STARTUP: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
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

    writeFileSync(join(trialDir, "mini-stdout.log"), result.stdout, "utf8");
    writeFileSync(join(trialDir, "mini-stderr.log"), result.stderr, "utf8");

    const { usage, exitStatus } = extractMiniStats(trajPath);
    const status = result.timedOut
      ? "timeout"
      : result.code === 0
        ? "ok"
        : "error";

    return {
      status,
      timedOut: result.timedOut,
      durationMs: Date.now() - startMs,
      usage,
      extra: {
        exitCode: result.code,
        exitStatus,
      },
      error:
        status === "error"
          ? `mini-swe-agent exited ${result.code}: ${result.stderr.slice(-500)}`
          : null,
    };
  },
};
