# Network Requirements & Controlled Egress Guide

Arbor enforces strict Linux OS sandboxing while supporting real-world networked software development. Rather than exposing a single global "allow network" toggle, Arbor separates network traffic by **initiator**, **destination**, and **credential boundary** under **Linux Workspace Network V2** (see [`docs/decisions/2026-11-29-v1-backend-product-decisions.md`](../decisions/2026-11-29-v1-backend-product-decisions.md) §2 and historical priority context in `git:0a6b0e39:docs/decisions/2026-11-15-workspace-isolation-priority.md`).

---

## 1. Outbound Network Model Overview

Arbor distinguishes four separate network paths so credentials and privileges never bleed across boundaries:

| Traffic Path | Initiator | Destination & Protocol | Boundary & Credential Rules |
|---|---|---|---|
| **Model Provider APIs** | Arbor trusted host daemon (`provider-*` adapters) | Configured LLM endpoints (OpenAI, Anthropic, Gemini, OpenAI-compatible gateways) over HTTPS | Uses dedicated `SecretMaterial` credentials in the host process; sandboxed commands never receive model API keys or inherit host network access |
| **Sandboxed Workspace Commands (`shell`)** | Processes inside a Workspace's Linux `bwrap` sandbox | Public HTTPS (`:443` via standard `CONNECT` with end-to-end client TLS), public package registries on HTTP (`:80`), and same-sandbox loopback | Routed through a per-Workspace Unix domain socket to Arbor's host broker (`network-proxy-broker-v2.ts`); private/loopback/link-local/metadata IPs are blocked |
| **Built-In Web Tools (`fetch`, `websearch`)** | Arbor trusted tool runtime (`net:read` capability) | Public HTTPS/HTTP web pages (`fetch`) and user-configured search APIs (`websearch`) | Decoupled from `shell` outbound write authority; unauthenticated read-only `fetch` re-validates every redirect hop and blocks private/host/`file://` targets; `websearch` requires a user-supplied API key |
| **Local Dev Preview Gateway** | User's host browser | Explicitly mapped port inside a specific Workspace (`127.0.0.1` isolated preview origin) | One-way forwarding for HTTP and HMR WebSockets via `workspace-preview-gateway.ts`; strips Arbor control-plane credentials, binds loopback only, and tears down on stop/revocation |

---

## 2. What Sandboxed Workspaces Can and Cannot Reach (`v1.0.0`)

### Supported Inside a Qualified Linux Sandbox

- **Public HTTPS & Package Registries**: Standard end-to-end TLS `CONNECT` over IPv4/IPv6 (`:443`) and public package-registry HTTP (`:80`) for tools such as `npm`/`pnpm`, `pip`, `cargo`, `go`, `curl`, and `git` over HTTPS. No TLS MITM inspection is used—native client certificate validation stays intact.
- **Same-Sandbox IPC**: Loopback TCP (`127.0.0.1` / `::1`) and path-based Unix domain sockets inside the Workspace's private sandbox directory, enabling local test servers, build daemons, and databases started within the same Workspace to communicate without reaching the host or any other Workspace.
- **Per-Project HTTPS Git Credentials**: Controlled HTTPS credential injection scoped strictly to the configured project and target host.
- **Controlled Local Preview Forwarding**: Explicit mapping of a Workspace's dev-server port to an isolated `127.0.0.1` origin for viewing in your browser.

### Blocked by Default (or Deferred to `v1.1+`)

- **Host Loopback, RFC1918 Private Networks, Link-Local & Cloud Metadata**: Direct access to host services (`127.0.0.1` on the host namespace), LAN/corporate intranet subnets, `169.254.169.254`, and `file://` URLs is blocked fail-closed. Per-project explicit `host:port` allowlisting for host/intranet services is deferred to `v1.1`.
- **Host `~/.ssh` & Raw Git SSH (`:22`)**: Arbor never mounts or forwards your host `$HOME`, `~/.ssh`, or global credential stores into sandboxes. Raw SSH Git tunnels (`:22`) are deferred to `v1.1`.
- **Cross-Workspace Network Interference**: Stopping or revoking one Workspace terminates its sandbox processes and network broker channel without disturbing sibling Workspaces.
- **Agent-Driven Headless Browser & MCP Servers**: Autonomous external web-browsing tools and `stdio`/remote MCP extensions are deferred to `v1.1+`.

