import type { SandboxNetworkMode } from "./sandbox-policy.js";
import type { WorkspacePermissionMode } from "./workspace-permission-mode.js";

/** Maximum wait time for an interactive Domain approval (domains/03 §3.3, 03 §10). */
export const DOMAIN_APPROVAL_TIMEOUT_MS = 300_000;

/**
 * Initial v4.0 preset domain allowlist for `Restricted` mode (`domains/03 §3.3`).
 * Exact hostnames or `*.` subdomain wildcards; HTTPS `:443` only (R5).
 */
export const CONTROLLED_NETWORK_PRESET_DOMAINS: ReadonlyArray<string> =
  Object.freeze([
    // JavaScript
    "registry.npmjs.org",
    "registry.yarnpkg.com",
    // Python
    "pypi.org",
    "files.pythonhosted.org",
    // Rust
    "crates.io",
    "index.crates.io",
    "static.crates.io",
    "static.rust-lang.org",
    // Go
    "proxy.golang.org",
    "sum.golang.org",
    // JVM
    "repo.maven.apache.org",
    "repo1.maven.org",
    "plugins.gradle.org",
    "services.gradle.org",
    // Ruby / PHP / .NET
    "rubygems.org",
    "index.rubygems.org",
    "repo.packagist.org",
    "api.nuget.org",
    // Code hosting (pull; Git receive-pack still governed by command approval)
    "github.com",
    "codeload.github.com",
    "objects.githubusercontent.com",
    "raw.githubusercontent.com",
    "gitlab.com",
    "bitbucket.org",
  ]);

const IPV4_LITERAL = /^(?:\d{1,3}\.){3}\d{1,3}$/u;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

export const normalizeControlledNetworkHostname = (
  raw: string,
): string | null => {
  const normalized = raw.trim().toLowerCase();
  if (
    normalized.length === 0 ||
    normalized.length > 253 ||
    normalized.includes(":") ||
    IPV4_LITERAL.test(normalized)
  ) {
    return null;
  }
  const labels = normalized.split(".");
  if (labels.length < 2) return null;
  const tld = labels.at(-1);
  if (tld === "localhost" || tld === "local" || tld === "internal") {
    return null;
  }
  return labels.every((label) => DNS_LABEL.test(label)) ? normalized : null;
};

/**
 * Matches a hostname against either an exact domain or a `*.suffix` wildcard
 * (strict subdomain only; never matches the bare suffix or partial label).
 */
export const matchesDomainPattern = (
  rawHostname: string,
  rawPattern: string,
): boolean => {
  const hostname = normalizeControlledNetworkHostname(rawHostname);
  if (hostname === null) return false;
  const pattern = rawPattern.trim().toLowerCase();
  if (pattern.length === 0) return false;
  if (pattern.startsWith("*.")) {
    const suffix = normalizeControlledNetworkHostname(pattern.slice(2));
    if (suffix === null) return false;
    return (
      hostname.length > suffix.length + 1 && hostname.endsWith(`.${suffix}`)
    );
  }
  const exactPattern = normalizeControlledNetworkHostname(pattern);
  return exactPattern !== null && hostname === exactPattern;
};

export type ControlledNetworkAllowSource =
  | "HostNetworkEnabled"
  | "PresetAllowlist"
  | "AuthorizationDestination"
  | "RememberedDomain"
  | "BypassAudited";

export type ControlledNetworkDenyReason =
  | "InvalidHost"
  | "NetworkDisabled"
  | "VerificationCopyDomainDenied";

export type ControlledNetworkDomainDecision =
  | { readonly _tag: "Allow"; readonly source: ControlledNetworkAllowSource }
  | { readonly _tag: "Deny"; readonly reason: ControlledNetworkDenyReason }
  | { readonly _tag: "RequiresApproval"; readonly hostname: string };

export interface EvaluateControlledNetworkDomainInput {
  readonly hostname: string;
  readonly networkMode: SandboxNetworkMode;
  readonly ledgerDestinations: ReadonlyArray<string>;
  readonly rememberedDomains: ReadonlyArray<string>;
  readonly permissionMode: WorkspacePermissionMode;
  readonly presetDomains?: ReadonlyArray<string> | undefined;
  readonly isVerificationCopy?: boolean | undefined;
}

/**
 * Pure domain decision shared by `network-proxy-broker-v2` and `fetch@1`
 * (`domains/03 §3.3`):
 * Effective allowlist = Preset ∪ Authorization ledger destinations ∪
 * non-expired workspace remembered domains (never inherited by verification
 * copies).
 */
export const evaluateControlledNetworkDomain = (
  input: EvaluateControlledNetworkDomainInput,
): ControlledNetworkDomainDecision => {
  if (input.networkMode === "Disabled") {
    return { _tag: "Deny", reason: "NetworkDisabled" };
  }
  const hostname = normalizeControlledNetworkHostname(input.hostname);
  if (hostname === null) {
    return { _tag: "Deny", reason: "InvalidHost" };
  }
  if (input.networkMode === "Enabled") {
    return { _tag: "Allow", source: "HostNetworkEnabled" };
  }
  const presets = input.presetDomains ?? CONTROLLED_NETWORK_PRESET_DOMAINS;
  if (presets.some((pattern) => matchesDomainPattern(hostname, pattern))) {
    return { _tag: "Allow", source: "PresetAllowlist" };
  }
  const canonicalOrigin = `https://${hostname}`;
  if (input.ledgerDestinations.includes(canonicalOrigin)) {
    return { _tag: "Allow", source: "AuthorizationDestination" };
  }
  const isVerificationCopy = input.isVerificationCopy === true;
  if (
    !isVerificationCopy &&
    input.rememberedDomains.some((pattern) =>
      matchesDomainPattern(hostname, pattern),
    )
  ) {
    return { _tag: "Allow", source: "RememberedDomain" };
  }
  if (isVerificationCopy) {
    return { _tag: "Deny", reason: "VerificationCopyDomainDenied" };
  }
  if (input.permissionMode === "Bypass") {
    return { _tag: "Allow", source: "BypassAudited" };
  }
  return { _tag: "RequiresApproval", hostname };
};
