import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { LanguageVariant, SyntaxKind } from "typescript/unstable/ast";
import { createScanner } from "typescript/unstable/ast/scanner";
import { describe, expect, it } from "vitest";

const repoRoot = join(import.meta.dirname, "..", "..");
const productionRoots = ["packages", "apps", "adapters"];
const sourceExtensions = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);
const skippedDirectories = new Set([
  ".git",
  "coverage",
  "dist",
  "fixtures",
  "node_modules",
  "test",
  "tests",
  "__tests__",
]);
const p39SpawnModule = "adapters/persistence-sqlite/src/windows-security.ts";
const trustedLocalSpawnModule =
  "adapters/sandbox-local/src/trusted-local-process.ts";
const nativePosixSpawnModule = "adapters/sandbox-native-posix/src/index.ts";
const p39QueryCallers = new Set([
  "adapters/persistence-sqlite/src/report-database.ts",
  "adapters/persistence-sqlite/src/windows-security.ts",
]);
const p39ValidationCallers = new Set([
  "adapters/persistence-sqlite/src/database-writer-lock.ts",
]);
const forbiddenNativeModuleFragment =
  /\b(?:child_process|worker_threads|vm)\b/iu;
// These exact data literals are executed only inside bwrap, never loaded by
// the host. Changing a control requires reviewing its complete program here.
const nativeQualificationControlHashes = new Set([
  "231da3f02547afc88f8ff395d8051c8ad28c99174f1cd5e1ba1621fac71af5e8", // namespaceEscape
  "34eb9274e8daa7a6d66820ae815a5c0a814565f7e304e05f05d78f1de8a9803d", // processLimit
  "d8cbcc3c20f7bc920889a1e8ee69eb2769e0df4434e1127bbd9114fdd9b26191", // processTree
]);
const nativeSpawnIdentifiers = new Set([
  "execFile",
  "execFileSync",
  "execSync",
  "fork",
  "spawn",
  "spawnSync",
]);

const normalized = (path: string) =>
  relative(repoRoot, path).split(sep).join("/");

const productionFiles = (directory: string): ReadonlyArray<string> => {
  const absolute = join(repoRoot, directory);
  if (!existsSync(absolute)) return [];
  return readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    const path = join(absolute, entry.name);
    if (entry.isDirectory()) {
      return skippedDirectories.has(entry.name)
        ? []
        : productionFiles(relative(repoRoot, path));
    }
    return entry.isFile() && sourceExtensions.has(extname(entry.name))
      ? [path]
      : [];
  });
};

interface Token {
  readonly kind: SyntaxKind;
  readonly text: string;
  readonly value: string;
}

const tokenize = (source: string): ReadonlyArray<Token> => {
  const scanner = createScanner(
    true,
    LanguageVariant.Standard,
    source,
    0,
    source.length,
  );
  const result: Token[] = [];
  let previousEnd = 0;
  let scans = 0;
  const templateExpressionDepths: number[] = [];
  while (true) {
    let kind = scanner.scan();
    if (kind === SyntaxKind.EndOfFile) return result;
    if (kind === SyntaxKind.BacktickToken) {
      kind = scanner.reScanTemplateHeadOrNoSubstitutionTemplate();
    } else if (
      kind === SyntaxKind.CloseBraceToken &&
      templateExpressionDepths.length > 0
    ) {
      const depth = templateExpressionDepths.at(-1);
      if (depth === undefined) {
        throw new Error("template interpolation stack is inconsistent");
      }
      if (depth === 0) {
        kind = scanner.reScanTemplateToken(false);
      } else {
        templateExpressionDepths[templateExpressionDepths.length - 1] =
          depth - 1;
      }
    }
    if (kind === SyntaxKind.TemplateHead) {
      templateExpressionDepths.push(0);
    } else if (kind === SyntaxKind.LastTemplateToken) {
      templateExpressionDepths.pop();
    } else if (
      kind === SyntaxKind.OpenBraceToken &&
      templateExpressionDepths.length > 0
    ) {
      templateExpressionDepths[templateExpressionDepths.length - 1] =
        (templateExpressionDepths.at(-1) ?? 0) + 1;
    }
    scans += 1;
    if (scans > source.length * 4 + 128) {
      throw new Error("TypeScript scanner did not reach end of source");
    }
    const tokenStart = scanner.getTokenStart();
    const tokenEnd = scanner.getTokenEnd();
    if (tokenEnd <= previousEnd) {
      if (kind === SyntaxKind.PrivateIdentifier && tokenStart === tokenEnd) {
        // The context-free scanner emits a zero-width private identifier for
        // `#` inside a regular-expression literal. Skip the marker and resume.
        scanner.setText(source, tokenStart + 1, source.length - tokenStart - 1);
        previousEnd = tokenStart + 1;
        continue;
      }
      throw new Error("TypeScript scanner produced a zero-width source token");
    }
    previousEnd = tokenEnd;
    const text = scanner.getTokenText();
    const value =
      kind === SyntaxKind.StringLiteral ||
      kind === SyntaxKind.NoSubstitutionTemplateLiteral
        ? scanner.getTokenValue()
        : text;
    result.push({ kind, text, value });
  }
};

