import { Schema } from "effect";
import type { AttentionSource } from "./views.js";

export const CANONICAL_ATTENTION_CODES = [
  "DependencyUnfulfillable",
  "Deadlock",
  "RuntimeSafetyEnvelope",
  "RecoveryEscalation",
  "AssignWorkTargetBindingFailure",
  "DeliverReplayFailure",
  "ToolObservationReplayEvidenceFailure",
  "LegacyAdoptionEvidenceInsufficient",
  "WorkspaceResourceActivationPending",
  "SandboxProviderUnavailable",
  "SandboxRecoveryBindingFailure",
  "SandboxPolicyDecisionRequired",
  "ProcessExecutionUnavailable",
  "VerificationSignalReconciliation",
  "SubmittedDecisionBindingFailure",
  "TerminalProviderFailure",
  "TerminalProviderFailureIntegrity",
  "ConversationNeedsAttention",
  "WorkEpisodeBlocked",
  "VerifierOrphan",
  "VacantProducer",
] as const;

export const CanonicalAttentionCodeSchema = Schema.Literals(
  CANONICAL_ATTENTION_CODES,
);
export type CanonicalAttentionCode = typeof CanonicalAttentionCodeSchema.Type;

const CANONICAL_ATTENTION_ALIASES: ReadonlyMap<string, CanonicalAttentionCode> =
  new Map<string, CanonicalAttentionCode>([
    ...CANONICAL_ATTENTION_CODES.map(
      (code): readonly [string, CanonicalAttentionCode] => [code, code],
    ),
    ["F18VerificationSignalReconciliation", "VerificationSignalReconciliation"],
    ["ReconciliationEscalated", "RecoveryEscalation"],
    ["WaitingOnVacantProducer", "VacantProducer"],
  ]);

/** Canonicalizes legacy or derive-side attention sources without throwing on unknown inputs. */
export function canonicalizeAttentionSource(
  source: AttentionSource | string,
): CanonicalAttentionCode {
  return CANONICAL_ATTENTION_ALIASES.get(source) ?? "RecoveryEscalation";
}

export const LocaleSchema = Schema.Literals(["zh-CN", "en"]);
export type Locale = typeof LocaleSchema.Type;

export const resolveLocale = (lang?: string): Locale => {
  if (lang === undefined) return "en";
  const normalized = lang.trim().toLowerCase();
  if (normalized.startsWith("zh")) {
    return "zh-CN";
  }
  return "en";
};

export const STRUCTURED_PROBLEM_CODES = [
  "auth/unauthenticated",
  "auth/local-listener-required",
  "transport/untrusted-origin",
  "transport/invalid-request",
  "transport/not-found",
  "transport/not-implemented",
  "InvalidCommandPayload",
  "model/configuration-required",
  "work/sealed-read-only",
  "project/directory-rebind-required",
  "permission/mode-denied",
  "permission/ceiling-exceeded",
  "outcome-unknown/replay-forbidden",
  "provider/l3-unverified",
  "provider/connection-failed",
  "backup/migration-aborted",
  "preview/port-unavailable",
  "environment/sandbox-unavailable",
  "work/readmission-held",
  "changeset/merge-conflict",
  "changeset/out-of-scope",
] as const;

export const StructuredProblemCodeSchema = Schema.Literals(
  STRUCTURED_PROBLEM_CODES,
);
export type StructuredProblemCode = typeof StructuredProblemCodeSchema.Type;

export type ProblemMessageCatalog = Readonly<
  Record<Locale, Readonly<Record<StructuredProblemCode, string>>>
>;

