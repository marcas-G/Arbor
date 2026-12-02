# 决策记录：批次 1 — 交互式斜杠命令、Skills、项目规则与澄清通知契约增量

- **决策日期**：2026-12-03
- **裁决人**：项目负责人（Manual Governor，于 `/goal 完成四个batch 所有任务` 正式授权落地批次 1–4 演进契约）
- **关联跟踪**：GitHub Milestone `#4`（Issues `#209`、`#210`、`#211`）
- **基线范围**：
  - `docs/design/03-detailed-implementation-design.md`（v2.0）
  - `docs/design/implementation/domains/04-conversation-context-runtime.md`（v2.0）
  - `docs/design/implementation/domains/05-tools-and-providers.md`（v2.0）
  - `docs/design/implementation/domains/07-transport-and-web-surface.md`（v2.0）
  - `docs/design/v2-baseline-manifest.json`

## 裁决结论

1. **目标项目指令文件与模块化规则（`#209`）**：
   - 运行时按工作区根边界安全加载 `AGENTS.md`、`CLAUDE.md` 与 `.arbor/rules/*.md`（支持可选 `paths:` glob 条件激活），单文件上限 `32 KiB`、单回合聚合上限 `64 KiB`。
   - 所有项目指令与规则统一归类为 `AuthorityRole = "A5"`（`Soft`），绝不可覆盖 `A0`–`A3` 运行时安全、工作区沙箱上限或人类撤权锁。
2. **本地 Skills 注册表、`load_skill@1` 内置工具与只读子代理画像（`#209`）**：
   - 生产组合根以真实文件系统 `SkillRegistry` 替代空实现，按优先级扫描用户全局（`${ARBOR_DATA_DIR}/skills`、`${XDG_CONFIG_HOME:-~/.config}/arbor/skills`）与工作区本地（`.arbor/skills`、`.claude/skills`）的 `SKILL.md`；默认仅将 `Summary` 注入上下文。
   - 内置生产工具由 12 个扩充为 13 个，新增只读工具 `load_skill@1`（`capabilityMetadata: ["fs:read"]`，`sideEffectSemantics: "ReadOnly"`），向 `RootConversation`、`WorkspaceWork`、`ReadOnlySubagent` 开放。
   - `spawn_agent` 支持可选 `agentProfile` 参数以加载 `.arbor/agents/*.md` 自定义只读角色画像，物理只读与无 `shell` 不变量保持不变。
3. **斜杠命令、手动 `/compact`、`/clear` 与 `@` 上下文引用（`#210`）**：
   - 领域命令表新增 `CompactSessionContext`（`CompactionReason` 扩充 `"UserRequested"` 及可选 `focusHint`）与 `ClearRootConversation`；扩展 `SubmitHumanMessage` 支持可选 `pinnedSkillIds` 与 `contextMentions`（`@file`、`@folder`、`@git_diff`、`@git_status`）。
   - 宿主平面新增只读端点 `/api/v1/workspaces/:workspaceId/mentions`（同时提供前端治理映射 `/host-workspace/mentions` 与 `/host-workspace/customizations`）供输入框 `/` 命令面板与 `@` 引用补全使用；支持自定义 `.arbor/commands/*.md` 模板与运行中排队续发消息。
4. **`ask_question` 结构化澄清工具、内联折叠卡与零遥测阻塞通知（`#211`）**：
   - 新增控制工具 `core.control.ask-question@1`（`ask_question`，向 `RootConversation` 与 `WorkspaceWork` 开放）与领域命令 `AnswerClarificationQuestion`，支撑交互式单选/多选澄清访谈（如 `/grill-me`）。
   - 对话流新增脱敏工具完成摘要帧（`tool-finished`）与内联可折叠工具/推理阶段条；新增浏览器标签页未读角标、用户主动开启的 Web `Notification API` 提醒及可选自定义 Webhook 配置（默认关闭、零后台遥测）。

## 一致性与基线校验

- 上述全部修订严格维持 `Workspace / Work / Execution` 分离、物理沙箱边界与 `CommandGateway` 权威写入不变量；
- 同步更新 `docs/design/v2-baseline-manifest.json` 全部受控文件 SHA-256，并以 `node scripts/governance/check-design-chain.mjs` 验证零错误通过。
