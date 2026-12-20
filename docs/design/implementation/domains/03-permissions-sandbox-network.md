# 领域契约 03 — 双轴权限、统一审批、Linux 沙箱与受控网络

**Version:** 4.0
**Owner:** `03-detailed-implementation-design.md` §3、§4.3、§5
**语义来源:** `02-system-design.md` §2.4、§3

---

## 1. 双轴授权引擎

每次工具调用在产生效果前都要经过两个正交的确定性检查。

### 1.1 轴 1 — 沙箱与能力上限（OS 与宿主硬边界）

1. **单一权威账本与基线（R1）**：工作区的文件能力（`ReadOnly | WorkspaceWrite`）、网络模式（`Disabled | Restricted | Enabled`）、账本显式 `destinations` 与 `sshAgentForwarding` 开关全部归属单一 `WorkspaceSandboxAuthorization` 账本（经 `AuthorizeWorkspaceSandbox` / `RevokeWorkspaceSandboxAuthorization` 维护，不另建并行网络授权实体）。在合格 Linux 宿主（`NativeOsSupportedOnly`）上，`CreateProject` 与 `CreateChildWorkspace` 建立 `SystemInitialization` 基线 **`linux-bwrap × WorkspaceWrite × Restricted`**（`sshAgentForwarding = false`）；子工作区与父工作区当前有效上限取交集。
2. **单调继承、完全撤权与人类收紧锁**：
   - `effectiveCeiling(ws) = intersect(ownAuthorization(ws), effectiveCeiling(parent(ws)))`，覆盖 `profile`、`networkPolicy.mode`、`networkPolicy.destinations`、`sshAgentForwarding` 与 `expiresAt`。
   - **完全撤权锁（`HumanRevoked`）**：人类提交 `RevokeWorkspaceSandboxAuthorization` 后写入 `state = "Revoked"` 锁，立即终止运行中沙箱进程组并**同步清空本工作区已记住的域名规则**；父工作区的任何命令（`allocate_workspace_sandbox`、`SetWorkspacePermissionMode`）都不得清除或覆盖该锁，唯有人类重新提交 `AuthorizeWorkspaceSandbox` 方可解除。
   - **人类收紧锁**：人类经 `AuthorizeWorkspaceSandbox(source: Human)` 将子工作区在任意维度收紧（如 `Enabled → Restricted → Disabled`、`WorkspaceWrite → ReadOnly`、缩窄 `destinations` 或关闭 `sshAgentForwarding`）后，父工作区在任何维度上都不得重新放宽超过该人类头记录的上限（仅人类可再次放宽）。
3. **能力强制**：
   - `fs:read`（`read`、`list`、`glob`、`grep`、`code_intelligence` 等）：要求活跃工作区且路径在准入挂载内；
   - `fs:write`（`write`、`edit`、`multi_edit`、`patch`、`delete`、`move`）：要求 `WorkspaceWrite` 上限，且目标不在受保护路径（`domains/01` §5）；
   - `shell:exec`（`shell`、`background_process`、`browser`）：要求合格 `linux-bwrap` 与 `WorkspaceWrite` 上限；
   - `net:read`（`fetch`、`websearch`、`browser`）：**要求有效网络模式不为 `Disabled`**，并按 §3 的域名名单与档位规则判定目标；
   - `mcp:write`（外部 MCP 工具）：要求该 MCP 服务器在当前工作区生效（`domains/09`）。

### 1.2 轴 2 — 工作区审批档位（`Plan | Ask | Bypass`）

1. **`Plan`**：只允许只读工具（`fs:read`、对名单内域名的 `net:read`、`transform`、静态 `assert`）与会话草稿本（`mem`，零源码写入）；在调用认领前拒绝 `fs:write`、`shell:exec`（含命令型 `assert`、`background_process`、`browser`）、`mcp:write` 与变更型组织控制（运行在自身验证副本内的独立验证者除外）。名单外新域名的 `fetch` 生成域名审批。
2. **`Ask`（默认）**：
   - 自动放行：隔离根内的 `fs:read`、`fs:write`（`WorkEpisode` 与 `ConversationResponseEpisode` 均适用）；对名单内域名的 `net:read` 与沙箱出网；常规树内控制动作（如对已批准子工作区的 `assign_work`）；经命令分类器（在 `$ref` / `{{ref}}` 单趟绑定之后）判为 `Allow` 或命中本工作区记住模式的 `shell@3` 命令；命中记住工具名的 MCP 调用。
   - 生成审批：外发写、复合/多行或高危 `shell@3` 命令；未记住的 MCP 工具调用；名单外新域名（沙箱出网或 `fetch`）；代理层识别到的 Git `receive-pack`。
   - 审批挂起时主执行者**原地暂停**（状态持久化于 `cpu_warm_sessions`，可跨重启），发出 `ApprovalInspectionDto`。批准后运行时重新校验轴 1 / 轴 2，原子标记 `action_approvals.consumed_at` 并原地恢复；拒绝时干净终止当前步并把意见交回规划者。
