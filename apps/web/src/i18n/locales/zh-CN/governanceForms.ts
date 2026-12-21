import type { GovernanceMessages } from "../../types.js";

export type GovernanceExtraForms = Pick<
  GovernanceMessages["forms"],
  | "createCardTitle"
  | "createDefaultName"
  | "createNameOptional"
  | "createName"
  | "createNamePlaceholderQuick"
  | "createNamePlaceholder"
  | "createLocationLegend"
  | "createDirFailedFallback"
  | "createFilesLegend"
  | "createLoadingProfiles"
  | "createProfilesErrorQuick"
  | "createProfilesError"
  | "createProfileAvailable"
  | "createProfileUnavailable"
  | "createNoProfilesHint"
  | "createSelectProfileHint"
  | "createStaleDirectory"
  | "createStaleProfile"
  | "createReloadCatalog"
  | "createSubmitQuick"
  | "createSubmit"
  | "folderReadFailed"
  | "folderLabel"
  | "folderPlaceholder"
  | "folderBrowse"
  | "folderCreateCheckbox"
  | "folderHostHint"
  | "folderCreateHint"
  | "folderDialogLegend"
  | "folderHome"
  | "folderParent"
  | "folderCollapse"
  | "folderLoading"
  | "folderUseCurrent"
  | "folderSelectEntry"
  | "folderFilterLabel"
  | "folderFilterPlaceholder"
  | "folderEmpty"
  | "folderTruncated"
  | "folderShowHidden"
  | "folderHideHidden"
  | "controlMergeChildTitle"
  | "controlMergeChildTitleNamed"
  | "controlMergeChildDescScoped"
  | "controlMergeChildDescOutOfScope"
  | "controlGitPushTitle"
  | "controlGitPushDesc"
  | "execReviewFallbackSummary"
  | "sandboxCardTitle"
  | "sandboxIntro"
  | "sandboxLegend"
  | "sandboxProfileReadOnly"
  | "sandboxProfileWorkspaceWrite"
  | "sandboxNetworkDisabled"
  | "sandboxNetworkRestricted"
  | "sandboxNetworkEnabled"
  | "sandboxCapabilityRevision"
  | "sandboxTrustedLocalOption"
  | "sandboxTrustedLocalConfirm"
  | "sandboxDestinationsLabel"
  | "sandboxEnabledNotice"
  | "sandboxExpiresLabel"
  | "sandboxStaleNotice"
  | "sandboxSubmit"
  | "sandboxErrSelect"
  | "sandboxErrInvalid"
  | "sandboxErrTrustedLocal"
  | "sandboxErrDestinations"
  | "sandboxErrNotInRead"
  | "authUninitializedTitle"
  | "authUninitializedDesc"
  | "authCardTitle"
  | "authScopeDesc"
  | "authGrantedNote"
  | "authRevokedNote"
  | "authNoneNote"
  | "authNoCandidates"
  | "authEnvLabel"
  | "authEnvPlaceholder"
  | "authProfileWrite"
  | "authProfileReadOnly"
  | "authNetEnabled"
  | "authNetRestricted"
  | "authNetDisabled"
  | "authDestinationsLabel"
  | "authDurationLabel"
  | "authSubmit"
  | "authRevoke"
  | "authErrSelect"
  | "authErrHttps"
  | "filePermCommandTitle"
  | "filePermWriteTitle"
  | "filePermCommandDesc"
  | "filePermWriteDesc"
  | "filePermPersistNote"
  | "filePermCommandDuration"
  | "filePermWriteDuration"
  | "filePermCommandGranted"
  | "filePermWriteGranted"
  | "filePermPostGrantHint"
  | "filePermCommandSubmit"
  | "filePermWriteSubmit"
  | "duration1h"
  | "duration8h"
  | "duration24h"
  | "duration7d"
  | "durationCustom"
  | "customExpiryLabel"
  | "customExpiryInvalid"
>;

