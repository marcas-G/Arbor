import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { EXIT_CODES } from "./cli-parser.mjs";

const SENSITIVE_HEADER_RE =
  /authorization|api[-_]?key|token|secret|cookie|password/iu;

const readJsonSafe = (filePath) => {
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { status: "missing" };
    return { status: "unreadable", reason: error?.code ?? "EIO" };
  }
  try {
    const data = JSON.parse(raw);
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      return { status: "invalid", reason: "Root must be a JSON object" };
    }
    return { status: "ok", data };
  } catch {
    return { status: "invalid", reason: "JSON parse failed" };
  }
};

const inspectSecret = (secret, configDir, env = process.env) => {
  if (!secret || typeof secret !== "object") {
    return {
      secretConfigured: false,
      reachable: false,
      kind: "none",
      reason: "no secret configured",
    };
  }
  if (secret.kind === "env") {
    const ref = typeof secret.ref === "string" ? secret.ref : "";
    const val = ref.length > 0 ? env[ref]?.trim() : undefined;
    return {
      kind: "env",
      secretConfigured: Boolean(val),
      secretHint: ref.length > 0 ? `env:${ref}` : undefined,
      reachable: Boolean(val),
      ...(val ? {} : { reason: `env variable '${ref}' is unset or empty` }),
    };
  }
  if (secret.kind === "inline") {
    const val = typeof secret.value === "string" ? secret.value.trim() : "";
    const hint =
      val.length >= 12
        ? `${val.slice(0, 3)}…${val.slice(-4)}`
        : val
          ? "****"
          : undefined;
    return {
      kind: "inline",
      secretConfigured: val.length > 0,
      ...(hint ? { secretHint: hint } : {}),
      reachable: val.length > 0,
      ...(val.length > 0 ? {} : { reason: "inline secret value is empty" }),
    };
  }
  if (secret.kind === "file") {
    const ref = typeof secret.ref === "string" ? secret.ref : "";
    if (!ref || (!isAbsolute(ref) && typeof secret.root !== "string")) {
      return {
        kind: "file",
        secretConfigured: false,
        reachable: false,
        reason: "file secret requires absolute ref or root",
      };
    }
    const rootDir =
      typeof secret.root === "string" ? resolve(secret.root) : configDir;
    const full = resolve(rootDir, ref);
    try {
      const dirStat = lstatSync(dirname(full));
      const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
      const fd = openSync(full, openFlags);
      let fileStat;
      let val;
      try {
        fileStat = fstatSync(fd);
        val = fileStat.isFile() ? readFileSync(fd, "utf8").trim() : "";
      } finally {
        closeSync(fd);
      }
      const permsOk =
        !dirStat.isSymbolicLink() &&
        dirStat.isDirectory() &&
        fileStat.isFile() &&
        (dirStat.mode & 0o077) === 0 &&
        (fileStat.mode & 0o077) === 0;
      const hint =
        val.length >= 12
          ? `${val.slice(0, 3)}…${val.slice(-4)}`
          : val.length > 0
            ? "****"
            : undefined;
      return {
        kind: "file",
        secretConfigured: val.length > 0,
        ...(hint ? { secretHint: hint } : {}),
        reachable: val.length > 0 && permsOk,
        permsOk,
        ...(val.length === 0
          ? { reason: "secret file is empty" }
          : !permsOk
            ? {
                reason:
                  "secret file or directory has unsafe permissions or is a symlink",
              }
            : {}),
      };
    } catch (error) {
      return {
        kind: "file",
        secretConfigured: false,
        reachable: false,
        reason: `secret file unavailable (${error?.code ?? "error"})`,
      };
    }
  }
  return {
    kind: String(secret.kind ?? "unknown"),
    secretConfigured: false,
    reachable: false,
    reason: "unsupported secret kind",
  };
};

const redactHeaders = (headers) => {
  if (!Array.isArray(headers)) return undefined;
  return headers.map((entry) => {
    if (typeof entry !== "object" || entry === null) return {};
    return Object.fromEntries(
      Object.entries(entry).map(([k, v]) => [
        k,
        SENSITIVE_HEADER_RE.test(k) ? "[REDACTED]" : v,
      ]),
    );
  });
};

