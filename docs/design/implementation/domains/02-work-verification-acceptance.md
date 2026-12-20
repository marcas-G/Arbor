# 领域契约 02 — Work 生命周期、纠偏、验证与原子验收

**Version:** 4.0
**Owner:** `03-detailed-implementation-design.md` §2.3–2.4、§3
**语义来源:** `02-system-design.md` §4.1、§5、§6.2

---

## 1. Work 生命周期与确定性调度

1. **封闭生命周期**：`Work` 只有 `Open | Completed | Cancelled` 三种状态（损坏历史另有不可变 `SealedWorkMetadata`），**不存在 `Accepted-but-Open`**。
2. **确定性排队**：工作区无活跃主 `Execution` 且无再入场保持时，调度器在依赖满足后按 `(priority DESC, createdAt ASC, workId ASC)` 选取下一个可运行 `Open Work`，不为排队选择启动模型。
3. **子工作区委派一律为 `Work`**：`CreateChildWorkspace` 同事务创建首个结构化 `Work`；`assign_work` 追加后续 `Work`。v3.x 的 `initialPrompt` 只读解码为初始 `Work`，新写路径拒绝该字段。

---

## 2. 自然语言纠偏与修订语义（`SteerWork`）

`SteerWork` 直接接受人类或父工作区的自然语言输入，不要求填写结构化大表单：

1. **方向提示（`DirectionGuidance`，不作废）**：实现提示、调试线索或优先级说明，**不改变完成标准或硬约束**。向工作区事件收件箱追加持久引导记录，**不递增 `WorkRevision`**，保留当前修订上的全部验证与交付物。
2. **契约修订（`ContractAmendment`）**：自然语言输入（经命令或助手结构化）修改了要求的产出、约束或验证标准时，原子更新 `Work` 契约快照并推进 `WorkRevision`（`r → r+1`）。修订 `r` 的验证结果保留可审计，但不能满足 `r+1` 的 `AcceptWorkOutcome`。
3. **紧急程度**：
   - `Normal`：在下一个安全步骤边界吸收；
   - `Critical`：先对活跃 `WorkEpisode` 执行安全 `StopExecution` 静止，再应用引导或修订。

---

## 3. 原位故障恢复（`RetryWorkExecution`）与瞬态退避

- 执行遇到瞬态模型服务/网络故障（`RateLimited`、`ProviderUnavailable`、`TransportFailed`、`StreamInterrupted` 或副作用前超时）时，`WorkReadmissionGateStore` 判为**瞬态**，经 `ProviderDeploymentBreaker` 与有界指数冷却自动重试，而不是永久停住长程 `Work`。
- 因环境/沙箱不可用或终态模型错误（认证/授权/无效请求或重试耗尽）停止时，运行时在 `(workId, workRevision)` 上记录持久 `ReadmissionHold`，调度器不会无限重试。
- 用户修复环境或更新凭据后提交 **`RetryWorkExecution`**：清除保持，在**完全相同的 `(workId, workRevision)`** 上准入新 `WorkEpisode`。**从不需要**为恢复基础设施故障而 `SteerWork(r+1)`，已完成的交付物与验证全部保留。

---

## 4. 交付关口与独立验证（单一权威引擎）

扁平 JSON 验证侧信道（`workspace-verify-agent` / `workspace-verify-reports.json`）已退役。全部验证——交付关口（`DeliveryGate`）、`Work` 完成验证（`WorkCompletion`）、人类按需复验（`HumanManual`）——都经同一个外部独立验证引擎，记录于 SQLite `verifications` / `verification_executions` / `verification_evidence`，在 `${ARBOR_DATA_DIR}/verification-runs/<verificationId>/` 中运行。

1. **权力分离与零重复验证**：
   - 干活工作区的规划者与执行者**没有任何验证工具**，不能调用、跳过、削弱或篡改独立验证。
   - 验证只在干活循环之外触发：由交付关口代表雇主（根工作区交付对人类、子工作区 `WorkCompletion` 对直接父工作区），或由人类显式发起。
   - 同时支持**绑定 `Work`**（`work_id IS NOT NULL`，`trigger_kind = 'WorkCompletion'`）与**工作区级**（`work_id IS NULL`，`trigger_kind IN ('DeliveryGate', 'HumanManual')`）记录，不创建伪造的 `Open Work`。
   - **零重复验证**：
     - 纯问答或无改动的运行直接跳过；
     - 父 → 子委派时由父工作区按子任务设定 `requireVerification`（默认 `false`：细粒度子任务推迟到父层集成后统一验证；重大或高风险模块设为 `true`）；
     - 每条权威 `Verification` 绑定 `(owner_workspace_id, changeset_digest)`；对已有权威 `Pass` 的未变快照检查交付或合入资格时直接复用该凭证。
