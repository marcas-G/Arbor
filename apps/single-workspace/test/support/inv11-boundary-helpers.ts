import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ExecutionId,
  encodeSandboxEnforcementRuleSetV2,
  networkBrokerControlsV2ForMode,
  ProjectId,
  parse,
  sandboxEnforcementRuleSetV2ForProvider,
  VerificationId,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import {
  type IndependentVerificationProcessPolicyV1,
  type OsEnforcedSandboxProcessPolicyV2,
  SANDBOX_ENV_ALLOWLIST,
  type SandboxHandle,
  type SandboxProcessRunner,
  sha256Hex,
} from "@arbor/ports";
import {
  buildBwrapPlan,
  LINUX_SANDBOX_EXECUTABLES,
  type PolicyPlan,
} from "@arbor/sandbox-native-posix";
import { Effect } from "effect";
import { expect } from "vitest";
import { issueEphemeralDaemonToken } from "../../src/main/daemon-token.js";

export const CANARY_SECRETS = {
  password: "CANARY_ARBOR_SERVER_PASSWORD_INV11",
  authTokens: "CANARY_ARBOR_AUTH_TOKEN_INV11=user:local",
  secret: "CANARY_ARBOR_INTERNAL_SECRET_INV11",
  openaiKey: "CANARY_OPENAI_API_KEY_INV11",
} as const;

let cachedLiveBwrap: boolean | undefined;

export const hasLiveBwrap = (): boolean => {
  if (cachedLiveBwrap !== undefined) return cachedLiveBwrap;
  if (process.platform !== "linux") {
    cachedLiveBwrap = false;
    return false;
  }
  if (
    !existsSync(LINUX_SANDBOX_EXECUTABLES.bwrap) ||
    !existsSync(LINUX_SANDBOX_EXECUTABLES.setpriv)
  ) {
    cachedLiveBwrap = false;
    return false;
  }
  try {
    execFileSync(
      LINUX_SANDBOX_EXECUTABLES.bwrap,
      [
        "--unshare-user",
        "--unshare-net",
        "--disable-userns",
        "--assert-userns-disabled",
        "--ro-bind",
        "/",
        "/",
        "--",
        "/bin/true",
      ],
      { stdio: "ignore", timeout: 5000 },
    );
    cachedLiveBwrap = true;
    return true;
  } catch {
    cachedLiveBwrap = false;
    return false;
  }
};

export interface PoisonedContext {
  readonly outer: string;
  readonly dataDir: string;
  readonly wsDir: string;
  readonly verifyCopyDir: string;
  readonly dbFile: string;
  readonly tokenPath: string;
  readonly tokenValue: string;
  readonly poisonedEnv: NodeJS.ProcessEnv;
}

export const createPoisonedContext = (
  dirs: string[],
  cleanups: Array<() => Promise<void> | void>,
): PoisonedContext => {
  const outer = realpathSync.native(
    mkdtempSync(join(tmpdir(), "arbor-inv11-leak-")),
  );
  dirs.push(outer);
  const dataDir = join(outer, "arbor-data");
  const wsDir = join(outer, "workspace");
  const verifyCopyDir = join(outer, "verify-copy");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(verifyCopyDir, { recursive: true });

  const dbFile = join(dataDir, "arbor.db");
  const issued = issueEphemeralDaemonToken(dbFile);
  cleanups.push(() => issued.cleanup());
  if (issued.tokenPath === undefined) {
    throw new Error("ephemeral daemon.token path was not created");
  }

  const poisonedEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TZ: "UTC",
    HOME: outer,
    ARBOR_DAEMON_TOKEN: issued.token,
    ARBOR_SERVER_PASSWORD: CANARY_SECRETS.password,
    ARBOR_AUTH_TOKENS: CANARY_SECRETS.authTokens,
    ARBOR_DATA_DIR: dataDir,
    ARBOR_DB: dbFile,
    ARBOR_CONFIG: join(dataDir, "arbor.config.json"),
    ARBOR_SANDBOX_AUTHORITY_DIR: join(dataDir, "sandbox-authority"),
    ARBOR_SECRET_CANARY: CANARY_SECRETS.secret,
    OPENAI_API_KEY: CANARY_SECRETS.openaiKey,
  };

  return {
    outer,
    dataDir,
    wsDir,
    verifyCopyDir,
    dbFile,
    tokenPath: issued.tokenPath,
    tokenValue: issued.token,
    poisonedEnv,
  };
};

