import { describe, expect, it } from "vitest";
import {
  classifyShellCommand,
  normalizeShellRememberPattern,
} from "../src/shell-risk-classifier.js";

describe("shell risk classifier", () => {
  it("auto-allows read-only and local build/test shell commands and gates mutating/redirection commands under Ask (V3.1-D4)", () => {
    for (const command of [
      "pwd",
      "ls -la",
      "cat package.json",
      "head -n 20 package.json",
      "tail -n 20 package.json",
      "wc -l README.md",
      "rg pattern src/",
      "grep -n foo src/index.ts",
      'find src -name "*.ts"',
      "git status --short",
      "git diff --stat",
      "git log -n 5 --oneline",
      "git branch",
      "git branch -a",
      "git branch --show-current",
      "git branch --list 'feat/*'",
      "git show HEAD --stat",
      "git rev-parse HEAD",
    ]) {
      const classified = classifyShellCommand(command, { mode: "Ask" });
      expect(classified.decision, command).toBe("Allow");
      expect(classified.riskTags, command).toContain("ReadOnly");
    }

    for (const command of [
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
      expect(classified.riskTags, command).toContain("LocalBuildOrTest");
    }

    for (const command of [
      "git branch new-branch",
      "git branch -D old-branch",
      "git branch -m main master",
      "cat package.json > out.txt",
      "ls -la >> out.txt",
      "wc -l < package.json",
      "cat $(echo package.json)",
      "ls `pwd`",
      "find . -delete",
      "find . -exec rm {} ;",
      "git status && rm -f tmp.txt",
    ]) {
      const classified = classifyShellCommand(command, { mode: "Ask" });
      expect(classified.decision, command).toBe("RequireApproval");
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

  it("R1.2a: gates commands with dangerous git/npm/python/rust/node env overrides under Ask", () => {
    for (const command of [
      "GIT_CONFIG_COUNT=1 git status",
      "GIT_CONFIG_KEY_0=core.fsmonitor git status",
      "GIT_CONFIG_VALUE_0=evil git status",
      "GIT_CONFIG_PARAMETERS='core.pager=id' git log",
      "GIT_PAGER=evil git log",
      "GIT_ASKPASS=/tmp/ask.sh git status",
      "GIT_SSH=/tmp/ssh.sh git status",
      "GIT_SSH_COMMAND='id' git status",
      "GIT_EXTERNAL_DIFF=/tmp/diff.sh git diff",
      "GIT_EXEC_PATH=/tmp/git git status",
      "GIT_TEMPLATE_DIR=/tmp/tpl git status",
      "NPM_CONFIG_SCRIPT_SHELL=/bin/sh npm test",
      "PYTHONSTARTUP=/tmp/start.py pytest",
      "RUSTC_WRAPPER=/tmp/wrap.sh cargo test",
      "NODE_OPTIONS=--require=/tmp/hook.js vitest",
      "PERL5OPT=-e git status",
      "RUBYOPT=-r git status",
    ]) {
      expect(
        classifyShellCommand(command, { mode: "Ask" }).decision,
        command,
      ).toBe("RequireApproval");
    }
  });

  it("R1.2a: classifies node --test as Allow+LocalBuildOrTest in Ask and blocks eval/print/preload flags", () => {
    const plainNodeTest = classifyShellCommand("node --test", { mode: "Ask" });
    expect(plainNodeTest.decision).toBe("Allow");
    expect(plainNodeTest.riskTags).toContain("LocalBuildOrTest");

    const fileNodeTest = classifyShellCommand("node --test test/foo.test.js", {
      mode: "Ask",
    });
    expect(fileNodeTest.decision).toBe("Allow");
    expect(fileNodeTest.riskTags).toContain("LocalBuildOrTest");

    for (const command of [
      'node --test -e "console.log(1)"',
      'node --test --eval="console.log(1)"',
      'node --test -p "1+1"',
      'node --test --print "1+1"',
      "node --test --import=./evil.mjs",
      "node --test --import ./evil.mjs",
      "node --test -r ./evil.cjs",
      "node --test --require=./evil.cjs",
      "node --test --loader=./evil.mjs",
      "node --test --experimental-loader ./evil.mjs",
      "node --test -pe 1",
      'node -e "console.log(1)" --test',
      "node --test -",
    ]) {
      const classified = classifyShellCommand(command, { mode: "Ask" });
      expect(classified.decision, command).toBe("RequireApproval");
      expect(classified.riskTags, command).not.toContain("LocalBuildOrTest");
    }
  });

  it("classifies pure read-only pipelines with 2>/dev/null or 2>&1 as Allow+ReadOnly while rejecting mutating or redirected pipelines", () => {
    for (const command of [
      'grep -rn "go.opentelemetry.io/contrib/propagators" / 2>/dev/null | head -20',
      'grep -n "legacy_object_live" - B5 -A15 src/database/postgres.js | head -80',
      'rg "pattern" src/ 2>&1 | sort | uniq -c | head -n 30',
      'find src -name "*.go" 2>/dev/null | sort | head -n 50',
      "git diff --stat | head -n 20",
      "git log -n 20 --oneline | grep fix",
      "cat package.json | jq '.name'",
      'grep -rn "foo\\.bar" lib/ | wc -l',
    ]) {
      const classified = classifyShellCommand(command, { mode: "Ask" });
      expect(classified.decision, command).toBe("Allow");
      expect(classified.riskTags, command).toEqual(["ReadOnly"]);
    }

    for (const unsafe of [
      "grep foo src/ > out.txt",
      "grep foo src/ 2>/tmp/err.log | head -20",
      "grep foo src/ | tee out.txt",
      "grep foo src/ | sort -o sorted.txt",
      "grep foo src/ | sort --output=sorted.txt",
      "grep foo src/ | uniq in.txt out.txt",
      "grep foo src/ | xargs rm",
      "grep foo src/ && rm bar.txt",
      "grep foo src/ ; echo done",
      "grep $(whoami) src/ | head -5",
      "grep `whoami` src/ | head -5",
      "git diff --output=leak.txt | head -5",
      "find . -delete | head -5",
      "rg --pre=evil foo src | head -5",
    ]) {
      const classified = classifyShellCommand(unsafe, { mode: "Ask" });
      expect(classified.decision, unsafe).toBe("RequireApproval");
      expect(classified.riskTags, unsafe).not.toContain("ReadOnly");
    }
  });

  it("classifies pure read-only && chains as Allow+ReadOnly while rejecting mutating, ||, ;, or redirected chains", () => {
    for (const command of [
      "git log --oneline -5 && ls -la src test",
      "git status --short && pwd && cat README.md | head -n 5",
      "ls -la src 2>/dev/null && git diff --stat | head -n 20",
    ]) {
      const classified = classifyShellCommand(command, { mode: "Ask" });
      expect(classified.decision, command).toBe("Allow");
      expect(classified.riskTags, command).toEqual(["ReadOnly"]);
    }

    for (const unsafe of [
      "git log --oneline -5 && rm -f tmp.txt",
      "git status && node -e 'console.log(1)'",
      "git log --oneline -5 && echo hi > out.txt",
      "git log --oneline -5 || ls -la",
      "git log --oneline -5 & ls -la",
      "git log --oneline -5; ls -la",
    ]) {
      const classified = classifyShellCommand(unsafe, { mode: "Ask" });
      expect(classified.decision, unsafe).toBe("RequireApproval");
      expect(classified.riskTags, unsafe).not.toContain("ReadOnly");
    }
  });
});
