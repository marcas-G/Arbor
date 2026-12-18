# Arbor Agent Capability Evaluation Harness

Reusable real-provider evaluation scripts that drive Arbor's production `SingleWorkspace` composition (`buildSingleWorkspaceLayer`, qualified `NativeOsSupportedOnly` Linux `bwrap` sandbox, fresh Schema-61 SQLite database per task) and extract durable SQLite trajectories.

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

- **OpenAI Responses (`openai-responses`, default)**:
  ```bash
  export ARBOR_EVAL_PROTOCOL=openai-responses
  export ARBOR_EVAL_BASE_URL=https://api.openai.com/v1
  export ARBOR_EVAL_MODEL=gpt-5
  export OPENAI_API_KEY=... # or ~/.config/arbor/codex-provider.key
  ```
- **Anthropic Messages / DeepSeek Anthropic Endpoint (`anthropic-messages`)**:
  ```bash
  export ARBOR_EVAL_PROTOCOL=anthropic-messages
  export ARBOR_EVAL_BASE_URL=https://api.deepseek.com/anthropic
  export ARBOR_EVAL_MODEL=deepseek-chat
  export DEEPSEEK_API_KEY=... # or ANTHROPIC_API_KEY / ~/deepseek_key.txt
  ```
- **Google Gemini (`gemini-generate-content`)**:
  ```bash
  export ARBOR_EVAL_PROTOCOL=gemini-generate-content
  export ARBOR_EVAL_MODEL=gemini-2.5-pro
  export GEMINI_API_KEY=...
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
