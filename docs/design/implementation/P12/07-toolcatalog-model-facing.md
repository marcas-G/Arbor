# P12 — 07 ToolCatalogPort Model-Facing Resolution (G3)

**Authority:** DID v1.14 G3, §7.6, §8.19; P3 `01` §1/§2, P3 `02` §6, P4 `01` §1; P4 `00` F2.
**Status:** DRAFT.

## 1. Inherited defect (frozen correction)

DID §7.6 is authoritative: Model Context obtains, via `ToolCatalogPort`, the
**model-facing `ToolDefinition`** (Schema, description, capability metadata,
SideEffectSemantics, version/hash) — not merely a `ToolDefinitionRef`.

Current inherited defect:

```text
P3/P4 narrowed ToolCatalogPort to ToolDefinitionRef {name, version, hash}
model-context cannot import tool-runtime (DID §10.4.1)
⇒ compiler emits placeholders: description = tool.name, schemaJson = "{}"
```

This is corrected in P12 (P12 completion blocker #2).

## 2. Contract (frozen)

`ToolCatalogPort` must be able to resolve a **model-facing projection** of a
`ToolDefinition`. The concrete shape is frozen as:

```ts
interface ModelFacingToolDefinition {
  readonly name: string;                  // ToolDefinitionRef.name (identity, unchanged)
  readonly description: string;           // ToolDefinition.description
  readonly schemaJson: string;            // := ToolDefinition.inputSchemaJson
  readonly version: string;               // ToolDefinition.version
  readonly hash: string;                  // ToolDefinition.hash
  readonly capabilityMetadata: ReadonlyArray<string>; // ToolDefinition.capabilityMetadata
  readonly sideEffectSemantics: SideEffectSemantics;  // ToolDefinition.sideEffectSemantics
}

type ToolCatalogError =
  | { readonly _tag: "ToolNotRegistered"; readonly ref: ToolDefinitionRef };

interface ToolCatalogPortService {
  // refs eligible for model-facing exposure (catalogued, not turn-filtered)
  readonly visibleRefs: () => Effect.Effect<ReadonlyArray<ToolDefinitionRef>>;
  // model-facing projection for exactly one visible ref
  readonly resolveForModel: (
    ref: ToolDefinitionRef,
  ) => Effect.Effect<ModelFacingToolDefinition, ToolCatalogError>;
}
```

- Mapping is exact and total for a registered ref: `description`, `version`,
  `hash`, `capabilityMetadata` and `sideEffectSemantics` come from the full
  `ToolDefinition` (P4 `01` §1), and `schemaJson := inputSchemaJson` (the
  `PortableToolDefinition` field, P3 `01` §2). DID §7.6 explicitly enumerates
  **capability metadata** and **SideEffectSemantics** as metadata Model Context
  needs via `ToolCatalogPort`; they are model-facing and **are projected**
  (N-01 — do not narrow §7.6). Only `resultSchemaJson` and `source` are not
  model-facing and are not projected.
- `resolveForModel(unregistered)` fails with the typed `ToolNotRegistered`
  error; it never fabricates a placeholder (`description: name`,
  `schemaJson: "{}"`).
- **Catalogued union (cross-contract completeness correction, `01` §5.2 / `07` §2):**

```text
CataloguedTools = Builtins ∪ CommittedRegisteredProjectToolDefinitions
```

  - `visibleRefs()` is derived from that union; `resolveForModel(ref)` resolves from the
    **same** union.
  - unregistered Project tools are neither visible nor resolvable.
  - registry/catalog merging happens inside the `ToolCatalog` implementation / Composition
    Root (`ToolCatalogPortLive` composes builtins ∪ `ProjectToolRegistry.listRegisteredToolDefinitions`).
  - model-context continues to depend **only** on `ToolCatalogPort`, never directly on the
    Project Tool Registry.
  - no new Plugin lifecycle semantics and no second catalog authority.
- An unregistered ref is absent from `visibleRefs`; `visibleRefs` is the
  renamed inherited `definitions()` surface. It **retains the inherited
  `Effect` channel** of `ToolCatalogPortService.definitions()`
  (`packages/ports/src/provider.ts`): `visibleRefs: () =>
  Effect.Effect<ReadonlyArray<ToolDefinitionRef>>`, not a synchronous accessor
  (N-07).
- **PortableToolDefinition disposition (N4):** `capabilityMetadata` / `sideEffectSemantics`
  are resolved by Model Context for tool-surface/visibility decisions and are **not**
  transmitted in `PortableToolDefinition` (which stays `{name, description, schemaJson}`,
  `packages/ports/src/provider.ts`). If a provider protocol later needs them, widening
  `PortableToolDefinition` is a **declared `ports` revision** (TR-tracked), not implicit.
- **Rename migration (N6):** the inherited `ToolCatalogPortService.definitions()` →
  `visibleRefs` rename (plus the `resolveForModel` addition) affects call sites/suites
  `packages/model-context/src/prepare-turn.ts`, `packages/tool-runtime/src/catalog.ts`,
  `packages/model-context/test/p3-prepare-turn.test.ts`,
  `packages/tool-runtime/test/p4-catalog.test.ts`, `tests/p3-driver.test.ts`,
  `tests/p3-integration.test.ts`; these are migrated in the same P12 change so `pnpm check`
  is green.
- Option chosen: **widen `ToolCatalogPort`** at the `ports` level so
  model-context consumes it through `ports` only.
- model-context **must not** depend on `tool-runtime` implementation (DID §10.4.1
  `model-context !-> tool-runtime`; `model-context -> ports`).
- `ToolRuntimePort` remains the invocation contract (unchanged).

## 3. Compiler requirement

The Model Context compiler must emit the **real** `description` and `schemaJson`
resolved from `ToolCatalogPort.resolveForModel(ref)` — `schemaJson` is the
tool's `inputSchemaJson`; the placeholder (`description:name`,
`schemaJson:"{}"`) is forbidden. The projection is consumed whole:
`capabilityMetadata` and `sideEffectSemantics` are model-facing metadata
(DID §7.6, §2) and must not be dropped by the compiler.

