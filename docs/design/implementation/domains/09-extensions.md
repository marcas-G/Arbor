# 领域契约 09 — 扩展、自动化与外部集成

**Version:** 4.0
**Owner:** `03-detailed-implementation-design.md` §4、§8、§9（`V4-S3`）
**语义来源:** `00-problem-goals.md` P9 / G9；`01-scenarios.md` S5；`02-system-design.md` §4.5、§7
**相关契约:** `domains/03`（网络与审批）、`domains/05`（工具面）、`domains/06`（后台活动调度）、`domains/07`（路由与界面）

---

## 1. 范围与分类

扩展是"不属于 Arbor 内核、由用户或仓库提供、能影响 Agent 行为"的一切内容。按**是否会被执行**分为两类：

| 类别 | 成员 | 仓库级来源是否需信任 | 能力 |
|---|---|---|---|
| **指令文本** | 项目指令（`AGENTS.md`、`CLAUDE.md`、`MEMORY.md`、`.arbor/rules/*.md`、`.arbor/MEMORY.md`）、Skills（`SKILL.md` 及其引用文件） | 否，始终加载 | 只作为 `UNTRUSTED_DATA` 软参考，不带来任何权限 |
| **可执行扩展** | 插件、生命周期钩子、MCP 服务器配置 | 是，需目录信任 + 指纹确认 | 在所在工作区的沙箱、权限、网络与审批边界内运行（§2.3） |

定时任务、通知与外部集成不是仓库可提供的扩展，只能由人类在设置页配置（§6–§8）。

---

## 2. 来源、信任与优先级

### 2.1 来源

| 扩展 | 用户级来源 | 仓库级来源 |
|---|---|---|
| 项目指令 | `hostConfigDir/.arbor/MEMORY.md`（全局指令） | 仓库根 `AGENTS.md`、`CLAUDE.md`、`MEMORY.md`；`.arbor/rules/*.md`；`.arbor/MEMORY.md`；`.arbor/memory.json` |
| Skills | `$ARBOR_DATA_DIR/skills`、`$XDG_CONFIG_HOME/arbor/skills`、用户级插件内的技能 | `.arbor/skills`、`.claude/skills`、仓库插件内的技能 |
| 钩子 | `hostConfigDir/hooks.json`、用户级插件内的钩子 | `.arbor/hooks.json`、仓库插件内的钩子 |
| MCP 服务器 | `hostConfigDir/mcp.json`、用户级插件内的服务器 | `.arbor/mcp.json`、仓库插件内的服务器 |
| 插件 | `~/.arbor/plugins`、`$XDG_CONFIG_HOME/arbor/plugins`、`$ARBOR_DATA_DIR/plugins`、`hostConfigDir/plugins` | `.arbor/plugins` |

### 2.2 目录信任与内容指纹

1. **受信任目录登记**：`TrustedProjectDirectories` 持久化于 `${ARBOR_DATA_DIR}/trusted-workspaces.json`（`0600`、`O_NOFOLLOW`；v4.0 迁入数据库，见 `domains/06` §1.4），经 `/api/v1/settings/trusted-directories` 与设置页管理。敏感宿主目录拒绝登记：`/`、`/etc`、`/proc`、`/sys`、`/dev`、`/boot`、`/root`、`~/.ssh`、`~/.gnupg`、`~/.aws`、`~/.kube`、`~/.config/gcloud`、`${ARBOR_DATA_DIR}`。
2. **内容指纹**：信任确认时，对该目录下全部仓库级可执行扩展文件（`.arbor/plugins/**`、`.arbor/hooks.json`、`.arbor/mcp.json`）按"相对路径 + SHA-256"排序后计算一个指纹并随信任记录保存。
3. **指纹变化需重新确认**：加载时重新计算指纹；与记录不一致时，全部仓库级可执行扩展搁置，界面显示"仓库扩展已变化"，列出新增/修改/删除的文件，人类确认后更新指纹并生效。Agent 对 `.arbor/` 只读（`domains/01` §5），因此指纹变化只可能来自人类或仓库同步（如 `git pull`）。
4. **未信任或待重新确认时**：仓库级可执行扩展一律不加载，界面列出被搁置的扩展及原因；指令文本照常加载。
5. **子工作区**：子工作区的隔离根来自同一项目，沿用项目根的信任记录与指纹；子工作区内对 `.arbor/` 的改动不可能发生（受保护路径），因此无需单独确认。

