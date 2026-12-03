import type { ModelServicesMessages } from "../../modelServicesTypes.js";

export const modelServicesZhCN: ModelServicesMessages = {
  protocols: {
    label: "协议族",
    openaiResponses: "OpenAI Responses",
    openaiResponsesHint:
      "首选原生 Responses 协议（支持 OpenAI、xAI Grok、火山方舟、Azure AI Foundry、vLLM）",
    anthropicMessages: "Anthropic Messages",
    anthropicMessagesHint:
      "原生 Anthropic Messages 协议（支持 Claude、DeepSeek、通义千问、智谱 GLM、Kimi、MiniMax、OpenRouter）",
    googleGemini: "Google Gemini",
    googleGeminiHint: "Google Gemini 原生 generateContent 协议",
  },
  presets: {
    label: "服务商预设",
    openai: "OpenAI",
    xai: "xAI Grok",
    volcengine: "火山方舟 / 豆包",
    azureFoundry: "Azure AI Foundry",
    vllm: "vLLM（本机回环）",
    anthropic: "Anthropic Claude",
    deepseek: "DeepSeek",
    qwen: "Qwen（通义千问）",
    zhipu: "智谱 GLM",
    kimi: "Kimi（月之暗面）",
    minimax: "MiniMax",
    openrouter: "OpenRouter",
    custom: "自定义端点",
  },
  qualification: {
    verifiedBadge: "已验证",
    verifiedDesc: "命中发行版官方 L3 资格清单，已完成完整工具与恢复验证。",
    experimentalBadge: "实验性",
    experimentalDesc:
      "该模型或自定义端点不在官方 L3 资格清单内，仅执行实时连通性检查，复杂工具回合行为可能存在差异。",
    experimentalAckLabel: "我已知悉该模型属于实验性支持，确认继续连接并保存",
    experimentalAckRequired:
      "当前所填模型属于实验性范围，请先勾选上方知情确认后再保存。",
    suggestedModelsLabel: "推荐已验证模型：",
  },
  gate: {
    brandEyebrow: "Arbor 首启配置门禁",
    checkingConnection: "正在向所选协议接口发送真实连通性检查请求…",
    failClosed404:
      "无法验证本机模型配置状态（宿主配置入口未就绪或返回异常）。为保障安全，未确认真实模型前不会进入工作台。",
    configurationRequiredBanner:
      "服务端要求先完成可用真实模型配置（model/configuration-required），请完成连接检查并保存后再继续工作。",
    localConfigurationRequired:
      "当前连接被本机配置安全策略拒绝（local-configuration-required）：模型配置仅允许在本机回环地址（127.0.0.1 / localhost）无外部代理鉴权覆盖时修改。",
    openModelSetupAction: "前往配置模型",
    invalidProtocolResponse:
      "接口未返回符合所选协议的有效模型响应，请核对协议族、接口地址与模型名称。",
  },
  panel: {
    ariaLabel: "模型与外部服务",
    title: "模型与外部服务",
    intro:
      "常态化管理多协议模型部署、安全轮换 API Key、配置可选联网搜索凭据，并查看当前外部数据发送范围。",
    loadingStatus: "正在读取本机模型与外部服务状态…",
    unavailableNotice:
      "暂时无法从守护进程读取宿主模型配置状态，请确认本机服务正常运行后重试。",
    retryLoad: "重新读取",
    legacySingleModelBanner:
      "当前守护进程仅开放首启单模型状态接口（/model-setup）；热管理接口（/host-config/models）就绪后可直接在此增删切换多模型部署。",
    unconfiguredNotice: "当前尚未配置可用模型。",
    activeBadge: "默认生效",
    keyConfiguredBadge: "密钥已配置",
    keyMissingBadge: "未存密钥",
    checkOkBadge: "连通正常",
    checkFailedBadge: "诊断失败",
    addDeploymentButton: "添加模型部署",
    editDeploymentButton: "更换模型与凭据",
    cancelEditButton: "取消编辑",
    setDefaultButton: "设为默认",
    deleteDeploymentButton: "移除",
    checkConnectionButton: "连通性诊断",
    checkingDiagnostic: "正在执行连通性与工具握手诊断…",
    checkSuccessBanner: "连通性诊断通过，模型响应正常。",
    checkFailedBanner: "连通性诊断未通过，请检查接口地址、模型名称或轮换密钥。",
    hotSwitchedBanner:
      "已保存并热切换，将对下一轮新对话/执行生效（无需重启守护进程）。",
    deploymentRemovedBanner: "已移除该模型部署配置。",
    formAddTitle: "新增模型部署",
    formEditTitle: "编辑模型部署与轮换密钥",
    labelField: "部署显示名称（选填）",
    labelPlaceholder: "例如：主力编码模型",
    apiKeyNewLabel: "API Key",
    apiKeyRotateLabel: "轮换新 API Key（留空保持现有密钥）",
    apiKeyRotatePlaceholder: "输入新密钥以轮换，旧密钥绝不回显",
    apiKeyNeverEchoedHint:
      "旧密钥明文绝不在网页回显或写入浏览器存储；保存后仅保存在本机受保护私有文件中。",
    setAsDefaultCheckbox: "保存后立即设为默认模型（对下一轮新对话/执行生效）",
    saveAndHotSwitchButton: "连接检查并热保存",
    saveErrorFallback:
      "模型配置保存未成功，请核对连接参数与本机配置权限后重试。",
  },
  websearch: {
    cardTitle: "联网搜索凭据（websearch · 选配）",
    fetchOnlyNotice:
      "当前未配置 websearch 密钥：模型仅启用公开只读 fetch 工具（拒绝内网/宿主机访问），websearch 工具自动隐藏。",
    enabledNotice:
      "已配置 websearch 服务商凭据：模型可发起受控联网关键词查询，返回结果 URL 后续访问仍独立校验权限。",
    legacyHostNotice:
      "当前守护进程尚未挂载 /host-config/websearch 接口，目前仅启用内置公开只读 fetch。",
    providerLabel: "搜索服务商",
    providerTavily: "Tavily Search",
    providerBrave: "Brave Search",
    providerCustom: "自定义 HTTPS 搜索端点",
    customEndpointLabel: "自定义 HTTPS 接口地址",
    customEndpointPlaceholder: "https://websearch.example.com/v1",
    customEndpointError: "自定义搜索端点必须使用合法的 https:// 地址。",
    apiKeyLabel: "搜索服务 API Key",
    apiKeyRotatePlaceholder: "输入新 API Key（已存密钥绝不回显）",
    apiKeyRequiredError: "请填写搜索服务 API Key 后再保存。",
    saveButton: "保存搜索凭据",
    clearButton: "清除搜索凭据",
    savedBanner: "websearch 凭据已更新并热生效，下一轮新对话/执行即可调用。",
    clearedBanner: "已清除 websearch 凭据，已回退为仅启用公开只读 fetch。",
    errorFallback: "无法更新 websearch 凭据，请检查本机宿主配置状态后重试。",
  },
  outbound: {
    cardTitle: "当前项目外部服务与数据外发范围",
    intro:
      "透明公示当前已启用的外部网络服务及各自接收的数据边界；文件读取/联网抓取权限与 shell 外部写副作用严格解耦。",
    colService: "外部服务",
    colTarget: "目标端点 / 域名",
    colScope: "数据外发范围说明",
    colStatus: "当前状态",
    statusEnabled: "已启用",
    statusReadOnly: "仅公开只读",
    statusNotConfigured: "未启用",
    modelServiceName: "模型推理服务",
    modelScopeDesc:
      "发送当前工作区对话提示词、选定代码上下文片段与工具观察摘要；不透传宿主机私有凭据。",
    fetchServiceName: "公开网页只读抓取（fetch）",
    fetchTargetDesc: "按请求公网 HTTPS/HTTP 目标逐跳校验（阻断私网与宿主机）",
    fetchScopeDesc:
      "仅发送无登录态只读 GET 请求获取公开页面文本，不携带浏览器 Cookie 或本机凭据。",
    websearchServiceName: "联网关键词搜索（websearch）",
    websearchDisabledTarget: "未配置（已向模型隐藏）",
    websearchScopeDesc:
      "仅向所选搜索服务商发送搜索查询词；后续访问搜索结果链接仍独立执行目标校验。",
    gitHttpsServiceName: "项目受控 HTTPS Git 凭据",
    gitHttpsScopeDesc:
      "仅对项目显式绑定的代码托管域名注入受控 HTTPS 认证，绝不透传宿主机 $HOME 或 ~/.ssh。",
  },
};
