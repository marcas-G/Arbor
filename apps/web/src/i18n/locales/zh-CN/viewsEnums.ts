import type { ViewsMessages } from "../../types.js";

export type ViewsEnumMessages = Pick<
  ViewsMessages,
  | "workspaceStatus"
  | "workLifecycle"
  | "verdict"
  | "dependencyState"
  | "producerBinding"
  | "attentionSeverity"
  | "attentionSource"
  | "providerFailure"
  | "providerFailureIntegrity"
  | "sandboxPolicy"
  | "sandboxAuth"
  | "blockedAction"
  | "sideEffect"
  | "inboxKind"
  | "conversationState"
  | "usageGroupBy"
  | "usageUnknownReason"
  | "resourceAddress"
>;

export const viewsEnumsZhCN: ViewsEnumMessages = {
  workspaceStatus: {
    executing: "执行中",
    waitingRunnable: "等待执行",
    waitingBlocked: "等待条件",
    idle: "空闲",
    retired: "已归档",
    attentionFlagged: "需要关注",
  },
  workLifecycle: {
    open: "进行中",
    completed: "已完成",
    cancelled: "已取消",
  },
  verdict: { pass: "通过", fail: "未通过", unknown: "无法判断" },
  dependencyState: {
    unsatisfied: "等待中",
    satisfied: "已满足",
    withdrawn: "已撤回",
    unfulfillable: "无法满足",
  },
  producerBinding: {
    anyProducer: "任意工作",
    workspaceBound: "指定工作区",
    workBound: "指定工作",
  },
  attentionSeverity: { attention: "需关注", actionRequired: "需要处理" },
  attentionSource: {
    DependencyUnfulfillable: "依赖无法满足",
    Deadlock: "依赖死锁",
    RuntimeSafetyEnvelope: "安全边界告警",
    RecoveryEscalation: "需要人工恢复",
    AssignWorkTargetBindingFailure: "工作目标绑定失败",
    DeliverReplayFailure: "交付回放失败",
    WorkspaceResourceActivationPending: "工作区资源待激活",
    ToolObservationReplayEvidenceFailure: "工具观察证据回放失败",
    LegacyAdoptionEvidenceInsufficient: "历史记录证据不足",
    SandboxProviderUnavailable: "沙箱环境不可用",
    SandboxRecoveryBindingFailure: "沙箱恢复绑定失败",
    SandboxPolicyDecisionRequired: "需要确认沙箱策略",
    ProcessExecutionUnavailable: "进程执行环境不可用",
    F18VerificationSignalReconciliation: "验证信号待对账",
    VerificationSignalReconciliation: "验证信号待对账",
    SubmittedDecisionBindingFailure: "决策绑定失败",
    TerminalProviderFailure: "模型服务调用失败",
    TerminalProviderFailureIntegrity: "模型失败记录完整性异常",
    ConversationNeedsAttention: "对话回复需要关注",
    WorkEpisodeBlocked: "执行受阻",
    VerifierOrphan: "验证任务中断，待重试",
    VacantProducer: "生产工作区空缺",
  },
  providerFailure: {
    AuthenticationFailed: "模型认证失败",
    AuthorizationFailed: "模型授权被拒",
    RateLimited: "触发速率限制",
    QuotaExceeded: "账户额度已耗尽",
    ProviderUnavailable: "模型服务不可用",
    TransportFailed: "网络传输失败",
    StreamInterrupted: "响应流中断",
    RequestRejected: "模型拒绝请求",
    ContextLimitExceeded: "超出上下文长度限制",
    ProtocolViolation: "响应协议异常",
    UnknownProviderFailure: "模型服务未知错误",
  },
  providerFailureIntegrity: {
    ReadmissionTargetMissing: "重入目标缺失",
    ReadmissionTargetScopeMismatch: "重入目标作用域不匹配",
    ReadmissionTargetRevisionMismatch: "重入目标版本不匹配",
    SourceExecutionMissing: "源执行记录缺失",
    SourceExecutionNonUnique: "源执行记录不唯一",
    SourceEpisodeStateMissing: "源运行阶段状态缺失",
    SourceEpisodeStateNonUnique: "源运行阶段状态不唯一",
    EpisodeMalformed: "运行阶段记录格式错误",
    EpisodeVersionUnsupported: "运行阶段版本不受支持",
    SourceFactEventMismatch: "源事实事件不匹配",
    SourceEventExecutionMismatch: "源事件与执行不匹配",
    SourceProjectMismatch: "源项目标识不匹配",
    SourceWorkspaceMismatch: "源工作区标识不匹配",
    WorkMissing: "关联工作缺失",
    WorkScopeMismatch: "关联工作作用域不匹配",
    FutureWorkRevision: "工作版本号超前",
    SettlementMalformed: "结算记录格式错误",
    SourceSettlementStepMissing: "源结算步骤缺失",
    SourceSettlementStepNonUnique: "源结算步骤不唯一",
    SourceSettlementMismatch: "源结算记录不匹配",
    SourceProviderTurnMissing: "源模型回合缺失",
    SourceProviderTurnNonUnique: "源模型回合不唯一",
    SourceProviderTurnMismatch: "源模型回合不匹配",
    SourceProviderAttemptMissing: "源模型尝试缺失",
    SourceProviderAttemptNonUnique: "源模型尝试不唯一",
    SourceProviderAttemptMismatch: "源模型尝试不匹配",
    SourceManifestMissing: "源清单缺失",
    SourceManifestMismatch: "源清单不匹配",
    FailureTaxonomyUnsupported: "失败分类不受支持",
    FailureOccurrenceTimeInvalid: "失败发生时间无效",
  },
  sandboxPolicy: {
    ariaLabel: "沙箱策略",
    statusLabel: "沙箱状态",
    profileLabel: "权限档位",
    boundaryLabel: "隔离边界",
    providerLabel: "提供方",
    networkModeLabel: "网络模式",
    policyRevisionLabel: "策略版本",
    expiresAtLabel: "过期时间",
    trustedLocalProvider: "本机可信运行",
    status: {
      Committed: "已提交",
      Unavailable: "不可用",
      NeedsDecision: "待决定",
    },
    kind: {
      OsEnforced: "系统级沙箱隔离",
      TrustedLocalUnconfinedV1: "本机可信运行（无系统隔离）",
    },
    profile: {
      ReadOnly: "只读",
      WorkspaceWrite: "工作区可写",
      FullAccess: "完全访问",
    },
    networkMode: {
      Disabled: "禁止联网",
      Restricted: "受限联网",
      Enabled: "允许联网",
    },
    networkBoundary: { Unconfined: "无网络限制" },
    candidateReason: {
      InitialDecision: "首次策略决策",
      RefreshStaleCommittedPolicy: "刷新过期策略",
    },
  },
  sandboxAuth: {
    Granted: "已授权",
    Revoked: "已撤销",
    Human: "用户授权",
    SystemInitialization: "系统初始化",
    Parent: "父工作区授予",
  },
  blockedAction: {
    Executable: "可执行工具",
    P4NoEffectDenied: "权限/资源准入",
    InvocationAuthorityDenied: "调用权限被拒绝",
    ApprovalRejected: "审批已被拒绝",
    ApprovalNotFound: "未找到对应审批",
    ApprovalMismatch: "审批参数不匹配",
    ApprovalExpired: "审批已过期",
    ApprovalConsumedByOtherInvocation: "审批已被其他调用使用",
    ResourceResolutionDenied: "资源路径解析被拒绝",
    ResourceAdmissionDenied: "资源准入被拒绝",
    ApprovalNoLongerAuthorized: "审批已失效",
    ProcessExecutionDisabled: "进程执行已禁用",
    NativeOsTupleUnavailable: "原生系统沙箱不可用",
    HandlerRejected: "处理器拒绝执行",
    CognitiveEscalation: "认知与方案上报",
    NeedClarification: "需要澄清需求",
    NeedDecision: "需要上级决策",
    NeedAuthority: "需要授权/权限",
    ContractConflict: "契约或接口冲突",
    TrialExhausted: "局部试错方案已穷尽",
  },
  sideEffect: {
    ReadOnly: "只读操作",
    Idempotent: "幂等可重试",
    Reconcilable: "可对账恢复",
    NonIdempotent: "非幂等操作",
  },
  inboxKind: {
    Message: "消息",
    WorkBlocked: "工作受阻",
    SpecialistSettled: "子任务已完成",
    HumanInput: "人工输入",
    Governance: "待决策",
    HumanConversation: "新消息",
    ControlApproval: "待授权",
    WorkAcceptance: "等待验收",
  },
  conversationState: {
    Queued: "已排队",
    Running: "运行中",
    RetryScheduled: "等待自动重试",
    NeedsAttention: "需要关注",
    Answered: "已回复",
    Cancelled: "已停止",
  },
  usageGroupBy: {
    workspace: "按工作区统计",
    subtree: "含子工作区",
    project: "整个项目",
  },
  usageUnknownReason: {
    PricingUnavailable: "定价暂不可用",
    UsageUnavailable: "用量数据暂不可用",
    PartialUsage: "用量数据不完整",
  },
  resourceAddress: {
    FileTree: "文件目录",
    GitWorktree: "Git 工作树",
    DatabaseNamespace: "数据库命名空间",
    ExternalResource: "外部资源",
    unknown: "未知资源地址",
  },
};