### 2.3 执行边界（不变量 14）

- 命令型钩子、`stdio` MCP 服务器、插件提供的命令与浏览器自动化，一律经 `SandboxProcessRunner` 在**所在工作区沙箱内**运行，使用该工作区的网络模式、域名名单、受保护路径与环境变量白名单；不存在宿主直通执行通道。
- 扩展进程拿不到控制面凭据与守护进程自身的 `ARBOR_*` 环境变量（`domains/07` §1.7）。
- 扩展不能放宽权限：钩子只能阻止或提示；MCP 工具调用按 §4.3 送审；Skills 与指令文本不改变任何审批或验证结论。

### 2.4 同名优先级

1. 同一扩展 ID 冲突时：**用户级 > 仓库级**；仓库级同名项被忽略并在界面提示冲突。
2. 同一来源内：显式配置文件（`hooks.json`、`mcp.json`、技能目录）> 插件包内的同名项。
3. 结果顺序（低 → 高）：仓库插件 → 仓库配置 → 用户插件 → 用户配置。

### 2.5 可追溯

每次扩展执行（钩子触发、MCP 调用、技能加载、插件命令）在执行卡片与审计记录中记下：扩展 ID、来源（用户级/仓库级/插件 ID）、版本指纹（仓库级为信任指纹，用户级为文件 SHA-256）。

---

## 3. 指令文本：项目指令与 Skills

### 3.1 项目指令

1. **加载**：每个会话代次开始时读取 §2.1 所列文件，冻结进规划者段 2（`domains/04` §2.1），一律标注 `UNTRUSTED_DATA`（`A5 Soft`）；单文件大小上限见 03 §10，超限截断并提示。
2. **`memory_read@1`**：只读查询 `.arbor/memory.json` 中的项目指令条目（`fs:read`，`ReadOnly`）。
3. **编辑**：人类在设置页"项目指令"中编辑 `.arbor/MEMORY.md` 与 `.arbor/rules/*.md`（`/api/v1/settings/memory`），写入仓库工作树，由人类自行提交。Agent 没有写入路径。
4. **与长期记忆的区分**：工作区长期记忆在 `${ARBOR_DATA_DIR}/workspace-memory/` 中，由离线记忆整理写入（`domains/04` §3）；界面上二者分开展示。

### 3.2 Skills

1. **格式**：每个技能一个目录，包含 `SKILL.md`（frontmatter 含 `name`、`description`）与可选引用文件；技能 ID 匹配 `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`；正文上限 64 KiB。
2. **注入**：段 2 只放可用技能的名称与描述；规划者或执行者经 `load_skill@1` 按名加载全文；人类可在消息中以 `pinnedSkillIds` 指定本回合技能。
3. **权限**：技能内容是软参考；技能中描述的命令仍经 `shell` 分类与审批执行。
4. **管理**：`/api/v1/settings/skills` 列出全部技能、来源与启停状态（启停状态存于 `hostConfigDir/skills-state.json`），支持新建与编辑用户级技能。
5. **快捷指令**：`/api/v1/workspaces/:id/customizations` 返回已发现的技能与快捷指令目录，供输入框补全；快捷指令展开为普通消息，不绕过任何审批。

### 3.3 从其他工具迁移

`/api/v1/settings/migrate` 由人类在指定项目上触发，扫描 `.cursor/rules`（`*.mdc`）、`.cursorrules`、`.claude/`、`.codex/` 中的规则与技能，复制到 `.arbor/rules` 与 `.arbor/skills`；不覆盖已有同名文件，返回导入与跳过清单。迁移是人类动作，写入仓库工作树后由人类提交。

---

## 4. MCP 服务器

### 4.1 配置

- 字段：`id`、`transport`（`stdio | streamable-http | sse`）、`command`/`args`/`env`（`stdio`）或 `url`/`headers`（远程）、`enabled`。
- 机密（远程服务器的 Token、OAuth 凭据）单独存于宿主配置目录的机密文件（`0600`），永不写入仓库、永不回显明文；仓库级 `.arbor/mcp.json` 不得携带机密字段。
- `/api/v1/settings/mcp` 管理用户级配置；`/api/v1/settings/mcp/import` 从其他工具的配置文件导入。

