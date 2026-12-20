# 领域契约 07 — 控制面认证、双面传输与客户端界面

**Version:** 4.0
**Owner:** `03-detailed-implementation-design.md` §8
**语义来源:** `02-system-design.md` §3.4、§7.7；`01-scenarios.md` S0.2

---

## 1. 控制面认证（不变量 11）

1. **监听**：控制面只监听本机回环地址；监听非回环地址必须显式配置认证器（`ARBOR_SERVER_PASSWORD` 或 `ARBOR_AUTH_TOKENS`）。
2. **默认凭据**：未配置认证器时，守护进程每次启动签发临时 256 位凭据写入 `${ARBOR_DATA_DIR}/daemon.token`（`0600`，绑定 `user:local`），干净退出时删除。
3. **浏览器引导**：CLI 以 `/#token=<hex>` 打开浏览器；`SessionContext` 把凭据读入 React 内存后经 `history.replaceState` 剥离片段，并经 `POST /auth/exchange` 换取服务端设置的 `HttpOnly; SameSite=Strict; Path=/` 会话 Cookie（`arbor_session=<256-bit sid>`，存于进程内会话表；`POST /auth/logout` 清除并吊销）。浏览器 JS 永不经 `document.cookie` 或 WebStorage 接触凭据。同源刷新、新标签页与 `/ws` 升级在缺少 `Authorization` 或其为占位符 `"Bearer local"` 时由 Cookie 认证（显式非占位凭据不被覆盖）。
4. **其他客户端**：TUI、`arbor run` 无头命令行与 IDE 桥接从 `daemon.token` 读取凭据（校验文件属主、权限 `0600`、非符号链接、大小上限），以 `Authorization` 头访问。
5. **附加防线**：所有 HTTP 与 WebSocket 路由校验 `Host`、`Origin`、`Sec-Fetch-Site`。
6. **测试开关**：`ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK=1` 只用于测试；生产发行包的启动器检测到该变量时拒绝启动。
7. **凭据隔离**：凭据与守护进程自身的 `ARBOR_*` 环境变量永不进入任何工作区沙箱、验证副本、钩子、MCP 服务器或浏览器自动化进程；预览网关剥离控制面 Cookie 与 `Authorization`。
8. **无需认证的探针**：`/healthz`、`/readyz`、`/runtime` 只返回非机密的本机健康与身份信息。已认证的 `user:local` 可在回环或已配置认证器的非回环监听上提交 `POST /model-setup`。

---

## 2. 双面传输

1. **领域命令与投影平面（`/commands`、`/views/:view`、`/ws`）**：
   - **一切规范领域变更**经 `POST /commands` → `@arbor/api-contracts` 严格 Schema 解码 → `CommandGateway`（幂等回执重放 + `AuthorityResolver` + 事务化事件追加）。
   - **一切领域读模型**经 `POST /views/:view` → `ProjectionQueryPort`。
   - **WebSocket（`/ws`）**只承载视图失效通知（从不承载权威状态）；首次连接与重连都触发主动重新查询。
2. **宿主配置与运维平面（`/api/v1/*`）**：承载领域事件日志之外的宿主级、文件型或流式操作：

| 路由 | 用途 |
|---|---|
| `/api/v1/settings/models` | 多协议模型部署、API Key 轮换 |
| `/api/v1/settings/{search,git-credentials}` | 网页搜索与 Git HTTPS 凭据存储 |
| `/api/v1/settings/trusted-directories` | 项目目录信任与扩展指纹确认（`GET`/`POST`/`DELETE`） |
| `/api/v1/settings/{mcp,plugins,hooks,skills}` | 扩展管理（`domains/09`） |
| `/api/v1/settings/{schedules,notifications}` | 定时任务与通知（`domains/09`）；`/api/v1/settings/schedules/:id/run` 立即运行 |
| `/api/v1/settings/{routing,ollama,dreaming-policy,finops,agent-preferences,external-services}` | 角色分模、本机模型发现、离线记忆整理开关与护栏、用量预算、Agent 偏好、外部服务披露 |
| `/api/v1/settings/{memory,migrate}` | 项目指令编辑（界面称"项目指令"）、从 `.claude`/`.cursor`/`.codex` 迁移 |
| `/api/v1/environment/recheck` | 实时重检 Linux `bwrap`/命名空间/seccomp |
| `/api/v1/preview/*` | `127.0.0.1` 独立 Origin 开发预览生命周期 |
| `/api/v1/works/:id/diff`、`/api/v1/workspaces/:id/diff` | 结构化多文件树与统一/并排 Diff |
| `/api/v1/workspaces/:id/{verify,merge-to-parent}` | 人类按需验证与工作区级合入（经 `CommandGateway`） |
| `/api/v1/workspaces/:id/{mentions,customizations}` | `@` 提及搜索、已发现的技能/命令目录（只读） |
| `/api/v1/workspaces/:id/{attachments/upload,files/*}` | 边界内附件上传、文件浏览/读取/下载/打包 |
| `/api/v1/workspaces/:id/{code-intelligence,background-processes,terminal}` | 代码智能查询、受管后台进程、Web 终端 |
| `/api/v1/workspaces/:id/{memory,memory/dream,blobs/:blobId}` | 长期记忆面板读写、手动整理、外置输出原文 |
| `/api/v1/workspaces/:id/{checkpoints,ide-bridge,git-pr}` | 检查点与撤销、IDE 桥接上下文、为人类创建 PR |
| `/api/v1/global-search` | 跨工作区全局搜索 |
| `/api/v1/maintenance/*` | 备份列表与恢复、缺失外置输出扫描、点击触发的版本检查（零后台轮询） |

   - Web 端对应的 `/host-config/*`、`/host-workspace/*` 绑定与上表一一对应，受同一认证与校验。
   - **v4.0 移除**：`/api/v1/workspaces/:id/{arena,evals}` 与提示词清单查看端点。
   - **收口约束**：`/api/v1/*` 中改变规范领域状态的便捷路由（权限档位、网络模式与放宽、封存、替代任务、目录重绑、验证、合入）**必须在内部委托 `CommandGateway`**，不得直接写 SQLite 领域表或平行的 JSON 存储。
   - **Web 终端**：在目标工作区沙箱内以该工作区的网络与受保护路径规则运行人类输入的命令；属于人类动作，不经 Agent 审批，但每条命令与退出码写入审计；工作区停止、撤权或关闭时终止会话。