const redactDeployment = (dep, configDir, env) => {
  if (typeof dep !== "object" || dep === null) return null;
  const info = inspectSecret(dep.secret, configDir, env);
  const out = {
    deploymentId: dep.deploymentId,
    ...(dep.protocolFamily ? { protocolFamily: dep.protocolFamily } : {}),
    modelRef: dep.modelRef,
    ...(dep.endpoint ? { endpoint: dep.endpoint } : {}),
    ...(dep.wireModelName ? { wireModelName: dep.wireModelName } : {}),
    secretConfigured: info.secretConfigured,
    ...(info.secretHint ? { secretHint: info.secretHint } : {}),
    secretKind: info.kind,
    ...(dep.executionPolicyOverrides
      ? { executionPolicyOverrides: dep.executionPolicyOverrides }
      : {}),
    ...(dep.extraHeaders
      ? { extraHeaders: redactHeaders(dep.extraHeaders) }
      : {}),
    ...(dep.reasoning ? { reasoning: dep.reasoning } : {}),
  };
  return out;
};

const redactServices = (services, configDir, env) => {
  if (!services || typeof services !== "object") return null;
  const ws = services.webSearch;
  const gitList = Array.isArray(services.gitCredentials)
    ? services.gitCredentials
    : [];
  return {
    webSearch:
      ws && typeof ws === "object"
        ? {
            providerKind: ws.providerKind,
            ...(ws.endpoint ? { endpoint: ws.endpoint } : {}),
            enabled: ws.enabled === true,
            secretConfigured: inspectSecret(ws.secret, configDir, env)
              .secretConfigured,
          }
        : null,
    gitCredentials: gitList.map((g) => ({
      projectId: g?.projectId,
      host: g?.host,
      ...(g?.username ? { username: g.username } : {}),
      secretConfigured: inspectSecret(g?.secret, configDir, env)
        .secretConfigured,
    })),
  };
};

const checkMode = (targetPath, forbiddenMask, expectDir) => {
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink())
      return { ok: false, reason: "symlink not allowed" };
    if (expectDir && !st.isDirectory())
      return { ok: false, reason: "not a directory" };
    if (!expectDir && !st.isFile())
      return { ok: false, reason: "not a regular file" };
    if ((st.mode & forbiddenMask) !== 0) {
      const octal = (st.mode & 0o777).toString(8).padStart(4, "0");
      return { ok: false, reason: `unsafe mode ${octal}` };
    }
    return { ok: true };
  } catch (error) {
    if (error?.code === "ENOENT") return { ok: true, missing: true };
    return { ok: false, reason: error?.code ?? "stat failed" };
  }
};

