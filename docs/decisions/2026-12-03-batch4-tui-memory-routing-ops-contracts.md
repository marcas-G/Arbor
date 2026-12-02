# Decision Record — Batch 4: TUI/CLI, Global Search, Checkpoints, Memory, Routing, Browser CDP, Cron/PR & Evals

- **Date**: 2026-12-03
- **Status**: ACCEPTED_AND_APPLIED
- **Milestone**: Milestone #7 (`Batch 4: Terminal TUI, Memory, Browser, PR Ops & Evals`)
- **Tracked Issues**: `#217`, `#218`
- **Owner Authorization**: User (`marcas-G`) explicitly authorized full implementation of all four capability batches (`/goal 完成四个batch 所有任务`).

## Decision

1. **Terminal TUI, Headless CLI (`arbor run`), Global Search (`Cmd+K`), `/undo` Checkpoints & IDE Bridge (`#217`)**:
   - Lift the legacy `search.ts` out-of-v1 deferral and provide a governed read-only SQLite global search across projects, workspaces, works, messages, and governance decisions exposed via `/host-workspace/global-search` and `/api/v1/global-search` with a Web `Cmd/Ctrl + K` Command Palette.
   - Provide a headless non-interactive CLI (`arbor run "<prompt>" --json`) and ANSI interactive TUI (`arbor tui`) driving Arbor's canonical transport APIs.
   - Add step-level workspace file/session Checkpoint management supporting `/undo` restore and conversation branching, plus an IDE companion bridge endpoint (`/host-workspace/ide-bridge`).
2. **Project Auto-Memory (`/learn`), Config Migration, Role-Based Model Routing, Ollama Discovery, Browser CDP, Git/PR, Cron Schedules, Best-of-N Arena & Eval Harness (`#218`)**:
   - Persist project-scoped memory entries (`.arbor/memory.json` + `.arbor/MEMORY.md`) compiled as advisory context (`A5`), plus one-click migration from `.claude/`, `.cursor/`, and `.codex/` configs.
   - Support per-role model routing (`Planning`, `Execution`, `Subagent`, `Compaction`, `IndependentVerifier`), local Ollama `/api/tags` model auto-discovery, and `apiKeyHelper` secret metadata.
   - Add a sandbox-safe Chrome DevTools Protocol (CDP) browser automation client (`packages/tool-runtime/src/browser-automation.ts`, zero direct `node:child_process`, SSRF-guarded navigation).
   - Add standard 5-field Cron Work scheduling, GitHub REST PR creation/status workflows, Best-of-N parallel candidate comparison scoring, Web `ModelContextManifest` Prompt Inspector, and a real-task benchmark Eval Harness runner (`packages/model-context/src/eval-runner.ts`).