const hasSequence = (
  values: ReadonlyArray<string>,
  sequence: ReadonlyArray<string>,
): boolean =>
  values.some((_, start) =>
    sequence.every((value, offset) => values[start + offset] === value),
  );

const callCount = (source: string, name: string): number => {
  const tokens = tokenize(source);
  return tokens.filter(
    (token, index) => token.value === name && tokens[index + 1]?.text === "(",
  ).length;
};

const scanSource = (source: string, path: string): ReadonlyArray<string> => {
  let tokens: ReadonlyArray<Token>;
  try {
    tokens = tokenize(source);
  } catch (cause) {
    return [`${path}: TypeScript token audit failed closed (${String(cause)})`];
  }
  const values = tokens.map(({ value }) => value);
  const findings: string[] = [];
  const isV39 = path === p39SpawnModule;
  const isTrustedLocal = path === trustedLocalSpawnModule;
  const isNativePosix = path === nativePosixSpawnModule;
  const nativeSpecifierIndex =
    isV39 || isTrustedLocal || isNativePosix
      ? tokens.findIndex(
          (token) =>
            token.value === "node:child_process" &&
            tokens[tokens.indexOf(token) - 1]?.value === "from",
        )
      : -1;

  tokens.forEach((token, index) => {
    const globalThisComputedAccess =
      tokens[index - 2]?.value === "globalThis" ||
      ([".", "?."].includes(tokens[index - 2]?.text ?? "") &&
        tokens[index - 3]?.value === "globalThis");
    if (
      [
        SyntaxKind.StringLiteral,
        SyntaxKind.NoSubstitutionTemplateLiteral,
        SyntaxKind.TemplateHead,
        SyntaxKind.TemplateMiddle,
        SyntaxKind.LastTemplateToken,
      ].includes(token.kind) &&
      forbiddenNativeModuleFragment.test(token.value) &&
      !(
        (isV39 || isTrustedLocal || isNativePosix) &&
        index === nativeSpecifierIndex
      ) &&
      !(
        isNativePosix &&
        token.kind === SyntaxKind.StringLiteral &&
        nativeQualificationControlHashes.has(
          createHash("sha256").update(token.value).digest("hex"),
        )
      )
    ) {
      findings.push(
        `${path}: forbidden process module value ${JSON.stringify(token.value)}`,
      );
    }

    if (
      token.kind === SyntaxKind.Identifier &&
      token.value === "createRequire"
    ) {
      findings.push(`${path}: createRequire escape point`);
    }
    if (token.kind === SyntaxKind.Identifier && token.value === "require") {
      findings.push(`${path}: CommonJS require escape point`);
    }

    if (
      token.kind === SyntaxKind.Identifier &&
      (token.value === "eval" || token.value === "Function")
    ) {
      findings.push(`${path}: dynamic-code escape point ${token.value}`);
    }

    if (
      token.kind === SyntaxKind.Identifier &&
      token.value === "Worker" &&
      (tokens[index + 1]?.text === "(" ||
        tokens[index - 1]?.value === "new" ||
        (tokens[index - 1]?.text === "." &&
          tokens[index - 2]?.value === "globalThis"))
    ) {
      findings.push(`${path}: Worker escape point`);
    }
    if (
      token.kind === SyntaxKind.StringLiteral &&
      token.value === "Worker" &&
      tokens[index - 1]?.text === "[" &&
      globalThisComputedAccess
    ) {
      findings.push(`${path}: computed global Worker escape point`);
    }
    if (
      token.kind === SyntaxKind.StringLiteral &&
      ["eval", "Function"].includes(token.value) &&
      tokens[index - 1]?.text === "[" &&
      globalThisComputedAccess
    ) {
      findings.push(`${path}: computed global dynamic-code escape point`);
    }

    if (
      token.kind === SyntaxKind.Identifier &&
      token.value === "process" &&
      [".", "?."].includes(tokens[index + 1]?.text ?? "") &&
      ["binding", "_linkedBinding", "dlopen", "getBuiltinModule"].includes(
        tokens[index + 2]?.value ?? "",
      )
    ) {
      findings.push(`${path}: process native loader/binding escape point`);
    }
    if (
      token.kind === SyntaxKind.Identifier &&
      tokens[index - 1]?.text === "." &&
      ["binding", "_linkedBinding", "dlopen", "getBuiltinModule"].includes(
        token.value,
      ) &&
      tokens[index + 1]?.text === "("
    ) {
      findings.push(`${path}: aliased native loader/binding escape point`);
    }
    if (
      token.kind === SyntaxKind.StringLiteral &&
      ["binding", "_linkedBinding", "dlopen", "getBuiltinModule"].includes(
        token.value,
      ) &&
      tokens[index + 1]?.text === "]" &&
      tokens[index + 2]?.text === "("
    ) {
      findings.push(`${path}: computed native loader/binding escape point`);
    }

    if (token.kind === SyntaxKind.Identifier && token.value === "import") {
      const dynamic = tokens[index + 1]?.text === "(";
      if (
        dynamic &&
        !(
          (tokens[index + 2]?.kind === SyntaxKind.StringLiteral ||
            tokens[index + 2]?.kind ===
              SyntaxKind.NoSubstitutionTemplateLiteral) &&
          tokens[index + 3]?.text === ")"
        )
      ) {
        findings.push(`${path}: computed dynamic import`);
      }
    }

    if (
      token.kind === SyntaxKind.Identifier &&
      (token.value === "require" ||
        (token.value === "require" && tokens[index - 1]?.text === ".")) &&
      tokens[index + 1]?.text === "("
    ) {
      if (
        tokens[index + 2]?.kind !== SyntaxKind.StringLiteral &&
        tokens[index + 2]?.kind !== SyntaxKind.NoSubstitutionTemplateLiteral
      ) {
        findings.push(`${path}: computed require`);
      }
    }

    const callName = token.value;
    const isCall = tokens[index + 1]?.text === "(";
    if (
      token.kind === SyntaxKind.Identifier &&
      nativeSpawnIdentifiers.has(callName) &&
      isCall &&
      !(isV39 && callName === "execFileSync") &&
      !(isTrustedLocal && callName === "spawn") &&
      !(isNativePosix && callName === "execFile")
    ) {
      findings.push(`${path}: unregistered native process call ${callName}`);
    }
    if (
      token.kind === SyntaxKind.Identifier &&
      nativeSpawnIdentifiers.has(callName) &&
      tokens[index - 1]?.text === "." &&
      isCall
    ) {
      findings.push(
        `${path}: unregistered native process member call ${callName}`,
      );
    }
    if (
      token.kind === SyntaxKind.Identifier &&
      token.value === "Command" &&
      tokens[index - 1]?.text === "." &&
      tokens[index - 2]?.value === "Deno" &&
      isCall
    ) {
      findings.push(`${path}: Deno process creation`);
    }
  });

  if (isV39) {
    const execFileSyncCalls = tokens.filter(
      (token, index) =>
        token.value === "execFileSync" && tokens[index + 1]?.text === "(",
    ).length;
    const fixedImport = hasSequence(values, [
      "import",
      "{",
      "execFileSync",
      "}",
      "from",
      "node:child_process",
      ";",
    ]);
    const fixedQuery = hasSequence(values, [
      "executor",
      "(",
      "WINDOWS_POWERSHELL_EXECUTABLE",
      ",",
      "[",
      "-NoProfile",
      ",",
      "-NonInteractive",
      ",",
      "-Command",
      ",",
      "script",
      "]",
      ",",
    ]);
    const fixedTimeout = hasSequence(values, [
      "timeout",
      ":",
      "WINDOWS_SECURITY_QUERY_TIMEOUT_MS",
    ]);
    const fixedProcessExecutor = hasSequence(values, [
      "execFileSync",
      "(",
      "command",
      ",",
      "[",
      "...",
      "args",
      "]",
      ",",
      "{",
      "...",
      "options",
      ",",
      "env",
      ":",
      "environment",
      "}",
      ")",
    ]);
    const fixedAtomicMove = hasSequence(values, [
      "execFileSync",
      "(",
      "WINDOWS_POWERSHELL_EXECUTABLE",
      ",",
      "[",
      "-NoProfile",
      ",",
      "-NonInteractive",
      ",",
      "-Command",
      ",",
      "atomicMoveScript",
      "]",
      ",",
      "{",
      "encoding",
      ":",
      "utf8",
      ",",
      "timeout",
      ":",
      "WINDOWS_SECURITY_QUERY_TIMEOUT_MS",
      ",",
      "windowsHide",
      ":",
      "true",
      ",",
      "env",
      ":",
      "environment",
      ",",
      "}",
      ",",
      ")",
    ]);
    if (
      execFileSyncCalls !== 2 ||
      !fixedImport ||
      !fixedQuery ||
      !fixedTimeout ||
      !fixedProcessExecutor ||
      !fixedAtomicMove
    ) {
      findings.push(
        `${path}: P39 process probe is outside its fixed audited template (calls=${execFileSyncCalls}, import=${fixedImport}, query=${fixedQuery}, timeout=${fixedTimeout}, executor=${fixedProcessExecutor}, atomic=${fixedAtomicMove})`,
      );
    }
  }

  if (isTrustedLocal) {
    const spawnCalls = tokens.filter(
      (token, index) =>
        token.value === "spawn" && tokens[index + 1]?.text === "(",
    ).length;
    const fixedImport = hasSequence(values, [
      "import",
      "{",
      "spawn",
      "}",
      "from",
      "node:child_process",
      ";",
    ]);
    const fixedSpawn = hasSequence(values, [
      "spawn",
      "(",
      "request",
      ".",
      "executable",
      ",",
      "[",
      "...",
      "request",
      ".",
      "args",
      "]",
      ",",
      "{",
      "cwd",
      ",",
      "env",
      ":",
      "environment",
      ",",
      "detached",
      ":",
      "process",
      ".",
      "platform",
      "!==",
      "win32",
      ",",
      "stdio",
      ":",
      "[",
      "ignore",
      ",",
      "pipe",
      ",",
      "pipe",
      "]",
      ",",
      "windowsHide",
      ":",
      "true",
      ",",
      "}",
      ")",
    ]);
    const normalizedSource = source.replace(/\r\n?/gu, "\n");
    if (
      createHash("sha256").update(normalizedSource, "utf8").digest("hex") !==
        "f96613029423d0a3ffea5e716a87400e3e02ba5a3aa6051d1ee0d74d98f5be44" ||
      spawnCalls !== 1 ||
      !fixedImport ||
      !fixedSpawn
    ) {
      findings.push(
        `${path}: TrustedLocal process adapter is outside its fixed audited template`,
      );
    }
  }

  return findings;
};

