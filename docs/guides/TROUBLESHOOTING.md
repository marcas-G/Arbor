# Linux Environment Troubleshooting Guide

This guide covers common Linux runtime blockers and step-by-step diagnostics. Before troubleshooting, run the standard health checks:

```bash
arbor doctor
arbor sandbox status
arbor sandbox check
```

---

## 1. Bubblewrap (`bwrap`) & User Namespaces

On qualified Linux hosts, Arbor defaults process execution to `NativeOsSupportedOnly` (`bwrap` + seccomp). If sandbox qualification fails, Arbor fails closed to `Disabled` and never silently falls back to unsandboxed execution.

### Symptom A: `bwrap: command not found` or Missing `bwrap`

Install Bubblewrap and re-initialize the sandbox environment:

```bash
# Ubuntu / Debian
sudo apt-get update && sudo apt-get install -y bubblewrap

# Fedora / RHEL
sudo dnf install -y bubblewrap

# Arch Linux
sudo pacman -S bubblewrap

# Verify and initialize
arbor sandbox check
arbor sandbox setup
```

### Symptom B: `bwrap: setting up uid map: Permission denied` / Ubuntu 24.04 AppArmor Restriction

Ubuntu 23.10+ and 24.04 enable `kernel.apparmor_restrict_unprivileged_userns=1` by default, which blocks unprivileged processes from creating user namespaces.

1. Check the active kernel parameters:
   ```bash
   sysctl kernel.unprivileged_userns_clone kernel.apparmor_restrict_unprivileged_userns 2>/dev/null
   ```
2. If `kernel.unprivileged_userns_clone = 0`, enable unprivileged user namespaces (for example, add `kernel.unprivileged_userns_clone=1` to `/etc/sysctl.d/99-arbor-userns.conf` and run `sudo sysctl --system`).
3. If Ubuntu AppArmor is restricting `bwrap`, enable or configure the system AppArmor profile permitting `/usr/bin/bwrap`, then re-run `arbor sandbox check`.

### Symptom C: Sandbox Authority Directory on `tmpfs` or Overly Broad Permissions

`arbor sandbox setup` requires persistent data and authority directories to reside on a persistent filesystem (`ext4`, `xfs`, `btrfs`, etc.) with owner-only permissions (`0700`).

- Do not point `XDG_DATA_HOME` or `--data-dir` to `/tmp` or another `tmpfs` mount.
- If an earlier installation was interrupted or the `bwrap` binary path changed, force re-qualification:
  ```bash
  arbor sandbox setup --force
  ```

---

## 2. `seccomp` Filters & Nested Container Execution

- Inside Docker, Podman, or restricted CI runners, the default container seccomp profile or missing capabilities can prevent nested `bwrap` and seccomp installation.
- Running Arbor directly on a standard Linux desktop or workstation requires no root privileges. If you must run inside a container, ensure the container permits nested user namespaces as well as `prctl(PR_SET_NO_NEW_PRIVS)` and `seccomp` syscalls.

---

## 3. `systemd --user` & Background Daemon Issues

- When managing the daemon with `systemd --user`, confirm that your login session has an active user systemd instance and intact environment variables:
  ```bash
  systemctl --user status
  loginctl enable-linger "$USER"   # Optional: keep user services alive after SSH/desktop logout
  ```
- **Runtime Context Coherence:** The database (`ARBOR_DB`), data/authority root (`ARBOR_DATA_DIR` / `XDG_DATA_HOME`), project root, and model configuration form one cohesive runtime context. **Never override `ARBOR_DB` alone**—if `ARBOR_DATA_DIR` and `ARBOR_DB` disagree, the CLI fails closed with exit code `5`.
- For routine operation, use `arbor start`, `arbor stop`, and `arbor open` with consistent `--data-dir` flags.

---

## 4. Network Proxies, HTTPS & Corporate Networks

- Arbor uses **Linux Workspace Network V2**: sandboxed commands cannot reach the host network or private subnets directly. Public HTTPS/HTTP egress is bridged through the trusted host proxy broker, which automatically chains to host upstream proxy variables (`HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`).
- If `npm install`, `pip`, `curl`, or `git fetch` fails inside a sandbox:
  1. Confirm the host itself can reach the public endpoint.
  2. Verify whether host proxy variables point to a loopback-only proxy and review [`NETWORK_REQUIREMENTS.md`](NETWORK_REQUIREMENTS.md).
  3. Confirm the target is not a policy-blocked host loopback, private/link-local subnet, metadata endpoint, or `file://` URL.
  4. For private Git repositories, configure per-project HTTPS Git credentials rather than relying on host `~/.ssh` (`v1.0.0` does not forward host SSH keys or raw `:22` traffic).

---

## 5. Port Conflicts & Bind Failures

- The local workbench and HTTP API bind to `127.0.0.1` by default. If startup fails with `EADDRINUSE`:
  ```bash
  # Identify the process holding the port
  ss -tlnp | grep 8787
  # Start on an alternate local port
  ARBOR_HTTP_PORT=8899 arbor start
  ```
- When stopping an instance started on a non-default port, pass the same port environment variable or `--data-dir`.

---

## 6. Database Locks & Crash Recovery

- If `arbor backup`, `arbor restore`, or startup reports that the database writer lock is held:
  1. Run `arbor stop` first (with the same `--data-dir` used at startup).
  2. Arbor's cross-process maintenance lock uses real OS file locks rather than trusting PID files alone. If a stale daemon process is still exiting, wait for it to terminate before retrying.
- After an unexpected daemon crash and restart:
  - Arbor runs automatic crash recovery and reclaims expired execution leases.
  - If a crash interrupted a `shell` command or other potentially mutating external action, Arbor marks it `OutcomeUnknown` and raises an **Attention** item instead of replaying it silently. Verify external state in the workbench before deciding whether to continue or retry.
- For offline backup, verification, and clean-directory restore steps, see [`BACKUP_RESTORE.md`](BACKUP_RESTORE.md).
