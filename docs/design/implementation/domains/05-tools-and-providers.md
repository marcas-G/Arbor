# 领域契约 05 — 工具面、确定性算子与模型协议适配

**Version:** 4.0
**Owner:** `03-detailed-implementation-design.md` §4、§6.2
**语义来源:** `02-system-design.md` §1.2、§3.1、§7

---

## 1. 封闭的模型可见工具目录

1. **不变量：可见即完整可执行**：`ToolCatalogPortLive` 只暴露内置工具与已提交 `ProjectToolRegistry` 中的工具（含当前工作区生效的 MCP 工具），且每个工具都具备完整能力元数据、`AuthorityResolver` 规则与已注册的生产 `ToolExecutor`。没有持久执行授权绑定的动态自定义工具**永不**进入 `visibleRefs()`。`memory_write` 在发布目录中始终过滤。
2. **规划者工具**：`dispatch_executor`（`WarmMain | ParallelReadOnly | PureExtract`，可选 `reset_executor`，`dst` / `inputs` / `after` 句柄绑定）；`mem`（`LOAD | STORE | INVALIDATE`，保留键 `local_plan`）；`workspace_memory_read`（只读访问长期记忆专题）；`wait_external`（静默等待下级或外部完成）；协作原语 `propose_workspace`、`guide_child`、`assign_work`（可选 `requireVerification`，默认 `false`）、`review_delivery`（`Accept | Rework`）、`cancel_child_work`、`list_workspaces`、`read_workspace`、`allocate_workspace_sandbox`（只能在自身上限内分配，含网络放宽的 `ParentDelegation`）、`ask_question`、`claim_completion`、仅子工作区可见的 `escalate`。**规划者没有验证工具，没有合入工具以外的合入通道（`merge_child` 已退役），也没有写记忆工具。**
3. **执行者只读本地工具（`fs:read`，`ReadOnly`）**：`read@2`、`list@2`、`glob@1`、`grep@1`（可选上下文行、包含 glob、遵循 `.gitignore`）、`load_skill@1`、`read_artifact@1`、`read_blob@1`（按 `blobId` 有界分段读取外置输出）、`code_intelligence@1`、`inspect_peer_workspace@1`、`memory_read@1`（只读查询仓库项目指令条目）、`workspace_memory_read`。
4. **确定性算子与生产方自检**：
   - `transform`（`ReadOnly`，`Plan` 可用，不调用模型，无外部 IO）：6 个流式安全的有界纯算子（`slice`、`grep`、`jq`、`diff`、`template`、`stats`；输入上限 16 MiB、超时 5000 ms、线性安全正则），可直接解引用 `blobId` / `$reg` 操作数。
   - `assert`（第一层生产方自检，从不写入 `Verification`，也不替代独立验证）：纯静态检查（`requiresShellExec: false`，`ReadOnly`，`Plan` 可用）与命令型检查（`requiresShellExec: true`，经 `ToolRuntimePort.invoke("shell@3", ...)` 委托，默认 `cwd: { mount: "workspace", path: "." }`，串行且 `non_idempotent = 1`，`Plan` 禁用）。
5. **本地写工具（`fs:write`，`Idempotent`，串行）**：`write@1`、`edit@1`、`multi_edit@1`（单文件多处原子替换，全成或全回滚）、`patch@2`、`delete@1`（保护工作区根、`.git` 与受保护路径）、`move@1`（校验源与目标）。所有写工具在准入时拒绝 `domains/01` §5 的受保护路径。
6. **沙箱进程（`shell:exec`，`NonIdempotent`，串行）**：
   - `shell@3`：导出 `ShellRiskClassifierPort`（保持 `tool-runtime !-> application`）。结果 Schema：
     ```json
     {
       "type": "object",
       "required": ["exitCode", "stdout", "stderr", "stdoutRef", "stderrRef", "truncated"],
       "properties": {
         "exitCode": { "type": "integer" },
         "stdout": { "type": "string" },
         "stderr": { "type": "string" },
         "stdoutRef": { "type": "string" },
         "stderrRef": { "type": "string" },
         "truncated": { "type": "boolean" }
       }
     }
     ```
     启动后超时或崩溃结算为 `OutcomeUnknown`，**永不**静默自动重放。
   - `background_process@1`：`start`、`list`、`status`、`logs`、`stop`；运行中增量推送 stdout/stderr 尾部（`onOutputChunk`）；后台任务有分级超时预算（显式后台任务墙钟 15 分钟 / CPU 10 分钟）；退出时向事件收件箱写入低优先级完成事件。
   - `browser@1`：在工作区沙箱内驱动全新配置的无头浏览器（Chrome DevTools Protocol），无宿主 Cookie 与凭据，出网经同一代理与域名名单（`domains/03` §3）；`Plan` 档禁用；按非幂等处理。
