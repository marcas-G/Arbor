# Network Guide

This guide explains what an Arbor workspace can reach on the network, how to change it, and what the host running Arbor needs. It covers the released behavior (`v3.2.0`) and marks the changes planned by the v4.0 design. For the exact status of each planned item, see [`docs/CURRENT_STATE.md`](../CURRENT_STATE.md) §4.1.

---

## 1. Who Talks to the Network

Arbor separates network traffic by who starts it, so credentials never cross boundaries:

| Path | Started by | Destination | Rules |
|---|---|---|---|
| **Model provider calls** | Arbor daemon (host side) | Your configured model endpoints | API keys stay in the daemon; sandboxed commands never see them |
| **Workspace commands** (`shell`, background processes, browser automation, stdio MCP servers, command hooks) | Processes inside the workspace's `bwrap` sandbox | Depends on the workspace network mode (§2) | Credentials and Arbor's own environment variables never enter the sandbox |
| **Built-in web tools** (`fetch`, `websearch`) | Arbor daemon on the model's behalf | Public web pages; your configured search service | `fetch` blocks local, private and metadata addresses and re-checks every redirect; `websearch` only talks to the search service you configured |
| **Daemon-sent requests you configured** (notification webhooks, webhook hooks, remote MCP servers, Pull Request creation) | Arbor daemon | Addresses you entered in Settings | See §5 |
| **Local dev preview** | Your browser | A port you explicitly map from one workspace | Loopback only, isolated origin, control-plane credentials stripped |

---

## 2. Workspace Network Modes

| Mode | What the sandbox can reach |
|---|---|
| **`Disabled`** | Nothing outside the sandbox. Loopback inside the same sandbox still works. |
| **`Restricted`** | Public HTTPS (`:443`) to explicitly allowlisted `destinations` only, through Arbor's proxy (non-allowlisted hosts and plaintext HTTP `:80` are blocked). Host loopback, private ranges (RFC1918, CGNAT, IPv6 ULA), link-local and cloud metadata addresses are blocked; DNS answers are re-checked on every connection. Loopback and Unix sockets inside the same sandbox still work. |
| **`Enabled`** | The host network directly: host services and your LAN are reachable. When a host SSH agent is available it is forwarded, and `~/.ssh/known_hosts` is mounted read-only. Private keys are never mounted. |

**Default today (`v3.2.0`):** new workspaces start in `Enabled`.

**Planned in v4.0:**

- New workspaces start in `Restricted`.
- `Restricted` uses an HTTPS-only (`:443`, plaintext HTTP `:80` blocked) domain list. Common package registries and code hosts (npm, PyPI, crates.io, Go modules, Maven/Gradle, RubyGems, Packagist, NuGet, GitHub, GitLab, Bitbucket) work out of the box.
  - In `Ask` mode, a new domain pauses the command and shows an approval card; you can allow it once or remember it for the workspace. Unanswered requests fail after a timeout.
  - In `Plan` mode, new domains need approval too.
  - In `Bypass` mode, any public domain is allowed.
  - `git push` over HTTPS needs approval in `Ask` mode.
- Host network (`Enabled`) and SSH agent forwarding become separate **grants** that you give per workspace. A parent workspace can pass a grant it already holds down to its children, never more.
- `fetch` follows the same domain list and the same per-mode rules.

You change a workspace's mode and grants in its permission panel. A child workspace can never have a wider network than its parent, and a revocation you make stays in force until you reverse it.

---

## 3. Inside the Sandbox

- **Package managers and Git over HTTPS** (`npm`/`pnpm`, `pip`, `cargo`, `go`, `curl`, `git`) work through the proxy with normal TLS. Arbor does not inspect or re-sign TLS.
- **Per-project HTTPS Git credentials** are injected only for the configured project and host.
- **Local test servers, databases and build daemons** started inside the same workspace can talk to each other over loopback and sandbox-private Unix sockets. They cannot reach other workspaces or the host.
- **Raw SSH (`:22`)** works only in `Enabled` mode.
- **The Arbor control plane is never reachable from a sandbox.** It listens on host loopback and requires a per-launch access token.

---

## 4. Built-In Web Tools

- **`fetch`** makes read-only, unauthenticated GET requests to public URLs, with size and time limits. Fetched content is treated as untrusted data, never as instructions.
- **`websearch`** stays hidden until you configure your own search provider key in Settings. Arbor ships no shared search key. URLs found by search get no special treatment when fetched later.
- Mutating network actions from commands (`git push`, publishing packages, deployments) pause for approval in `Ask` mode and are blocked in `Plan` mode.

---

## 5. Addresses You Configure in Settings

Notification webhooks, webhook hooks, remote MCP servers and model endpoints are addresses that only you can enter.

- **Released behavior:** each feature checks addresses differently. Model endpoints accept HTTPS or loopback. Notification webhooks accept HTTPS or `http://localhost`. Webhook hooks and remote MCP servers reject loopback and private addresses.
- **Planned in v4.0:** one rule based on where the address comes from:
  - Addresses you enter in your user settings may point to the public internet, to this machine, or to your LAN (for example a local MCP server or a self-hosted notification service). Settings label local and LAN addresses.
  - Addresses supplied by a repository's own configuration (for example `.arbor/mcp.json`) must be public, even after you trust the directory.
  - Cloud metadata and link-local addresses are always blocked.

---

## 6. Host Requirements

### Upstream proxy

If your host needs an upstream proxy to reach the internet:

1. Export `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` in the environment that starts the Arbor daemon (or in your `systemd --user` unit).
2. Set `NODE_USE_ENV_PROXY=1` if your Node.js environment needs explicit proxy opt-in.
3. Arbor's proxy connects upstream on behalf of sandboxed commands. Sandboxed processes never receive upstream proxy credentials.

### Firewall allowlist

The host running Arbor needs outbound access to:

- your model provider endpoints (for example `api.openai.com:443`, `api.anthropic.com:443`, `generativelanguage.googleapis.com:443`);
- the package registries and Git hosts your projects use;
- your search service, if you enable `websearch`;
- `github.com:443`, only when you run `arbor upgrade` or click **Check for Updates**. Arbor sends no telemetry and never updates itself silently.

### Local workbench port

The daemon and Web UI bind to `127.0.0.1` only (default port `8787`, set with `ARBOR_HTTP_PORT`). Do not expose the control plane to untrusted networks.

---

## 7. Failures and Recovery

- **Automatic retries** are limited to transient model API failures before any side effect, and to the read-only `fetch` and `websearch` tools.
- **No silent replay:** if a networked command (`git push`, `npm publish`, a remote API call) is interrupted and its outcome is unknown, Arbor never replays it automatically, even in `Bypass` mode. It pauses and asks you to check the remote state first.

For connection problems inside sandboxes, see [`TROUBLESHOOTING.md`](TROUBLESHOOTING.md#4-network-proxies-https--corporate-networks).
