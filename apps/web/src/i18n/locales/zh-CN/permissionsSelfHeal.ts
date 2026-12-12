import type { PermissionsSelfHealMessages } from "../../permissionsSelfHealTypes.js";

export const permissionsSelfHealZhCN: PermissionsSelfHealMessages = {
  permissionMode: {
    groupAriaLabel: "工作区权限档位",
    planLabel: "仅规划",
    planShortDesc: "只读查看代码与资料并制定方案，不修改文件或执行命令",
    askLabel: "需确认",
    askShortDesc:
      "只读检查自动放行，写文件、执行变更命令及创建/合并工作区需你确认",
    bypassLabel: "自动执行",
    bypassShortDesc: "在沙箱内自动执行常规工具与命令，无需逐次确认",
    ceilingLockedNote:
      "子工作区受上级工作区权限上限（{ceiling}）约束，更高档位已锁定。",
    ceilingLockedBadge: "受上级上限约束",
    uninitializedNote: "当前工作区尚未完成沙箱授权初始化，暂无法切换权限档位。",
    bypassDialogTitle: "开启沙箱内全自动模式？",
    bypassDialogBody:
      "将在当前工作区 Linux 隔离沙箱内自动批准常规工具与命令；物理目录/网络边界、独立验证与最终人工验收依然生效",
    bypassConfirmButton: "开启全自动",
    bypassCancelButton: "取消",
  },
  rememberedRules: {
    cardTitle: "工作区授权与权限规则",
    intro: "管理各工作区的沙箱授权与已保存的权限规则，随时可撤销。",
    loading: "正在读取授权记录…",
    empty: "当前没有已生效的工作区授权或已记住的权限规则。",
    sandboxAuthSection: "工作区沙箱授权",
    rememberedGrantsSection: "已保存的权限规则",
    profileReadWrite: "工作区读写与构建",
    profileReadOnly: "只读规划",
    networkEnabled: "允许公网访问（隔离内网）",
    networkRestricted: "仅允许白名单 HTTPS 出站",
    networkDisabled: "禁用外部网络",
    originHuman: "由你授权",
    originSystem: "系统初始化默认基线",
    originParent: "由上级工作区分配",
    persistentBadge: "持续有效",
    expiresAtPrefix: "到期于",
    capabilityFsWrite: "修改工作区文件",
    capabilityShellExec: "执行项目命令",
    subjectUser: "用户",
    subjectWorkspace: "工作区代理",
    subjectExecution: "单次运行",
    targetLabel: "作用范围",
    revokeWorkspaceAuth: "撤销工作区授权",
    revokeWorkspaceAuthAria: "撤销工作区授权：{workspaceName}",
    revokeWorkspaceAuthConfirmTitle: "确认撤销「{workspaceName}」的沙箱授权？",
    revokeWorkspaceAuthConfirmDesc:
      "撤销后该工作区将暂停写入文件与执行命令，直到你重新授权。",
    revokeWorkspaceAuthConfirmButton: "确认撤销",
    revokeWorkspaceAuthCancelButton: "取消",
    workspaceModeLabel: "工作区权限档位：{workspaceName}",
    workspaceModeUpdating: "正在切换档位…",
    workspaceModeFailed: "切换工作区权限档位失败，请重试。",
    revokeRule: "撤销此条规则",
    revokeRuleAria: "撤销规则：{capability}",
  },
  inlineApproval: {
    badgePending: "等待确认",
    execHeading: "需要确认此操作",
    controlHeading: "需要确认工作操作",
    commandLabel: "待执行命令 / 参数",
    cwdLabel: "执行目录",
    targetsLabel: "目标与外发范围",
    capabilitiesLabel: "所需能力",
    sideEffectLabel: "副作用语义",
    expiresAtLabel: "审批有效至",
    secretMaskedNote: "敏感凭据已自动隐藏，命令与路径保持原样。",
    expiredNotice: "此确认请求已过期，无法继续批准或拒绝。",
    approveOnce: "批准本次",
    alwaysAllowWorkspace: "本工作区记住此类操作",
    rejectWithFeedback: "纠正并重做 / 拒绝",
    feedbackLabel: "纠正说明（可选，提交后将传给 Agent 调整并重新生成待办）",
    feedbackPlaceholder:
      "例如：只跑 packages/domain 单测，不要跑全量；留空则直接拒绝本次操作",
    feedbackShortcutHint:
      "提交后将退回本次操作，并把你的修改意见传给 Agent 调整方案（Ctrl/Cmd + Enter 快捷发送）",
    confirmReject: "退回并发送给 Agent",
    cancelReject: "取消",
  },
  workProgress: {
    providerBlocked: {
      label: "流程：模型服务阻断",
      explanation:
        "模型提供方拒绝或中断了本轮请求，当前工作已暂停，系统不会自动重试。",
      next: "检查模型与服务配置后，通过纠偏显式恢复这项工作。",
    },
    episodeBlocked: {
      label: "流程：执行受阻",
      explanation:
        "本轮运行因环境资格、权限边界或未决动作暂停，系统不会自动重试。",
      next: "按就地恢复提示处理阻断原因并给出新指导后，才会继续推进。",
    },
    outcomeUnknown: {
      label: "流程：外部结果待对账",
      explanation:
        "上一次动作在收到外部确认前中断，系统不会自动重试以避免重复副作用。",
      next: "请在下方对账卡片中确认外部是否已生效，再决定后续步骤。",
    },
    sealedReadOnly: {
      label: "流程：只读封存",
      explanation:
        "该历史记录缺少完整归属或恢复证据，已设为只读保护态，系统不会自动重试或继续执行。",
      next: "原始审计记录完整保留；如需继续目标，请发起新的替代工作。",
    },
  },
  selfHeal: {
    sandboxMissing: {
      title: "Linux 物理隔离沙箱未就绪",
      badge: "环境阻断",
      description:
        "Arbor 默认要求合格的 Linux 隔离沙箱执行命令与修改文件，不会静默降级为无隔离本机运行。请按以下清单完成环境初始化：",
      checkBwrap:
        "确认本机已安装 bubblewrap（bwrap）并支持非特权 User / Network / PID 命名空间",
      checkUserns:
        "若使用 Ubuntu 24.04+，确认 AppArmor 非特权命名空间策略已按安装脚本完成配置",
      checkContext:
        "确认守护进程使用一致的运行时数据目录上下文（XDG_DATA_HOME 与 ARBOR_DB 匹配）",
      commandLabel: "一键环境初始化命令",
      copyCommand: "复制安装命令",
      copiedCommand: "已复制命令",
      reprobeButton: "重新检测沙箱环境",
      reprobing: "正在检测本机沙箱资格…",
      reprobeAvailable: "已检测到可用沙箱环境，现可继续推进工作。",
      reprobeStillUnavailable:
        "暂未检测到合格沙箱配置，请先在终端执行上方初始化命令后再试。",
    },
    outcomeUnknown: {
      title: "外部副作用结果未确认",
      badge: "需要人工对账",
      description:
        "上一次命令或外部写入在收到明确回执前中断。为严防重复提交、重复发包或破坏外部状态，Arbor 已挂起自动推进，请你核对外部实际状态后三选一：",
      actionSummaryLabel: "中断前的动作记录",
      choiceLegend: "选择对账结论",
      choiceConfirmedDone: "确认外部已完成，跳过重放继续后续步骤",
      choiceConfirmedDoneDesc:
        "你已核实外部操作实际成功，告知 Arbor 视为已完成、切勿重复执行该动作。",
      choiceConfirmedDoneGuidance:
        "人工对账确认：上一次未决外部动作已实际生效，请勿重复执行该动作，直接基于已完成状态继续后续步骤。",
      choiceAbandon: "放弃该未决动作并调整方案",
      choiceAbandonDesc: "不再尝试该外部动作，改用其他安全方式或暂停相关步骤。",
      choiceAbandonGuidance:
        "人工对账决定：放弃上一次未确认结果的动作，不再重试该操作，请改用安全替代方案或等待进一步指示。",
      choiceRerun: "确认外部未生效，允许安全重新执行",
      choiceRerunDesc:
        "你已核实外部没有任何变更落地，明确允许 Arbor 重新执行该步骤。",
      choiceRerunGuidance:
        "人工对账确认：上一次中断动作未在外部产生任何实际变更，允许安全重新执行该步骤。",
      submitReconciliation: "提交对账决定",
      openWorkToReconcile: "打开对应工作完成对账",
    },
    providerBlocked: {
      title: "模型提供方连接或调用受阻",
      badge: "模型服务阻断",
      description:
        "当前工作因模型凭据失效、配额耗尽、协议不兼容或连续网络故障而暂停。调度器会保持阻断状态直到配置更新并由你显式恢复。",
      openModelSettings: "前往模型与服务设置",
      steerResumeButton: "纠偏并恢复推进",
      steerSheetTitle: "纠偏并恢复推进",
      openBlockedWork: "打开受阻工作并恢复",
    },
    sealedReadOnly: {
      workTitle: "历史工作已设为只读封存态",
      projectTitle: "旧项目目录处于只读保护态",
      badge: "只读封存",
      workDescription:
        "该历史工作缺少完整的归属或恢复证据，已永久封存为只读审计记录，严禁在原记录上继续任何外部副作用。你可以基于原目标发起全新替代任务。",
      projectDescription:
        "该旧项目缺少最初目录来源证明，默认保持只读且不自动恢复旧目录写入权限。你可以选择本机真实目录建立新项目绑定以继续开发。",
      originalObjectiveLabel: "原工作目标",
      startReplacementButton: "基于原目标发起替代任务",
      replacementSheetTitle: "发起替代任务",
      replacementPromptLabel: "替代任务说明（可在发送前补充）",
      replacementSendButton: "发送替代任务",
      replacementPrefill: "请基于以下历史目标开启全新任务推进：{objective}",
      openWorkbenchButton: "前往工作台发起替代任务",
      selectLocalFolderButton: "选择本机目录新建绑定项目",
    },
  },
};
