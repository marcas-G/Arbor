# 模型 Provider 配置与支持矩阵

Arbor 必须连接真实模型服务商才能启动任务；未配置模型或连通性检查失败时，任务启动会被安全阻断。严禁在生产环境使用测试用 fake Provider。

---

## 1. 支持的协议族矩阵

Arbor 内置 4 套原生 Provider 适配器，覆盖主流云端与自托管模型接口：

| 协议族（`protocolFamily`） | 适用服务商 / 模型示例 | 状态说明 |
|---|---|---|
| `openai-responses` | OpenAI Responses API（GPT-5 / o3 等官方模型） | 原生适配，支持流式输出、reasoning 协议绑定与 429/5xx 退避重试 |
| `openai-chat-completions` | OpenAI Chat Completions 及兼容服务（DeepSeek、Qwen、OpenRouter、自托管 vLLM / LiteLLM 等） | 原生适配，支持自定义 `endpoint` 与 `wireModelName` |
| `anthropic-messages` | Anthropic Messages API（Claude Sonnet / Opus 等） | 原生适配，支持 Prompt Caching 与流式工具调用 |
| `gemini-generate-content` | Google Gemini API（Gemini 2.5 Pro / Flash 等） | 原生适配，支持流式输出与工具 Schema 清洗 |

> **Verified vs Experimental**：工作台设置页对完成官方 L3 资格实证的主力模型标注 **已验证（Verified）**；对仅通过实时连通性检测的自定义/新发布模型标注 **实验性（Experimental）**，确认后即可使用。

---

## 2. 配置方式（推荐顺序）

### 方式 A：Web 工作台向导与设置页（推荐）

1. 首次运行 `arbor open` 时，若尚未配置模型，工作台会自动打开配置向导。
2. 选择协议族、填写模型名称（及兼容接口的 Base URL）与 API Key。
3. 点击 **测试连接**：Arbor 发起真实探活请求，通过后将配置与凭据私有保存至本机目录，并热重载进入工作台。
4. 后续可随时在工作台 **设置 → 模型** 页面新增多套模型配置、切换默认部署或轮换 API Key，无需重启服务。

### 方式 B：配置文件 `arbor.config.json`

Arbor 按以下优先级查找配置文件：

1. 环境变量 `$ARBOR_CONFIG` 指定的路径
2. 当前工作目录下的 `./arbor.config.json`
3. 用户配置目录下的 `~/.config/arbor/arbor.config.json`

配置文件本身建议只保存 `SecretRef`（通过环境变量或私有文件引用密钥），避免将明文密钥提交到版本库：

```json
{
  "provider": {
    "deploymentId": "anthropic-default",
    "protocolFamily": "anthropic-messages",
    "modelRef": "claude-sonnet-4-5",
    "secret": {
      "kind": "env",
      "ref": "ANTHROPIC_API_KEY"
    }
  }
}
```

OpenAI 兼容接口示例（如 DeepSeek / OpenRouter / 自托管网关）：

```json
{
  "provider": {
    "deploymentId": "openai-compat",
    "protocolFamily": "openai-chat-completions",
    "modelRef": "deepseek-chat",
    "endpoint": "https://api.deepseek.com/v1",
    "secret": {
      "kind": "file",
      "ref": "/home/you/.config/arbor/secrets/deepseek.key"
    }
  }
}
```

`secret.kind` 支持三种形态：

| `kind` | 含义 | 安全建议 |
|---|---|---|
| `"env"` | 从 `ref` 指定的环境变量读取 API Key | 适合本地 shell profile 或 systemd `EnvironmentFile` |
| `"file"` | 从 `ref`（可选配合 `root`）指向的私有文件读取去首尾空白后的密钥 | 建议权限设为 `chmod 600`，且独立于项目 Git 仓库 |
| `"inline"` | 直接写在配置项 `value` 中（运行时仍加载进进程私有 `SecretStore`，不写日志/事件流） | 仅限私有目录（`0600`），严禁提交进 Git |

### 方式 C：环境变量快速配置

对于临时调试或容器启动，也可使用环境变量：

```bash
export ARBOR_MODEL_BASE_URL="https://api.openai.com/v1"
export ARBOR_MODEL_NAME="gpt-4.1"
export ARBOR_MODEL_API_KEY="sk-..."
# 若需自定义密钥环境变量名：
# export ARBOR_MODEL_API_KEY_VAR="MY_CUSTOM_KEY"
```

---

## 3. 验证配置与常见错误排查

使用 CLI 快速检查当前生效的模型部署与连通性：

```bash
arbor doctor          # 检查配置是否存在、密钥是否可读
arbor models list     # 列出已注册的模型配置
arbor models test     # 发起真实连通性测试
```

- **凭据不泄密原则**：无论通过哪种方式配置，API Key 均在内存中包装为 `SecretMaterial`，日志、SQLite 持久化事件流与关注事项诊断输出中一律脱敏为 `[REDACTED]`。
- **失败不静默循环**：若遭遇模型鉴权失败、配额耗尽或持续不可用，Arbor 会终止当前步并持久化终端失败与用户可见的 Attention，同时锁定当前 Work revision 的重入闸门（Readmission Gate），不会在后台无限重试烧钱；修复配置后在原 Work 上显式重试即可。
- **可选网页搜索（`websearch`）**：Arbor 不捆绑共享搜索密钥；如需使用内置 `websearch` 工具，请在设置页单独配置你自己的搜索服务商 API Key（详见 [`NETWORK_REQUIREMENTS.md`](NETWORK_REQUIREMENTS.md)）。
