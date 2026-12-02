# Decision Record — Batch 3: MCP Ecosystem, Plugins, Deterministic Hooks, Code Intelligence & PTY

- **Date**: 2026-12-03
- **Status**: ACCEPTED_AND_APPLIED
- **Milestone**: Milestone #6 (`Batch 3: MCP Ecosystem, Hooks, Code Intelligence & PTY`)
- **Tracked Issues**: `#214`, `#215`, `#216`, `#94`
- **Owner Authorization**: User (`marcas-G`) explicitly authorized full implementation of all four capability batches (`/goal 完成四个batch 所有任务`).

## Decision

1. **MCP Client, Plugin Bundles & Dynamic `ProjectToolRegistry` Binding (`#214`, `#94`)**:
   - Introduce a JSON-RPC 2.0 MCP client supporting Streamable HTTP/SSE (`fetch`) and sandboxed `stdio` framing routed exclusively through `SandboxProcessRunner` (never direct `node:child_process`).
   - Support MCP `initialize`, `tools/list`, `tools/call`, `resources/list`, `resources/read`, `prompts/list`, `prompts/get`, and OAuth 2.1 PKCE token exchange.
   - Classify discovered MCP tools into Arbor `SideEffectSemantics` (`ReadOnly` vs `NonIdempotent`) and bind them into `ProjectToolRegistry` with explicit capability metadata and workspace permission-mode (`Plan`/`Ask`/`Bypass`) gating, closing `#94`.
   - Support atomic Plugin Bundles (`arbor-plugin.json` in `.arbor/plugins/*` and `~/.arbor/plugins/*`) packaging Skills, Subagent Profiles, Hooks, and MCP server definitions.
2. **Deterministic Lifecycle Hooks (`#215`)**:
   - Support declarative workspace/global hooks (`.arbor/hooks.json`) on `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PreCompact`, `PreClaimCompletion`, and `OnStop`.
   - Enforce the deterministic exit-code contract (`0` = allow/continue, `2` = block and feed `stderr` back to the model as structured feedback) via `SandboxProcessRunner` or opt-in HTTP webhook.
3. **Code Intelligence (AST Repo Map & LSP), Enhanced `grep@1`, `multi_edit@1`, Background Processes & Interactive Web Terminal (`#216`)**:
   - Add atomic `multi_edit@1` (`["fs:write"]`, `Idempotent`) as the 14th built-in tool for multi-hunk single-file transactional edits with full rollback on any failed hunk.
   - Extend `grep@1` with backward-compatible optional `beforeContext`, `afterContext`, `includeGlobs`, and `respectGitignore`.
   - Add pure-TypeScript AST/symbol Repo Map indexer and LSP JSON-RPC `Content-Length` client session (`packages/tool-runtime/src/code-intelligence.ts`) with zero direct subprocess imports.
   - Add managed workspace background process & terminal session manager (`apps/single-workspace/src/runtime/background-process-manager.ts`) routed through sandboxed execution and automatically cleaned up on workspace stop.
   - Expose governed host/workspace routes (`/host-config/mcp`, `/host-config/plugins`, `/host-config/hooks`, `/host-workspace/code-intelligence`, `/host-workspace/background-processes`, `/host-workspace/terminal` and `/api/v1/*` bindings) and corresponding Web Workbench settings/terminal panels.
