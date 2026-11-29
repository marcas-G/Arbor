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
  | "createUnboundNotice"
  | "createUnboundCheckbox"
  | "createDirFailedFallback"
  | "createFilesLegend"
  | "createLoadingProfiles"
  | "createProfilesErrorQuick"
  | "createProfilesError"
  | "createProfileAvailable"
  | "createProfileUnavailable"
  | "createConversationOnly"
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
  createNamePlaceholderQuick: "选定目录后自动带出名称，也可自定义",
  createNamePlaceholder: "选定目录后自动带出，或输入项目名称",
  createLocationLegend: "项目位置",
  createUnboundNotice: "此项目暂不绑定文件夹，无法使用项目文件工具。",
  createUnboundCheckbox: "暂不绑定文件夹",
  createDirFailedFallback: "目录选择失败，请重试。",
  createFilesLegend: "项目文件",
  createLoadingProfiles: "正在读取可用文件目录…",
  createProfilesErrorQuick: "默认项目文件夹暂时不可用，请重试。",
  createProfilesError: "无法读取项目文件目录。加载完成前不会创建项目。",
  createProfileAvailable: "可用",
  createProfileUnavailable: "不可用",
  createConversationOnly: "仅对话",
  createNoProfilesHint:
    "当前没有可用的文件目录。仅对话项目不能使用文件工具，也不能完成需要文件证据的 Work；如仍要创建，请明确选择“仅对话”。",
  createSelectProfileHint: "请选择一个可用文件目录，或明确选择“仅对话”。",
  createStaleDirectory:
    "目录状态已变化，或已被其他项目使用。请重新选择并提交；已存在的项目会直接打开。",
  createStaleProfile:
    "所选文件目录不可用或配置已变化。请重新加载目录并选择可用资源，或明确选择“仅对话”，然后再次提交。",
  createReloadCatalog: "重新加载目录",
  createSubmitQuick: "开始使用",
  createSubmit: "创建项目",
  folderReadFailed: "无法读取目录。",
  folderLabel: "项目目录",
  folderPlaceholder: "输入完整路径，或点击浏览选择文件夹",
  folderBrowse: "浏览文件夹",
  folderCreateCheckbox: "新建此文件夹",
  folderHostHint: "路径位于运行 Arbor 服务的机器上。已有文件会保留。",
  folderCreateHint: "将在上述位置新建文件夹；父目录需要已经存在。",
  folderDialogLegend: "选择文件夹",
  folderHome: "主目录",
  folderParent: "上级目录",
  folderCollapse: "收起",
  folderLoading: "正在读取目录…",
  folderUseCurrent: "使用此文件夹",
  folderSelectEntry: "选定",
  folderFilterLabel: "过滤子目录",
  folderFilterPlaceholder: "过滤当前层级子目录…",
  folderEmpty: "没有子文件夹，可使用当前文件夹。",
  folderTruncated: "目录较多，仅显示部分结果；可直接输入更具体的路径。",
  sandboxCardTitle: "选择执行沙箱策略",
  sandboxIntro:
    "请选择一个候选。选择只提交现有策略命令，不会启动执行或探测提供方。",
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
  sandboxEnabledNotice:
    "此候选启用网络访问；具体访问仍受已绑定的网络边界策略约束。",
  sandboxExpiresLabel: "策略过期时间（ISO 8601，需包含时区）",
  sandboxStaleNotice: "策略输入已变化，正在重新读取；请重新选择候选。",
  sandboxSubmit: "明确提交此策略",
  sandboxErrSelect: "请先明确选择一个策略",
  sandboxErrInvalid: "策略选择无效",
  sandboxErrTrustedLocal:
    "本机可信运行是不受 OS 隔离的高风险选择，请先单独确认",
  sandboxErrDestinations:
    "受限网络策略至少需要一个目的地；其他模式不接受目的地",
  sandboxErrNotInRead: "候选已不属于当前读取结果，请刷新后重新选择",
  authUninitializedTitle: "工作区执行环境",
  authUninitializedDesc:
    "系统尚未为此工作区建立默认的 Linux 隔离执行环境。请先安装或修复环境；不能通过手工授权绕过环境资格检查。",
  authCardTitle: "工作区执行环境授权",
  authScopeDesc:
    "授权只适用于这个工作区的资源范围，对后续任务和重启持续有效。具体命令的审批仍单独处理。",
  authGrantedNote:
    "已保存执行环境授权。可撤销；撤销后上级工作区不能重新授予，只有你能恢复。",
  authRevokedNote: "你已撤销此工作区的执行环境授权。只有你重新授权才能恢复。",
  authNoneNote: "尚未授予执行环境权限。",
  authNoCandidates: "当前没有可用的 Linux 隔离环境候选；请先完成安装或修复。",
  authEnvLabel: "隔离环境",
  authEnvPlaceholder: "请选择隔离环境",
  authProfileWrite: "允许修改工作区",
  authProfileReadOnly: "只读工作区",
  authNetEnabled: "允许联网",
  authNetRestricted: "指定联网地址",
  authNetDisabled: "禁止联网",
  authDestinationsLabel: "允许访问的 HTTPS 地址（每行一个）",
  authDurationLabel: "执行环境授权有效期",
  authSubmit: "授权此工作区使用",
  authRevoke: "撤销执行环境授权",
  authErrSelect: "请先选择当前可用的隔离环境",
  authErrHttps: "请填写有效的 HTTPS 地址，每行一个，不含路径或登录信息",
  filePermCommandTitle: "允许当前工作区执行项目命令",
  filePermWriteTitle: "允许当前工作区修改项目文件",
  filePermCommandDesc:
    "允许承担这项工作的当前工作区申请运行项目命令。实际执行仍需通过已安装的隔离环境、执行策略及具体命令审批；此授权不会开放其他工作区或其他目录。",
  filePermWriteDesc:
    "允许承担这项工作的当前工作区，在已有项目资源边界内创建和修改文件。此授权不开放其他目录、其他工作区或命令执行。",
  filePermPersistNote:
    "持续授权适用于此工作区后续任务，重启后保留，可随时撤销；具体敏感操作仍需单独审批。",
  filePermCommandDuration: "命令执行权限有效期",
  filePermWriteDuration: "文件修改权限有效期",
  filePermCommandGranted: "命令权限已授予。",
  filePermWriteGranted: "文件权限已授予。",
  filePermPostGrantHint:
    "点击“调整方向”，提供继续工作的说明；授权本身不会自动重试被拒绝的操作。",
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
