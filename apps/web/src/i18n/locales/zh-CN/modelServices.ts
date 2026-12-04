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
    verifiedDesc: "已通过官方工具调用与恢复验证，可稳定用于日常工作。",
    experimentalBadge: "实验性",
    experimentalDesc:
      "未纳入官方验证清单，仅做连通性检查；复杂工具调用表现可能因服务商而异。",
    experimentalAckLabel: "我已知悉该模型属于实验性支持，确认继续保存",
    experimentalAckRequired: "请先勾选上方实验性支持知情确认，再继续保存。",
    suggestedModelsLabel: "推荐模型：",
  },
  gate: {
    brandEyebrow: "模型配置",
    checkingConnection: "正在测试模型连接…",
    failClosed404:
      "无法读取本机模型配置状态，请确认本地 Arbor 服务已启动后重试。",
    configurationRequiredBanner:
      "开始工作前请先配置可用模型，完成连接测试并保存即可继续。",
    localConfigurationRequired:
      "本机安全策略拒绝修改（local-configuration-required）：仅允许通过本机回环地址（127.0.0.1 / localhost）配置模型。",
    openModelSetupAction: "前往配置模型",
    invalidProtocolResponse:
      "接口返回不符合所选协议，请检查协议类型、接口地址与模型名称。",
    firstInstallGuideTitle: "首次安装引导 · 配置模型",
    firstInstallGuideDesc:
      "配置任意模型服务即可开始对话与协作，也可以先浏览工作台，发消息时再设置。",
    setupLaterAction: "稍后配置",
    inlineComposerPrompt:
      "还没有配置可用模型。完成配置后即可直接发送这条消息。",
  },
  panel: {
    ariaLabel: "模型与外部服务",
    title: "模型与外部服务",
    intro: "管理模型部署、轮换密钥、配置联网搜索，并查看外部数据流向。",
    loadingStatus: "正在读取模型与服务状态…",
    unavailableNotice:
      "暂时无法连接本机服务，请确认 Arbor 守护进程正在运行后重试。",
    retryLoad: "重新加载",
    legacySingleModelBanner:
      "当前服务仅支持单模型配置；升级后可在此直接管理多个模型部署。",
    unconfiguredNotice: "尚未配置可用模型。",
    activeBadge: "默认生效",
    keyConfiguredBadge: "密钥已存",
    keyMissingBadge: "缺少密钥",
    checkOkBadge: "连接正常",
    checkFailedBadge: "连接失败",
    addDeploymentButton: "添加模型",
    editDeploymentButton: "更换模型与凭据",
    cancelEditButton: "取消",
    setDefaultButton: "设为默认",
    deleteDeploymentButton: "移除",
    checkConnectionButton: "连通性诊断",
    checkingDiagnostic: "正在测试连接…",
    checkSuccessBanner: "连通性诊断通过，模型响应正常。",
    checkFailedBanner: "连接测试未通过，请核对地址、模型名称或密钥。",
    hotSwitchedBanner:
      "已保存并热切换，将对下一轮新对话/执行生效（无需重启服务）。",
    deploymentRemovedBanner: "已移除该模型配置。",
    formAddTitle: "添加模型",
    formEditTitle: "编辑模型与轮换密钥",
    labelField: "显示名称（选填）",
    labelPlaceholder: "例如：主力编码模型",
    apiKeyNewLabel: "API Key",
    apiKeyRotateLabel: "轮换新 API Key（留空保持现有密钥）",
    apiKeyRotatePlaceholder: "输入新密钥以替换，旧密钥不会回显",
    apiKeyNeverEchoedHint: "密钥仅存于本机受保护文件中，绝不在页面回显。",
    setAsDefaultCheckbox: "保存后设为默认模型",
    saveAndHotSwitchButton: "连接检查并热保存",
    saveErrorFallback: "保存未成功，请检查连接参数与本机权限后重试。",
  },
  websearch: {
    cardTitle: "联网搜索（选配）",
    fetchOnlyNotice:
      "未配置搜索密钥时，仅启用公开只读网页抓取（fetch），联网搜索工具保持隐藏。",
    enabledNotice:
      "已启用联网搜索：模型可按关键词检索公开网页，访问结果链接前仍会独立校验安全边界。",
    legacyHostNotice:
      "当前守护进程暂不支持在线搜索配置，目前仅启用内置公开只读 fetch。",
    providerLabel: "搜索服务商",
    providerTavily: "Tavily Search",
    providerBrave: "Brave Search",
    providerCustom: "自定义 HTTPS 端点",
    customEndpointLabel: "自定义 HTTPS 接口地址",
    customEndpointPlaceholder: "https://websearch.example.com/v1",
    customEndpointError: "自定义搜索地址必须以 https:// 开头。",
    apiKeyLabel: "搜索服务 API Key",
    apiKeyRotatePlaceholder: "输入新 API Key（已存密钥不会回显）",
    apiKeyRequiredError: "请先填写搜索服务 API Key。",
    saveButton: "保存搜索凭据",
    clearButton: "清除搜索凭据",
    savedBanner: "搜索凭据已保存，下一轮对话即可生效。",
    clearedBanner: "已清除搜索凭据，回退为仅启用公开只读网页抓取。",
    errorFallback: "更新搜索凭据失败，请确认本机服务正常后重试。",
  },
  outbound: {
    cardTitle: "外部服务与数据边界",
    intro: "查看当前已启用的外部服务及其接收的数据范围。",
    colService: "外部服务",
    colTarget: "目标地址",
    colScope: "数据范围",
    colStatus: "状态",
    statusEnabled: "已启用",
    statusReadOnly: "公开只读",
    statusNotConfigured: "未启用",
    modelServiceName: "模型推理",
    modelScopeDesc:
      "发送对话内容、选定代码上下文与工具结果；不发送本机私有凭据。",
    fetchServiceName: "公开网页抓取（fetch）",
    fetchTargetDesc: "逐跳校验公网地址，自动拦截内网与本机",
    fetchScopeDesc: "仅发起无登录态只读 GET 请求，不携带 Cookie 或本机凭据。",
    websearchServiceName: "联网搜索（websearch）",
    websearchDisabledTarget: "未配置",
    websearchScopeDesc:
      "仅发送检索关键词；打开结果链接前仍会独立校验目标地址。",
    gitHttpsServiceName: "受控 Git HTTPS 凭据",
    gitHttpsScopeDesc:
      "仅向项目绑定的托管域名注入认证，不暴露本机 $HOME 或 ~/.ssh。",
  },
};
