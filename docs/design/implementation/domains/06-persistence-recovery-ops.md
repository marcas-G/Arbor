# Domain Contract 06 — Single-Node SQLite Persistence, Recovery & Release Ops

**Version:** 2.0
**Owner:** `03-detailed-implementation-design.md` §5.1, §7
**Replaces historical fragments:** `P1/03..06`, `P2/03..06`, `P4/06..07`, `P9/01..07`, `P12/03..06`, `P12/08`, `P12/14`

---

## 1. Single-Node SQLite Baseline & Runtime Context

1. **Unified `${ARBOR_DATA_DIR}` Context**:
   - `arbor.db`, `.blobs/`, `sandbox-authority/`, `workspaces/`, `verification-runs/`, and `backups/` MUST derive from the same explicit runtime context (`0700` directory permissions; `0600` secret/db files). Production never uses `/tmp` for persistent blobs or verification copies, and never falls back silently to `~/.local/share` when an explicit context is set.
2. **Single-Writer Permit (Retiring Distributed Worker Assumptions)**:
   - Arbor `v1.0.0` runs as a single local daemon holding an exclusive writer permit verified via PID + Linux `/proc/<pid>/stat` start-time ticks.
   - Speculative distributed multi-node worker RPC (`remote-worker-mediation`) and cross-database migration sidecar block-report stores are retired from active architecture.
3. **Public Schema Lineage (`arbor_release_lineage`)**:
   - Schema **59** establishes the `v1.0.0` public release baseline recorded in `arbor_release_lineage`.
   - Unreleased pre-1.0 development schemas (1–58) are historical artifacts and are not part of the public user auto-upgrade contract.

---

## 2. Deterministic Crash Recovery, `OutcomeUnknown` & Sealed Records

1. **Startup Recovery Sweep**:
   - Runs inside an exclusive transaction before the scheduler loop starts:
     - Settles interrupted pre-effect model turns cleanly;
     - Marks any in-flight `shell@3` (`NonIdempotent`) invocation whose external completion cannot be proven as **`OutcomeUnknown`**, creating a durable `OutcomeUnknownBlocked` `Attention` item;
     - Cleans stale `verification-runs/<verId>` directories of interrupted `IndependentVerifier` episodes and re-queues them automatically (up to retry cap).
2. **Human Disposition for `OutcomeUnknown` (`ResolveOutcomeUnknownAction`)**:
   - Even when Workspace mode is `Bypass`, runtime **never** replays `OutcomeUnknown` shell commands automatically;
   - Local authenticated human explicitly chooses `MarkCompleted`, `Abandon`, or `ReExecute` with durable audit provenance.
3. **Fail-Closed Historical Sealing (`SealedReadOnly`)**:
   - Historical `Work` rows with corrupt state, missing critical blobs, or unprovable lineage remain fail-closed (`work/sealed-read-only`) and expose `CreateReplacementWork` (`replacedSealedWorkId`) to start a clean successor task without inheriting dangling side effects.

---

## 3. Pre-Migration Auto-Backup, Upgrade & Packaging

1. **Automatic Consistent Backup Before Migration**:
   - Whenever daemon startup or `arbor upgrade` detects a lower public `arbor_release_lineage` version, before executing any DDL it checkpoints WAL (`PRAGMA wal_checkpoint(TRUNCATE)`) and copies `arbor.db`, `.blobs/`, and directory bindings into `${ARBOR_DATA_DIR}/backups/auto-<timestamp>-from-v<old>/` with per-file SHA-256 verification.
   - Retention keeps the **5 most recent auto-backups within 30 days** (FIFO); manual backups (`arbor backup --to`) are never auto-pruned.
   - Any SQL or post-migration foreign-key/integrity failure aborts without modifying the original database and surfaces structured recovery instructions.
2. **Linux Self-Contained Release Deliverables**:
   - Ships self-contained `Linux x64` and `Linux arm64` `tar.gz` archives (bundled pinned Node 24 runtime, built Web assets, MIT + third-party licenses, `release-manifest.json` with commit SHA and SHA-256, zero test/fake leakage) plus `install.sh` chaining `arbor install-environment`.
   - Zero background telemetry, zero silent auto-update, and bilingual (`zh-CN` / `en`) CLI diagnostics (`arbor status`, `arbor doctor`, `arbor upgrade`, `arbor backup`, `arbor restore`).
