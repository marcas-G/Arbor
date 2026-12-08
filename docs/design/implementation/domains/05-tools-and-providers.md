# Domain Contract 05 — Built-in 12 Tools & Native Provider Matrix

**Version:** 2.0
**Owner:** `03-detailed-implementation-design.md` §4.2, §6.2
**Replaces historical fragments:** `P3/01`, `P3/06`, `P4/01..02`, `P4/08`, `P12/01`, `P12/07`, `P12/12`, `P16-provider-extension/*`

---

## 1. Closed Model-Visible Tool Catalog (`GAP-TOOL-01` Closed)

1. **Invariant — Visible Implies Fully Executable**:
   - `ToolCatalogPortLive` exposes built-in tools plus committed `ProjectToolRegistry` tools (including authorized MCP server tools) that possess complete capability metadata, `AuthorityResolver` rules, and registered production `ToolExecutor` implementations.
   - Dynamic custom project tools without persistent execution-authority bindings are **never** unioned into `visibleRefs()`.
2. **14 Production Built-in Tools & MCP / Hook / Code Intelligence Extensions**:
   - **Read-Only Local (`["fs:read"]`, `ReadOnly`)**: `read@2`, `list@2`, `glob@1`, `grep@1` (with optional `beforeContext`, `afterContext`, `includeGlobs`, `.gitignore` filtering), `load_skill@1` (progressive disclosure of discovered `SKILL.md` bodies and references confined to the skill directory).
   - **Idempotent Local Write (`["fs:write"]`, `Idempotent`)**: `write@1`, `edit@1`, `multi_edit@1` (atomic multi-hunk single-file replacement with all-or-nothing rollback), `patch@2`, `delete@1` (protects workspace root and `.git`), `move@1` (validates both source and destination).
   - **MCP Ecosystem & Plugin Bundles (`ProjectToolRegistry`)**: Streamable HTTP/SSE and `SandboxProcessRunner`-confined `stdio` MCP servers (with OAuth 2.1 PKCE) expose tools classified into `ReadOnly`/`NonIdempotent` under `Plan`/`Ask`/`Bypass` gating, alongside atomic `arbor-plugin.json` bundles (Skills + Agents + Hooks + MCP).
   - **Deterministic Lifecycle Hooks**: Declarative `.arbor/hooks.json` hooks on `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PreCompact`, `PreClaimCompletion`, and `OnStop` execute with exit-code contract `0` (allow) / `2` (block with stderr fed to model).
   - **First-Class Workspace Trust (`TrustedProjectDirectories`)**: Repository `.arbor/rules/*.md` and workspace customization loading fail closed unless the canonical workspace root is explicitly trusted in the persisted `${ARBOR_DATA_DIR}/trusted-workspaces.json` (`0600`, `O_NOFOLLOW`) registry, managed via `/api/v1/settings/trusted-directories` and Web Studio Settings with a sensitive host-directory denylist (`/etc`, `/proc`, `/sys`, `/dev`, `/boot`, `/root`, `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.kube`, `~/.config/gcloud`, `${ARBOR_DATA_DIR}`, and `/`).
   - **Code Intelligence & Browser Automation**: AST/symbol Repo Map indexing, LSP JSON-RPC `Content-Length` client protocol, and SSRF-guarded Chrome DevTools Protocol (CDP) browser automation operate without bypassing sandbox process boundaries.
   - **Role-Based Model Routing & Local Discovery**: Host configuration supports per-role model binding (`Planning`, `Execution`, `Subagent`, `Compaction`, `IndependentVerifier`), `apiKeyHelper` metadata, and local Ollama (`/api/tags`) model auto-discovery.
   - **Sandboxed Process (`["shell:exec"]`, `NonIdempotent`)**: `shell@3`.
     - Result schema:
       ```json
       {
         "type": "object",
         "required": ["exitCode", "stdout", "stderr", "stdoutRef", "stderrRef", "truncated"],
         "properties": {
           "exitCode": { "type": "integer" },
           "stdout": { "type": "string" },
           "stderr": { "type": "string" },
           "stdoutRef": { "type": "string" },
           "stderrRef": { "type": "string" },
           "truncated": { "type": "boolean" }
         }
       }
       ```
     - Timeout or crash after spawn settles as `OutcomeUnknown` and **never** auto-replays silently.
   - **Host-Trusted Read-Only Web (`["net:read"]`, `ReadOnly`)**:
     - `fetch@1`: unauthenticated HTTP/HTTPS GET, per-hop DNS/IP re-validation against private/loopback/link-local/metadata deny-set, 2 MiB / 30s hard limits, tagged `ExternalUntrustedWebContent`;
     - `websearch@1`: hidden when user search API key is unconfigured; records provider and source URLs; returned URLs receive zero exemption during subsequent `fetch@1`.

---

## 2. Four Native Provider Adapters & Hot Management

1. **Production Adapter Matrix**:
   - `@arbor/provider-openai` (OpenAI Chat Completions SSE & compatible endpoints: DeepSeek, Qwen, OpenRouter, local vLLM/Ollama);
   - `@arbor/provider-openai-responses` (OpenAI Responses native API);
   - `@arbor/provider-anthropic` (Anthropic Messages native API);
   - `@arbor/provider-gemini` (Google Gemini `generateContent` native API).
   - All four native adapters lower materialized `AttachmentRef` images (`image/png`, `image/jpeg`, `image/webp`, `image/gif`) and PDF documents (`application/pdf`) into protocol-native multimodal blocks while failing closed on unmaterialized references; `read@2` decodes `.ipynb` notebooks structurally and returns bounded metadata for binary media.
   - `@arbor/provider-fake`, `@arbor/provider-testecho`, `"model-fake"`, and `TrustedLocalProcessPortLive` are strictly excluded from production dependencies and release artifacts.
2. **Hot-Switch Lifecycle & Qualification Badges**:
   - First-run `ModelSetupGate` blocks work admission (`503 model/configuration-required`) until a real deployment passes live connectivity verification.
   - Post-setup `/api/v1/settings/models` supports adding/editing/switching deployments and rotating API keys (`0600` atomic write + `fsync`, zero plaintext echo) with **in-process hot reload** taking effect on the next `ProviderTurn`.
   - Deployments matching `qualified-models.manifest.json` report `Verified`; custom/unlisted deployments passing live connectivity report `Experimental` and run upon explicit user confirmation.
3. **Transient Retry Envelope**:
   - Automatic exponential backoff retry applies **only** to (a) pre-side-effect model HTTP `429`/5xx/network blips and (b) `ReadOnly` `fetch@1`/`websearch@1` timeouts. Exhausted model retries record a terminal failure + `ReadmissionHold` recoverable in-place via `RetryWorkExecution`.