3. **`Bypass`（严格限于工作区内）**：只跳过当前工作区 `bwrap` 边界内的轴 2 审批（命令、工具、新公网域名）；根工作区首次拆分的人类批准（`propose_workspace` 对应的 `RecordDecision(Approve)`）、轴 1 OS 隔离、本机/私网/元数据拦截、受保护路径、独立验证、人类/父级验收、结果未知禁止重放全部照常强制。
4. **定时任务回合**：`senderKind = "Schedule"` 的回合以 `min(workspaceMode, Ask)` 作为有效档位；审批照常生成并等待人类。
5. **`shell@3` 串行与审计溯源**：
   - 全部 `shell@3` 与命令型 `assert` 固定为 `SIDE_EFFECT`、串行执行、`non_idempotent = 1`：永不并行，进程启动后崩溃或中断一律进入 `OutcomeUnknownBlocked`。
   - `trustLevel`（`CONTROL | UNTRUSTED_DATA`）、`sourceKind` 与单调 OR 传播的 `externalTainted` 在外置输出、草稿本、钉住与事件中端到端持久化；`UNTRUSTED_DATA` 永不改变权限、授予网络放宽或伪造审批。`Ask` 的弹窗只按 §2 的规则判定，不因外源标记额外弹窗。

---

## 2. 统一审批

| 种类 | 触发 | 记住粒度 | 存储 |
|---|---|---|---|
| `Command` | `Ask` 档需审批的 `shell@3`；Git `receive-pack` | 规范化命令模式（保留 `Exact \| Prefix` 两种粒度） | `workspace_permission_rules`（`rule_kind = 'Command'`） |
| `Domain` | `Plan`/`Ask` 档名单外新公网域名（沙箱代理或 `fetch`） | 主机名精确匹配 | `workspace_permission_rules`（`rule_kind = 'Domain'`） |
| `Tool` | `Ask` 档未记住的 MCP 工具 | 工具全名 `mcp__<server>__<tool>` 精确匹配 | `workspace_permission_rules`（`rule_kind = 'Tool'`） |
| `Scope` | 交付含范围外改动 | 不可记住 | — |
| `Formation` | 根工作区首次拆分顶层子工作区 | 不可记住 | — |

- 记住的规则只作用于当前工作区，支持可选 `expires_at`（支持设置页现有的 `1 / 8 / 24` 小时限时或永久），不向子工作区继承；人类可经 `AddWorkspacePermissionRule` / `RevokeWorkspacePermissionRule` 新增或随时撤销。
- 统一审批命令 `ResolveApproval` 必须校验 `expectedRevision` 乐观并发版本，防止多窗口重复处理；旧命令 `ResolveExecutableApproval`、`ResolveControlApproval` 与 `GrantPermission` / `RevokePermission` 仅保留只读历史解码兼容，不再接受新写入。
- 跨版本迁移时：当前仍在有效期内、主体为 `WorkspaceAgent` 的 `PermissionGrant` 记录自动迁入 `workspace_permission_rules`（未使用的 `HumanPrincipal` / `Execution` 旧记录保持只读）；升级瞬间仍挂起的审批须可直接经 `ResolveApproval` 完成裁决或显式失效提示，严禁卡死。
- 审批投影展示真实命令、`cwd`、目标路径/URL/域名与端口、发起的工具与风险标签；只掩码已知密钥字面量；参数不可解析时 `inspectable: false` 且禁用批准。
- **命令分类器不是安全边界**：它只用白名单减少打扰（本地只读与构建/测试判 `Allow`，其余送审，`Plan` 档一律 `Deny`）。安全依赖 OS 沙箱、受控网络、受保护路径与代理层的外发写识别。

---

## 3. 受控网络

### 3.1 网络模式与放宽

