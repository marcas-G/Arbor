# 领域契约 01 — 工作区生命周期、物理隔离与受保护路径

**Version:** 4.0
**Owner:** `03-detailed-implementation-design.md` §2.2、§3、§5.2
**语义来源:** `02-system-design.md` §2

---

## 1. 项目宿主目录绑定

1. **必须绑定规范化目录**：
   - `CreateProject` 要求宿主侧经 `fs.realpath` 解析并校验的目录引用；新项目不再支持 `ConversationOnly`（空 `ResourceBoundary`）。
   - 选择已绑定的规范化路径时幂等打开既有活跃 `Project`，不创建重复记录。
   - `${ARBOR_DATA_DIR}` 与宿主配置目录在拒绝清单中，不能作为项目目录。
2. **`LegacyUnknown` 重绑（`RebindProjectDirectory`）**：
   - 初始目录来源为 `LegacyUnknown` 的历史项目严格只读（任何写入型工作或工具准入返回 `project/directory-rebind-required`）。
   - `RebindProjectDirectory` 校验所选目录，为 `Project` 及其根工作区追加新的 `ResourceBoundary` 修订，原有 `Work` 作为不可变审计记录保留。

---

## 2. 三合一隔离根（`IsolationRoot`）

1. **根工作区（`ProjectRootDirect`）**：把绑定的宿主项目目录直接挂载为 `bwrap` 容器内的 `/workspace`，并叠加 §5 的受保护路径只读覆盖。
2. **子工作区（`IsolatedGitWorktree | IsolatedSnapshotCopy`）**：
   - **绝不共享可写树**：活跃的父子或兄弟工作区永不挂载同一可写宿主目录。旧的 `OwnershipRegion = allow minus exclusions` 挖空锁已退役。
   - **Git 项目**：`CreateChildWorkspace` 在 `${ARBOR_DATA_DIR}/workspaces/<workspaceId>/tree` 创建受管 worktree，专属分支 `arbor/<workspaceId>`，固定在父工作区当前 `HEAD`（适用时附带未提交的已跟踪快照补丁）。
   - **非 Git 项目**：在同一位置创建隔离目录副本（拒绝指向树外的符号链接与宿主 `S_IFSOCK` 节点）并记录 `baseSnapshotDigest`。
   - **多层递归**：子工作区可继续创建更深层子工作区（深度上限见 03 §10），每层从直接父工作区的隔离树派生，并受直接父工作区有效权限上限约束（含网络模式与网络放宽，见 `domains/03`）。
3. **只读调研形态**：在调用方工作区快照上以 `--ro-bind` 只读挂载执行；无 `fs:write`、无 `shell:exec`、不能修改草稿本；可只读访问该工作区的长期记忆。

---

## 3. 变更集交付、范围守卫与合入

1. **变更集固化（`ProduceChangesetDeliverable`）**：子工作区 `Work` 满足验证要求（`Pass`，或雇主选择合入父层后统一验证）后，运行时计算 `baseCommitSha` / `baseSnapshotDigest` 与隔离根当前状态之间的不可变差异：
   - `changedPaths`：规范化的工作区相对路径（新增、修改、删除、重命名）；
   - `diffBlobRef`：存于 `${ARBOR_DATA_DIR}/.blobs` 的 unified diff；
   - `withinResponsibilityScope`：当且仅当每个路径都匹配 `ResponsibilityScope.allowedWriteGlobs` 时为 `true`。
2. **两条入口，一套语义**：
   - **模型侧唯一入口**：父工作区规划者调用 `review_delivery`。`Accept` 提交 `AcceptWorkOutcome`；`Rework` 提交 `RequestWorkRework`。模型侧不存在其他合入工具（`merge_child`、`accept_result` 已退役，只保留只读解码）。
   - **人类工作区级入口**：人类在界面经 `MergeWorkspaceToParent` 对活跃子工作区执行合入，不需要 `Open Work`。
   - 两条入口共用同一实现：范围守卫、原子应用、冲突处理、`baseCommitSha` 推进与审计事件。
3. **范围守卫**：`withinResponsibilityScope === false`（如子工作区修改了根级 `package.json` 或其模块之外的共享配置）时，必须附带父工作区或人类在其上限内给出的范围批准（统一审批中的"范围审批"，不可记住）。
4. **原子应用与冲突**：把变更集应用到父工作区根时原子执行（三方 git merge/apply 或快照哈希校验）。父工作区文件已发生不兼容分歧时返回类型化 `ChangesetMergeConflict`，不破坏父工作区树；父工作区可自行解决，或指示子工作区基于新基线变基。
5. **干净退役（`RetireChildWorkspace`）**：等待子工作区 systemd 沙箱单元终止，删除 `${ARBOR_DATA_DIR}/workspaces/<workspaceId>/` 并清理 `git worktree` 注册，归档或清理该工作区的长期记忆目录，释放其持有的全部外置输出钉住；父工作区项目目录保持完全不变。

---

## 4. 边界快照校验（替代后台变更扫描）

Arbor 不运行后台文件监听式冲击分析，也不在开发者于外部 IDE 编辑时自动派生 `Work`。轻量快照 / `HEAD` 校验只在三个确定性边界运行：
1. 恢复挂起的 `WorkEpisode` 之前；
2. `StartVerification` 捕获输入时；
3. 子 → 父变更集合入时。

外部编辑与进行中的改动冲突时，运行时给出明确的对齐提示，而不是静默覆盖用户编辑。

---

## 5. 受保护路径（`02` §2.4、不变量 13）

沙箱启动时，运行时在可写工作区根之上以只读绑定覆盖以下路径；路径不存在时以只读空占位覆盖，防止在沙箱内创建：

| 类别 | 路径 | 理由 |
|---|---|---|
| Git 钩子 | `.git/hooks/`；`git rev-parse --git-path hooks` 解析出的实际钩子目录（`core.hooksPath` 指向工作树内目录时，如 `.husky/`，同样受保护） | 宿主执行 `git commit` 等命令时会运行其中脚本 |
| Git 配置 | `.git/config`、`.git/config.worktree`、`.git/worktrees/*/config.worktree` | 可设置 `core.fsmonitor`、`core.sshCommand`、过滤器驱动、`alias.*`、`credential.helper` 等在宿主执行代码的项 |
| Git 附加控制 | `.git/info/` | `attributes` 可为文件选择过滤器驱动 |
| 子模块 | `.git/modules/*/hooks/`、`.git/modules/*/config` | 同上，作用于子模块 |
| Arbor 项目目录 | `.arbor/` | 项目指令、规则、技能与仓库级扩展只由人类写入 |

- Agent 仍可写入 `.git/objects`、`.git/refs`、`.git/index`、`.git/HEAD`、`.git/logs` 等，因而能正常 `git add`、`git commit`、建分支。需要修改 `.git/config` 的操作（如 `git remote add`、`git config`）在沙箱内失败并返回清晰错误。
- 写类工具（`write`/`edit`/`multi_edit`/`patch`/`delete`/`move`）在准入阶段即拒绝受保护路径，返回 `workspace/protected-path`；`shell` 中的写入由只读挂载物理阻止。
- 子工作区 `git worktree` 引用的父仓库 Git 目录本就只读挂载，本节清单同样适用于其工作树中的 `.arbor/` 与 `core.hooksPath` 目录。
- 守护进程自身的 Git 操作（合入、推进基线、为人类创建 PR 而推送）在宿主侧执行，不受本节限制，但不得执行仓库内任何钩子（以 `core.hooksPath=/dev/null` 等方式运行）。