### 4.2 连接

- **`stdio`**：按 §2.3 在所在工作区沙箱内启动；服务器出网受该工作区网络模式约束。每个工作区各自启动实例，工作区停止、撤权或关闭时终止。
- **远程（`streamable-http` / `sse`）**：由守护进程连接，地址按 §9 的来源规则校验，每次连接重新解析并校验（防 DNS 重绑定）；支持 OAuth 2.1 PKCE。

### 4.3 工具调用

1. MCP 工具以 `mcp__<serverId>__<tool>` 形式进入 `ProjectToolRegistry`，只在该工具所属服务器对当前工作区生效时可见。
2. **能力与审批**：一律带 `mcp:write`；`Plan` 档禁用；`Ask` 档每次送审（审批种类 `Tool`，可"本工作区记住此工具"）；`Bypass` 档放行。服务器自报的 `readOnlyHint` 只用于界面展示，不作为放行依据。
3. **重放语义**：`idempotentHint: true` 按 `Idempotent` 处理，否则 `NonIdempotent`；`NonIdempotent` 调用在发出前提交 `INTENT_DISPATCHED`，中断时进入结果未知裁决（`domains/06` §2）。
4. 返回内容标记 `UNTRUSTED_DATA`，超过外置阈值时外置。

---

## 5. 生命周期钩子与插件

### 5.1 钩子

