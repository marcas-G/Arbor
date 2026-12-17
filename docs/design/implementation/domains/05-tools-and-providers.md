# Domain Contract 05 — Strong-Schema Tools, Deterministic Operators & Three Native Providers

**Version:** 3.1
**Owner:** `03-detailed-implementation-design.md` §4.2, §6.2
**Replaces historical fragments:** `P3/01`, `P3/06`, `P4/01..02`, `P4/08`, `P12/01`, `P12/07`, `P12/12`, `P16-provider-extension/*`

---

## 1. Closed Model-Visible Tool Catalog (`GAP-TOOL-01` Closed)

1. **Invariant — Visible Implies Fully Executable**:
   - `ToolCatalogPortLive` exposes built-in tools plus committed `ProjectToolRegistry` tools (including authorized MCP server tools) that possess complete capability metadata, `AuthorityResolver` rules, and registered production `ToolExecutor` implementations.
   - Dynamic custom project tools without persistent execution-authority bindings are **never** unioned into `visibleRefs()`.
2. **Strong-Schema Built-in Tools, Kernel Operators & MCP / Hook / Code Intelligence Extensions**:
   - **Planner Control, Verification & Memory Tools**: `dispatch_executor` (modes `WarmMain | ParallelReadOnly | PureExtract`, optional `reset_executor`, wired `dst`/`inputs`/`after`), **`verify`** (4th Semantic-CPU Independent Verifier core: `target: "self" | wref_child`, `tier: "fast" | "standard"`, optional `focusChecks[]`; kernel-injected authoritative original goal + `changesetDigest` deduplication + direct structured receipt), `mem` (`LOAD | STORE | INVALIDATE` session `WorkingNotes`, key `local_plan` absorbing `update_plan`), `workspace_memory_read` (read-only access to `${ARBOR_DATA_DIR}/workspace-memory/<wsId>/` topic files), `wait_external` (silent suspension awaiting child/external completion), plus strong-schema organizational controls (`propose_workspace`, `guide_child`, `assign_work`, `review_delivery`, `merge_child`, `cancel_child_work`, `list_workspaces`, `read_workspace`, `allocate_workspace_sandbox`, `ask_question`, `claim_completion`, child-only `escalate`). **Live mid-task `memory_write` is retired.**
   - **Executor Read-Only Local (`["fs:read"]`, `ReadOnly`)**: `read@2`, `list@2`, `glob@1`, `grep@1` (with optional `beforeContext`, `afterContext`, `includeGlobs`, `.gitignore` filtering), `load_skill@1`, `read_artifact@1`, `read_blob@1` (bounded byte-sliced retrieval of offloaded `.blobs` handles by `blobId`), `code_intelligence@1`, `workspace_memory_read`.
   - **Deterministic 0-AI Operators & Producer Self-Checks**:
     - `transform` (`ReadOnly`, `Plan` allowed, 0 LLM, 0 external IO): 6 streaming-safe bounded pure operators (`slice`, `grep`, `jq`, `diff`, `template`, `stats`; `16 MiB` input cap, `5_000 ms` timeout, linear safe regex) supporting direct `blobId` / `$reg` operand hydration;
     - `assert` (Layer-1 Producer self-check — never writes `Verification` rows or replaces `IndependentVerifier`): pure static register checkers (`requiresShellExec: false`, `ReadOnly`, `Plan` allowed) and command-based checkers (`requiresShellExec: true`, delegated through `ToolRuntimePort.invoke("shell@3", ...)` with automatic default `cwd: { mount: "workspace", path: "." }`, Full Fence `BARRIER` + `non_idempotent = 1`, forbidden in `Plan`).
   - **Sandboxed Long-Running Background Processes (`background_process@1`, `["shell:exec"]`)**: Supports `start`, `list`, `status`, `logs`, `stop` with live incremental stdout/stderr tail streaming while running (`onOutputChunk`), tiered background command timeout budgets (`15m` wall / `10m` CPU for explicit background tasks), and automatic `P2` completion IRQ emission upon exit.
   - **Idempotent Local Write (`["fs:write"]`, `Idempotent`, Full Fence `BARRIER`)**: `write@1`, `edit@1`, `multi_edit@1` (atomic multi-hunk single-file replacement with all-or-nothing rollback), `patch@2`, `delete@1` (protects workspace root and `.git`), `move@1` (validates both source and destination).
   - **4 KiB Blob Offload & Single-Pass Binding**: All tool/Executor/IRQ payloads `> 4_096` bytes offload to `${ARBOR_DATA_DIR}/.blobs` with transactional `cpu_blob_pins` and pure deterministic previews (`<= 400` chars). Explicit `$name` (whole-value typed replacement) and `{{name}}` (single-pass non-recursive string interpolation) bind prior register handles before risk classification and execution.
   - **MCP Ecosystem & Plugin Bundles (`ProjectToolRegistry`)**: Streamable HTTP/SSE and `SandboxProcessRunner`-confined `stdio` MCP servers (with OAuth 2.1 PKCE) expose tools classified into `ReadOnly`/`NonIdempotent` under `Plan`/`Ask`/`Bypass` gating, alongside atomic `arbor-plugin.json` bundles (Skills + Agents + Hooks + MCP).
   - **Deterministic Lifecycle Hooks**: Declarative `.arbor/hooks.json` hooks on `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PreCompact`, `PreClaimCompletion`, and `OnStop` execute with exit-code contract `0` (allow) / `2` (block with stderr fed to model).
   - **First-Class Workspace Trust (`TrustedProjectDirectories`)**: Repository `.arbor/rules/*.md` and workspace customization loading fail closed unless the canonical workspace root is explicitly trusted in the persisted `${ARBOR_DATA_DIR}/trusted-workspaces.json` (`0600`, `O_NOFOLLOW`) registry, managed via `/api/v1/settings/trusted-directories` and Web Studio Settings with a sensitive host-directory denylist (`/etc`, `/proc`, `/sys`, `/dev`, `/boot`, `/root`, `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.kube`, `~/.config/gcloud`, `${ARBOR_DATA_DIR}`, and `/`).
   - **Code Intelligence & Browser Automation**: AST/symbol Repo Map indexing, LSP JSON-RPC `Content-Length` client protocol, and SSRF-guarded Chrome DevTools Protocol (CDP) browser automation operate without bypassing sandbox process boundaries.
   - **Role-Based Model Routing & Local Discovery**: Host configuration supports optional per-role model binding (`Planner`, `Executor`, `Dreaming`, `Compaction`, `IndependentVerifier`; all default to the single workspace default deployment when unconfigured), `apiKeyHelper` metadata, and local Ollama (`/api/tags`) model auto-discovery.
   - **Sandboxed Process (`["shell:exec"]`, `NonIdempotent`, Full Fence `BARRIER`)**: `shell@3`.
     - Exports `ShellRiskClassifierPort` cleanly from `packages/tool-runtime` (preserving `tool-runtime !-> application`).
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

