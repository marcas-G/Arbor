# P13 — 01 Client Boundary & Role

**Owns:** `apps/web` 的包边界、角色冻结、状态纪律、依赖规则
**Does not own:** view 语义（P10）、transport 语义（P12 `10`）、command 语义（domain/application）

## 1. Boundary（frozen）

```text
                     ┌─────────────────────────────────────────┐
                     │  apps/web  (Vite + React, TS/ESM)       │
                     │  Projection Renderer + Command          │
                     │  Initiator                              │
                     └───────┬─────────────────────────────────┘
                             │ 仅 HTTP /views/:view · POST /commands · WS
                             │ （浏览器运行时；无进程内调用）
             ┌───────────────▼────────────────┐
             │ apps/single-workspace daemon   │
             │ (api + ws + static hosting)    │
             └────────────────────────────────┘

编译期依赖（唯一允许的后端包）：
  apps/web → packages/api-contracts        ✅（ViewId/DTO/Problem 类型）

编译期禁止（architecture test 强制）：
  apps/web → @arbor/domain                 ❌
  apps/web → @arbor/application            ❌
  apps/web → @arbor/projection-runtime     ❌
  apps/web → @arbor/adapters/*             ❌
  apps/web → @arbor/ports / 其他 packages/* ❌
frontend libraries（react/react-dom 等）     ✅（exact pin，`05` §4）
```

## 2. Role freeze

P13 UI 的角色冻结为 **Projection Renderer + Command Initiator**：

1. **Projection Renderer**：把 server 返回的 view DTO 渲染为 UI；对 DTO 字段
   不做语义再解释——未知枚举值/标签按"原样展示 + muted 样式"处理，不映射、
   不丢弃、不推断。
2. **Command Initiator**：为 Human-actionable commands（`02` 矩阵）构造
   `ExternalCommandEnvelope` 并提交 `POST /commands`；outcome 只读
   `CommandReceiptView`（Committed / TerminalRejected）。

不得成为（negative role freeze）：

- **Domain Interpreter**：不在浏览器解释 domain 状态机/生命周期规则；
- **Authority Resolver**：不做任何权限判断、不隐藏"服务器会拒绝"的提交；
  AuthorityDenied 作为普通 Problem 呈现（`03` §5）；
- **Workflow Engine**：不在浏览器编排多命令序列的"事务"；多命令操作
  （若 UI 提供）逐条提交并逐条呈现 receipt，不发明客户端原子性。

## 3. State discipline（单一真相）

1. **Server views 是唯一 projection 状态源**。浏览器持有的只是
   render cache：`(viewId, request) → DTO` 的可丢弃缓存，随时可被
   refetch 覆盖，刷新后语义不变。
2. **WS 只用于 invalidation/refetch**（TR-W1）：收到
   `{kind:"invalidate", view, watermark}` 后，对当前展示中且 viewId 匹配的
   视图执行 refetch（可带 FreshnessRequirement barrier）。**禁止**在浏览器
   根据 domain event 自行 replay / 增量更新 / 维护第二套 canonical 或
   projection state。
3. **命令乐观更新禁止**：提交后 UI 状态只能来自 server 返回的 receipt +
   后续 view refetch；不做乐观本地变更。
4. UI 本地状态（选中节点、展开/折叠、表单草稿、token 输入）不属于
   projection state，不受本节约束。

## 4. Auth & identity

- 浏览器只持有 **token**。**存放方式冻结**：内存态（React state/context）
  + 显式输入框；**禁止** localStorage / sessionStorage / cookie 持久化
  （v1 无记住登录）；页面刷新后需重输。
- principal 由 server transport boundary 证明（P12 `10` §3 static
  authenticator；生产可换 IdP adapter，边界不变），UI 不自证身份；
  **无 principal 查询端点**——server 不返回 principal 摘要。
- envelope 的 `actor` 字段由 client 作为 opaque string 填写（来源：用户
  显式输入，本地记忆于会话态）；Authority 只由 server Authority Resolver
  决定，`actor` 填错导致的拒绝按普通 Problem 呈现（`03` §5）。

## 5. Invariants

| # | Invariant | Enforcement |
|---|---|---|
| I1 | `apps/web` 编译期零 domain/application/projection-runtime/adapters/ports imports | architecture test（`06` EC-2） |
| I2 | 所有 view 数据来自 `/views/:view` 响应；组件不得从 command receipts 或 WS 帧构造 view 内容 | code review + render test fixtures 只含 DTO 形状 |
| I3 | 所有领域变更经 `POST /commands`；仅首次本机模型配置可使用受限的 `GET/POST /model-setup` host surface | architecture test：`apps/web` 源码网络白名单（`/views/*`、`/commands`、精确 `/model-setup` 首次配置路径） |
| I4 | WS 帧不进入 render cache 的写路径（只触发 refetch） | 单元测试 + review |
| I5 | 未知 DTO 枚举值原样渲染（muted 样式），不映射不丢弃 | render tests 含 unknown-enum fixture |

## 6. Must Not Decide

- 不决定新的 view / query / Search 语义（out-of-v1，P12 `10` §2）；
- 不决定命令的 authority 规则（server 唯一 enforcement）；
- 不决定 chat-first 对话面（P14+）；
- 不决定其他 human selection 语义；唯一例外是已接受的
  `DecideSandboxPolicy`，其精确暴露/DTO 见 `02`/`03`。本文件仍不拥有其
  authority 或 canonical policy 语义。