export const runConfigCli = ({
  subcommand,
  runtimeContext,
  locale = "en",
  json = false,
  env = process.env,
  stdout = (text) => process.stdout.write(text),
  stderr = (text) => process.stderr.write(text),
}) => {
  if (subcommand === "path") {
    const payload = {
      configFile: runtimeContext.configFile,
      servicesFile: runtimeContext.servicesFile,
      secretsDir: runtimeContext.secretsDir,
      dataDir: runtimeContext.dataDir,
      databaseFile: runtimeContext.databaseFile,
      blobDir: runtimeContext.blobDir,
      sandboxAuthorityDir: runtimeContext.sandboxAuthorityDir,
      stateDir: runtimeContext.stateDir,
      logsDir: runtimeContext.logsDir,
      cacheDir: runtimeContext.cacheDir,
      legacyDataDirDetected: Boolean(runtimeContext.legacyDataDirDetected),
      ...(runtimeContext.projectRoot
        ? { projectRoot: runtimeContext.projectRoot }
        : {}),
    };
    if (json) {
      stdout(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      const lines = Object.entries(payload).map(([k, v]) => `${k}: ${v}`);
      stdout(`${lines.join("\n")}\n`);
    }
    return EXIT_CODES.SUCCESS;
  }

  const configDir = dirname(runtimeContext.configFile);
  const cfgRes = readJsonSafe(runtimeContext.configFile);
  const svcRes = readJsonSafe(runtimeContext.servicesFile);

  if (subcommand === "show") {
    if (cfgRes.status === "invalid" || cfgRes.status === "unreadable") {
      const errObj = {
        ok: false,
        path: runtimeContext.configFile,
        reason: cfgRes.reason,
      };
      if (json) stdout(`${JSON.stringify(errObj, null, 2)}\n`);
      else
        stderr(
          `Invalid config at ${runtimeContext.configFile}: ${cfgRes.reason}\n`,
        );
      return EXIT_CODES.CONFIG_INVALID;
    }
    const cfg = cfgRes.status === "ok" ? cfgRes.data : null;
    const svc = svcRes.status === "ok" ? svcRes.data : null;
    const redacted = {
      configured: cfg !== null,
      configFile: runtimeContext.configFile,
      servicesFile: runtimeContext.servicesFile,
      runtime: cfg?.runtime ?? null,
      defaultDeploymentId:
        cfg?.defaultDeploymentId ?? cfg?.provider?.deploymentId ?? null,
      provider: cfg?.provider
        ? redactDeployment(cfg.provider, configDir, env)
        : null,
      deployments: Array.isArray(cfg?.deployments)
        ? cfg.deployments.map((d) => redactDeployment(d, configDir, env))
        : cfg?.provider
          ? [redactDeployment(cfg.provider, configDir, env)]
          : [],
      services: redactServices(svc ?? cfg, configDir, env),
    };
    stdout(`${JSON.stringify(redacted, null, 2)}\n`);
    return EXIT_CODES.SUCCESS;
  }

  if (subcommand === "validate") {
    const issues = [];
    if (cfgRes.status === "missing") {
      issues.push({
        field: "configFile",
        severity: "error",
        message:
          locale === "zh-CN"
            ? `未找到配置文件：${runtimeContext.configFile}`
            : `Config file not found: ${runtimeContext.configFile}`,
      });
    } else if (cfgRes.status !== "ok") {
      issues.push({
        field: "configFile",
        severity: "error",
        message: `${runtimeContext.configFile}: ${cfgRes.reason}`,
      });
    } else {
      const cfg = cfgRes.data;
      const deps = Array.isArray(cfg.deployments)
        ? cfg.deployments
        : cfg.provider
          ? [cfg.provider]
          : [];
      if (deps.length === 0) {
        issues.push({
          field: "provider",
          severity: "error",
          message: "No provider or deployments configured",
        });
      }
      for (const dep of deps) {
        if (
          typeof dep?.deploymentId !== "string" ||
          dep.deploymentId.length === 0 ||
          typeof dep?.modelRef !== "string" ||
          dep.modelRef.length === 0
        ) {
          issues.push({
            field: "deployments",
            severity: "error",
            message: "deploymentId and modelRef must be non-empty strings",
          });
        }
        if (dep?.secret !== undefined) {
          const sec = inspectSecret(dep.secret, configDir, env);
          if (!sec.reachable) {
            issues.push({
              field: `deployments.${dep.deploymentId ?? "unknown"}.secret`,
              severity: "error",
              message: sec.reason ?? "SecretRef is unreachable",
            });
          }
        }
      }
      const hasInlineSecret = deps.some(
        (dep) => dep?.secret?.kind === "inline",
      );
      const cfgPerm = checkMode(
        runtimeContext.configFile,
        hasInlineSecret ? 0o077 : 0o022,
        false,
      );
      if (!cfgPerm.ok) {
        issues.push({
          field: "configFile.mode",
          severity: "error",
          message: `${runtimeContext.configFile}: ${cfgPerm.reason}`,
        });
      }
    }

    if (svcRes.status === "invalid" || svcRes.status === "unreadable") {
      issues.push({
        field: "servicesFile",
        severity: "error",
        message: `${runtimeContext.servicesFile}: ${svcRes.reason}`,
      });
    } else if (svcRes.status === "ok") {
      const svcPerm = checkMode(runtimeContext.servicesFile, 0o022, false);
      if (!svcPerm.ok) {
        issues.push({
          field: "servicesFile.mode",
          severity: "error",
          message: `${runtimeContext.servicesFile}: ${svcPerm.reason}`,
        });
      }
    }

    try {
      statSync(runtimeContext.secretsDir);
      const secDirPerm = checkMode(runtimeContext.secretsDir, 0o077, true);
      if (!secDirPerm.ok) {
        issues.push({
          field: "secretsDir.mode",
          severity: "error",
          message: `${runtimeContext.secretsDir}: ${secDirPerm.reason}`,
        });
      }
    } catch {
      // Secrets directory is optional when using env secrets or loopback endpoints.
    }

    const ok = issues.length === 0;
    if (json) {
      stdout(
        `${JSON.stringify({ ok, configFile: runtimeContext.configFile, issues }, null, 2)}\n`,
      );
    } else if (ok) {
      stdout(
        locale === "zh-CN"
          ? `✓ 配置校验通过（${runtimeContext.configFile}）\n`
          : `✓ Configuration is valid (${runtimeContext.configFile})\n`,
      );
    } else {
      for (const issue of issues) {
        stderr(`! [${issue.field}] ${issue.message}\n`);
      }
    }
    return ok ? EXIT_CODES.SUCCESS : EXIT_CODES.CONFIG_INVALID;
  }

  return EXIT_CODES.USAGE_ERROR;
};