## 4. Invariants

```text
CI-6  no tool placeholder in PortableModelRequest.toolDefinitions
model-context resolves tool metadata via ports only
projection carries description / schema / version / hash / capabilityMetadata / sideEffectSemantics
resolveForModel(unregistered) → ToolNotRegistered; unregistered ref absent from visibleRefs
ToolDefinitionRef identity (name/version/hash) unchanged
visibleRefs retains the inherited Effect channel (not synchronous)
```

## 5. Must Not Decide

- No tool invocation semantics change (P4 unchanged).
- No `model-context -> tool-runtime` dependency.
- No new tool schema authority (P4 owns schemas).

## 6. Verification

```text
compiled request carries real description + schema + version for each visible tool
projection resolves capabilityMetadata + sideEffectSemantics for a visible ref
visibleRefs is an Effect-returning surface (inherited definitions() channel)
model-context package has no tool-runtime dependency (architecture test)
ToolCatalogPort returns model-facing projection for a visible ToolDefinitionRef
resolveForModel(unregistered) → ToolNotRegistered (no placeholder)
unregistered ref absent from visibleRefs
```

## v1.0.0 backend contract alignment supplement (B1–B6)

Accepted under `ACCEPT_V1_BACKEND_CONTRACT_ALIGNMENT`; proposal SHA-256 `9d1e225fb06d585622efb8be45e3ed8d0d84282d1141605993515b66d9ad53c0`.

This supplement owns only the `v1.0.0` backend contract clauses (B1–B6) assigned to this document. It aligns upgrade baselines, Linux Workspace Network V2 + local preview, 12 built-in tools, 4 native provider adapters, dual-axis 3-tier permissions + `OutcomeUnknown` non-replay, and Linux release deliverables without modifying `P13/**`, `P14/**`, or `apps/web/**`.

##### 9.1 P12 插件与动态自定义工具边界（归属 P12/01 & P12/07）

1. **闭环 `GAP-TOOL-01`（模型可见即完整可执行闭环）**：
   - 保持 `model-context !-> tool-runtime` 包边界与 `ProjectToolRegistry` 端口契约不变；在 `v1.0.0` 生产 `ToolCatalogPortLive` 中关闭尚未接通执行期持久化授权存储的动态自定义项目工具向模型的暴露（`visibleRefs()` 仅暴露具备完整授权与可执行器的内置 12 工具集，消除“模型可见但执行必拒”断层）。
   - 当用户尚未配置 `websearch` 搜索服务 API Key 时，`ToolCatalogPortLive.visibleRefs()` 自动隐藏 `websearch@1`；用户配置生效后动态开放可见。
   - 明确记录 Agent 自动化外部浏览器（`Q-012`）与本机 `stdio` / 远程 HTTP/SSE/WS MCP（`Q-013`）统一延后至 `v1.1` 完成等效沙箱隔离与动态权限模型后再开放。