7. **外置输出与单趟绑定**：所有工具 / 执行者 / 事件载荷超过外置阈值（03 §10）即写入 `${ARBOR_DATA_DIR}/.blobs`，同事务写 `cpu_blob_pins`，并生成纯确定性预览。显式 `$name`（整值类型化替换）与 `{{name}}`（单趟非递归字符串插值）在命令分类与执行**之前**绑定先前句柄。
8. **守护进程侧只读联网（`net:read`，`ReadOnly`）**：
   - `fetch@1`：无登录态 HTTP/HTTPS GET；逐跳 DNS/IP 重新校验并拦截私网/回环/链路本地/元数据；**与沙箱代理共用域名名单与档位规则**（`domains/03` §3.3）；大小与时间上限见 03 §10；结果标记 `ExternalUntrustedWebContent`。
   - `websearch@1`：未配置搜索服务时隐藏；记录服务商与来源 URL；返回的 URL 在后续 `fetch@1` 中不获任何豁免。
9. **扩展工具**：MCP 工具、技能、钩子与插件的契约见 `domains/09`。MCP 工具一律带 `mcp:write` 能力，服务器自报的 `readOnlyHint` 不改变审批；`idempotentHint: true` 时按 `Idempotent` 处理重放语义，否则 `NonIdempotent`。

---

## 2. 命令分类器（`shell-risk-classifier`）

- 判定顺序：`Plan` 档 → `Deny`；硬拒绝清单 → `Deny`；`Bypass` 档 → `Allow`；含换行的多行脚本 → `RequireApproval`；安全只读命令 → `Allow`；命中本工作区记住模式 → `Allow`；本地构建/测试 → `Allow`；其余一律 `RequireApproval` 并附外发风险标签（`OutboundWrite`、`PackagePublish`、`NetworkTransfer`、`PrivilegeOrDestructive` 等）与外发目标。
- 分类器是体验层（`02` §3.2）：本地构建/测试命令可能执行任意项目脚本，其安全依赖沙箱、受控网络与受保护路径，而不是分类结论。

---

## 3. 模型协议适配与热管理

1. **生产适配器矩阵**：
   - `@arbor/provider-openai-responses`（OpenAI Responses 原生 API，兼容实现该协议的服务；`promptCacheKey`，`responseSchemaJson` → `text.format: { type: "json_schema", strict: true, ... }`）；
   - `@arbor/provider-anthropic`（Anthropic Messages 原生 API，兼容实现该协议的服务；集中分配缓存断点，覆盖 `tools[last]`、`system[0]`、段 2 与 `messages[last]`，上限见 03 §10）；
   - `@arbor/provider-gemini`（Gemini `generateContent` 原生 API；稳定前缀缓存，`responseSchemaJson` → `generationConfig.responseMimeType` + `responseSchema`）；
   - 本机模型服务（Ollama `/api/tags` 自动发现）与自定义兼容端点标记为 `Experimental`。
   - `PortableModelRequestV2` 增加可选字段 `cacheBreakpoint?: true`、`responseSchemaJson?: string`、`toolChoice?: "auto" | "none"`。
   - 三个原生适配器把已物化的 `AttachmentRef` 图片（`image/png`、`image/jpeg`、`image/webp`、`image/gif`）与 PDF（`application/pdf`）转换为协议原生多模态块，对未物化引用失败即关闭；`read@2` 结构化解码 `.ipynb`，对二进制媒体返回有界元数据。
   - 旧 `@arbor/provider-openai`（Chat Completions）、`@arbor/provider-fake`、`@arbor/provider-testecho`、`"model-fake"` 与 `TrustedLocalProcessPortLive` 严禁进入生产依赖与发行产物。
   - 模型调用由守护进程在宿主侧发出，不经过工作区沙箱与代理；模型服务地址由人类配置。
2. **热切换与资格徽章**：
   - 首启 `ModelSetupGate` 在真实部署通过连通性检查前阻止准入（`503 model/configuration-required`）。
   - `/api/v1/settings/models` 支持新增、编辑、切换部署与轮换 API Key（`0600` 原子写 + `fsync`，永不回显明文），进程内热重载在下一个 `ProviderTurn` 生效。
   - 命中 `qualified-models.manifest.json` 的部署为 `Verified`；其余通过连通性检查的为 `Experimental`，经用户确认后可用。
3. **角色分模**：可分别为 `Planner`、`Executor`、`Dreaming`、`Compaction`、`IndependentVerifier` 绑定部署，未配置时全部复用默认部署；支持 `apiKeyHelper` 元数据。
4. **瞬态重试与熔断协同**：
   - 指数退避自动重试（基数 1 秒、2 倍抖动、上限 30 秒、最多 4 次）只适用于 (a) 副作用前的模型 HTTP `429`/5xx/网络抖动、连接/首事件/流空闲超时与提交前断流；(b) `ReadOnly` 的 `fetch@1` / `websearch@1` 超时。
   - 跨执行由 `ProviderDeploymentBreaker` 与有界冷却重试治理对话与 `Work` 调度中的瞬态故障；只有终态的认证/请求/配置错误或重试预算耗尽才记录失败即关闭的 `ReadmissionHold`，经 `RetryWorkExecution` 原位恢复。