1. **事件**：`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`PreCompact`、`PreClaimCompletion`、`OnStop`。
2. **规则字段**：`id`、`event`、`enabled`、可选 `matcher`（工具名或路径模式）、`kind`（`command | webhook`）、`command`/`args` 或 `webhookUrl`、`timeoutMs`、`failClosed`。
3. **命令型**：按 §2.3 在工作区沙箱内运行，工作目录为工作区根；事件内容以 JSON 经 stdin 传入，另设事件变量 `ARBOR_HOOK_EVENT`、`ARBOR_WORKSPACE_ID`、`ARBOR_TOOL_NAME`。退出码 `0` 放行；`2` 阻止（stderr 作为原因交给模型）；其他非零退出码、超时或启动失败时，`failClosed: true` 视为阻止，否则视为警告。默认超时见 03 §10；结果显示在执行卡片中。
4. **Webhook 型**：守护进程把事件 JSON（可能含用户消息与工具参数）POST 到 `webhookUrl`；地址按 §9 校验；配置界面列出将发送的字段。HTTP 2xx 视为放行，非 2xx 视为警告；网络错误或超时按 `failClosed` 处理。每次发送按 §7.3 的方式审计。
5. **只阻不放**：钩子结论只能让动作更受限，不能把 `RequireApproval` 或 `Deny` 改为 `Allow`。
6. **管理**：`/api/v1/settings/hooks` 管理用户级钩子；`/api/v1/settings/hooks/test` 以样例事件试运行（同样在沙箱内）。

### 5.2 插件

1. **清单**：插件目录内的 `arbor-plugin.json` 声明 `id`、`name`、`version` 以及所含 `skills`、`hooks`、`mcpServers`。
2. **启停**：`/api/v1/settings/plugins` 整体启用或停用；停用后其全部内容不可见、不执行。
3. **无新通道**：插件内容逐项按 §3–§5.1 治理；仓库插件受 §2.2 信任与指纹约束。
4. **`agents` 字段**：v4.0 不支持插件声明自定义 Agent（Agent 是运行时角色而非持久实体）；清单中的 `agents` 被忽略，界面提示"未生效"。

---

## 6. 定时任务（D6 护栏）

1. **定义**：名称、目标工作区、计划（5 段 cron 表达式，随定义保存时区，默认宿主本地时区；界面显示下次运行时间）、提示词、启用状态。只能由人类在设置页（`/api/v1/settings/schedules`）创建与修改；Agent 与仓库内容都不能创建定时任务。
2. **触发**：调度器按周期检查（03 §10）；到点时以人类主体提交 `SubmitHumanMessage`，消息带 `senderKind: "Schedule"`、计划 ID 与"[定时：名称]"标记；同一计划同一分钟只触发一次（幂等键）。`/api/v1/settings/schedules/:id/run` 立即运行一次，规则相同。
3. **档位上限**：本次运行的有效档位为 `min(工作区档位, Ask)`；需要审批的动作照常生成待处理事项并暂停，**永不自动批准**。
4. **跳过条件**：未配置可用模型、目标工作区不存在或已关闭、用量预算耗尽、全局停用开关打开——跳过并记录原因。
5. **一键停用**：设置页提供"停用全部定时任务"，立即生效，不删除定义。
6. **记录**：每次运行记录触发时间、结果（已提交 / 跳过及原因）、生成的消息与后续 `Work`；v4.0 起存入数据库（`domains/06` §1.4）。

---

## 7. 通知

1. **本机通知**：浏览器通知、标签页角标、提示音，由前端根据待处理事项投影产生，不发网络请求。
2. **通知 Webhook**：人类配置 `webhookUrl` 与订阅的事件种类（如"需要你处理""验证结果就绪"）。投递器读取本地待处理事项（不轮询网络），向地址 POST `{ kind, workspaceId, title, summary }`；地址按 §9 校验；配置界面列出将发送的字段。
3. **投递与审计**：按事件去重键投递一次，失败有限次重试（上限见 03 §10）；每次投递记录目的地、结果与重试次数。`/api/v1/settings/notifications/test` 发送测试消息。
4. 通知是用户显式开启的外发，不属于遥测。

---

## 8. 外部集成

| 集成 | 发起者 | 运行位置 | 约束 |
|---|---|---|---|
| **创建 Pull Request**（`/api/v1/workspaces/:id/git-pr`） | 仅人类 | 守护进程 | 推送已验收的分支并在代码托管平台创建 PR；凭据由人类提供，存于本机凭据文件，不进入沙箱；模型没有 PR 工具；PR 审阅意见可由人类选择性地作为纠偏消息提交 |
| **浏览器自动化**（`browser@1`） | 模型（工具调用） | 工作区沙箱 | 见 `domains/05` §1.6；出网经代理与域名名单；`Plan` 禁用、`NonIdempotent` |
| **IDE 桥接**（`/api/v1/workspaces/:id/ide-bridge`） | 本机编辑器 | 控制面客户端 | 需访问凭据；只返回工作区上下文（检查点、变更、诊断），不提供写入或审批通道 |
| **代码智能**（`code_intelligence@1`） | 模型或人类 | 工作区沙箱 | 仓库地图与 LSP 语言服务器作为沙箱进程运行 |
| **Web 终端** | 仅人类 | 工作区沙箱 | 见 `domains/07` §2 |
| **检查点与撤销** | 人类 | 守护进程 | 只回滚本工作区隔离根中的文件，不撤回外部副作用 |

---

## 9. 外发目的地的地址规则（D21）

守护进程发出的每个外发连接都带有一个 `DestinationOrigin`，按来源决定地址规则：

| `DestinationOrigin` | 适用 | 公网 | 回环 / RFC1918 / CGNAT / IPv6 ULA / `.local` | 链路本地与云元数据（`169.254.0.0/16`、`fe80::/10`、`metadata.*`） |
|---|---|---|---|---|
| `ModelControlled` | `fetch@1`、浏览器访问页面 | 按域名名单与档位 | 拦截 | 拦截 |
| `UserSetting` | 用户级通知 Webhook、Webhook 钩子、远程 MCP、模型服务地址 | 允许 | 允许；设置页标明"本机/内网地址" | 拦截 |
| `RepoConfig` | 仓库级（含仓库插件）中的远程 MCP、Webhook 钩子 | 允许 | 拦截 | 拦截 |

- 每次连接重新解析全部 A/AAAA 记录并逐个校验，拨号使用已校验的地址（防 DNS 重绑定）；重定向逐跳重新校验，`RepoConfig` 与 `ModelControlled` 不跟随到更宽松的地址类别。
- 目的地 URL 禁止携带用户名/密码；`UserSetting` 允许 `http://` 仅限本机与局域网地址，公网目的地要求 `https://`。
- 本规则统一取代各处现有的地址校验（`validatePublicHttpUrl`、`isSafeMcpHttpUrl`、`isSafeServiceEndpoint`）。
