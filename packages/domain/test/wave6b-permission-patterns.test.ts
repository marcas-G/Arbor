import {
  isValidMcpRememberToolName,
  matchesShellRememberPattern,
  normalizeShellRememberPrefixPattern,
} from "@arbor/domain";
import { describe, expect, it } from "vitest";

describe("Wave 6B shell prefix & MCP permission pattern helpers", () => {
  it("normalizes subcommand prefixes for VCS/container/package tools and single-head prefixes otherwise", () => {
    expect(
      normalizeShellRememberPrefixPattern("git commit -m 'feat: init'"),
    ).toBe("git commit *");
    expect(
      normalizeShellRememberPrefixPattern("docker compose up -d --build"),
    ).toBe("docker compose up *");
    expect(
      normalizeShellRememberPrefixPattern("gh pr create --title wave6b"),
    ).toBe("gh pr create *");
    expect(normalizeShellRememberPrefixPattern("make -j8 release")).toBe(
      "make *",
    );
  });

  it("refuses unsafe prefix extraction for shells, interpreters, or metacharacters", () => {
    for (const unsafe of [
      "sh -c 'echo hi'",
      "bash script.sh",
      "python3 -c 'print(1)'",
      "node -e 'process.exit(0)'",
      "rm -rf dist",
      "curl https://example.com",
      "sudo make install",
      "git -c core.sshCommand=evil push",
      "git commit -m ok && git push",
    ]) {
      expect(normalizeShellRememberPrefixPattern(unsafe), unsafe).toBeNull();
    }
  });

  it("matches exact and safe prefix patterns strictly on word boundaries", () => {
    expect(
      matchesShellRememberPattern(
        "git push origin main",
        "git push origin main",
      ),
    ).toBe(true);
    expect(
      matchesShellRememberPattern(
        "git push origin dev",
        "git push origin main",
      ),
    ).toBe(false);

    expect(matchesShellRememberPattern("git push", "git push *")).toBe(true);
    expect(
      matchesShellRememberPattern("git push origin main", "git push *"),
    ).toBe(true);
    expect(matchesShellRememberPattern("git pushy", "git push *")).toBe(false);
    expect(matchesShellRememberPattern("git status", "git push *")).toBe(false);

    // Even if a stored rule somehow contained an unsafe wildcard, matching fails closed
    expect(matchesShellRememberPattern("sh -c id", "sh *")).toBe(false);
    expect(matchesShellRememberPattern("git push", "git *")).toBe(false);
  });

  it("validates MCP remembered tool names strictly", () => {
    expect(isValidMcpRememberToolName("mcp__github__create_issue")).toBe(true);
    expect(isValidMcpRememberToolName("mcp__linear-app__issue.update")).toBe(
      true,
    );
    expect(isValidMcpRememberToolName("shell")).toBe(false);
    expect(isValidMcpRememberToolName("mcp__bad space__tool")).toBe(false);
    expect(isValidMcpRememberToolName("mcp__server__")).toBe(false);
  });
});