2. **系统注入目标、隔离副本与确定性预检**：
   - 运行时确定性加载原始人类需求或父级 `Work` 契约加真实 Diff，注入独立验证者。
   - 把目标工作区的准入文件复制到验证副本目录（永不使用 `/tmp`；准备失败即关闭，副本经 `Effect.ensuring` 必定清理）。
   - `Fast` 档只运行确定性预检（`runProductionVerificationPreflight`，不调用模型）；`Standard` 档先运行预检（构建/测试红灯直接 `Fail`），仅在预检通过或不存在预检命令时调用独立验证者。
3. **工具约束、零共享与客观裁决**：
   - `TurnProfile("Verifier")` **只**暴露 `read@2`、`list@2`、`glob@1`、`grep@1` 与绑定到验证副本沙箱的 `shell@3`，外加 `record_verification_evidence` 与 `conclude_verification`；**严格排除 `write@1`、`edit@1`、`multi_edit@1`、`patch@2`、`delete@1`、`move@1`**。
   - 验证者**不继承任何认知状态**（无草稿本、无外置输出引用、无长期记忆），也不触发离线记忆整理。
   - 验证副本沙箱的网络为 `Restricted`，不继承被验证工作区的网络放宽；名单外新域名一律拒绝（验证期间无人审批）。
   - 只有**客观、可证伪的违背**（构建/类型/测试失败、缺失所要求的行为、可观察的缺陷或安全问题、删除或削弱测试）才能判 `Fail`；风格意见只作为 `Pass` 上的非阻断备注。
   - 验证者可绑定独立的模型部署（角色 `IndependentVerifier`），未绑定时复用默认部署。
4. **自动返工、不可伪造徽章与孤儿自愈**：
   - 根工作区运行在最终交付时若存在未验证的文件改动，交付关口自动调用独立验证：
     - **`Pass`**：附上权威 `verification_id` / `verification_verdict = 'Pass'`，以不可伪造的"已独立验证 Pass"徽章交付人类；
     - **`Fail`**：在 `verification_rework_count` 低于自动返工上限（03 §10）时递增计数，把结构化客观失败报告作为高优先级事件注入干活工作区并自动续跑，使其修复后重新提交复验；上限耗尽后以"验证未通过"徽章、结构化证据与一键人工返工入口如实交付；
     - **`Unknown`**：绝不冒充 `Pass`；以"验证未知"徽章与可操作的重试指引如实交付。
   - 绑定 `Work` 的 `claim_completion` 流程（`requireVerification = true`）中，`Fail` 以高优先级事件进入子工作区自身的事件收件箱就地返工（不打扰父工作区），`Pass` 转为待父工作区交付审阅；孤儿验证在启动时自动自愈，次数上限为 `MAX_ORPHAN_VERIFICATION_RETRIES = 2`。

---

## 5. 原子 `AcceptWorkOutcome`

- **根工作区 `Work`**：只有已认证的本地人类可以提交。
- **子工作区 `Work`**：由直接父工作区经 `review_delivery(Accept)` 提交，或由人类提交。
- **单事务闭合**：`AcceptWorkOutcome` 校验 `(workId, work.revision === targetWorkRevision, verification.verdict === "Pass" 或雇主选择的集成验证豁免)`，插入不可变 `Acceptance` 记录，适用时应用子工作区变更集（`domains/01` §3），设置 `work.lifecycle = "Completed"`，清除 `workspace.currentWorkId`，推进会话代次（`workspaces.current_frontier_epoch`：归档草稿本与外置输出引用、释放钉住、使工作区可进入后续受护栏约束的离线记忆整理），并在**同一 SQLite 事务**内追加 `WorkOutcomeAccepted` 与 `WorkCompleted` 事件。
- **返工**：`review_delivery(Rework)` 提交 `RequestWorkRework`，附意见打回同一 `Work`（不递增修订，除非意见构成契约修订）并唤醒子工作区。