export const makeWorkspaceV2Policy = (input: {
  readonly rootDir: string;
  readonly networkMode: "Disabled" | "Enabled";
}): {
  readonly policy: OsEnforcedSandboxProcessPolicyV2;
  readonly handle: SandboxHandle;
} => {
  const ruleSet = sandboxEnforcementRuleSetV2ForProvider("linux-bwrap");
  if (ruleSet === undefined) throw new Error("linux-bwrap ruleSet missing");
  const policy: OsEnforcedSandboxProcessPolicyV2 = {
    kind: "OsEnforcedProcessPolicyV2",
    executionId: parse(ExecutionId)("exe_01960000-0000-7000-8000-000000000434"),
    episodeBinding: {
      _tag: "WorkEpisode",
      workId: parse(WorkId)("wrk_01960000-0000-7000-8000-000000000434"),
      targetWorkRevision: parse(WorkRevision)(1),
    },
    sandboxHandleId: "sbx_inv11_ws",
    policyRevision: 1,
    expiresAt: "2099-01-01T00:00:00.000Z",
    profile: "WorkspaceWrite",
    providerId: "linux-bwrap",
    providerVersion: "qualified-v2",
    capabilityRevision: "qualified-v2",
    enforcementRuleSetDigest: sha256Hex(
      encodeSandboxEnforcementRuleSetV2(ruleSet),
    ),
    qualificationEvidenceRef: `blob:sha256:${"a".repeat(64)}`,
    boundary: "OsEnforced",
    networkPolicy: { version: 1, mode: input.networkMode, destinations: [] },
    networkBrokerControls: networkBrokerControlsV2ForMode(input.networkMode),
    policyDigest: "b".repeat(64),
    admittedMounts: [
      { ref: "workspace", rootPath: input.rootDir, access: "ReadWrite" },
    ],
    environmentAllowlist: SANDBOX_ENV_ALLOWLIST,
    limits: {
      wallTimeMs: 15_000,
      stdoutBytes: 256 * 1024,
      stderrBytes: 256 * 1024,
      processCount: 32,
      memoryBytes: 512 * 1024 * 1024,
      cpuTimeMs: 15_000,
    },
    auditRefs: ["inv11-zero-leakage"],
  };
  const handle: SandboxHandle = {
    handleId: "sbx_inv11_ws",
    rootPath: input.rootDir,
    mounts: [
      {
        ref: "workspace",
        rootPath: input.rootDir,
        region: {
          resourceSpaceId: "filesystem",
          normalizedRegion: { kind: "FileTree", path: input.rootDir },
        },
        access: "ReadWrite",
      },
    ],
    writableRegions: [],
  };
  return { policy, handle };
};

export const makeVerificationV1Policy = (
  verifyCopyDir: string,
): {
  readonly policy: IndependentVerificationProcessPolicyV1;
  readonly handle: SandboxHandle;
} => {
  const ruleSet = sandboxEnforcementRuleSetV2ForProvider("linux-bwrap");
  if (ruleSet === undefined) throw new Error("linux-bwrap ruleSet missing");
  const policy: IndependentVerificationProcessPolicyV1 = {
    kind: "IndependentVerificationProcessPolicyV1",
    executionId: parse(ExecutionId)("exe_01960000-0000-7000-8000-000000000435"),
    verificationBinding: {
      version: 1,
      kind: "IndependentVerification",
      projectId: parse(ProjectId)("prj_01960000-0000-7000-8000-000000000434"),
      workspaceId: parse(WorkspaceId)(
        "ws_01960000-0000-7000-8000-000000000434",
      ),
      executionId: parse(ExecutionId)(
        "exe_01960000-0000-7000-8000-000000000435",
      ),
      verificationId: parse(VerificationId)(
        "ver_01960000-0000-7000-8000-000000000434",
      ),
      workId: parse(WorkId)("wrk_01960000-0000-7000-8000-000000000434"),
      targetWorkRevision: parse(WorkRevision)(1),
      copySetId: "copy_inv11_1",
      authorizationRevision: 1,
      sourceBasisDigest: "c".repeat(64),
      inputDigest: "d".repeat(64),
      inputManifestRef: `blob:sha256:${"e".repeat(64)}`,
      policyRevision: 1,
      issuedAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2099-01-01T00:00:00.000Z",
    },
    verificationMountQualificationEvidenceRef: `blob:sha256:${"e".repeat(64)}`,
    sandboxHandleId: "sbx_inv11_verify",
    policyRevision: 1,
    expiresAt: "2099-01-01T00:00:00.000Z",
    profile: "WorkspaceWrite",
    providerId: "linux-bwrap",
    providerVersion: "qualified-v2",
    capabilityRevision: "qualified-v2",
    enforcementRuleSetDigest: sha256Hex(
      encodeSandboxEnforcementRuleSetV2(ruleSet),
    ),
    qualificationEvidenceRef: `blob:sha256:${"a".repeat(64)}`,
    boundary: "OsEnforced",
    networkPolicy: { version: 1, mode: "Disabled", destinations: [] },
    networkBrokerControls: networkBrokerControlsV2ForMode("Disabled"),
    policyDigest: "f".repeat(64),
    admittedMounts: [
      { ref: "workspace", rootPath: verifyCopyDir, access: "ReadWrite" },
    ],
    environmentAllowlist: SANDBOX_ENV_ALLOWLIST,
    limits: {
      wallTimeMs: 15_000,
      stdoutBytes: 256 * 1024,
      stderrBytes: 256 * 1024,
      processCount: 32,
      memoryBytes: 512 * 1024 * 1024,
      cpuTimeMs: 15_000,
    },
    auditRefs: ["inv11-verifier-copy"],
  };
  const handle: SandboxHandle = {
    handleId: "sbx_inv11_verify",
    rootPath: verifyCopyDir,
    mounts: [
      {
        ref: "workspace",
        rootPath: verifyCopyDir,
        region: {
          resourceSpaceId: "filesystem",
          normalizedRegion: { kind: "FileTree", path: verifyCopyDir },
        },
        access: "ReadWrite",
      },
    ],
    writableRegions: [],
  };
  return { policy, handle };
};

