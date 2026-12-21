import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { EXIT_CODES } from "./cli-parser.mjs";

const lstatOrUndefined = (targetPath) => {
  try {
    return lstatSync(targetPath);
  } catch {
    return undefined;
  }
};

const CASE_NAMES_ZH = {
  "artifact-drift": "安装组件完整性",
  "file-rw": "项目文件读写",
  "file-ro": "只读文件保护",
  "file-outside-denied": "项目外文件隔离",
  "env-secret-absent": "宿主凭据隔离",
  "readonly-sharing": "只读共享文件",
  "socket-outside-denied": "宿主服务隔离",
  "host-loopback-denied": "宿主本地网络隔离",
  "same-namespace-tcp": "工作区内部服务连接",
  "namespace-escape-denied": "进程隔离边界",
  "raw-network-denied": "公网连接入口",
  "public-https": "公网 HTTPS 连接",
  "restricted-allow": "受控名单 HTTPS 放行",
  "restricted-deny": "受控名单拦截与明文 HTTP 拒绝",
  "private-target-denied": "内网目标隔离",
  "dns-mixed-denied": "混合网络地址检查",
  "dns-rebinding": "重复连接地址检查",
  "process-limit": "进程数量限制",
  "output-bound": "命令输出限制",
  "resource-memory": "内存限制",
  "resource-cpu": "CPU 时间限制",
  "cancel-before-spawn": "启动前取消",
  "cancel-running-tree": "运行中停止进程树",
  "timeout-tree": "超时后停止进程树",
};

