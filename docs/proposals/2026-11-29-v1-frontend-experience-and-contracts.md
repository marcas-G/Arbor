# Arbor v1.0.0 前端体验与表现层契约修订提案（TR-WPU-V1）

日期：2026-11-29  
状态：PREPARED_NOT_ACCEPTED（待项目负责人审阅签批精确 SHA-256 后落地 `docs/design/**`）  
范围：仅限 Web 前端表现层与客户端边界契约（`docs/design/implementation/P13/**`、`P14/04-web-surface.md` 及对应前端门禁测试）  
上位决策依据：`docs/decisions/2026-11-29-v1-frontend-product-decisions.md`（配套后端定案：`docs/decisions/2026-11-29-v1-backend-product-decisions.md`）

## 1. 提案目的与严格职责边界

本提案将项目负责人针对 `v1.0.0` 拍板定案的全部前端产品、视觉美学与交互体验要求，转化为 `P13`（Product Web Client）与 `P14`（Chat-First Web Surface）的精确契约增补（代号 `TR-WPU-V1`），用于在保持冻结架构纪律的前提下解锁前端代码落地。

本提案**严格限定在前端职责边界内**：
- 只修订前端拥有的表现层、客户端边界、设计令牌、前端构建依赖与浏览器验收契约（`P13/00`、`P13/01`、`P13/03`、`P13/04`、`P13/05`、`P13/06`、`P14/04`）；
- 不修改任何后端领域模型、命令语义、权限裁决器、SQLite Schema、沙箱隔离原语或 Provider 运行时契约（相关服务端能力归属 `2026-11-29-v1-backend-product-decisions.md` 及其后端提案独立治理）；
- 继续坚守 `Projection Renderer + Command Initiator` 角色冻结：浏览器绝不自行推断领域生命周期状态机、绝不硬编码裁决权限或沙箱 Provider 资格、绝不乐观伪造消息回合或用 WebSocket 帧直接改写缓存。

## 2. 客户端边界与网络/依赖契约增补（归属 P13 `01` & `05`）

### 2.1 `@arbor/api-contracts` 共享运行时 Schema 导入（修订 `I1` / `EC-2`）

- `apps/web` 唯一允许导入的仓库内部包保持为 `@arbor/api-contracts`；`packages/domain`、`packages/application`、`packages/projection-runtime`、`packages/adapters/*`、`packages/ports` 及 `apps/*` 源码继续 100% 编译期禁止导入，浏览器端继续禁止 `node:*` 内置模块。
- 当 `@arbor/api-contracts` 导出无副作用的共享运行时校验 Schema 与闭集枚举常量时，允许 `apps/web` 从 `@arbor/api-contracts` 执行值导入（不再强制要求仅 `import type`），以消除前端 `commands/schemas.ts` 中重复手写的宽松正则与类型强转。

### 2.2 本机受控宿主表面白名单与 `EC-9` 精确范围（修订 `I3` / `EC-9`）

- 所有领域状态变更继续唯一经由 `POST /commands` 提交。
- `I3` 客户端网络白名单在既有 `/views/*`、`/commands`、`/ws`、`/projects`、`/project-resources`、`/conversation-progress/*`、`/model-setup` 基础上，仅允许对接 `v1.0.0` 后端契约显式定义的本机已认证宿主配置与维护表面（4 协议模型部署热管理与连通性检查、可选 `websearch` 服务商凭据配置、工作区受控开发预览映射开关、数据库+`.blobs` 备份恢复与手动版本检查）；配置与凭据更新成功后支持进程内热切换（对下一轮新对话/执行生效），旧密钥明文绝不回显或写入浏览器存储。
- `ModelSetupGate` 保持 fail-closed：当首启配置查询返回 `404`、网络错误、非预期结构，或业务请求返回 `503 model/configuration-required`、`403 local-configuration-required` 时，必须阻断进入工作台并引导至模型配置界面。
- `EC-9` 保持禁止在客户端提供未授权的项目全文/领域检索表面（`/search`）；设置页针对模型工具 `websearch` 的服务商凭据配置字段属于本机宿主外部服务配置（`Q-011`/`Q-015`），不视为违反 `EC-9`。

### 2.3 开发态代理、有限退避重连与精确锁版本依赖集（修订 P13 `05` / `EC-12`）

