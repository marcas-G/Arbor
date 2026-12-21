import { describe, expect, it } from "vitest";
import {
  CONTROLLED_NETWORK_PRESET_DOMAINS,
  DOMAIN_APPROVAL_TIMEOUT_MS,
  evaluateControlledNetworkDomain,
  matchesDomainPattern,
} from "../src/index.js";

describe("v4.0 controlled network preset domains and evaluation", () => {
  it("contains the exact initial preset domains from domains/03 §3.3 and 300s approval timeout", () => {
    expect(DOMAIN_APPROVAL_TIMEOUT_MS).toBe(300_000);
    for (const host of [
      "registry.npmjs.org",
      "registry.yarnpkg.com",
      "pypi.org",
      "files.pythonhosted.org",
      "crates.io",
      "index.crates.io",
      "static.crates.io",
      "static.rust-lang.org",
      "proxy.golang.org",
      "sum.golang.org",
      "repo.maven.apache.org",
      "repo1.maven.org",
      "plugins.gradle.org",
      "services.gradle.org",
      "rubygems.org",
      "index.rubygems.org",
      "repo.packagist.org",
      "api.nuget.org",
      "github.com",
      "codeload.github.com",
      "objects.githubusercontent.com",
      "raw.githubusercontent.com",
      "gitlab.com",
      "bitbucket.org",
    ]) {
      expect(CONTROLLED_NETWORK_PRESET_DOMAINS).toContain(host);
    }
  });

  it("matches exact hostnames and *. subdomain wildcards without boundary leaks", () => {
    expect(matchesDomainPattern("github.com", "github.com")).toBe(true);
    expect(matchesDomainPattern("GitHub.COM", "github.com")).toBe(true);
    expect(matchesDomainPattern("api.github.com", "github.com")).toBe(false);
    expect(matchesDomainPattern("api.example.com", "*.example.com")).toBe(true);
    expect(matchesDomainPattern("a.b.example.com", "*.example.com")).toBe(true);
    expect(matchesDomainPattern("example.com", "*.example.com")).toBe(false);
    expect(matchesDomainPattern("notexample.com", "*.example.com")).toBe(false);
  });

  it("evaluates Disabled, Enabled, Restricted (preset/ledger/remembered/Bypass/Ask/Plan), and verification copies", () => {
    // Disabled always denies even preset domains
    expect(
      evaluateControlledNetworkDomain({
        hostname: "github.com",
        networkMode: "Disabled",
        ledgerDestinations: [],
        rememberedDomains: ["github.com"],
        permissionMode: "Bypass",
      }),
    ).toEqual({ _tag: "Deny", reason: "NetworkDisabled" });

    // Invalid/local/IP hostnames always deny even in Enabled or Bypass
    for (const badHost of [
      "localhost",
      "foo.localhost",
      "printer.local",
      "metadata.google.internal",
      "127.0.0.1",
      "169.254.169.254",
      "intranet",
      "",
    ]) {
      expect(
        evaluateControlledNetworkDomain({
          hostname: badHost,
          networkMode: "Enabled",
          ledgerDestinations: [],
          rememberedDomains: [badHost],
          permissionMode: "Bypass",
        }),
      ).toEqual({ _tag: "Deny", reason: "InvalidHost" });
    }

    // Enabled allows canonical public hostnames
    expect(
      evaluateControlledNetworkDomain({
        hostname: "api.custom.example",
        networkMode: "Enabled",
        ledgerDestinations: [],
        rememberedDomains: [],
        permissionMode: "Ask",
      }),
    ).toEqual({ _tag: "Allow", source: "HostNetworkEnabled" });

    // Restricted allows preset domains in Plan/Ask/verification
    expect(
      evaluateControlledNetworkDomain({
        hostname: "registry.npmjs.org",
        networkMode: "Restricted",
        ledgerDestinations: [],
        rememberedDomains: [],
        permissionMode: "Plan",
        isVerificationCopy: true,
      }),
    ).toEqual({ _tag: "Allow", source: "PresetAllowlist" });

    // Restricted allows explicit ledger destinations
    expect(
      evaluateControlledNetworkDomain({
        hostname: "artifacts.corp.example",
        networkMode: "Restricted",
        ledgerDestinations: ["https://artifacts.corp.example"],
        rememberedDomains: [],
        permissionMode: "Ask",
      }),
    ).toEqual({ _tag: "Allow", source: "AuthorizationDestination" });

    // Restricted allows workspace remembered domains for normal execution
    expect(
      evaluateControlledNetworkDomain({
        hostname: "docs.partner.example",
        networkMode: "Restricted",
        ledgerDestinations: [],
        rememberedDomains: ["docs.partner.example"],
        permissionMode: "Ask",
      }),
    ).toEqual({ _tag: "Allow", source: "RememberedDomain" });

    // Verification copy NEVER inherits remembered domains and denies unlisted domains
    expect(
      evaluateControlledNetworkDomain({
        hostname: "docs.partner.example",
        networkMode: "Restricted",
        ledgerDestinations: [],
        rememberedDomains: ["docs.partner.example"],
        permissionMode: "Bypass",
        isVerificationCopy: true,
      }),
    ).toEqual({ _tag: "Deny", reason: "VerificationCopyDomainDenied" });

    // Unlisted domain in Bypass -> Allow with audit
    expect(
      evaluateControlledNetworkDomain({
        hostname: "new.service.example",
        networkMode: "Restricted",
        ledgerDestinations: [],
        rememberedDomains: [],
        permissionMode: "Bypass",
      }),
    ).toEqual({ _tag: "Allow", source: "BypassAudited" });

    // Unlisted domain in Ask and Plan -> RequiresApproval
    for (const permissionMode of ["Ask", "Plan"] as const) {
      expect(
        evaluateControlledNetworkDomain({
          hostname: "new.service.example",
          networkMode: "Restricted",
          ledgerDestinations: [],
          rememberedDomains: [],
          permissionMode,
        }),
      ).toEqual({
        _tag: "RequiresApproval",
        hostname: "new.service.example",
      });
    }
  });
});