describe("SandboxProcessPort architecture boundary", () => {
  it("pins sandbox-only installer programs without permitting host process calls", () => {
    const source = readFileSync(join(repoRoot, nativePosixSpawnModule), "utf8");
    const controls = tokenize(source).filter(
      (token) =>
        token.kind === SyntaxKind.StringLiteral &&
        nativeQualificationControlHashes.has(
          createHash("sha256").update(token.value).digest("hex"),
        ),
    );
    expect(controls).toHaveLength(3);
    for (const control of controls) {
      const literal = JSON.stringify(control.value);
      expect(
        scanSource(`const data = ${literal};`, nativePosixSpawnModule),
      ).toEqual([]);
      expect(
        scanSource(
          `const data = ${literal};`,
          "apps/single-workspace/src/escape.ts",
        ).length,
      ).toBeGreaterThan(0);
      expect(
        scanSource(
          `const data = ${JSON.stringify(`${control.value};process.exit(0)`)};`,
          nativePosixSpawnModule,
        ).length,
      ).toBeGreaterThan(0);
    }
    expect(
      scanSource(
        'const cp = require("node:child_process"); cp.spawn("sh", []);',
        nativePosixSpawnModule,
      ).length,
    ).toBeGreaterThan(0);
  });

  it("uses TypeScript compiler tokens to scan every production source module", () => {
    const files = productionRoots.flatMap(productionFiles);
    const inventory = files.map(normalized).sort();
    expect(inventory.length).toBeGreaterThan(0);
    expect(sourceExtensions.has(".mjs")).toBe(true);
    expect(sourceExtensions.has(".cjs")).toBe(true);
    expect(
      files.flatMap((file) =>
        scanSource(readFileSync(file, "utf8"), normalized(file)),
      ),
    ).toEqual([]);
    expect(
      readFileSync(
        join(repoRoot, "packages/ports/src/sandbox-process.ts"),
        "utf8",
      ),
    ).toContain("SandboxProcessPort");
  });

  it.each([
    'import { spawn } from "node:child_process";',
    'await import("child_process/promises");',
    'const cp = require("node:child_process");',
    'const req = createRequire(import.meta.url); req("child_process");',
    'await import("node:" + "child_process");',
    'process.binding("spawn_sync");',
    'process["binding"]("spawn_sync");',
    'process.getBuiltinModule("node:" + name);',
    'process["getBuiltinModule"]("node:" + name);',
    "const make = createRequire; make(import.meta.url);",
    "const hidden = `node:child_process`;",
    [
      "const hidden = `prefix/node:vm/",
      String.fromCharCode(36),
      "{suffix}`;",
    ].join(""),
    'import { Worker } from "node:worker_threads"; new Worker("x", { eval: true });',
    'await import("node:vm");',
    'const moduleName = "prefix/node:child_process/promises";',
    'const evaluate = new Function("return process");',
    'const evaluate = eval; evaluate("process");',
    'const evaluate = globalThis["eval"]; evaluate("process");',
    'const FunctionCtor = globalThis["Function"]; new FunctionCtor("return process");',
    "const WorkerCtor = globalThis.Worker; new WorkerCtor('x', { eval: true });",
  ])("rejects spawn escape fixture %s", (source) => {
    expect(
      scanSource(source, "packages/test-fixture.ts").length,
    ).toBeGreaterThan(0);
  });

  it("keeps the P39 exception limited to registered query and validation call sites", () => {
    const files = productionRoots.flatMap(productionFiles);
    const directQueryCallers = files
      .filter((file) =>
        readFileSync(file, "utf8").includes("executeV39WindowsSecurityQuery"),
      )
      .map(normalized)
      .sort();
    expect(directQueryCallers).toEqual([...p39QueryCallers].sort());
    expect(
      callCount(
        readFileSync(
          join(repoRoot, "adapters/persistence-sqlite/src/report-database.ts"),
          "utf8",
        ),
        "executeV39WindowsSecurityQuery",
      ),
    ).toBe(1);
    const validationCallers = files
      .filter((file) => {
        const source = readFileSync(file, "utf8");
        return (
          source.includes("validateWindowsProtectedPaths") &&
          source.includes('from "./windows-security.js"')
        );
      })
      .map(normalized)
      .sort();
    expect(validationCallers).toEqual([...p39ValidationCallers].sort());
    expect(
      callCount(
        readFileSync(
          join(
            repoRoot,
            "adapters/persistence-sqlite/src/database-writer-lock.ts",
          ),
          "utf8",
        ),
        "validateWindowsProtectedPaths",
      ),
    ).toBe(1);
    const source = readFileSync(join(repoRoot, p39SpawnModule), "utf8");
    const normalizedSource = source.replace(/\r\n?/gu, "\n");
    expect(
      createHash("sha256").update(normalizedSource, "utf8").digest("hex"),
    ).toBe("8277483a074bfd23a63e49219a29ca6855dee7cae4cb36302bc7262ef5e3683b");
    expect(
      hasSequence(
        tokenize(source).map(({ value }) => value),
        [
          "execFileSync",
          "(",
          "command",
          ",",
          "[",
          "...",
          "args",
          "]",
          ",",
          "{",
          "...",
          "options",
          ",",
          "env",
          ":",
          "environment",
          "}",
          ")",
        ],
      ),
    ).toBe(true);
    expect(scanSource(source, p39SpawnModule)).toEqual([]);
  });

  it("keeps the explicit TrustedLocal spawn in its fixed adapter template", () => {
    const files = productionRoots.flatMap(productionFiles);
    const directNativeModules = files
      .filter((file) => {
        const source = readFileSync(file, "utf8");
        return source.includes('from "node:child_process"');
      })
      .map(normalized)
      .sort();
    expect(directNativeModules).toEqual(
      [p39SpawnModule, nativePosixSpawnModule, trustedLocalSpawnModule].sort(),
    );
    const source = readFileSync(
      join(repoRoot, trustedLocalSpawnModule),
      "utf8",
    );
    expect(scanSource(source, trustedLocalSpawnModule)).toEqual([]);
    expect(callCount(source, "spawn")).toBe(1);
    expect(source).toContain("Explicit TrustedLocal execution");
    expect(source).toContain("policy limits are disclosure/best-effort only");
  });

  it("keeps the Native POSIX spawn inside the audited systemd+bwrap adapter", () => {
    const source = readFileSync(join(repoRoot, nativePosixSpawnModule), "utf8");
    expect(scanSource(source, nativePosixSpawnModule)).toEqual([]);
    expect(callCount(source, "execFile")).toBe(2);
    for (const token of [
      '"/usr/bin/systemd-run"',
      '"/usr/bin/systemctl"',
      '"/usr/bin/setpriv"',
      "LINUX_SANDBOX_EXECUTABLES.systemdRun",
      "LINUX_SANDBOX_EXECUTABLES.systemctl",
      '"--user"',
      '"--wait"',
      '"--collect"',
      '"--pipe"',
      '"/usr/bin/bwrap"',
      "LINUX_SANDBOX_EXECUTABLES.bwrap",
      "--property=MemoryMax=",
      '"--property=MemorySwapMax=0"',
      '"--property=OOMPolicy=kill"',
      "--property=TasksMax=",
      "--property=RuntimeMaxSec=",
      '"--property=KillMode=control-group"',
    ]) {
      expect(source).toContain(token);
    }
  });

  it("routes Windows write-through replacement through the fixed P39 helper", () => {
    const files = productionRoots.flatMap(productionFiles);
    const moveCallers = files
      .filter((file) =>
        readFileSync(file, "utf8").includes("moveV39ProtectedFileAtomically"),
      )
      .map(normalized)
      .sort();
    expect(moveCallers).toEqual([
      "adapters/persistence-sqlite/src/windows-security.ts",
      "apps/single-workspace/src/sandbox/sandbox-authority-provisioning-file-store.ts",
    ]);
    const source = readFileSync(join(repoRoot, p39SpawnModule), "utf8");
    const normalizedSource = source.replace(/\r\n?/gu, "\n");
    expect(
      createHash("sha256").update(normalizedSource, "utf8").digest("hex"),
    ).toBe("8277483a074bfd23a63e49219a29ca6855dee7cae4cb36302bc7262ef5e3683b");
    expect(
      hasSequence(
        tokenize(source).map(({ value }) => value),
        ["export", "const", "moveV39ProtectedFileAtomically", "=", "("],
      ),
    ).toBe(true);
    expect(source).toContain("MoveFileEx");
    expect(source).toContain('replaceExisting ? "9" : "8"');
    expect(source).toContain("WRITE_THROUGH");
    expect(source).toContain("const atomicMoveScript = [");
    expect(scanSource(source, p39SpawnModule)).toEqual([]);
  });
});
