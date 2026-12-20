# Local Data Backup & Restore (Linux)

This guide covers offline backup, integrity verification, and clean-directory restore for Arbor's SQLite database, durable content blobs, and project directory registry. Backups use SQLite's online backup API to read committed state and acquire Arbor's cross-process maintenance lock to exclude any running daemon. Backup and restore commands never upgrade the database schema and require the current runtime format (Schema `59` for `v1.0.0`).

---

## 1. Creating and Verifying a Backup

Stop the Arbor instance using the target database first. The backup destination path must not exist yet, while its parent directory must already exist:

```bash
arbor stop
arbor backup --to "$HOME/arbor-backup-2026-12-03"
arbor verify-backup --from "$HOME/arbor-backup-2026-12-03"
```

If you launched Arbor with `--data-dir`, pass the same `--data-dir` to `arbor stop` and `arbor backup`; if you used a non-default port, pass that port when stopping. The maintenance lock checks the actual OS file lock held by the database writer rather than trusting PID files alone. If the lock is held, the command fails without overwriting any existing directory. A failed backup directory lacking a valid `backup.json` manifest is incomplete and must not be used—retry into a fresh, non-existent path.

A backup archive includes:

- All projects, Workspaces, Work items, conversations, approvals, verifications, and recovery records in the SQLite database.
- All valid durable content files in the adjacent `.blobs` directory.
- Any legacy temporary-directory content still referenced by historical records (copied read-only without moving originals).
- Project directory registrations stored in the adjacent `.project-directories` directory.

Every archived file records its byte length and SHA-256 digest in `backup.json`. `arbor verify-backup` validates file digests, runs SQLite integrity and foreign-key checks, and confirms that all recognized content references are present. Digests detect corruption or missing files; they do not provide cryptographic signatures or origin attestation.

---

## 2. Restoring to a Clean Directory

Keep the original instance stopped and restore into a new, non-existent data directory:

```bash
arbor restore --from "$HOME/arbor-backup-2026-12-03" \
  --data-dir "$HOME/arbor-restored-2026-12-03"
arbor start --data-dir "$HOME/arbor-restored-2026-12-03"
```

Restore never overwrites or upgrades the original database. Prior worker incarnations and execution leases are invalidated, the lease generation advances, and the next normal startup runs Arbor's standard recovery pipeline. If a restore is interrupted mid-flight, an incomplete marker remains in the target directory and normal startup fails closed rather than opening partial state.

Passing `--data-dir` does not permanently change the launcher's default data directory—continue supplying `--data-dir` whenever you operate on the restored instance. This command is a manual maintenance operation; post-`v1.0.0` automatic pre-migration backups run automatically on version upgrades (retaining the latest 5 backups up to 30 days by default), while scheduled periodic backups remain tracked in GitHub Issues.

---

## 3. Data Stored Outside This Backup

Save the following separately according to your environment:

- **Project source trees & Git state**: Repository working trees, uncommitted edits, Git objects, and worktrees are not included. Project directory registrations store original absolute host paths; if you move projects or restore on another machine, re-bind the real project directories and never run both the original and restored Arbor instances concurrently against the same project files.
- **Model configuration, secrets & sandbox authority**: `arbor.config.json`, API keys, environment variables, and external Linux sandbox authority/audit/qualification files are excluded. On a new host, re-configure a real model provider and run `arbor sandbox setup`; missing authority files never grant implicit permissions.
- **Extension settings**: MCP servers, hooks, plugins, Skills, schedules and notification settings kept in the host configuration directory are not included; copy that directory separately if you rely on them.
- **Custom programmatic `blobRoot`**: This CLI flow targets standard installations using the adjacent `.blobs` directory and is not qualified for custom programmatic `blobRoot` overrides.
- **Previously purged legacy temp blobs & symbolic snapshots**: Content already deleted from legacy temporary directories cannot be regenerated from references, so backups fail closed if referenced bytes are missing. Non-content-addressed symbolic markers in environment snapshots are preserved verbatim in the database and counted in the report without claiming to archive external file bytes.
