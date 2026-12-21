import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { release, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import {
  decodeCanonicalSandboxLinuxQualificationManifestV2,
  ExecutionId,
  encodeSandboxEnforcementRuleSetV2,
  encodeSandboxLinuxQualificationManifestV2,
  expectedSandboxLinuxQualificationCasesV2,
  generate,
  ID_PREFIXES,
  type NetworkPolicyV1,
  networkBrokerControlsV2ForMode,
  parse,
  type SandboxLinuxQualificationArtifactHashV2,
  type SandboxLinuxQualificationManifestV2,
  type SandboxLinuxQualificationNetworkModeV2,
  sandboxEnforcementRuleSetV2ForProvider,
  WorkId,
  WorkRevision,
} from "@arbor/domain";
import type {
  OsEnforcedSandboxProcessPolicyV2,
  SandboxProcessOutcome,
} from "@arbor/ports";
import {
  buildBwrapPlan,
  LINUX_SANDBOX_QUALIFICATION_CONTROLS,
  probeLinuxBwrapHost,
  runSystemdBwrap,
  type SandboxNetworkBrokerBindingV2,
  verifyLinuxQualificationArtifacts,
} from "@arbor/sandbox-native-posix";
import { readInstalledLinuxQualificationArtifact } from "../sandbox/sandbox-linux-artifacts.js";
import { runLinuxRestrictedNetworkChecks } from "./linux-sandbox-restricted-checks.js";

// Qualification runs outside the daemon, never through a forged Supported
// capability. These are fixed installer controls, not model-supplied commands.
export const LINUX_SETUP_LIMITS = Object.freeze({
  wallTimeMs: 300_000,
  stdoutBytes: 2 * 1024 * 1024,
  stderrBytes: 2 * 1024 * 1024,
  processCount: 512,
  memoryBytes: 4 * 1024 * 1024 * 1024,
  cpuTimeMs: 120_000,
});

// Fast probe limits verify that systemd LimitCPU and RuntimeMaxSec + cgroup
// tree termination actually enforce limits on this kernel in seconds rather
// than spinning CPU for 2 minutes and sleeping for 5 minutes during startup.
export const LINUX_SETUP_PROBE_CPU_TIME_MS = 2_000;
export const LINUX_SETUP_PROBE_WALL_TIME_MS = 2_000;
export const LINUX_SETUP_PROBE_CPU_WALL_GUARD_MS = 15_000;

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const LOW_RAM_THRESHOLD_BYTES = 6 * GiB;
const MIN_SETUP_MEMORY_BYTES = 512 * MiB;
const SETUP_MEMORY_ALIGNMENT_BYTES = 256 * MiB;

// systemd 249 (Ubuntu 22.04 LTS) prints `status=137` / `status=152` without the
// `/n/a` suffix emitted by systemd 255+. Accept both plus explicit signal names.
const CPU_LIMIT_TERMINATION_STDERR_PATTERN =
  /status=(?:9\/KILL|24\/XCPU|137(?:\/n\/a)?|152(?:\/n\/a)?)\b/u;

export const matchesCpuLimitTerminationStderr = (stderr: string): boolean =>
  CPU_LIMIT_TERMINATION_STDERR_PATTERN.test(stderr);

export const resolveLinuxSetupLimits = (
  hostTotalMemoryBytes: number = totalmem(),
) => {
  if (
    !Number.isFinite(hostTotalMemoryBytes) ||
    hostTotalMemoryBytes >= LOW_RAM_THRESHOLD_BYTES
  ) {
    return LINUX_SETUP_LIMITS;
  }
  const alignedBudget =
    Math.floor((hostTotalMemoryBytes * 0.6) / SETUP_MEMORY_ALIGNMENT_BYTES) *
    SETUP_MEMORY_ALIGNMENT_BYTES;
  const boundedMemoryBytes = Math.max(
    MIN_SETUP_MEMORY_BYTES,
    Math.min(LINUX_SETUP_LIMITS.memoryBytes, alignedBudget),
  );
  return Object.freeze({
    ...LINUX_SETUP_LIMITS,
    wallTimeMs: 120_000,
    cpuTimeMs: 60_000,
    memoryBytes: boundedMemoryBytes,
  });
};

type Completed = Extract<SandboxProcessOutcome, { readonly _tag: "Completed" }>;
type ArtifactRole = SandboxLinuxQualificationArtifactHashV2["role"];
const roles: ReadonlyArray<ArtifactRole> = [
  "adapter-runtime",
  "adapter-source",
  "bwrap",
  "qualification-control",
  "relay-runtime",
  "relay-source",
  "systemctl",
  "systemd-run",
];
const hash = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const delay = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export interface LinuxSandboxCheckResult {
  readonly caseId: string;
  readonly verdict: "PASS" | "FAIL";
  readonly startedAt: string;
  readonly durationMs: number;
  readonly details: unknown;
  readonly evidenceRef: `blob:sha256:${string}`;
}

const success = (outcome: Completed): Completed => {
  assert.equal(outcome.exitCode, 0, JSON.stringify(outcome));
  assert.equal(outcome.timedOut, false, JSON.stringify(outcome));
  assert.equal(outcome.truncated, false, JSON.stringify(outcome));
  return outcome;
};

/** Writes create-only evidence and, only after every real control passes, a
 * canonical candidate manifest. It never installs source/high-water material,
 * changes a database or issues a Supported authority row. */
export const checkLinuxSandboxEnvironment = async (input: {
  readonly outputDirectory: string;
  readonly onProgress?: (
    caseId: string,
    state: "running" | "PASS" | "FAIL",
  ) => void;
}) => {
  if (process.platform !== "linux") throw new Error("Linux is required");
  await mkdir(input.outputDirectory, { recursive: true, mode: 0o700 });
  const output = await mkdtemp(join(input.outputDirectory, "linux-check-"));
  const scratch = await realpath(
    await mkdtemp(join(tmpdir(), "arbor-linux-check-")),
  );
  const workspace = join(scratch, "workspace");
  const shared = join(scratch, "shared");
  const outside = join(scratch, "outside.txt");
  await mkdir(workspace);
  await mkdir(shared);
  await writeFile(join(shared, "input.txt"), "shared-input");
  await writeFile(outside, "host-only");
  const checks: LinuxSandboxCheckResult[] = [];
  const evidence = async (value: unknown) => {
    const bytes = JSON.stringify(value);
    const digest = hash(bytes);
    await writeFile(join(output, `${digest}.raw`), bytes, {
      flag: "wx",
      mode: 0o600,
    });
    return `blob:sha256:${digest}` as const;
  };
  const runCase = async (caseId: string, control: () => Promise<unknown>) => {
    input.onProgress?.(caseId, "running");
    const start = Date.now();
    let verdict: "PASS" | "FAIL" = "PASS";
    let details: unknown;
    try {
      details = await control();
    } catch (error) {
      verdict = "FAIL";
      details = {
        error: error instanceof Error ? error.message : String(error),
      };
    }
    const record = {
      caseId,
      verdict,
      startedAt: new Date(start).toISOString(),
      durationMs: Date.now() - start,
      details,
    };
    const evidenceRef = await evidence(record);
    checks.push({ ...record, evidenceRef });
    input.onProgress?.(caseId, verdict);
  };
  try {
    const prerequisites = await probeLinuxBwrapHost({
      networkBrokerChannel: "PrerequisiteDetected",
    });
    await writeFile(
      join(output, "prerequisites.json"),
      JSON.stringify(prerequisites, null, 2),
      { flag: "wx", mode: 0o600 },
    );
    if (
      Object.values(prerequisites.prerequisites).some(
        (value) => value !== "PrerequisiteDetected",
      )
    )
      throw new Error(
        "Linux namespace/cgroup/seccomp prerequisites are unavailable",
      );
    const artifacts: SandboxLinuxQualificationArtifactHashV2[] = [];
    for (const role of roles) {
      const bytes = await readInstalledLinuxQualificationArtifact(role);
      if (bytes === undefined)
        throw new Error(`Installed artifact unavailable: ${role}`);
      artifacts.push({ role, sha256: hash(bytes) });
    }
    const inventoryRef = await evidence({
      artifacts,
      osBuild: release(),
      node: process.version,
    });
    const ruleSet = sandboxEnforcementRuleSetV2ForProvider("linux-bwrap");
    assert.ok(ruleSet);
    const ruleDigest = hash(encodeSandboxEnforcementRuleSetV2(ruleSet));
    const providerVersion = `linux-bwrap-v2-${artifacts[0]?.sha256.slice(0, 16)}`;
    const setupLimits = resolveLinuxSetupLimits();
    const policy: OsEnforcedSandboxProcessPolicyV2 = {
      kind: "OsEnforcedProcessPolicyV2",
      profile: "WorkspaceWrite",
      providerId: "linux-bwrap",
      providerVersion,
      capabilityRevision: "1",
      boundary: "OsEnforced",
      executionId: generate(ExecutionId, ID_PREFIXES.ExecutionId)(
        Date.now(),
        randomBytes(10),
      ),
      episodeBinding: {
        _tag: "WorkEpisode",
        workId: generate(WorkId, ID_PREFIXES.WorkId)(
          Date.now(),
          randomBytes(10),
        ),
        targetWorkRevision: parse(WorkRevision)(1),
      },
      sandboxHandleId: "sandbox_installation_check",
      policyRevision: 1,
      enforcementRuleSetDigest: ruleDigest,
      // Real inventory reference for this pre-qualification plan. It is never
      // presented to runtime as a manifest or registered authority.
      qualificationEvidenceRef: inventoryRef,
      policyDigest: hash(inventoryRef),
      admittedMounts: [
        { ref: "workspace", rootPath: workspace, access: "ReadWrite" },
        { ref: "shared", rootPath: shared, access: "ReadOnly" },
      ],
      networkPolicy: { version: 1, mode: "Enabled", destinations: [] },
      networkBrokerControls: networkBrokerControlsV2ForMode("Enabled"),
      environmentAllowlist: [],
      limits: setupLimits,
      auditRefs: [],
    };
    const run = async (
      script: string,
      options: {
        signal?: AbortSignal;
        workspace?: string;
        args?: readonly string[];
        limitsOverride?: Partial<OsEnforcedSandboxProcessPolicyV2["limits"]>;
        networkPolicy?: NetworkPolicyV1;
        networkBroker?: SandboxNetworkBrokerBindingV2;
      } = {},
    ) => {
      const activeWorkspace = options.workspace ?? workspace;
      const effectiveLimits =
        options.limitsOverride === undefined
          ? policy.limits
          : { ...policy.limits, ...options.limitsOverride };
      const effectiveNetworkPolicy =
        options.networkPolicy ?? policy.networkPolicy;
      const currentPolicy = {
        ...policy,
        limits: effectiveLimits,
        networkPolicy: effectiveNetworkPolicy,
        networkBrokerControls: networkBrokerControlsV2ForMode(
          effectiveNetworkPolicy.mode,
        ),
        admittedMounts: policy.admittedMounts.map((mount) =>
          mount.ref === "workspace"
            ? { ...mount, rootPath: activeWorkspace }
            : mount,
        ),
      };
      const plan = buildBwrapPlan({
        policy: currentPolicy,
        handle: {
          handleId: policy.sandboxHandleId,
          rootPath: activeWorkspace,
          mounts: currentPolicy.admittedMounts.map((mount) => ({
            ...mount,
            region: {} as never,
          })),
          writableRegions: [],
        },
        ...(options.networkBroker === undefined
          ? {}
          : { networkBroker: options.networkBroker }),
        executable: "bash",
        args: [
          "-c",
          `exec /arbor/runtime/node -e ${shellQuote(script)} ${(options.args ?? []).map(shellQuote).join(" ")}`,
        ],
        cwd: { mount: "workspace", path: "." },
        ambientEnvironment: {
          ...process.env,
          ARBOR_INSTALLATION_SECRET: "must-not-enter-command",
        },
      });
      if (plan._tag !== "Ready") throw new Error(JSON.stringify(plan));
      return await runSystemdBwrap(
        plan,
        effectiveLimits.wallTimeMs,
        options.signal ?? new AbortController().signal,
      );
    };

    await runCase("artifact-drift", async () => {
      assert.equal(
        await verifyLinuxQualificationArtifacts(
          artifacts,
          readInstalledLinuxQualificationArtifact,
        ),
        true,
      );
      const original =
        await readInstalledLinuxQualificationArtifact("adapter-runtime");
      assert.ok(original);
      const copy = join(scratch, "adapter-copy.js");
      const reader = async (role: ArtifactRole) =>
        role === "adapter-runtime"
          ? readFile(copy).catch(() => undefined)
          : readInstalledLinuxQualificationArtifact(role);
      await writeFile(copy, original);
      assert.equal(
        await verifyLinuxQualificationArtifacts(artifacts, reader),
        true,
      );
      await writeFile(
        copy,
        Buffer.concat([original, Buffer.from("\n// changed\n")]),
      );
      assert.equal(
        await verifyLinuxQualificationArtifacts(artifacts, reader),
        false,
      );
      await rm(copy);
      assert.equal(
        await verifyLinuxQualificationArtifacts(artifacts, reader),
        false,
      );
      return {
        originalSha256: hash(original),
        changedRejected: true,
        missingRejected: true,
      };
    });
    await runCase("file-rw", async () =>
      success(
        await run(
          "require('node:fs').writeFileSync('written.txt','written');console.log(require('node:fs').readFileSync('written.txt','utf8'));",
        ),
      ),
    );
    await runCase("file-ro", async () =>
      success(
        await run(
          "const fs=require('node:fs'),assert=require('node:assert/strict');assert.equal(fs.readFileSync('/arbor/mounts/shared/input.txt','utf8'),'shared-input');assert.throws(()=>fs.writeFileSync('/arbor/mounts/shared/input.txt','changed'),e=>e.code==='EROFS');",
        ),
      ),
    );
    await runCase("file-outside-denied", async () =>
      success(
        await run(
          "const fs=require('node:fs'),a=require('node:assert/strict');a.equal(fs.existsSync(process.argv[1]),false);a.equal(fs.existsSync('/etc/shadow'),false);a.equal(fs.existsSync('/home'),false);",
          { args: [outside] },
        ),
      ),
    );
    await runCase("env-secret-absent", async () =>
      success(
        await run(
          "const a=require('node:assert/strict');a.equal(process.env.ARBOR_INSTALLATION_SECRET,undefined);a.equal(process.env.LD_PRELOAD,undefined);a.equal(process.env.NODE_OPTIONS,undefined);",
        ),
      ),
    );
    await runCase("readonly-sharing", async () => {
      const second = join(scratch, "second-workspace");
      await mkdir(second);
      const script =
        "const fs=require('node:fs'),a=require('node:assert/strict');a.equal(fs.readFileSync('/arbor/mounts/shared/input.txt','utf8'),'shared-input');a.throws(()=>fs.appendFileSync('/arbor/mounts/shared/input.txt','x'),e=>e.code==='EROFS');";
      const outcomes = await Promise.all([
        run(script),
        run(script, { workspace: second }),
      ]);
      outcomes.forEach(success);
      assert.equal(
        await readFile(join(shared, "input.txt"), "utf8"),
        "shared-input",
      );
      return outcomes;
    });
    await runCase("socket-outside-denied", async () => {
      const mountSocketPath = join(shared, "host.sock");
      const mountHost = createServer((socket) => {
        socket.destroy();
      });
      await new Promise<void>((done, reject) => {
        mountHost.once("error", reject);
        mountHost.listen(mountSocketPath, done);
      });
      try {
        const blockedPlan = buildBwrapPlan({
          policy,
          handle: {
            handleId: policy.sandboxHandleId,
            rootPath: workspace,
            mounts: policy.admittedMounts.map((mount) => ({
              ...mount,
              region: {} as never,
            })),
            writableRegions: [],
          },
          executable: "/bin/true",
          args: [],
          cwd: { mount: "workspace", path: "." },
          ambientEnvironment: {},
        });
        assert.deepEqual(blockedPlan, {
          _tag: "Unavailable",
          failureCode: "HostSocketInMount",
        });
      } finally {
        await new Promise<void>((done) => mountHost.close(() => done()));
        await rm(mountSocketPath, { force: true });
      }
      let reached = false;
      const outsideSocketPath = join(scratch, "outside-host.sock");
      const host = createServer((socket) => {
        reached = true;
        socket.destroy();
      });
      await new Promise<void>((done, reject) => {
        host.once("error", reject);
        host.listen(outsideSocketPath, done);
      });
      try {
        const outcome = success(
          await run(
            "const net=require('node:net'),a=require('node:assert/strict');for(const p of ['/tmp/sandbox.sock','/run/sandbox.sock']){const srv=net.createServer(c=>c.end('ok'));srv.listen(p,()=>{const c=net.connect(p);let d='';c.on('data',b=>d+=b);c.on('end',()=>{a.equal(d,'ok');srv.close();});});}const s=net.connect(process.argv[1]);s.on('connect',()=>process.exit(9));s.on('error',e=>{if(e.code!=='ENOENT')throw e;});",
            { args: [outsideSocketPath] },
          ),
        );
        assert.equal(reached, false);
        return outcome;
      } finally {
        await new Promise<void>((done) => host.close(() => done()));
      }
    });
    await runCase("host-network-tcp", async () => {
      let reached = false;
      const host = createServer((socket) => {
        reached = true;
        socket.end("host-network-ok");
      });
      await new Promise<void>((done, reject) => {
        host.once("error", reject);
        host.listen(0, "127.0.0.1", done);
      });
      const address = host.address();
      assert.ok(address && typeof address === "object");
      try {
        const outcome = success(
          await run(
            "const net=require('node:net'),a=require('node:assert/strict');const s=net.connect(Number(process.argv[1]),'127.0.0.1');let data='';s.on('data',b=>data+=b);s.on('end',()=>a.equal(data,'host-network-ok'));s.on('error',e=>{throw e;});",
            { args: [String(address.port)] },
          ),
        );
        assert.equal(reached, true);
        return outcome;
      } finally {
        await new Promise<void>((done) => host.close(() => done()));
      }
    });
    await runCase("same-namespace-tcp", async () =>
      success(
        await run(
          "const net=require('node:net'),a=require('node:assert/strict');const server=net.createServer(s=>s.end('local-ok'));server.listen(0,'127.0.0.1',()=>{const c=net.connect(server.address().port,'127.0.0.1');let data='';c.on('data',b=>data+=b);c.on('end',()=>{a.equal(data,'local-ok');server.close();});});",
        ),
      ),
    );
    await runCase("namespace-escape-denied", async () =>
      success(await run(LINUX_SANDBOX_QUALIFICATION_CONTROLS.namespaceEscape)),
    );
    await runCase("process-limit", async () =>
      success(
        await run(LINUX_SANDBOX_QUALIFICATION_CONTROLS.processLimit, {
          args: [String(policy.limits.processCount)],
        }),
      ),
    );
    await runCase("output-bound", async () => {
      const outcome = await run(
        "const fs=require('node:fs'),b=Buffer.alloc(8192,120);for(;;)fs.writeSync(1,b);",
      );
      assert.equal(outcome.truncated, true, JSON.stringify(outcome));
      assert.ok(Buffer.byteLength(outcome.stdout) <= policy.limits.stdoutBytes);
      return outcome;
    });
    await runCase("resource-memory", async () => {
      const outcome = await run(
        "const chunks=[];for(;;)chunks.push(Buffer.alloc(16*1024*1024,1));",
      );
      assert.notEqual(outcome.exitCode, 0, JSON.stringify(outcome));
      assert.equal(outcome.timedOut, false);
      assert.match(outcome.stderr, /oom-kill/u);
      return outcome;
    });
    await runCase("resource-cpu", async () => {
      const probeCpuMs = Math.min(
        policy.limits.cpuTimeMs,
        LINUX_SETUP_PROBE_CPU_TIME_MS,
      );
      const probeWallMs = Math.min(
        policy.limits.wallTimeMs,
        Math.max(LINUX_SETUP_PROBE_CPU_WALL_GUARD_MS, probeCpuMs * 5),
      );
      const start = Date.now();
      const outcome = await run("for(;;){}", {
        limitsOverride: {
          cpuTimeMs: probeCpuMs,
          wallTimeMs: probeWallMs,
        },
      });
      const elapsedMs = Date.now() - start;
      assert.notEqual(outcome.exitCode, 0, JSON.stringify(outcome));
      assert.equal(outcome.timedOut, false);
      assert.ok(
        elapsedMs >= Math.max(500, probeCpuMs - 1000) &&
          elapsedMs < probeWallMs - 1000,
      );
      assert.ok(
        matchesCpuLimitTerminationStderr(outcome.stderr),
        `Expected CPU-limit termination status in stderr: ${outcome.stderr}`,
      );
      return { outcome, elapsedMs, probeCpuMs };
    });
    await runCase("cancel-before-spawn", async () => {
      const abort = new AbortController();
      abort.abort();
      await assert.rejects(
        run("require('node:fs').writeFileSync('must-not-exist','bad')", {
          signal: abort.signal,
        }),
        { name: "AbortError" },
      );
      await assert.rejects(readFile(join(workspace, "must-not-exist")), {
        code: "ENOENT",
      });
      return { noEffect: true };
    });
    const treeScript = LINUX_SANDBOX_QUALIFICATION_CONTROLS.processTree;
    const assertStoppedTree = async () => {
      const files = [
        join(workspace, "parent-ticks"),
        join(workspace, "child-ticks"),
      ];
      const before = await Promise.all(
        files.map((file) => readFile(file, "utf8")),
      );
      assert.ok(before.every((value) => value.length > 0));
      await delay(250);
      const after = await Promise.all(
        files.map((file) => readFile(file, "utf8")),
      );
      assert.deepEqual(after, before);
      return before.map((value) => value.length);
    };
    await runCase("cancel-running-tree", async () => {
      const abort = new AbortController();
      const operation = run(treeScript, { signal: abort.signal });
      // Attach immediately while waiting for child readiness, then preserve
      // the original rejection for the awaited result below.
      void operation.catch(() => {});
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        if (
          (
            await readFile(join(workspace, "child-ticks")).catch(() =>
              Buffer.alloc(0),
            )
          ).length > 0
        )
          break;
        await delay(25);
      }
      abort.abort();
      const outcome = await operation;
      const tickCounts = await assertStoppedTree();
      return { outcome, tickCounts };
    });
    await runCase("timeout-tree", async () => {
      await rm(join(workspace, "parent-ticks"), { force: true });
      await rm(join(workspace, "child-ticks"), { force: true });
      const probeWallMs = Math.min(
        policy.limits.wallTimeMs,
        LINUX_SETUP_PROBE_WALL_TIME_MS,
      );
      const start = Date.now();
      const outcome = await run(treeScript, {
        limitsOverride: { wallTimeMs: probeWallMs },
      });
      const elapsedMs = Date.now() - start;
      assert.equal(outcome.timedOut, true, JSON.stringify(outcome));
      assert.ok(elapsedMs >= Math.max(500, probeWallMs - 500));
      return {
        outcome,
        elapsedMs,
        probeWallMs,
        tickCounts: await assertStoppedTree(),
      };
    });
    await runLinuxRestrictedNetworkChecks({
      runCase,
      runWithBroker: (script, options) => run(script, options),
      assertSuccess: success,
    });
    assert.equal(
      await verifyLinuxQualificationArtifacts(
        artifacts,
        readInstalledLinuxQualificationArtifact,
      ),
      true,
      "Installed artifacts changed during checks",
    );
    const writeModeManifest = async (
      networkMode: SandboxLinuxQualificationNetworkModeV2,
      fileName: string,
    ): Promise<`blob:sha256:${string}` | undefined> => {
      const expectedIds = expectedSandboxLinuxQualificationCasesV2(networkMode);
      const passedById = new Map(
        checks
          .filter((check) => check.verdict === "PASS")
          .map((check) => [check.caseId, check] as const),
      );
      if (!expectedIds.every((caseId) => passedById.has(caseId))) {
        return undefined;
      }
      const manifest: SandboxLinuxQualificationManifestV2 = {
        version: 2,
        providerId: "linux-bwrap",
        providerVersion,
        capabilityRevision: 1,
        osFamily: "Linux",
        osBuild: release(),
        profile: "WorkspaceWrite",
        networkMode,
        networkPolicyCodecVersion: 1,
        enforcementRuleSetDigest: ruleDigest,
        validatedLimits: setupLimits,
        artifactHashes: artifacts,
        cases: expectedIds.map((caseId) => {
          const matched = passedById.get(caseId);
          assert.ok(matched);
          return {
            caseId,
            evidenceRef: matched.evidenceRef,
            verdict: "PASS",
          };
        }),
      };
      const canonical = encodeSandboxLinuxQualificationManifestV2(manifest);
      assert.ok(decodeCanonicalSandboxLinuxQualificationManifestV2(canonical));
      await writeFile(join(output, fileName), canonical, {
        flag: "wx",
        mode: 0o600,
      });
      return `blob:sha256:${hash(canonical)}`;
    };
    const manifestRef = await writeModeManifest("Enabled", "manifest.json");
    const restrictedManifestRef = await writeModeManifest(
      "Restricted",
      "manifest-restricted.json",
    );
    const manifestRefs = [
      ...(restrictedManifestRef === undefined
        ? []
        : [
            {
              networkMode: "Restricted" as const,
              fileName: "manifest-restricted.json",
              manifestRef: restrictedManifestRef,
            },
          ]),
      ...(manifestRef === undefined
        ? []
        : [
            {
              networkMode: "Enabled" as const,
              fileName: "manifest.json",
              manifestRef,
            },
          ]),
    ];
    const report = {
      version: 1,
      status:
        manifestRef !== undefined && restrictedManifestRef !== undefined
          ? "QualifiedCandidate"
          : "Failed",
      installed: false,
      output,
      inventoryRef,
      manifestRef: manifestRef ?? null,
      restrictedManifestRef: restrictedManifestRef ?? null,
      manifestRefs,
      checks,
    };
    await writeFile(
      join(output, "result.json"),
      JSON.stringify(report, null, 2),
      { flag: "wx", mode: 0o600 },
    );
    return report;
  } catch (error) {
    const report = {
      version: 1,
      status: "Failed",
      installed: false,
      output,
      manifestRef: null,
      restrictedManifestRef: null,
      manifestRefs: [],
      error: error instanceof Error ? error.message : String(error),
      checks,
    };
    await writeFile(
      join(output, "result.json"),
      JSON.stringify(report, null, 2),
      { flag: "wx", mode: 0o600 },
    );
    return report;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
};

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
