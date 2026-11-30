import type { ViewsMessages } from "../../types.js";

export const viewsConversationZhCN: Pick<
  ViewsMessages,
  "markdown" | "sheets" | "conversationTab"
> = {
  markdown: {
    copyCode: "复制代码",
    copiedCode: "已复制",
    copyCodeFailed: "复制失败",
    defaultCodeLanguage: "代码",
  },
  sheets: {
    steerWork: "纠偏",
    acceptOutcome: "验收成果",
    filePermissions: "文件权限",
    commandPermissions: "命令权限",
    workspaceGovernance: "工作区授权",
  },
  conversationTab: {
    mainLabel: "项目主对话",
    readOnlyLabel: "对话记录（只读）",
    startTitle: "这次想完成什么？",
    empty: "无会话记录",
    loadingOlder: "正在加载更早的消息…",
    attemptStatus: "正在处理（第 {attempt} 次尝试）",
    stageConnecting: "正在连接模型",
    stageConnectingLive: "正在连接实时进度",
    stageTool: "正在调用工具",
    stageRetrying: "正在重试模型请求",
    stageAnswering: "正在生成回复",
    stageAnalyzing: "正在分析请求",
    stageDone: "已生成完成",
    stageError: "实时进度连接已中断，以下内容可能不完整",
    scrollToBottom: "回到底部",
    childReadOnlyBanner:
      "当前为子工作区，无法直接发送对话消息；如需下发指导，请使用“纠偏”。",
    openSteer: "打开纠偏",
    toolCallPrefix: "工具调用：{toolName}",
    queued: "已排队",
    retryScheduled: "等待自动重试",
    retryAtPrefix: "预计再次尝试于",
    resume: "再次尝试",
    cancel: "停止本次回复",
    reasons: {
      deterministicFailure: "模型没有返回可用回复",
      deterministicFailureDesc:
        "系统已暂停自动重试。你可以再次尝试，或停止本次回复。",
      authFailed: "模型服务认证失败",
      authFailedDesc: "请检查模型服务的访问凭据，修复后再试。",
      requestRejected: "模型服务拒绝了请求",
      requestRejectedDesc: "当前请求与模型服务不兼容，请检查模型或上下文配置。",
      contextBlocked: "对话上下文尚未准备好",
      contextBlockedDesc: "系统已停止继续调用模型，以免使用不完整的上下文。",
      reconciliationRequired: "上一次调用结果尚未确认",
      reconciliationRequiredDesc:
        "系统需要先确认外部调用结果，避免产生重复回复。",
      retryBudgetExhausted: "模型服务连续不可用",
      retryBudgetExhaustedDesc: "自动重试已经停止。服务恢复后可以再次尝试。",
      defaultTitle: "这次回复未能完成",
      defaultDesc: "系统已暂停自动重试。你可以再次尝试或停止本次回复。",
    },
    cancelled: {
      humanCancelledTitle: "已按你的要求停止",
      humanCancelledDesc: "Arbor 不会继续生成这次回复。",
      projectClosedTitle: "项目已归档，回复已停止",
      projectClosedDesc: "重新打开项目后可以发送新的消息。",
      controlledStopTitle: "回复已停止",
      controlledStopDesc: "Arbor 已安全停止这次回复。",
      defaultTitle: "回复已停止",
      defaultDesc: "这次回复没有继续生成。",
    },
  },
};