## 2. Three Active Native Provider Adapters, Protocol Extensions & Hot Management

1. **Production Adapter Matrix (Retiring Legacy Chat Completions)**:
   - `@arbor/provider-openai-responses` (OpenAI Responses native API — OpenAI, DeepSeek, xAI Grok, Volcengine Ark, Azure AI Foundry, vLLM; maps `promptCacheKey` and `responseSchemaJson` → `text.format: { type: "json_schema", strict: true, ... }`);
   - `@arbor/provider-anthropic` (Anthropic Messages native API — Claude, DeepSeek, Qwen, GLM, Kimi, MiniMax, OpenRouter; centralized `<= 4` `cache_control: { type: "ephemeral" }` allocator covering `tools[last]`, `system[0]`, Seg 2 `cacheBreakpoint: true`, and `messages[last]`);
   - `@arbor/provider-gemini` (Google Gemini `generateContent` native API; stable prefix implicit/explicit caching and `responseSchemaJson` → `generationConfig.responseMimeType` + `responseSchema`).
   - `PortableModelRequestV2` adds optional vendor-neutral fields `cacheBreakpoint?: true`, `responseSchemaJson?: string`, and `toolChoice?: "auto" | "none"`.
   - All three active native adapters lower materialized `AttachmentRef` images (`image/png`, `image/jpeg`, `image/webp`, `image/gif`) and PDF documents (`application/pdf`) into protocol-native multimodal blocks while failing closed on unmaterialized references; `read@2` decodes `.ipynb` notebooks structurally and returns bounded metadata for binary media.
   - Legacy `@arbor/provider-openai` (Chat Completions), `@arbor/provider-fake`, `@arbor/provider-testecho`, `"model-fake"`, and `TrustedLocalProcessPortLive` are strictly excluded from production dependencies and release artifacts.
2. **Hot-Switch Lifecycle & Qualification Badges**:
   - First-run `ModelSetupGate` blocks work admission (`503 model/configuration-required`) until a real deployment passes live connectivity verification.
   - Post-setup `/api/v1/settings/models` supports adding/editing/switching deployments and rotating API keys (`0600` atomic write + `fsync`, zero plaintext echo) with **in-process hot reload** taking effect on the next `ProviderTurn`.
   - Deployments matching `qualified-models.manifest.json` report `Verified`; custom/unlisted deployments passing live connectivity report `Experimental` and run upon explicit user confirmation.
3. **Transient Retry Envelope & Breaker-Coordinated Recovery**:
   - Automatic exponential backoff retry (`1s` base, `2x` jitter, capped at `30s`, up to `4` attempts) applies to (a) pre-side-effect model HTTP `429`/5xx/network blips, connect/first-event/stream-idle timeouts, and pre-commit stream drops, and (b) `ReadOnly` `fetch@1`/`websearch@1` timeouts.
   - Across executions, `ProviderDeploymentBreaker` and bounded exponential cooldown retries govern transient failures in both Conversation and Work scheduling; only terminal auth/request/config errors or exhausted retry budgets record a fail-closed `ReadmissionHold` recoverable in-place via `RetryWorkExecution`.