export const PROBLEM_MESSAGE_CATALOG: ProblemMessageCatalog = {
  "zh-CN": {
    "auth/unauthenticated": "缺少或无效的本地访问凭据。",
    "auth/local-listener-required":
      "未配置远端认证器时仅允许绑定本机回环监听地址。",
    "transport/untrusted-origin": "请求来源未通过本机同源安全边界校验。",
    "transport/invalid-request": "请求负载无效：{detail}。",
    "transport/not-found": "请求的资源或接口不存在：{path}。",
    "transport/not-implemented":
      "接口 {feature} 已纳入契约，将在 {targetWave} 接入真实服务。",
    InvalidCommandPayload: "命令负载校验失败（{commandType}）。",
    "model/configuration-required":
      "请先完成模型提供商配置并通过连通性检查后再启动任务。",
    "work/sealed-read-only":
      "Work {workId} 因完整性原因已只读封存，请创建替代 Work 继续。",
    "project/directory-rebind-required":
      "Project {projectId} 目录归属待确认，当前处于只读态，请重新绑定目录。",
    "permission/mode-denied":
      "当前 Workspace 权限模式 {permissionMode} 不允许执行工具 {toolName}。",
    "permission/ceiling-exceeded":
      "目标权限模式 {requestedMode} 超出父工作区上限 {ceilingMode}。",
    "outcome-unknown/replay-forbidden":
      "动作 {actionId} 处于结果未知（OutcomeUnknown）状态，禁止后台自动重放，请人工核实并选择处置方式。",
    "provider/l3-unverified":
      "模型部署 {deploymentId} 尚未通过官方 L3 资格实证，仅作为 Experimental 提供。",
    "provider/connection-failed": "连接模型端点 {endpoint} 失败（{reason}）。",
    "backup/migration-aborted":
      "数据库升级中止，原库与备份 {backupId} 均已完整保留。",
    "preview/port-unavailable":
      "无法为工作区 {workspaceId} 映射预览端口 {port}。",
    "environment/sandbox-unavailable":
      "当前 Linux 沙箱环境未满足隔离要求：{reason}。",
    "work/readmission-held":
      "Work {workId} 因环境或模型故障处于暂停重入态，请修复环境后执行原地重试。",
    "changeset/merge-conflict":
      "子工作区变更集与父工作区当前文件存在合并冲突，未修改父工作区文件。",
    "changeset/out-of-scope":
      "子工作区变更包含超出职责范围的路径，需要显式确认后方可合入。",
  },
  en: {
    "auth/unauthenticated": "Missing or invalid local access credentials.",
    "auth/local-listener-required":
      "A local loopback listener is required when no remote authenticator is configured.",
    "transport/untrusted-origin":
      "Request failed the local same-origin browser boundary check.",
    "transport/invalid-request": "Invalid request payload: {detail}.",
    "transport/not-found": "Requested resource or route was not found: {path}.",
    "transport/not-implemented":
      "Endpoint {feature} is contracted and will bind to persistent services in {targetWave}.",
    InvalidCommandPayload: "Command payload validation failed ({commandType}).",
    "model/configuration-required":
      "Configure a model provider and pass the connection check before starting work.",
    "work/sealed-read-only":
      "Work {workId} is sealed read-only due to integrity state; create a replacement Work to continue.",
    "project/directory-rebind-required":
      "Project {projectId} directory binding could not be verified and is read-only until rebound.",
    "permission/mode-denied":
      "Workspace permission mode {permissionMode} does not permit tool {toolName}.",
    "permission/ceiling-exceeded":
      "Requested permission mode {requestedMode} exceeds parent ceiling {ceilingMode}.",
    "outcome-unknown/replay-forbidden":
      "Action {actionId} is in OutcomeUnknown state; automatic replay is forbidden until resolved by a human.",
    "provider/l3-unverified":
      "Deployment {deploymentId} has not passed L3 qualification and is marked Experimental.",
    "provider/connection-failed":
      "Failed to reach model endpoint {endpoint}: {reason}.",
    "backup/migration-aborted":
      "Database migration aborted safely; original database and backup {backupId} were preserved.",
    "preview/port-unavailable":
      "Unable to map preview port {port} for workspace {workspaceId}.",
    "environment/sandbox-unavailable":
      "Linux sandbox environment requirements are not met: {reason}.",
    "work/readmission-held":
      "Work {workId} is held from automatic readmission after an environment or provider fault; repair the environment and retry in place.",
    "changeset/merge-conflict":
      "Child workspace changeset conflicts with current parent workspace files; parent tree was left untouched.",
    "changeset/out-of-scope":
      "Child workspace changeset modifies paths outside its declared responsibility scope and requires explicit confirmation to integrate.",
  },
};

export const CLI_MESSAGE_KEYS = [
  "cli.status.header",
  "cli.doctor.sandboxReady",
  "cli.doctor.sandboxBlocked",
  "cli.backup.created",
  "cli.upgrade.checking",
  "cli.upgrade.aborted",
  "cli.upgrade.completed",
] as const;

export const CliMessageKeySchema = Schema.Literals(CLI_MESSAGE_KEYS);
export type CliMessageKey = typeof CliMessageKeySchema.Type;

export type CliMessageCatalog = Readonly<
  Record<Locale, Readonly<Record<CliMessageKey, string>>>
>;

export const CLI_MESSAGE_CATALOG: CliMessageCatalog = {
  "zh-CN": {
    "cli.status.header": "Arbor 运行状态（数据目录：{dataDir}）",
    "cli.doctor.sandboxReady": "Linux 沙箱环境已就绪（{mode}）。",
    "cli.doctor.sandboxBlocked": "Linux 沙箱环境未就绪：{reason}",
    "cli.backup.created": "已创建一致性备份 {backupId}（校验和：{sha256}）。",
    "cli.upgrade.checking": "正在检查 Arbor {currentVersion} 升级包……",
    "cli.upgrade.aborted":
      "升级已安全中止，原数据库与备份 {backupId} 保持不变。",
    "cli.upgrade.completed": "已成功升级至 Arbor {targetVersion}。",
  },
  en: {
    "cli.status.header": "Arbor runtime status (data dir: {dataDir})",
    "cli.doctor.sandboxReady": "Linux sandbox environment is ready ({mode}).",
    "cli.doctor.sandboxBlocked":
      "Linux sandbox environment is blocked: {reason}",
    "cli.backup.created":
      "Created consistent backup {backupId} (sha256: {sha256}).",
    "cli.upgrade.checking":
      "Checking upgrade package for Arbor {currentVersion}...",
    "cli.upgrade.aborted":
      "Upgrade aborted safely; original database and backup {backupId} remain intact.",
    "cli.upgrade.completed": "Successfully upgraded to Arbor {targetVersion}.",
  },
};

export type ContractMessageCode = StructuredProblemCode | CliMessageKey;

export const formatContractMessage = (
  code: ContractMessageCode,
  locale: Locale,
  params: Readonly<Record<string, string | number | boolean>> = {},
): string => {
  const safeLocale: Locale = Object.hasOwn(PROBLEM_MESSAGE_CATALOG, locale)
    ? locale
    : "en";
  const problemCatalog = PROBLEM_MESSAGE_CATALOG[safeLocale];
  const cliCatalog = CLI_MESSAGE_CATALOG[safeLocale];
  const problemTemplate = Object.hasOwn(problemCatalog, code)
    ? problemCatalog[code as StructuredProblemCode]
    : undefined;
  const cliTemplate = Object.hasOwn(cliCatalog, code)
    ? cliCatalog[code as CliMessageKey]
    : undefined;
  const template = problemTemplate ?? cliTemplate ?? String(code);
  return template.replace(/\{([A-Za-z0-9_]+)\}/gu, (match, key: string) =>
    Object.hasOwn(params, key) ? String(params[key]) : match,
  );
};