- **开发态 Vite 代理**：完整转发 `/views`、`/commands`、`/ws`、`/model-setup`、`/projects`、`/project-resources`、`/conversation-progress` 及上述已登记本机宿主维护路由至真实 `single-workspace` 守护进程，不引入 dev mock 后端。
- **WebSocket 有限指数退避重连**：遵循 `AGENTS.md` 禁止无限循环重探规则，实时失效通道断连后按 `1s -> 2s -> 4s -> 8s` 最多自动重连 4 次；耗尽后停止自动重探并进入显式 `disconnected` 状态，保留当前项目路由与已缓存视图供只读查阅（`/projects` 瞬时网络失败同样不得清空 `projectId`），在顶栏下方展示用户可主动点击的“连接已中断 · 重新连接”恢复条。切换会话凭据/身份时必须清空客户端查询缓存。
- **前端运行期精确锁版本依赖扩充（`EC-12`）**：在 `apps/web/package.json` 既有 exact-pin 集合基础上，批准新增以下 4 个精确锁版本运行时依赖（严禁引入 `rehype-raw` 或任何原始 HTML 执行插件，大体积高亮/Diff 模块按需分包加载）：
  - `"diff": "9.0.0"`（计算多文件 Unified / Split 行级与词级变更）
  - `"prism-react-renderer": "2.4.1"`（React 19 兼容轻量代码语法着色，绑定双主题 Arbor Token）
  - `"react-markdown": "10.1.0"`（安全 AST 渲染对话消息与文档说明）
  - `"remark-gfm": "4.0.1"`（支持 GFM 表格、列表与代码围栏）

## 3. 双主题设计令牌与排版无障碍契约（归属 P13 `04` / `EC-10`）

1. **废止“仅浅色”旧限制，确立浅色 + 深林暗调双主题体系**：
   - 支持 **`system`（跟随系统，默认）/ `light`（纸感浅色）/ `dark`（深林暗调）** 三态主题切换，偏好存储于客户端本地展示键 `arbor.theme.v1`（纯 UI 展示态，不承载任何权限或领域事实），并在 `:root` 与 `:root[data-theme="dark"]` 上同步声明匹配的 `color-scheme: light` / `color-scheme: dark`。
   - `src/tokens.ts` 唯一维护 `TOKENS`（浅色基线）与键集合完全同构的 `DARK_TOKENS`（深松墨绿底面、微亮苔绿分层卡片、清透绿主强调色），`src/tokens.css` 精确镜像两套变量块；业务组件源码继续严禁出现任何颜色或像素字号字面量（`EC-10` 同时校验两套主题块）。
   - 新增 `--arbor-on-primary`（主按钮/危险按钮恒定高对比前景）与嵌套次级表面微色差，修复浅色/暗色下的卡片套卡片扁平问题。
2. **WCAG 2.1 AA 对比度与热区硬门槛**：
   - 正文、次级说明、`--arbor-muted` 与状态徽章在所属背景上的对比度不低于 `4.5:1`，输入框/控件有效边界对比度不低于 `3.0:1`（WCAG 1.4.11），主按钮与静默按钮在 `:hover`/`:active` 下保持 `>= 4.5:1` 对比度；
   - 所有交互控件（含 `Checkbox`、`Radio`、`Select`、折叠触发器与顶栏按钮）点击热区双轴不小于 `24×24px`（WCAG 2.5.8 AA）；禁止剥夺或通过 `overflow: hidden` 裁切键盘 `:focus-visible` 焦点环。
3. **中英混排与等宽字体回退**：
   - `--arbor-font-mono` 必须在英文等宽字体栈后追加 `"Noto Sans Mono CJK SC", "Noto Sans SC Variable", monospace` 回退，杜绝 Linux Chromium 下中文字符渲染为 `□□□□□` 豆腐块；中文眉标与自然语言副标题一律使用 `--arbor-font-sans`，等宽字体仅用于 ID、修订号、时间戳、代码、路径与数值列（配合 `tabular-nums`）；徽章原语取消强制全局 `uppercase`。
   - 图标统一通过项目内 `Icon.tsx` 封装已锁版本的 `lucide-react` 渲染，保持克制语义化视觉。

## 4. 视图呈现、双语国际化与治理交互契约（归属 P13 `03` & `06`）

1. **中/英双语国际化（`zh-CN` / `en`）与术语/ID 降噪**：
   - 客户端原生内置完整的简体中文（`zh-CN`）与英文（`en`）类型安全字典，首次打开匹配浏览器语言，支持顶栏与设置页即时无刷新切换。
   - 中文词典内 `Workspace` 实体名称**全站统一为“工作区”**（主工作区、子工作区、工作区详情、按工作区统计用量），淘汰“责任”与名词化的“分工”。
   - 所有已知闭集枚举（状态、生命周期、验证结论、`AttentionSource`、沙盒策略与权限能力）必须 100% 经类型安全字典映射呈现，严禁内部工单代号或已知英文枚举直接裸露于主视觉；未来未知扩展枚举值遵循安全兜底展示（muted 样式 + 在可展开“技术详情 / Technical Details”中保留原始字面量以满足未知值可查性）。`ws_` / `wrk_` / `exe_` / `ver_` 等机器长 ID 默认收进一键复制短标识胶囊或可展开技术详情，工作区与工作详情页以人类可读名称作为主标题。