export const assertNoCredentialLeakInPlan = (
  plan: PolicyPlan,
  ctx: PoisonedContext,
) => {
  expect(plan._tag).toBe("Ready");
  if (plan._tag !== "Ready") return;
  expect(plan.argv).toContain("--clearenv");
  const separatorIndex = plan.argv.indexOf("--");
  const bwrapOptions =
    separatorIndex === -1 ? plan.argv : plan.argv.slice(0, separatorIndex);
  const serializedOptions = bwrapOptions.join("\n");
  expect(serializedOptions).not.toContain(ctx.dataDir);
  expect(serializedOptions).not.toContain(ctx.tokenPath);
  for (let i = 0; i < bwrapOptions.length - 1; i += 1) {
    if (bwrapOptions[i] === "--setenv") {
      const envKey = bwrapOptions[i + 1] ?? "";
      expect(envKey).not.toMatch(/^ARBOR_/iu);
      expect(envKey).not.toBe("OPENAI_API_KEY");
    }
  }
  const serializedArgv = plan.argv.join("\n");
  expect(serializedArgv).not.toContain(ctx.tokenValue);
  expect(serializedArgv).not.toContain(CANARY_SECRETS.password);
  expect(serializedArgv).not.toContain(CANARY_SECRETS.authTokens);
  expect(serializedArgv).not.toContain(CANARY_SECRETS.secret);
  expect(serializedArgv).not.toContain(CANARY_SECRETS.openaiKey);
  for (const key of Object.keys(plan.env)) {
    expect(key).not.toMatch(/^ARBOR_/iu);
    expect(key).not.toBe("OPENAI_API_KEY");
  }
};

export const runLiveBwrapProbe = (
  plan: Extract<PolicyPlan, { readonly _tag: "Ready" }>,
): { readonly stdout: string; readonly exitCode: number } => {
  try {
    const stdout = execFileSync(
      LINUX_SANDBOX_EXECUTABLES.bwrap,
      [...plan.argv],
      {
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    return { stdout, exitCode: 0 };
  } catch (err) {
    const e = err as {
      readonly status?: number;
      readonly stdout?: string | Buffer;
    };
    return {
      stdout:
        typeof e.stdout === "string"
          ? e.stdout
          : Buffer.isBuffer(e.stdout)
            ? e.stdout.toString("utf8")
            : "",
      exitCode: e.status ?? 1,
    };
  }
};

export const runLiveBwrapProbeAsync = (
  plan: Extract<PolicyPlan, { readonly _tag: "Ready" }>,
): Promise<{
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}> =>
  new Promise((resolve) => {
    execFile(
      LINUX_SANDBOX_EXECUTABLES.bwrap,
      [...plan.argv],
      { encoding: "utf8", timeout: 15_000 },
      (err, stdout, stderr) => {
        if (err === null) {
          resolve({ stdout, stderr, exitCode: 0 });
          return;
        }
        const e = err as { readonly code?: number | string };
        resolve({
          stdout,
          stderr,
          exitCode: typeof e.code === "number" ? e.code : 1,
        });
      },
    );
  });

export const makeBwrapSandboxRunner = (
  ctx: PoisonedContext,
): SandboxProcessRunner => {
  const { policy, handle } = makeWorkspaceV2Policy({
    rootDir: ctx.wsDir,
    networkMode: "Disabled",
  });
  return (req) =>
    Effect.sync(() => {
      const plan = buildBwrapPlan({
        policy,
        handle,
        executable: req.executable,
        args: req.args,
        cwd: req.cwd,
        ambientEnvironment: {
          ...ctx.poisonedEnv,
          ...req.ambientEnvironment,
        },
      });
      assertNoCredentialLeakInPlan(plan, ctx);
      if (plan._tag !== "Ready") {
        throw new Error(`bwrap plan unavailable: ${plan.failureCode}`);
      }
      if (!hasLiveBwrap()) {
        return {
          _tag: "Completed" as const,
          exitCode: 0,
          stdout: "",
          stderr: "",
          timedOut: false,
          truncated: false,
        };
      }
      const res = runLiveBwrapProbe(plan);
      return {
        _tag: "Completed" as const,
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: "",
        timedOut: false,
        truncated: false,
      };
    });
};
