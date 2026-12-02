import { statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { EXIT_CODES } from "./cli-parser.mjs";

const fileExists = (p) => {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
};

export const runModelsCli = async ({
  root,
  subcommand,
  args = [],
  runtimeContext,
  locale = "en",
  json = false,
  prepareBuild,
  stdout = (text) => process.stdout.write(text),
  stderr = (text) => process.stderr.write(text),
}) => {
  const settingsModulePath = resolve(
    root,
    "apps/single-workspace/dist/settings/external-service-settings.js",
  );
  if (!fileExists(settingsModulePath)) {
    if (typeof prepareBuild === "function" && prepareBuild() === null) {
      const msg =
        locale === "zh-CN"
          ? "应用构建尚未就绪，无法读取模型部署。"
          : "Application build is not ready; unable to inspect model deployments.";
      if (json) stdout(`${JSON.stringify({ ok: false, error: msg })}\n`);
      else stderr(`${msg}\n`);
      return EXIT_CODES.ENV_NOT_READY;
    }
  }
  if (!fileExists(settingsModulePath)) {
    const msg =
      locale === "zh-CN"
        ? "未找到外部服务配置模块，请先构建 Arbor。"
        : "External service settings module not found; build Arbor first.";
    if (json) stdout(`${JSON.stringify({ ok: false, error: msg })}\n`);
    else stderr(`${msg}\n`);
    return EXIT_CODES.ENV_NOT_READY;
  }

  const { makeExternalServiceSettings } = await import(
    pathToFileURL(settingsModulePath).href
  );
  let settings;
  let listed;
  try {
    settings = makeExternalServiceSettings({
      configPath: runtimeContext.configFile,
    });
    listed = settings.listModelDeployments();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (json) stdout(`${JSON.stringify({ ok: false, error: detail })}\n`);
    else stderr(`${detail}\n`);
    return EXIT_CODES.CONFIG_INVALID;
  }

  if (subcommand === "list") {
    if (json) {
      stdout(`${JSON.stringify({ ok: true, ...listed }, null, 2)}\n`);
      return EXIT_CODES.SUCCESS;
    }
    if (listed.deployments.length === 0) {
      stdout(
        locale === "zh-CN"
          ? "尚未配置任何模型部署。\n"
          : "No model deployments configured.\n",
      );
      return EXIT_CODES.SUCCESS;
    }
    for (const dep of listed.deployments) {
      const marker = dep.isDefault ? "*" : " ";
      const cred = dep.secretConfigured
        ? (dep.secretHint ?? "configured")
        : "none";
      const model = dep.wireModelName ?? dep.modelRef;
      stdout(
        `${marker} ${dep.deploymentId}  [${dep.protocolFamily}]  ${model}  (${dep.qualificationBadge})  cred=${cred}  ${dep.endpoint}\n`,
      );
    }
    return EXIT_CODES.SUCCESS;
  }

  if (subcommand === "test") {
    const targetId = args[0] ?? listed.defaultDeploymentId ?? undefined;
    if (!targetId) {
      const msg =
        locale === "zh-CN"
          ? "尚未配置可测试的模型部署。"
          : "No configured model deployment found to test.";
      if (json) stdout(`${JSON.stringify({ ok: false, error: msg })}\n`);
      else stderr(`${msg}\n`);
      return EXIT_CODES.CONFIG_INVALID;
    }
    const existing = settings.getModelDeployment(targetId);
    if (!existing) {
      const msg =
        locale === "zh-CN"
          ? `未找到模型部署：${targetId}`
          : `Model deployment not found: ${targetId}`;
      if (json) stdout(`${JSON.stringify({ ok: false, error: msg })}\n`);
      else stderr(`${msg}\n`);
      return EXIT_CODES.CONFIG_INVALID;
    }
    try {
      const result = await settings.testModelDeployment(targetId, {});
      if (json) {
        stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else if (result.ok) {
        stdout(
          locale === "zh-CN"
            ? `✓ 模型部署 ${targetId} 连通性探活通过（${result.qualificationBadge}）\n`
            : `✓ Model deployment ${targetId} probe passed (${result.qualificationBadge})\n`,
        );
      } else {
        stderr(
          locale === "zh-CN"
            ? `! 模型部署 ${targetId} 探活失败：${result.problemCode ?? "unknown"} ${result.summary ?? ""}\n`
            : `! Model deployment ${targetId} probe failed: ${result.problemCode ?? "unknown"} ${result.summary ?? ""}\n`,
        );
      }
      return result.ok ? EXIT_CODES.SUCCESS : EXIT_CODES.RUNTIME_ERROR;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (json) stdout(`${JSON.stringify({ ok: false, error: detail })}\n`);
      else stderr(`${detail}\n`);
      return EXIT_CODES.RUNTIME_ERROR;
    }
  }

  return EXIT_CODES.USAGE_ERROR;
};