---

## 3. Web 工作台（`apps/web`）

1. **技术栈**：React 19 + TanStack Query + Tailwind v4 + 统一 `components/ui/*` 原语层 + Radix UI（`Dialog`、`DropdownMenu`、`Tabs`）+ `@arbor/api-contracts` 共享 `effect/Schema` 校验 + 锁定版本的 GFM Markdown 与语法高亮（禁用原始 HTML）。
2. **命令幂等安全锁（`useCommandSubmission`）**：不可重试失败（400/403/409）立即释放 `commandId`（`failed-editable`）；网络超时或结果不确定进入 `retry-locked`，冻结全部表单输入，重试时重发原 `commandId` 与载荷，除非用户刷新视图后显式点击"放弃并重填"。
3. **工作台界面**：
   - `CreateProject` 后直达 `/p/:projectId`（根工作台）；
   - **对话页**以 GFM Markdown 渲染人类/助手回合，并以可折叠卡片呈现规划步骤与执行工具调用（超过外置阈值的输出显示确定性预览，可一键展开原文）；**转录页**分页呈现结构化时间线；
   - **记忆面板**：只读会话草稿本；数据目录长期记忆（索引 + 专题）的查看/编辑/删除；上次整理状态；"立即整理"按钮；
   - **验证卡片与审计面板**：交付回合显示不可伪造的验证徽章（已独立验证 Pass / 验证未通过 / 验证未知 / 无代码改动）、可展开的验证结果、变更集指纹复用标识与自动返工轮次；检查器验证面板在同一审计流中展示 `DeliveryGate`、`WorkCompletion`、`HumanManual` 记录，提供"按验证失败返工"与手动复验按钮；
   - **统一审批卡**：按种类（命令 / 域名 / 工具 / 范围 / 拆分）展示真实内容（只掩码密钥），提供"批准本次""本工作区记住"（范围与拆分审批无此项）"拒绝并附意见"；
   - **工作区权限面板**（右侧 `Sheet`）：审批档位、网络模式、网络放宽（显示授予来源：人类或父工作区下放；授予时显示风险说明；说明 SSH agent 在 `Restricted` 下不可用于 SSH 连接）、记住的命令模式/域名/工具名及撤销；
   - **扩展与信任设置**：按来源（用户级 / 仓库级）列出全部扩展与生效状态；仓库级可执行扩展的信任确认与内容变化后的重新确认；同名冲突提示；
   - **后台活动**：离线记忆整理、定时任务、通知投递的最近运行记录；全局停用开关；
   - **工作区树**：`SUSPENDED_WAIT_EXTERNAL` 显示为平静的等待徽章，不产生红点；网络放宽以明显标识显示；
   - 轻量确认（停止、开启 `Bypass`、归档）用居中 `Dialog`；重型治理流程（自然语言纠偏、Diff + 验证日志验收、权限面板）用右侧 `Sheet`；
   - 自愈卡片覆盖四类阻塞：Linux 沙箱修复、结果未知处置、模型服务/网络原位重试、`SealedReadOnly` / `LegacyUnknown` 恢复。
4. **双主题与双语无障碍**：浅色 / 暗色 / 跟随系统，满足 WCAG 2.1 AA 对比度，`--arbor-font-mono` 含 CJK 回退（消除豆腐块），交互目标不小于 24×24px；完整类型安全的 `zh-CN` 与 `en` 字典（`Workspace` 统一译"工作区"），原始 `ws_*`/`wrk_*`/`exe_*`/`ver_*` ID 收折为可复制徽章，DOM 中不出现未映射的后端枚举字符串。

---

## 4. 终端界面与无头命令行（`scripts/cli`）

- `arbor` 命令提供：守护进程启停与日志、模型配置、沙箱重检、升级与备份、TUI（`tui-interactive`）、无头执行（`arbor run`）。
- TUI 与 `arbor run` 是控制面客户端，只经 `/commands` 与 `/views` 工作，与 Web 工作台共用全部权限与审批规则。
- `arbor run` 遇到待审批或待处理事项时以 `attention_required` 状态结束并列出待办，永不自动批准；超时以 `timeout` 状态结束。
