import type { ProblemsMessages } from "../../types.js";

export const problemsZhCN: ProblemsMessages = {
  detailsSummary: "问题详情",
  codePrefix: "错误代码：{code}",
  correlationPrefix: "跟踪编号：{id}",
  unavailableMessage: "命令提交通道不可用",
  forbiddenCommand: "操作类型不在允许的交互集合内：{commandType}",
  categories: {
    unauthenticated: "未认证",
    forbidden: "权限不足",
    notFound: "未找到",
    invalidRequest: "请求无效",
    stale: "数据滞后",
    unavailable: "服务不可用",
  },
  unauthenticated: {
    title: "连接已失效",
    badge: "需要重新连接",
    description: "请重新连接 Arbor 后继续。",
  },
  forbidden: {
    title: "权限拒绝",
    badge: "没有操作权限",
    description: "当前连接没有执行此操作的权限。",
  },
  notFound: {
    description: "对象不存在",
    back: "返回",
  },
  invalidRequest: {
    title: "请求错误",
    badge: "请检查输入",
    description: "提交的内容无法处理，请检查后重试。",
  },
  stale: {
    title: "数据滞后",
    badge: "正在同步",
    description: "最新变化仍在同步，请稍后重试。",
    retry: "重试",
  },
  unavailable: {
    title: "服务不可用",
    sandboxAuthorityTitle: "沙箱策略权威来源不可用",
    sandboxAuthorityDescription:
      "当前无法验证沙箱策略候选。请先配置或恢复可信策略来源后重试；系统不会自动选择本机非隔离运行或绕过权限。",
    retryableBadge: "可以重试",
    nonRetryableBadge: "暂时无法恢复",
    retryableDescription: "连接暂时中断，请重试。",
    nonRetryableDescription: "当前请求暂时无法完成。",
    retry: "重试",
  },
  unknown: {
    title: "未知问题",
    badge: "暂时无法完成",
  },
  inlineError: {
    revisionConflict: "版本冲突",
    authorityDenied: "权限拒绝",
    actionNotCompleted: "操作未完成",
    guidance: "请检查当前内容或权限，修改后重新提交。",
  },
  directoryErrors: {
    invalidPath: "请输入运行 Arbor 服务的机器上的完整目录路径。",
    notFound: "目录不存在。需要创建时，请勾选“新建此文件夹”。",
    notDirectory: "该路径指向文件，请选择文件夹。",
    permissionDenied: "Arbor 无法访问此目录，请检查权限或选择其他目录。",
    parentNotFound: "父目录不存在，请先选择已有的存放位置。",
    registryUnavailable: "无法保存目录选择，请检查 Arbor 数据目录的写入权限。",
    forbidden: "当前用户无权选择此服务的项目目录。",
    unauthenticated: "连接已失效，请重新连接 Arbor。",
    connectFailed: "无法连接 Arbor，请检查连接后重试。",
    genericFailed: "无法读取或选择项目目录，请重试。",
    incompleteResponse: "Arbor 返回的目录信息不完整，请重试。",
  },
  commandSafety: {
    retryLockedTitle: "请求结果尚未确认，表单已锁定",
    retryLockedHint: "可重试原请求，或放弃本地等待并刷新最新状态后再重新填写。",
    failedEditableHint: "请求未被执行，可直接修改后重新提交。",
    retryOriginal: "重试原请求",
    abandonAndUnlock: "放弃并解锁",
    abandonedNotice:
      "已解锁表单；原请求在服务端的最终结果尚未确认，请核对最新状态。",
  },
};