---

## 3. Built-In Web Tools (`fetch` and `websearch`) under `net:read`

Arbor's built-in network reading tools operate under `net:read` and are governed independently of `shell` outbound writes:

- **`fetch`**: Performs unauthenticated read-only HTTP/HTTPS requests to public URLs. Every redirect hop is re-validated against SSRF/private-network rules, response size and timeouts are strictly bounded, and fetched content is treated strictly as untrusted data (never as instructions or authority).
- **`websearch`**: Disabled and hidden from the model until you configure your own search provider API key (e.g., Brave or Tavily) in Settings. Arbor does not bundle shared third-party search keys. URLs returned in search results are still subject to full destination validation if subsequently fetched.
- **Permission Modes**: Both `fetch` and `websearch` are read-only and allowed in `Plan`, `Ask`, and `Bypass` modes (subject to Workspace network policy). Outbound mutating `shell` operations (such as `git push`, package publishing, or deployments) remain gated by approval prompts in `Ask` mode and are blocked in `Plan` mode.

---

## 4. Proxy, Firewall & Corporate Environment Requirements

### Upstream HTTP/HTTPS Proxies

If your Linux host requires an upstream proxy to reach the internet:

1. Export standard proxy environment variables (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`) in the environment that starts the Arbor daemon (or in your `systemd --user` unit).
2. For Node.js host tooling, ensure `NODE_USE_ENV_PROXY=1` is set if your environment requires explicit proxy opt-in.
3. Arbor's trusted host broker connects to the upstream proxy on behalf of sandboxed commands—sandboxed processes never receive upstream proxy credentials or arbitrary host-port access.

### Firewall Allowlist Checklist

Ensure the **host machine** running Arbor can make outbound TCP connections to:

- **Your configured LLM provider API endpoints** (for example, `api.openai.com:443`, `api.anthropic.com:443`, `generativelanguage.googleapis.com:443`, or your OpenAI-compatible gateway).
- **Package registries and Git hosts needed by your projects** (for example, `registry.npmjs.org:443`, `pypi.org:443`, `crates.io:443`, `github.com:443`).
- **Your optional search API endpoint** if you enable `websearch`.
- **GitHub Releases (`github.com:443`)** only when running `arbor upgrade` or manually clicking **Check for Updates** in Settings (`v1.0.0` performs zero background telemetry or silent auto-updates).

### Local Workbench Port

- The Arbor daemon and Web UI bind to `127.0.0.1` only (default port `8787`, configurable via `ARBOR_HTTP_PORT`) with `Host` and `Origin` validation enforced on HTTP and WebSocket connections. Do not expose the local control plane directly to untrusted networks.

---

## 5. Failure Handling & Recovery Semantics

- **Automatic Backoff Retries**: Limited strictly to transient model API failures (`429` / `5xx` before external side effects) and idempotent read-only built-in tools (`fetch`, `websearch`).
- **No Silent Replay on `OutcomeUnknown`**: If a networked `shell` command (such as `git push`, `npm publish`, or a remote API call) is interrupted by a crash, timeout, or user stop and enters `OutcomeUnknown`, Arbor never replays it automatically—even in `Bypass` mode. Execution pauses and raises an **Attention** item so you can inspect remote state before deciding how to proceed.

For step-by-step diagnostics when sandboxed commands fail to connect, see [`TROUBLESHOOTING.md`](TROUBLESHOOTING.md#4-network-proxies-https--corporate-networks).
