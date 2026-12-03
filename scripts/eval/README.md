# Arbor Agent Capability Evaluation Harness

Reusable real-provider evaluation scripts that drive Arbor's production `SingleWorkspace` composition (`buildSingleWorkspaceLayer`, qualified `NativeOsSupportedOnly` Linux `bwrap` sandbox, fresh schema-59 SQLite database per task) and extract durable SQLite trajectories.

## Prerequisites

1. Build workspace packages:
   ```bash
   pnpm build
   ```
2. Fetch and pin public benchmark slices into `.test-results/eval-datasets/` (git-ignored):
   ```bash
   node scripts/eval/fetch-datasets.mjs
   ```

## Provider Configuration

Scripts read provider settings from environment variables (never logging raw API keys):

- **DeepSeek (`openai-chat-completions`, default)**:
  ```bash
  export ARBOR_EVAL_PROTOCOL=openai-chat-completions
  export ARBOR_EVAL_BASE_URL=https://api.deepseek.com/v1
  export ARBOR_EVAL_MODEL=deepseek-chat
  export DEEPSEEK_API_KEY=... # or ~/deepseek_key.txt
  ```
- **GPT / OpenAI Responses (`openai-responses`)**:
  ```bash
  export ARBOR_EVAL_PROTOCOL=openai-responses
  export ARBOR_EVAL_BASE_URL=https://cpa.gaolei.online/v1
  export ARBOR_EVAL_MODEL=gpt-6.1-sol
  export OPENAI_API_KEY=... # or ~/.config/arbor/codex-provider.key
  ```

## Running Suites

```bash
# Run all four external benchmark suites
node scripts/eval/run-all.mjs

# Or run individual dimensions
node scripts/eval/run-polyglot.mjs        # Dim 2: Aider Polyglot (Python + C++)
node scripts/eval/run-verifier-bench.mjs  # Dim 3: IndependentVerifier discrimination
node scripts/eval/run-swe-slice.mjs       # Dim 4: Repo-level exploration & feature/bug fix
node scripts/eval/run-cooper-slice.mjs    # Dim 5: CooperBench Single vs Parent-Child A/B
```

All raw JSON trajectories and summaries are saved under `.test-results/eval-reports/`.