2. **权威阶段渲染、3 档权限、流内透明审批与自愈卡片**：
   - `WorkProgressView` 直接渲染服务端 `WorkDetail` 投影提供的权威流程阶段（含 `blockedEpisode` 与 `terminalProviderFailure`），前端不再跨多视图拼装推断；`WorkspacePage` 验证标签页按当前 `workId` 查询精确 `verification` 视图；移除沙盒授权表单对 `providerId === "linux-bwrap"` 的客户端硬编码过滤。
   - 呈现工作区 `Plan / Ask（默认）/ Bypass` 3 档权限胶囊切换器（切入 `Bypass` 需二次确认弹窗，超上级上限档位显示锁定原因）及可读授权规则列表 + 一键撤销；需要有限到期时间的表单统一采用快捷时长（`1h / 8h［默认］/ 24h / 7d` + 自定义日历时间）。
   - 当前活跃任务触发 `Ask` 审批时，在对话/执行流底部内联渲染未脱敏的透明审批卡（真实 `command`、`cwd`、外部目标，提供“批准本次 / 本工作区记住此类操作 / 拒绝并附修改意见”三键），与全局 `QueuePage` 汇总保持一致；针对 Linux 沙箱缺失、`OutcomeUnknown`、Provider 阻塞、只读封存历史 Work/Project 四类阻断态渲染就地恢复动作卡。
   - 呈现工作区沙箱 Web 服务受控本机预览控制卡（标明归属工作区、独立隔离 Origin 打开与停止同步关闭）、Work 详情与验收面板内的多文件树 + Unified/Split 语法高亮 Diff 查看器（同屏并列独立验证器命令、退出码与日志摘要），以及设置页备份恢复与手动版本检查面板（零静默后台轮询）。
3. **命令提交安全状态机与分层治理容器**：
   - `useCommandSubmission` 严格区分两类失败：`non-retryable` Problem 立即释放 `commandId` 与挂起载荷，保持表单可改可重提（`failed-editable`）；`retryable` 或网络未确认失败进入 `retry-locked`，锁死全部表单输入防止修改后静默重发旧载荷，仅提供“重试原请求”（同 `commandId`）与“放弃并重新填写”（先刷新视图并提示原请求未确认，再释放旧 `commandId`）。
   - 轻量高敏确认（紧急停止、`Bypass` 开启确认、项目归档）采用居中 `Dialog`（2 步完成）；带输入或审阅内容的治理面板（纠偏、成果验收、授权设置）采用右侧滑出 `Sheet`（移动端全屏），不在页面 `<header>` 内联挂载大表单。

## 5. 工作台落地页与对话/运行记录双视图契约（归属 P14 `04`）

1. **新建项目直达主工作台**：`CreateProject` 提交成功后一律可取消地导航至 `/p/:projectId`（Root Workbench）；若根工作区存在资源准备中或关注事项，在工作台顶部展示清晰提示横幅并提供查看入口，不再把新创建项目强制重定向至只读 `AttentionPage`。
2. **“对话（Conversation）”与“运行记录（Transcript）”职责分化**：
   - 保持主工作区唯一可输入、子工作区对话只读的 `P14` 核心不变量；子工作区“对话”标签底部必须展示可见的只读说明及打开右上角“纠偏”抽屉的指引（不再仅藏于 `.sr-only`）。
   - **对话视图**专注展示干净的人机问答回合（采用 GFM Markdown + 代码语法高亮安全渲染，不解析原始 HTML；修复 `Virtuoso` 弹性视口高度、气泡间距、顶部截断、回到底部按钮及重置后残留的提交成功条）。
   - **运行记录视图**先按 `executionId` / `kind` 精确区分助手回合与人类消息，完整按序呈现人机回合、工具调用与控制动作审计轨迹，并采用增量分页追加更早记录（当单页因过滤无可见项但仍有 `nextCursor` 时保持分页入口可用）。

## 6. 验收与一致性要求（归属 P13 `06`）

- 提案签批并应用精确 `landing.patch` 后，`pnpm lint`、`pnpm typecheck`、`pnpm architecture`、`pnpm check:source-lines`、`pnpm test`、`pnpm --filter @arbor/web build`、`pnpm --filter @arbor/web test`、`pnpm test:ui` 与 `pnpm check:release` 必须全绿；
- 新增自动化单测与真实 Chromium 桌面/移动端（`1440×900` & `390×844`）、双主题（浅色 & 深林暗调）、双语（`zh-CN` & `en`）回归验证：零 CJK `□□□□□` 豆腐块、零 WCAG AA 对比度违规、零 `< 24×24px` 复选/单选热区、零裸后端内部代号落入 DOM、以及“网络未确认时修改审批选项绝不误发旧载荷”的严格幂等保护。