export const runSandboxCli = async ({
  root,
  subcommand,
  force = false,
  databaseFile,
  locale = "en",
  json = false,
  quiet = false,
  prepareBuild,
  stdout = (text) => process.stdout.write(text),
  stderr = (text) => process.stderr.write(text),
}) => {
  if (process.platform !== "linux") {
    const msg =
      locale === "zh-CN"
        ? "隔离执行环境检查目前仅支持 Linux。"
        : "Linux sandbox environment commands are only supported on Linux.";
    if (json)
      stdout(
        `${JSON.stringify({ ok: false, status: "UnsupportedPlatform", error: msg })}\n`,
      );
    else stderr(`${msg}\n`);
    return EXIT_CODES.ENV_NOT_READY;
  }

  if (typeof prepareBuild === "function" && prepareBuild() === null) {
    const msg =
      locale === "zh-CN"
        ? "应用文件未准备好，请重新安装或构建 Arbor。"
        : "Application artifacts are not ready; rebuild or reinstall Arbor.";
    if (json) stdout(`${JSON.stringify({ ok: false, error: msg })}\n`);
    else stderr(`${msg}\n`);
    return EXIT_CODES.ENV_NOT_READY;
  }

  if (subcommand === "status") {
    try {
      const { probeInstalledLinuxSandbox } = await import(
        pathToFileURL(
          resolve(
            root,
            "apps/single-workspace/dist/sandbox/sandbox-linux-capability.js",
          ),
        ).href
      );
      const { defaultSandboxAuthorityPaths, defaultSandboxAuthoritySource } =
        await import(
          pathToFileURL(
            resolve(
              root,
              "apps/single-workspace/dist/sandbox/sandbox-authority-default.js",
            ),
          ).href
        );
      const paths = defaultSandboxAuthorityPaths();
      const source = defaultSandboxAuthoritySource();
      const capability = await probeInstalledLinuxSandbox(source);
      const ready = capability.status === "Supported";
      const payload = {
        ok: ready,
        status: capability.status,
        authorityDir: paths.protectedRoot,
        installed: source !== undefined,
        processExecutionMode: ready ? "NativeOsSupportedOnly" : "Disabled",
        ...(capability.abstractUnixIsolation === undefined
          ? {}
          : { abstractUnixIsolation: capability.abstractUnixIsolation }),
      };
      if (json) {
        stdout(`${JSON.stringify(payload, null, 2)}\n`);
      } else if (ready) {
        stdout(
          locale === "zh-CN"
            ? `✓ Linux 沙箱已就绪（NativeOsSupportedOnly，权威目录：${paths.protectedRoot}）\n`
            : `✓ Linux sandbox is ready (NativeOsSupportedOnly, authority: ${paths.protectedRoot})\n`,
        );
        if (capability.abstractUnixIsolation?.status === "Degraded") {
          stdout(
            locale === "zh-CN"
              ? `ℹ 提示：当前内核未启用 Landlock ABI v6（需要 Linux 6.12+），手动切到完全联网（Enabled）档位时不会拦截宿主抽象 Unix 套接字；默认的受控联网（Restricted）档位不受影响。\n`
              : `ℹ Notice: ${capability.abstractUnixIsolation.notice}\n`,
          );
        }
      } else {
        stdout(
          locale === "zh-CN"
            ? `! Linux 沙箱未就绪（状态：${capability.status}，权威目录：${paths.protectedRoot}）\n  运行 arbor sandbox setup 完成初始化。\n`
            : `! Linux sandbox is not ready (status: ${capability.status}, authority: ${paths.protectedRoot})\n  Run "arbor sandbox setup" to initialize.\n`,
        );
      }
      return ready ? EXIT_CODES.SUCCESS : EXIT_CODES.ENV_NOT_READY;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (json) stdout(`${JSON.stringify({ ok: false, error: detail })}\n`);
      else stderr(`${detail}\n`);
      return EXIT_CODES.ENV_NOT_READY;
    }
  }

  const isSetup = subcommand === "setup";
  const progressOut = json ? stderr : stdout;
  if (!quiet) {
    progressOut(
      locale === "zh-CN"
        ? "正在检查隔离执行环境（约需 10–15 秒，仅使用临时目录）…\n"
        : "Running real Linux sandbox isolation checks (~10-15 seconds, temporary directories only)...\n",
    );
  }

  const runOperation = isSetup
    ? (
        await import(
          pathToFileURL(
            resolve(
              root,
              "apps/single-workspace/dist/transport/linux-environment-install.js",
            ),
          ).href
        )
      )[
        force
          ? "reinstallLinuxSandboxEnvironment"
          : "installLinuxSandboxEnvironment"
      ]
    : (
        await import(
          pathToFileURL(
            resolve(
              root,
              "apps/single-workspace/dist/transport/linux-sandbox-checks.js",
            ),
          ).href
        )
      ).checkLinuxSandboxEnvironment;

  let report;
  try {
    report = await runOperation({
      outputDirectory: resolve(dirname(databaseFile), "environment-checks"),
      onProgress: (caseId, state) => {
        if (quiet) return;
        const label =
          locale === "zh-CN" ? (CASE_NAMES_ZH[caseId] ?? caseId) : caseId;
        const symbol = state === "running" ? "…" : state === "PASS" ? "✓" : "!";
        progressOut(`${symbol} ${label}\n`);
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      isSetup &&
      !force &&
      message.includes("An authority installation already exists")
    ) {
      const msg =
        locale === "zh-CN"
          ? "隔离执行环境已经安装；未修改现有环境。如需重新资格化，请运行 arbor sandbox setup --force。"
          : "Sandbox authority is already installed; existing authority left unchanged. Run `arbor sandbox setup --force` to requalify.";
      if (json) stdout(`${JSON.stringify({ ok: false, error: msg })}\n`);
      else stderr(`${msg}\n`);
      return EXIT_CODES.ENV_NOT_READY;
    }
    if (isSetup && force && message.includes("not a regular directory")) {
      const msg =
        locale === "zh-CN"
          ? "现有隔离执行环境路径不是受 Arbor 管理的普通目录；未修改任何内容。"
          : "Existing sandbox authority path is not a regular Arbor-managed directory; no changes made.";
      if (json) stdout(`${JSON.stringify({ ok: false, error: msg })}\n`);
      else stderr(`${msg}\n`);
      return EXIT_CODES.ENV_NOT_READY;
    }
    const msg =
      error?.code === "ELOCKED"
        ? locale === "zh-CN"
          ? "另一项环境安装正在运行；如果上次安装意外中断，请等约 30 秒后重试。"
          : "Another sandbox installation is currently running; wait ~30s and retry."
        : message;
    if (json) stdout(`${JSON.stringify({ ok: false, error: msg })}\n`);
    else stderr(`${msg}\n`);
    return EXIT_CODES.ENV_NOT_READY;
  }

  const ok = Boolean(
    report.installed || report.status === "QualifiedCandidate",
  );
  if (json) {
    stdout(`${JSON.stringify({ ok, ...report }, null, 2)}\n`);
    return ok ? EXIT_CODES.SUCCESS : EXIT_CODES.ENV_NOT_READY;
  }

  stdout(
    locale === "zh-CN"
      ? `检查记录：${report.output}\n`
      : `Check report: ${report.output}\n`,
  );
  if (report.installed) {
    stdout(
      locale === "zh-CN"
        ? "隔离执行环境已安装。重新启动 Arbor 后可选择隔离执行策略；项目文件权限仍需在工作台授权。\n"
        : "Linux sandbox installed. Restart Arbor to enable isolated execution.\n",
    );
    if (report.previousAuthorityDirectory !== undefined) {
      stdout(
        locale === "zh-CN"
          ? `旧隔离环境已保留：${report.previousAuthorityDirectory}。\n`
          : `Previous authority preserved at: ${report.previousAuthorityDirectory}\n`,
      );
    }
    return EXIT_CODES.SUCCESS;
  }
  if (report.status === "QualifiedCandidate") {
    stdout(
      locale === "zh-CN"
        ? "隔离环境检查通过。运行 arbor sandbox setup 可检查并安装到本机。\n"
        : "Sandbox checks passed. Run `arbor sandbox setup` to install.\n",
    );
    return EXIT_CODES.SUCCESS;
  }
  stderr(
    locale === "zh-CN"
      ? "隔离环境检查未通过，命令任务仍不可用。请查看检查记录。\n"
      : "Sandbox checks failed; command execution remains unavailable.\n",
  );
  return EXIT_CODES.ENV_NOT_READY;
};

/**
 * Internal Linux sandbox gate run automatically on every `arbor start`.
 * - Fast-path (~20ms): returns immediately when the existing authority already
 *   matches the current build/host as `Supported`.
 * - Auto-self-heal (~10-15s): transparently runs real isolation checks on first
 *   run OR after Arbor/kernel/bwrap updates (when `protectedRoot` is absent or
 *   a regular directory — never a symlink).
 * - Fail-closed block: refuses to fall back to `Disabled` if sandbox setup
 *   fails on this host (returns `EXIT_CODES.ENV_NOT_READY`).
 */
export const ensureLinuxSandboxReady = async ({
  root,
  cliEntryPath,
  databaseFile,
  locale = "en",
  json = false,
  quiet = false,
  platform = process.platform,
  env = process.env,
  stderr = (text) => process.stderr.write(text),
  loadDeps,
  runSetup,
}) => {
  if (platform !== "linux") {
    return { status: "skipped", exitCode: EXIT_CODES.SUCCESS };
  }
  const deps =
    typeof loadDeps === "function"
      ? await loadDeps()
      : await (async () => {
          const [providerConfigMod, authorityDefaultMod, capabilityMod] =
            await Promise.all([
              import(
                pathToFileURL(
                  resolve(
                    root,
                    "apps/single-workspace/dist/settings/provider-config.js",
                  ),
                ).href
              ),
              import(
                pathToFileURL(
                  resolve(
                    root,
                    "apps/single-workspace/dist/sandbox/sandbox-authority-default.js",
                  ),
                ).href
              ),
              import(
                pathToFileURL(
                  resolve(
                    root,
                    "apps/single-workspace/dist/sandbox/sandbox-linux-capability.js",
                  ),
                ).href
              ),
            ]);
          return {
            findArborConfigFile: providerConfigMod.findArborConfigFile,
            isExplicitlyDisabledOverride:
              providerConfigMod.isExplicitlyDisabledOverride,
            defaultSandboxAuthoritySource:
              authorityDefaultMod.defaultSandboxAuthoritySource,
            defaultSandboxAuthorityPaths:
              authorityDefaultMod.defaultSandboxAuthorityPaths,
            probeInstalledLinuxSandbox:
              capabilityMod.probeInstalledLinuxSandbox,
          };
        })();

  const configResult = deps.findArborConfigFile(databaseFile);
  if (
    configResult?.ok === true &&
    deps.isExplicitlyDisabledOverride(configResult.config)
  ) {
    return { status: "explicitly-disabled", exitCode: EXIT_CODES.SUCCESS };
  }

  const capability = await deps.probeInstalledLinuxSandbox(
    deps.defaultSandboxAuthoritySource(),
  );
  if (capability.status === "Supported") {
    return { status: "already-supported", exitCode: EXIT_CODES.SUCCESS };
  }

  const paths = deps.defaultSandboxAuthorityPaths();
  const existingAuthority = lstatOrUndefined(paths.protectedRoot);
  if (existingAuthority !== undefined && !existingAuthority.isDirectory()) {
    stderr(
      locale === "zh-CN"
        ? `隔离执行环境路径不是普通目录（${paths.protectedRoot}），已拒绝启动。\n`
        : `Sandbox authority path is not a regular directory (${paths.protectedRoot}); refusing to start.\n`,
    );
    return { status: "blocked", exitCode: EXIT_CODES.ENV_NOT_READY };
  }

  const isRefresh = existingAuthority !== undefined;
  if (!quiet) {
    stderr(
      isRefresh
        ? locale === "zh-CN"
          ? "检测到安装或系统环境已更新，正在自动刷新内部隔离沙箱（约需 10–15 秒）…\n"
          : "Updating internal Linux sandbox for current installation/host (~10-15 seconds)...\n"
        : locale === "zh-CN"
          ? "正在自动初始化内部隔离沙箱（约需 10–15 秒）…\n"
          : "Initializing internal Linux sandbox (~10-15 seconds)...\n",
    );
  }
  try {
    if (typeof runSetup === "function") {
      await runSetup({
        dataDir: dirname(databaseFile),
        force: isRefresh,
        quiet: json || quiet,
      });
    } else {
      execFileSync(
        process.execPath,
        [
          cliEntryPath,
          "sandbox",
          "setup",
          ...(isRefresh ? ["--force"] : []),
          "--data-dir",
          dirname(databaseFile),
          ...(json || quiet ? ["--quiet"] : []),
        ],
        {
          cwd: root,
          env,
          stdio: json ? ["ignore", "ignore", "inherit"] : "inherit",
        },
      );
    }
    return {
      status: isRefresh ? "refreshed" : "installed",
      exitCode: EXIT_CODES.SUCCESS,
    };
  } catch {
    stderr(
      locale === "zh-CN"
        ? "内部隔离沙箱不可用，已阻断启动（不降级裸跑）。请确认宿主机支持 Linux bwrap、unprivileged user namespace 及 systemd user cgroup v2。\n"
        : "Linux sandbox is unavailable; startup blocked (no fallback). Verify bwrap, unprivileged user namespaces, and systemd user cgroup v2 on this host.\n",
    );
    return { status: "blocked", exitCode: EXIT_CODES.ENV_NOT_READY };
  }
};

export const ensureFirstRunLinuxSandbox = ensureLinuxSandboxReady;