export const governanceFormsZhCN: GovernanceExtraForms = {
  createCardTitle: "创建项目",
  createDefaultName: "新项目",
  createNameOptional: "项目名称（可选）",
  createName: "项目名称",
  createNamePlaceholderQuick: "默认使用目录名，也可自定义",
  createNamePlaceholder: "输入项目名称，例如：支付网关改造",
  createLocationLegend: "项目位置",
  createDirFailedFallback: "目录选择失败，请重试。",
  createFilesLegend: "项目文件",
  createLoadingProfiles: "正在读取可用目录…",
  createProfilesErrorQuick: "默认项目文件夹暂时不可用，请重试。",
  createProfilesError: "无法读取可用目录，请重试后再创建项目。",
  createProfileAvailable: "可用",
  createProfileUnavailable: "不可用",
  createNoProfilesHint: "当前没有可用的项目目录，请先绑定本机目录。",
  createSelectProfileHint: "请选择一个可用项目目录。",
  createStaleDirectory:
    "目录状态已变更或已关联其他项目，请重新选择；已有项目将直接打开。",
  createStaleProfile: "所选文件目录不可用或配置已变化，请刷新目录后重新选择。",
  createReloadCatalog: "重新加载目录",
  createSubmitQuick: "开始使用",
  createSubmit: "创建项目",
  folderReadFailed: "无法读取目录。",
  folderLabel: "项目目录",
  folderPlaceholder: "输入目录路径，或点击右侧浏览",
  folderBrowse: "浏览文件夹",
  folderCreateCheckbox: "新建此文件夹",
  folderHostHint: "路径位于 Arbor 服务所在机器。",
  folderCreateHint: "将在该路径创建新目录（需父目录已存在）",
  folderDialogLegend: "选择文件夹",
  folderHome: "主目录",
  folderParent: "上级目录",
  folderCollapse: "收起",
  folderLoading: "正在读取目录…",
  folderUseCurrent: "使用此文件夹",
  folderSelectEntry: "选定",
  folderFilterLabel: "过滤子目录",
  folderFilterPlaceholder: "筛选子目录…",
  folderEmpty: "当前目录无子文件夹，可直接选用",
  folderTruncated: "子目录较多，仅展示部分结果，可直接输入路径定位。",
  folderShowHidden: "显示隐藏目录 ({count})",
  folderHideHidden: "隐藏点目录 ({count})",
  controlMergeChildTitle: "合并子工作区改动",
  controlMergeChildTitleNamed: "合并子工作区改动 · {name}",
  controlMergeChildDescScoped:
    "将子工作区“{name}”的改动合并到当前工作区（校验写入范围）。",
  controlMergeChildDescOutOfScope:
    "将子工作区“{name}”的改动合并到当前工作区（包含范围外文件）。",
  controlGitPushTitle: "Git 推送审批 · {repo}",
  controlGitPushDesc: "允许向远程 Git 仓库 {repo} 推送代码。",
  execReviewFallbackSummary: "请确认是否放行该工具操作，或退回并要求调整。",
  sandboxCardTitle: "选择执行沙箱策略",
  sandboxIntro: "为此工作区保存沙箱策略（不会立即触发运行）。",
  sandboxLegend: "可用策略",
  sandboxProfileReadOnly: "只读隔离",
  sandboxProfileWorkspaceWrite: "工作区写入隔离",
  sandboxNetworkDisabled: "禁止网络",
  sandboxNetworkRestricted: "指定网络目的地",
  sandboxNetworkEnabled: "允许网络（按策略约束）",
  sandboxCapabilityRevision: "能力版本 {revision}",
  sandboxTrustedLocalOption: "本机可信运行：完全访问，不受 OS 隔离",
  sandboxTrustedLocalConfirm:
    "我了解本机可信运行不提供 OS 隔离、按完全访问权限运行，并明确选择此高风险策略",
  sandboxDestinationsLabel: "受限网络目的地（每行一个 HTTPS 地址）",
  sandboxEnabledNotice: "此策略允许联网访问，仍受网络边界策略约束。",
  sandboxExpiresLabel: "过期时间（含时区的 ISO 时间）",
  sandboxStaleNotice: "可用策略已更新，请重新选择。",
  sandboxSubmit: "明确提交此策略",
  sandboxErrSelect: "请先选择一项沙箱策略",
  sandboxErrInvalid: "策略选择无效",
  sandboxErrTrustedLocal:
    "本机可信运行不受 OS 隔离，属于高风险选项，请先勾选确认",
  sandboxErrDestinations: "指定联网模式至少需要一个地址，其他模式无需填写",
  sandboxErrNotInRead: "该策略已过期，请刷新后重新选择",
  authUninitializedTitle: "工作区执行环境",
  authUninitializedDesc:
    "当前工作区尚未就绪隔离执行环境，请先完成环境安装或修复。",
  authCardTitle: "工作区执行环境授权",
  authScopeDesc: "仅对当前工作区生效，重启后保留；敏感命令仍需确认。",
  authGrantedNote: "环境已授权，可随时撤销。",
  authRevokedNote: "已撤销授权，重新授权后恢复。",
  authNoneNote: "尚未授予执行环境权限。",
  authNoCandidates: "暂无可用的隔离环境，请先安装或修复。",
  authEnvLabel: "隔离环境",
  authEnvPlaceholder: "请选择隔离环境",
  authProfileWrite: "允许修改工作区",
  authProfileReadOnly: "只读工作区",
  authNetEnabled: "允许联网",
  authNetRestricted: "指定联网地址",
  authNetDisabled: "禁止联网",
  authDestinationsLabel: "允许访问的 HTTPS 地址（每行一个）",
  authDurationLabel: "授权有效期",
  authSubmit: "授权此工作区使用",
  authRevoke: "撤销授权",
  authErrSelect: "请先选择可用的隔离环境",
  authErrHttps: "请填写有效的 HTTPS 地址（每行一个，不含路径或凭据）",
  filePermCommandTitle: "允许当前工作区执行项目命令",
  filePermWriteTitle: "允许当前工作区修改项目文件",
  filePermCommandDesc: "允许在当前工作区沙箱内运行项目命令，敏感操作仍需确认。",
  filePermWriteDesc: "允许在当前项目目录内创建与修改文件。",
  filePermPersistNote: "重启后持续有效，可随时撤销。",
  filePermCommandDuration: "命令执行权限有效期",
  filePermWriteDuration: "文件修改权限有效期",
  filePermCommandGranted: "命令权限已授予。",
  filePermWriteGranted: "文件权限已授予。",
  filePermPostGrantHint:
    "点击“调整方向”继续推进；新授权不会自动重试此前被拒的操作。",
  filePermCommandSubmit: "授权执行项目命令",
  filePermWriteSubmit: "授权修改项目文件",
  duration1h: "1 小时",
  duration8h: "8 小时（默认）",
  duration24h: "24 小时",
  duration7d: "7 天",
  durationCustom: "自定义时间",
  customExpiryLabel: "自定义过期时间",
  customExpiryInvalid: "请选择有效的未来日期时间",
};
