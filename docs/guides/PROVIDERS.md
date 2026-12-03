# Model Provider Configuration & Support Matrix

Arbor requires a real model provider before starting any task. When no model is configured or connectivity checks fail, task startup is blocked fail-closed. Fake and test-echo providers are strictly reserved for automated tests and are excluded from production compositions.

---

## 1. Supported Protocol Families

Arbor ships with 4 native provider adapters covering major cloud and self-hosted LLM APIs:

| Protocol Family (`protocolFamily`) | Example Providers / Models | Notes |
|---|---|---|
| `openai-responses` | OpenAI Responses API (GPT-5 / o3 and official OpenAI models) | Native adapter with streaming output, reasoning protocol binding, and 429/5xx backoff retries |
| `openai-chat-completions` | OpenAI Chat Completions and compatible endpoints (DeepSeek, Qwen, OpenRouter, self-hosted vLLM / LiteLLM, etc.) | Native adapter with custom `endpoint` and `wireModelName` support |
| `anthropic-messages` | Anthropic Messages API (Claude Sonnet / Opus, etc.) | Native adapter with prompt caching and streaming tool calls |
| `gemini-generate-content` | Google Gemini API (Gemini 2.5 Pro / Flash, etc.) | Native adapter with streaming output and tool schema normalization |

> **Verified vs. Experimental:** In the workbench Settings page, flagship models backed by official L3 qualification evidence are labeled **Verified**. Custom or newly released models that pass live connectivity checks outside the qualified list are labeled **Experimental** and can be used after explicit user confirmation.

---

## 2. Configuration Methods (Recommended Order)

### Option A: Web Workbench Setup Wizard & Settings Page (Recommended)

1. The first time you run `arbor open` without a configured model, the workbench launches the first-run setup wizard automatically.
2. Select a protocol family, enter the model name (plus Base URL for compatible endpoints), and provide your API key.
3. Click **Test Connection**: Arbor runs a real liveness check, saves the configuration and credentials to a private local directory upon success, and hot-reloads into the workbench.
4. At any time afterward, open **Settings → Models** in the workbench to add multiple deployments, switch defaults, or rotate API keys without restarting the daemon.

### Option B: Configuration File (`arbor.config.json`)

Arbor searches for `arbor.config.json` in the following precedence order:

1. Path specified by `$ARBOR_CONFIG`
2. `./arbor.config.json` in the current working directory
3. `~/.config/arbor/arbor.config.json` in the user config directory

Store only a `SecretRef` (environment variable or private file reference) in the config file so plaintext keys are never committed to version control:

```json
{
  "provider": {
    "deploymentId": "anthropic-default",
    "protocolFamily": "anthropic-messages",
    "modelRef": "claude-sonnet-4-5",
    "secret": {
      "kind": "env",
      "ref": "ANTHROPIC_API_KEY"
    }
  }
}
```

Example for an OpenAI-compatible endpoint (DeepSeek, OpenRouter, or a self-hosted gateway):

```json
{
  "provider": {
    "deploymentId": "openai-compat",
    "protocolFamily": "openai-chat-completions",
    "modelRef": "deepseek-chat",
    "endpoint": "https://api.deepseek.com/v1",
    "secret": {
      "kind": "file",
      "ref": "/home/you/.config/arbor/secrets/deepseek.key"
    }
  }
}
```

Supported `secret.kind` modes:

| `kind` | Meaning | Security Guidance |
|---|---|---|
| `"env"` | Reads the API key from the environment variable named by `ref` | Well suited for local shell profiles or systemd `EnvironmentFile` |
| `"file"` | Reads and trims the key from the private file at `ref` (with optional `root`) | Set permissions to `chmod 600` and keep outside project Git repositories |
| `"inline"` | Embedded directly in `value` (still wrapped in the in-process private `SecretStore`, never logged or persisted in event streams) | Restrict to private directories (`0600`) and never commit to Git |

### Option C: Quick Environment Variables

For temporary debugging or containerized runs, you can also configure a model via environment variables:

```bash
export ARBOR_MODEL_BASE_URL="https://api.openai.com/v1"
export ARBOR_MODEL_NAME="gpt-4.1"
export ARBOR_MODEL_API_KEY="sk-..."
# To read the key from a custom environment variable name:
# export ARBOR_MODEL_API_KEY_VAR="MY_CUSTOM_KEY"
```

---

## 3. Verifying Configuration & Troubleshooting

Use the CLI to inspect active model deployments and test live connectivity:

```bash
arbor doctor          # Check config presence and credential readability
arbor models list     # List registered model deployments
arbor models test     # Run a real connectivity probe
```

- **Zero-Leak Credential Handling:** Regardless of configuration method, API keys are wrapped in `SecretMaterial` in memory and redacted to `[REDACTED]` in logs, SQLite event streams, and Attention diagnostics.
- **No Silent Retry Loops:** On authentication failure, quota exhaustion, or sustained provider unavailability, Arbor terminates only the current step, persists a typed terminal failure and user-visible Attention item, and engages the `Work` revision readmission gate so it never burns tokens retrying in the background. After fixing the configuration, explicitly retry the existing `Work`.
- **Optional Web Search (`websearch`):** Arbor does not bundle shared third-party search keys. To enable the built-in `websearch` tool, configure your own search provider API key in Settings (see [`NETWORK_REQUIREMENTS.md`](NETWORK_REQUIREMENTS.md)).
