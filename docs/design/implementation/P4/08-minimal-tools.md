# P4 — 08 Minimal Tools (read / list / patch / shell)

**Authority:** DID v1.25 EWB-1…EWB-10; SD v1.3 §6.5/§6.6.
**Status:** FROZEN.

## 1. Versioned contract artifacts

Tool identity is `(name, version, hash)`. New turns expose `read@2`, `list@2`,
`patch@2`, and `shell@3`. Historical definitions remain available only for
exact historical decoding/recovery under their stored version/hash; they are
not reinterpreted by a new catalog.

Shared target:

```ts
interface SandboxTarget {
  readonly mount: string       // primary coding mount = "workspace"
  readonly path: string        // normalized mount-relative path; "." = root
}
```

## 2. `read@2`

```text
sideEffectSemantics: ReadOnly
input:  { target: SandboxTarget, offset?: int, limit?: int }
result: { text: string, truncated: boolean, byteSize: int }
```

Target must be an existing ordinary file. Transient replay is allowed.

## 3. `list@2`

```text
sideEffectSemantics: ReadOnly
input:  { target: SandboxTarget, depth?: int }
result: { entries: string[], truncated: boolean }
```

Target must be an existing directory. Entries are returned relative to the
selected mount, never as host paths.

## 4. `patch@2`

```text
sideEffectSemantics: Idempotent
input:  { target: SandboxTarget, unifiedDiff: string }
result: { applied: boolean, hunks: int, created: boolean }
```

- Existing-file update preserves the v1 context-matching behavior.
- A missing target may be created only by a pure insertion beginning at old
  line zero. Its nearest existing parent must resolve inside the selected
  writable mount.
- Replay against the already-created identical content succeeds with
  `applied=false`; conflicting existing content is `ExpectedFailure`.
- Delete/move are outside this version.

## 5. `shell@2`

```text
sideEffectSemantics: Reconcilable
input:  { command: string, cwd: SandboxTarget, timeoutMs?: int }
result: { exitCode: int, stdoutRef: string, stderrRef: string,
          truncated: boolean }
```

`cwd` resolves through the same mount contract and must be a directory. Shell
policy/approval, minimal environment and resource/time limits remain mandatory.
On ambiguous completion, reconcile before replay.

## 6. Catalog / invocation binding

The exact definition selected by `TurnProfileResolver` is authoritative. The
executable handler resolves the visible `(name, version, hash)` and passes that
version into Tool Runtime. It must not hard-code `"1"` or select among two
visible versions with the same name.

## 7. Organizational actions are excluded

Organizational/control actions route through `ControlToolRegistry` and shared
Agent Runtime policy; they are not executable filesystem tools.

## 8. Must Not Decide

- No Worktree lifecycle or git integration decision.
- No concrete shell allow/deny list or numeric resource limit.
- No authority derived from model-provided mount/path text.

## Accepted Native OS Sandbox file/process distinction

Read/List/Patch implementations that remain in the host Runtime process are
still constrained by `SandboxPort` mount/target resolution and access mode;
they do not acquire OS process isolation by that fact. If any such tool or
executor launches a shell, script, build/test helper or other untrusted child
process, that process and its descendants must use `SandboxProcessPort`.
There is no direct executor `child_process`/native-spawn bypass.

## v1.0.0 backend contract alignment supplement (B1–B6)

Accepted under `ACCEPT_V1_BACKEND_CONTRACT_ALIGNMENT`; proposal SHA-256 `9d1e225fb06d585622efb8be45e3ed8d0d84282d1141605993515b66d9ad53c0`.

This supplement owns only the `v1.0.0` backend contract clauses (B1–B6) assigned to this document. It aligns upgrade baselines, Linux Workspace Network V2 + local preview, 12 built-in tools, 4 native provider adapters, dual-axis 3-tier permissions + `OutcomeUnknown` non-replay, and Linux release deliverables without modifying `P13/**`, `P14/**`, or `apps/web/**`.

##### 6.5 P4 首发 12 内置工具全集契约（归属 P4/08）

在完整保留 `read@2`、`list@2`、`patch@2`、`shell@3`（含既有历史版本编码兼容）语义的基础上，正式将 `v1.0.0` 生产内置工具矩阵扩展为 **12 个受控工具**（全部共享一致的 `SandboxTarget` / `ResourceBoundary` 与写入所有权约束，并在 `v1.1+` 前明确排除 Agent 自动化外部浏览器与 `stdio`/远程 MCP）：

1. **核心 10 个本地编码工具**：
   - `read@2`（`ReadOnly`）：读取边界内常规文件，支持 `offset`/`limit`。
   - `write@1`（`Idempotent`）：在已获写入所有权的路径原子创建或覆写文件（拒绝路径穿越与符号链接逃逸）。
   - `edit@1`（`Idempotent`）：局部精确字符串/代码块替换（要求 `oldString` 唯一匹配或显式声明 `replaceAll: true`，原子临时文件替换并校验边界与符号链接）。
   - `patch@2`（`Idempotent`）：精确 unified diff 补丁应用。
   - `delete@1`（`Idempotent`）：删除边界内指定文件或空/受控目标，严格禁止删除 Workspace 根目录与 `.git` 保护目录。
   - `move@1`（`Idempotent`）：边界内移动/重命名，必须同时对源路径与目标路径执行写入所有权及符号链接逃逸校验。
   - `list@2`（`ReadOnly`）：目录列表，返回挂载相对路径。
   - `glob@1`（`ReadOnly`）：按模式检索边界内文件路径（受结果数量与忽略边界约束）。
   - `grep@1`（`ReadOnly`）：边界内文本/正则检索（受文件体积、匹配数与二进制跳过约束）。
   - `shell@3`（`Reconcilable`）：经 `SandboxProcessPort` 在受控 Workspace 沙箱内执行命令，受 Axis 1 物理边界与 Axis 2 3 档模式 + `shell-risk-classifier` 约束。
2. **2 个内置联网只读工具**：
   - `fetch@1`（`ReadOnly`）：在受信运行时执行无登录态公开 HTTPS/HTTP 只读抓取；每次重定向逐跳重新执行 DNS/IP/端口校验，阻断私网/回环/链路本地/宿主机与 `file://`，强制执行响应字节上限（2 MiB）、总耗时硬超时（30s）与上下文截断，并将正文标记为不可信外部资料。
   - `websearch@1`（`ReadOnly`）：使用用户自行配置的外部搜索服务 API Key（如 Tavily / Brave / 兼容搜索端点）执行搜索；发行包不内置共享付费密钥，未配置时向模型隐藏该工具；持久化记录搜索服务商、查询摘要与返回来源 URL，且返回 URL 在后续 `fetch@1` 中不获得任何校验豁免。
