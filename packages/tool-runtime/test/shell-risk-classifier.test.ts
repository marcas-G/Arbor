import { describe, expect, it } from "vitest";
import {
  classifyShellCommand,
  normalizeShellRememberPattern,
} from "../src/shell-risk-classifier.js";

describe("shell risk classifier", () => {
  it("allows routine workspace-local builds, tests, and reads under Ask", () => {
    for (const command of [
      "pwd",
      "ls -la",
      "git status --short",
      "git diff --stat",
      "git log -n 5 --oneline",
      "pnpm test",
      "pnpm build",
      "pnpm typecheck",
      "pnpm lint",
      "pnpm --filter @arbor/tool-runtime test",
      "npm test",
      "cargo test",
      "pytest -q",
      "vitest run test/foo.test.ts",
      "tsc --noEmit",
    ]) {
      const classified = classifyShellCommand(command, { mode: "Ask" });
      expect(classified.decision, command).toBe("Allow");
    }
  });

  it("gates outbound writes and extracts outboundTargets + riskTags under Ask", () => {
    const outboundCases = [
      {
        command: "git push origin main",
        tag: "OutboundWrite",
      },
      {
        command: "npm publish --access public",
        tag: "PackagePublish",
      },
      {
        command: "pnpm publish --no-git-checks",
        tag: "PackagePublish",
      },
      {
        command: "gh pr create --title test --body ok",
        tag: "OutboundWrite",
      },
      {
        command: "gh pr merge 42 --squash",
        tag: "OutboundWrite",
      },
      {
        command: "scp dist.tar.gz deploy@example.com:/srv/",
        tag: "OutboundWrite",
        target: "deploy@example.com:/srv/",
      },
      {
        command: "rsync -avz ./dist deploy@example.com:/srv/",
        tag: "OutboundWrite",
        target: "deploy@example.com:/srv/",
      },
      {
        command: "curl -X POST https://api.example.com/hook -d '{}'",
        tag: "OutboundWrite",
        target: "https://api.example.com/hook",
      },
      {
        command: "wget --post-data=abc https://api.example.com/upload",
        tag: "OutboundWrite",
        target: "https://api.example.com/upload",
      },
    ];
    for (const testCase of outboundCases) {
      const classified = classifyShellCommand(testCase.command, {
        mode: "Ask",
      });
      expect(classified.decision, testCase.command).toBe("RequireApproval");
      expect(classified.riskTags, testCase.command).toContain(testCase.tag);
      if (testCase.target !== undefined) {
        expect(classified.outboundTargets, testCase.command).toContain(
          testCase.target,
        );
      }
    }
  });

  it("strictly decouples fetch/websearch from shell outbound commands", () => {
    // Even read-only curl/wget to a public host still requires approval under Ask
    const curlRead = classifyShellCommand(
      "curl https://example.com/data.json",
      {
        mode: "Ask",
        rememberedPatterns: ["fetch:example.com", "websearch:example.com"],
      },
    );
    expect(curlRead.decision).toBe("RequireApproval");
    expect(curlRead.outboundTargets).toContain("https://example.com/data.json");
  });

  it("gates compound, subshell, and multiline commands under Ask", () => {
    for (const command of [
      "pnpm test && git push origin main",
      "echo $(whoami)",
      "ls -la; rm file.txt",
      "ls\nrm file.txt",
      "bash -c 'curl https://example.com'",
    ]) {
      const classified = classifyShellCommand(command, { mode: "Ask" });
      expect(classified.decision, command).toBe("RequireApproval");
    }
  });

  it("hard-denies dangerous privilege escalation and destructive commands even in Bypass", () => {
    for (const command of [
      "sudo rm -rf /",
      "doas id",
      "pkexec bash",
      "mkfs.ext4 /dev/sda1",
      "shutdown now",
      "reboot",
      "rm -rf /",
      "rm -rf /tmp",
    ]) {
      expect(
        classifyShellCommand(command, { mode: "Ask" }).decision,
        command,
      ).toBe("Deny");
      expect(
        classifyShellCommand(command, { mode: "Bypass" }).decision,
        command,
      ).toBe("Deny");
    }
  });

  it("normalizes remembered shell patterns safely and never allows remembered hard-deny or compound chains", () => {
    const pattern = normalizeShellRememberPattern(
      "  git   push  origin  main ",
    );
    expect(pattern).toBe("git push origin main");
    expect(normalizeShellRememberPattern("ls; rm -rf /")).toBeNull();
    expect(normalizeShellRememberPattern("sudo rm -rf /")).toBeNull();

    const matched = classifyShellCommand("git push origin main", {
      mode: "Ask",
      rememberedPatterns: pattern === null ? [] : [pattern],
    });
    expect(matched.decision).toBe("Allow");

    const differentTarget = classifyShellCommand("git push origin prod", {
      mode: "Ask",
      rememberedPatterns: pattern === null ? [] : [pattern],
    });
    expect(differentTarget.decision).toBe("RequireApproval");
  });

  it("allows non-denied commands in Bypass and denies all shell commands in Plan", () => {
    expect(
      classifyShellCommand("git push origin main", { mode: "Bypass" }).decision,
    ).toBe("Allow");
    expect(
      classifyShellCommand("git status --short", { mode: "Plan" }).decision,
    ).toBe("Deny");
  });
});