| 有效模式 | 条件（`WorkspaceSandboxAuthorization`） | `bwrap` | 出口 |
|---|---|---|---|
| `Disabled` | `networkPolicy.mode = "Disabled"` | `--unshare-net` | 无；只有命名空间内 loopback 与私有路径型 `AF_UNIX` |
| `Restricted`（默认） | `networkPolicy.mode = "Restricted"` | `--unshare-net` | 只经出站代理（§3.2） |
| `Enabled` | `networkPolicy.mode = "Enabled"`（共享宿主网络放宽） | 不传 `--unshare-net` | 宿主网络；只读挂载 `/etc/resolv.conf`、`/etc/nsswitch.conf`，透传宿主代理变量 |

- **放宽授予与撤销（统一经 `AuthorizeWorkspaceSandbox` / `RevokeWorkspaceSandboxAuthorization`）**：网络模式放宽至 `Enabled` 或开启 `sshAgentForwarding = true` 仅允许人类首次授予（`origin.kind = "Human"`）；父工作区经 `allocate_workspace_sandbox` 提交 `origin.kind = "Parent"` 时，要求父工作区当前有效授权持有同一上限且目标子工作区无 `HumanRevoked` 锁或更窄的人类收紧头记录。父工作区被撤销或收紧时，经其下放的子工作区授权同步失效，并终止相关运行中的沙箱进程组。
- **SSH agent 转发**：只在当前有效 `WorkspaceSandboxAuthorization` 满足 `sshAgentForwarding = true` 时，把经 `resolveAuthorizedSshAgentSocket` 校验的单一宿主 `SSH_AUTH_SOCK` 只读挂载到 `/run/arbor-ssh-agent.sock` 并设置 `SSH_AUTH_SOCK`；宿主 `~/.ssh/known_hosts` 为普通文件时只读挂载到 `$HOME/.ssh/known_hosts`。私钥 `~/.ssh/id_*` 与整个 `~/.ssh` 永不挂载。`Restricted` 下 SSH 连接仍不可达（代理只处理 HTTPS `:443` CONNECT 与 Git Smart HTTP→HTTPS 通道），因此 SSH agent 转发通常与 `networkPolicy.mode = "Enabled"` 一同授予；界面需说明这一点。
- **抽象套接字**：`Enabled` 下 seccomp 过滤器拒绝连接抽象命名空间 `AF_UNIX`（防止触达宿主 D-Bus 会话总线、X11 等本机服务，进而在宿主执行代码）；路径型 `AF_UNIX` 只能访问沙箱内可见的路径。
- **验证副本**：独立验证沙箱固定为 `Restricted`，不继承被验证工作区的放宽与记住域名，名单外新域名直接拒绝。

### 3.2 出站代理（`network-proxy-broker-v2`）

每个执行经受控 Unix socket 桥接宿主可信的 HTTP CONNECT 代理（`Restricted` 下仅放行 HTTPS `:443`，拒绝明文 HTTP `:80`，见决策附录 B R5）：

1. **地址校验（始终生效）**：每次连接重新解析全部 A/AAAA 记录，拨号前对数值 IP 拦截回环、RFC1918、CGNAT、链路本地、云元数据、组播与其他特殊用途地址段，防 DNS 重绑定。
2. **HTTPS `:443`（IPv4 与 IPv6）**：客户端端到端 TLS 校验，不生成中间人 CA；代理只依据 CONNECT 目标主机名做域名判定。
3. **明文 HTTP `:80` 拒绝**：`Restricted` 模式下代理拒绝全部明文 HTTP `:80` 出站请求（与 `authorizeEgressHttpV2` 保持一致），避免明文降级与中间人篡改；Git 仓库访问经第 5 条的非 MITM HTTPS 通道完成。
4. **宿主上游代理**：可选的用户配置企业/本地 HTTP(S) 代理由宿主侧拨号，凭据不进沙箱。
5. **项目限域的非 MITM Git Smart HTTP→HTTPS 通道（`git-proxy.sock`）**：沙箱内 `network-proxy-helper.mjs` 提供 `127.0.0.1:3129` TCP 桥，配置 `GIT_TERMINAL_PROMPT=0`、`http.http://127.0.0.1:3129/.proxy=""` 与 `url.http://127.0.0.1:3129/<host>/.insteadOf=https://<host>/`。宿主代理只接受严格的 Git Smart HTTP 端点（`GET /<host>/<repo>/info/refs?service=git-{upload,receive}-pack` 与内容类型匹配的 `POST /<host>/<repo>/git-{upload,receive}-pack`），校验规范 DNS、网络策略与防重绑定的公网目标，以标准 TLS 拨号 `:443`，只在宿主侧连接上注入 `Authorization: Basic`，不跟随重定向，并剥离上游 `set-cookie` / `www-authenticate` / `authorization` 头。**`git-receive-pack` 请求在 `Ask` 档生成 `Command` 种类审批**（审批卡显示目标仓库），`Plan` 档拒绝，`Bypass` 档放行并审计。