## 7. Verification

`06` EC-1/EC-2/EC-3/EC-5/EC-9；render/invalidation 单测见 `03`/`05`。

## Accepted Native OS Sandbox client boundary

The browser may display P10's exact current sandbox profile/provider/network
status and unavailable Attention. It may render the explicit human profile
selection, including the separately confirmed `FullAccess` choice, and submit
`DecideSandboxPolicy` through the existing authenticated P12 `/commands`
route. UI state, URL parameters, local storage and model output never form or
expand authority. No new direct store/event path, auth mode or authority
resolver is added to Web.

## Accepted first-run model setup client boundary (2026-11-14)

The browser may use the exact local host configuration surface defined by P12
`10` for the first-run model gate. It may `GET /model-setup` to render whether
the daemon is configured and may `POST /model-setup` with the three visible
form fields to request the real connection check and save. This is the sole
additive exception to I3. It is not a domain mutation, command receipt,
authority grant, Work action or model-facing control.

The page must never render or persist the API key outside the in-memory form,
must not display provider response text, and must keep business views,
WebSocket subscriptions and `/commands` blocked until setup succeeds. A
successful response only says that restart is in progress; the browser waits
for the ordinary runtime readiness/reload path and then refetches the normal
views. A failed check leaves the form available and does not enter the
Workbench. Once `configured` is true, the route cannot replace the provider.

## v1.0.0 frontend experience and contract supplement (TR-WPU-V1)

Accepted under `ACCEPT_V1_FRONTEND_EXPERIENCE_AND_CONTRACTS`; proposal SHA-256 `f38d3db121fd0b5859b8c80ea244c3f71890a116cbdbdf71c32fe0dd9a03626b`.

This supplement owns only the frontend presentation, client-boundary, token, dependency-pin, i18n, and browser-acceptance clauses assigned to this document. It adds no browser authority, domain interpreter, optimistic turn fabrication, or backend runtime change.

#### 1. 提案目的与严格职责边界

本提案将项目负责人针对 `v1.0.0` 拍板定案的全部前端产品、视觉美学与交互体验要求，转化为 `P13`（Product Web Client）与 `P14`（Chat-First Web Surface）的精确契约增补（代号 `TR-WPU-V1`），用于在保持冻结架构纪律的前提下解锁前端代码落地。

本提案**严格限定在前端职责边界内**：
- 只修订前端拥有的表现层、客户端边界、设计令牌、前端构建依赖与浏览器验收契约（`P13/00`、`P13/01`、`P13/03`、`P13/04`、`P13/05`、`P13/06`、`P14/04`）；
- 不修改任何后端领域模型、命令语义、权限裁决器、SQLite Schema、沙箱隔离原语或 Provider 运行时契约（相关服务端能力归属 `2026-11-29-v1-backend-product-decisions.md` 及其后端提案独立治理）；
- 继续坚守 `Projection Renderer + Command Initiator` 角色冻结：浏览器绝不自行推断领域生命周期状态机、绝不硬编码裁决权限或沙箱 Provider 资格、绝不乐观伪造消息回合或用 WebSocket 帧直接改写缓存。

##### 2.1 `@arbor/api-contracts` 共享运行时 Schema 导入（修订 `I1` / `EC-2`）

- `apps/web` 唯一允许导入的仓库内部包保持为 `@arbor/api-contracts`；`packages/domain`、`packages/application`、`packages/projection-runtime`、`packages/adapters/*`、`packages/ports` 及 `apps/*` 源码继续 100% 编译期禁止导入，浏览器端继续禁止 `node:*` 内置模块。
- 当 `@arbor/api-contracts` 导出无副作用的共享运行时校验 Schema 与闭集枚举常量时，允许 `apps/web` 从 `@arbor/api-contracts` 执行值导入（不再强制要求仅 `import type`），以消除前端 `commands/schemas.ts` 中重复手写的宽松正则与类型强转。

##### 2.2 本机受控宿主表面白名单与 `EC-9` 精确范围（修订 `I3` / `EC-9`）

- 所有领域状态变更继续唯一经由 `POST /commands` 提交。
- `I3` 客户端网络白名单在既有 `/views/*`、`/commands`、`/ws`、`/projects`、`/project-resources`、`/conversation-progress/*`、`/model-setup` 基础上，仅允许对接 `v1.0.0` 后端契约显式定义的本机已认证宿主配置与维护表面（4 协议模型部署热管理与连通性检查、可选 `websearch` 服务商凭据配置、工作区受控开发预览映射开关、数据库+`.blobs` 备份恢复与手动版本检查）；配置与凭据更新成功后支持进程内热切换（对下一轮新对话/执行生效），旧密钥明文绝不回显或写入浏览器存储。
- `ModelSetupGate` 保持 fail-closed：当首启配置查询返回 `404`、网络错误、非预期结构，或业务请求返回 `503 model/configuration-required`、`403 local-configuration-required` 时，必须阻断进入工作台并引导至模型配置界面。
- `EC-9` 保持禁止在客户端提供未授权的项目全文/领域检索表面（`/search`）；设置页针对模型工具 `websearch` 的服务商凭据配置字段属于本机宿主外部服务配置（`Q-011`/`Q-015`），不视为违反 `EC-9`。