### 3.3 域名名单

代理与 `fetch` 在 `Restricted` 有效模式下对每个目标主机按以下顺序判定（有效直通名单 = **`预置名单 ∪ 授权账本显式 destinations ∪ 本工作区未过期记住域名`**）：

1. 地址校验失败（或有效模式为 `Disabled`）→ 拒绝（任何档位）。
2. 命中**预置名单**、**授权账本显式 `destinations`** 或**本工作区未过期的记住域名** → 放行。
3. 否则：`Bypass` 放行并审计；`Plan`/`Ask` 挂起连接并生成 `Domain` 审批；验证副本直接拒绝。

> **撤权与记住域名清理**：人类执行 `RevokeWorkspaceSandboxAuthorization` 完全撤权时，同步清空本工作区的记住域名规则；仅把网络模式从 `Enabled` 收紧为 `Restricted` 时保留本工作区记住域名，可随时经 `RevokeWorkspacePermissionRule` 逐条撤销。

**预置名单（初始版本）**，匹配规则为精确主机名，或以 `*.` 开头表示任意子域：

| 类别 | 主机 |
|---|---|
| JavaScript | `registry.npmjs.org`、`registry.yarnpkg.com` |
| Python | `pypi.org`、`files.pythonhosted.org` |
| Rust | `crates.io`、`index.crates.io`、`static.crates.io`、`static.rust-lang.org` |
| Go | `proxy.golang.org`、`sum.golang.org` |
| JVM | `repo.maven.apache.org`、`repo1.maven.org`、`plugins.gradle.org`、`services.gradle.org` |
| Ruby / PHP / .NET | `rubygems.org`、`index.rubygems.org`、`repo.packagist.org`、`api.nuget.org` |
| 代码托管（拉取） | `github.com`、`codeload.github.com`、`objects.githubusercontent.com`、`raw.githubusercontent.com`、`gitlab.com`、`bitbucket.org` |

预置名单随发行版更新，变更在 `CHANGELOG.md` 中说明。代码托管站点在名单中只意味着"可连接"；向其推送仍按 §3.2 第 5 条与命令分类送审。

**等待与超时**：同一工作区同一主机的并发待决连接合并为一个审批。挂起连接最长等待 300 秒；超时或被拒绝时代理向客户端返回 HTTP 403 与可读原因，`fetch` 返回类型化网络错误。`StopExecution`、撤权与守护进程重启会作废未决的域名审批。

---

## 4. Linux `bwrap` 进程隔离（`adapters/sandbox-native-posix`）

- 每次调用包裹在 `systemd-run --user --scope`（`MemoryMax`、`MemorySwapMax=0`、`OOMPolicy=kill`、CPU 配额）+ `bwrap`（`--unshare-user`、`--unshare-pid`、`--unshare-ipc`、`--unshare-uts`、`--disable-userns`、`--cap-drop ALL`、`--die-with-parent`、只读 `/proc`）中；网络参数按 §3.1。
- 受保护路径按 `domains/01` §5 以只读绑定覆盖。
- 环境变量只含白名单（`HOME`、`LANG`、`LC_ALL`、`PATH`、`TMPDIR`、`TZ`，以及 §3 规定的代理与 SSH 变量）；守护进程自身的 `ARBOR_*` 变量永不进入沙箱；运行时为命令型钩子显式设置的事件变量 `ARBOR_HOOK_EVENT`、`ARBOR_WORKSPACE_ID`、`ARBOR_TOOL_NAME` 除外（只含事件信息）（`domains/09` §5.1）。
- 只读系统工具链挂载拒绝宿主 `S_IFSOCK` 文件；私有 tmpfs `/tmp`、`/run` **允许内部路径型 `AF_UNIX`** 与沙箱内 loopback TCP（`127.0.0.1` / `::1`），供测试运行器、编译器与本地开发服务器使用。
- `${ARBOR_DATA_DIR}`、宿主配置目录与 `daemon.token` 永不挂载进任何沙箱。

---

## 5. 本机开发预览网关（`workspace-preview-gateway`）

- 只在已认证用户为目标工作区内部端口显式开启时绑定 `127.0.0.1:<ephemeralPort>`（永不 `0.0.0.0`）。
- 在独立 Origin 上代理 HTTP 与 HMR WebSocket，剥离 Arbor 控制面认证头与 Cookie，在 `StopExecution`、撤权或守护进程关闭时立即拆除。
