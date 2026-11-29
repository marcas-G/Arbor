"""Prepare the reviewable backend v1.0.0 contract patch without modifying docs/design/**."""

import difflib
import hashlib
import json
from pathlib import Path


ROOT = Path(__file__).resolve().parents[3]
OUT = Path(__file__).resolve().parent
PROPOSAL = OUT.with_suffix(".md")
proposal_bytes = PROPOSAL.read_bytes()
proposal = proposal_bytes.decode("utf-8")
proposal_hash = hashlib.sha256(proposal_bytes).hexdigest()


def section(title: str) -> str:
    marker = f"\n{title}\n"
    start = proposal.index(marker) + 1
    level = len(title) - len(title.lstrip("#"))
    cursor = start + len(title) + 1
    in_fence = False
    for line in proposal[cursor:].splitlines(keepends=True):
        if line.startswith("```") or line.startswith("~~~"):
            in_fence = not in_fence
        elif not in_fence and line.startswith("#"):
            depth = len(line) - len(line.lstrip("#"))
            if depth <= level:
                return proposal[start:cursor].strip()
        cursor += len(line)
    return proposal[start:].strip()


def lower_headings(content: str) -> str:
    lines = []
    in_fence = False
    for line in content.splitlines():
        if line.startswith("```") or line.startswith("~~~"):
            in_fence = not in_fence
            lines.append(line)
        elif not in_fence and line.startswith("#"):
            lines.append("##" + line)
        else:
            lines.append(line)
    return "\n".join(lines)


s_scope = section("## 1. 提案目的、版本基线与严格职责边界")
s_scenarios = section("## 2. 场景补充：v1.0.0 后端可感知行为契约（归属 01-scenarios.md）")
s_system = section("## 3. 系统语义与不变量增补（归属 02-system-design.md）")
s_did = section("## 4. 详细设计总纲与包依赖矩阵修订（归属 03-detailed-implementation-design.md）")

s_p1_00 = section("### 5.0 P1 合同索引增补（归属 P1/00）")
s_p1_01 = section("### 5.1 P1 命令契约增补（归属 P1/01）")
s_p1_02 = section("### 5.2 P1 端口契约增补（归属 P1/02）")
s_p1_04 = section("### 5.3 P1 SQLite Schema 与升级基线修订（归属 P1/04）")
s_p1_06 = section("### 5.4 P1 迁移与故障恢复矩阵增补（归属 P1/06）")

s_p4_00 = section("### 6.0 P4 合同索引增补（归属 P4/00）")
s_p4_01 = section("### 6.1 P4 工具重试语义与流水线对账（归属 P4/01, P4/02, P4/06）")
s_p4_03 = section("### 6.2 P4 双轴权限、3 档模式与 Shell 风险分类（归属 P4/03）")
s_p4_04 = section("### 6.3 P4 Linux 沙箱、Network V2 补强、预览网关与 KP-017（归属 P4/04）")
s_p4_07 = section("### 6.4 P4 Blob 存储与路径收敛（归属 P4/07）")
s_p4_08 = section("### 6.5 P4 首发 12 内置工具全集契约（归属 P4/08）")

s_p5_01 = section("## 7. P5 生产组合根与单一运行时上下文契约（归属 P5/01）")

s_p10_02 = section("### 8.1 P10 Attention 字典与只读封存/对账视图（归属 P10/02）")
s_p10_05 = section("### 8.2 P10 审批去脱敏（KP-018）、预览与运维操作契约（归属 P10/05）")

s_p12_00 = section("### 9.0 P12 合同索引增补（归属 P12/00）")
s_p12_01_07 = section("### 9.1 P12 插件与动态自定义工具边界（归属 P12/01 & P12/07）")
s_p12_02 = section("### 9.2 P12 纯解析器扩展（归属 P12/02）")
s_p12_04 = section("### 9.3 P12 可观测性与零默认遥测边界（归属 P12/04）")
s_p12_05 = section("### 9.4 P12 存储耐久与自动备份契约（归属 P12/05）")
s_p12_10 = section("### 9.5 P12 传输壳、设置热管理、CLI 运维与打包交付（归属 P12/10）")
s_p12_12 = section("### 9.6 P12 Provider 与工具矩阵（归属 P12/12）")
s_p12_13 = section("### 9.7 P12 安全与性能规则演进（归属 P12/13）")
s_p12_14 = section("### 9.8 P12 发布验收矩阵（归属 P12/14）")

s_p16_01 = section("### 10.1 P16 协议家族与多部署管理修订（归属 P16/01）")
s_p16_02 = section("### 10.2 P16 一致性证明与热更新边界（归属 P16/02）")
s_p16_03 = section("### 10.3 P16 Gate C 用量与推理续传语义（归属 P16/03）")
s_p16_04 = section("### 10.4 P16 Gate C L1/L2/L3 资格与 Verified/Experimental 分级（归属 P16/04）")

landings = {
    "docs/design/01-scenarios.md": "\n\n".join([s_scope, s_scenarios]),
    "docs/design/02-system-design.md": "\n\n".join([s_scope, s_system]),
    "docs/design/03-detailed-implementation-design.md": "\n\n".join([s_scope, s_did]),
    "docs/design/implementation/P1/00-contract-index.md": "\n\n".join(
        [s_scope, s_p1_00]
    ),
    "docs/design/implementation/P1/01-command-contracts.md": s_p1_01,
    "docs/design/implementation/P1/02-port-contracts.md": s_p1_02,
    "docs/design/implementation/P1/04-sqlite-schema.md": s_p1_04,
    "docs/design/implementation/P1/06-recovery-matrix.md": s_p1_06,
    "docs/design/implementation/P4/00-contract-index.md": "\n\n".join(
        [s_scope, s_p4_00]
    ),
    "docs/design/implementation/P4/01-tool-contracts.md": s_p4_01,
    "docs/design/implementation/P4/02-tool-runtime-pipeline.md": s_p4_01,
    "docs/design/implementation/P4/03-authority-permission-approval.md": s_p4_03,
    "docs/design/implementation/P4/04-sandbox.md": s_p4_04,
    "docs/design/implementation/P4/06-invocation-persistence-reconciliation.md": s_p4_01,
    "docs/design/implementation/P4/07-blob-artifact.md": s_p4_07,
    "docs/design/implementation/P4/08-minimal-tools.md": s_p4_08,
    "docs/design/implementation/P5/01-composition-root.md": s_p5_01,
    "docs/design/implementation/P10/02-attention-readmodel.md": s_p10_02,
    "docs/design/implementation/P10/05-surface-actions-transport.md": s_p10_05,
    "docs/design/implementation/P12/00-contract-index.md": "\n\n".join(
        [s_scope, s_p12_00]
    ),
    "docs/design/implementation/P12/01-plugin-sdk-spi.md": s_p12_01_07,
    "docs/design/implementation/P12/02-authority-resolver.md": s_p12_02,
    "docs/design/implementation/P12/04-observability-health-usage.md": s_p12_04,
    "docs/design/implementation/P12/05-storage-scale-durability.md": s_p12_05,
    "docs/design/implementation/P12/07-toolcatalog-model-facing.md": s_p12_01_07,
    "docs/design/implementation/P12/10-transport-shells.md": s_p12_10,
    "docs/design/implementation/P12/12-providers-tools.md": s_p12_12,
    "docs/design/implementation/P12/13-security-performance.md": s_p12_13,
    "docs/design/implementation/P12/14-acceptance.md": s_p12_14,
    "docs/design/implementation/P16-provider-extension/01-provider-extension-contracts.md": s_p16_01,
    "docs/design/implementation/P16-provider-extension/02-extensibility-proof-plan.md": s_p16_02,
    "docs/design/implementation/P16-provider-extension/03-gate-c-usage-continuation-semantics.md": s_p16_03,
    "docs/design/implementation/P16-provider-extension/04-gate-c-qualification-and-test-plan.md": s_p16_04,
}

header_changes = {
    "docs/design/01-scenarios.md": [
        ("**Version:** 1.12\n", "**Version:** 1.13\n"),
        ("**Date:** 2026-11-20\n", "**Date:** 2026-11-29\n"),
    ],
    "docs/design/02-system-design.md": [
        ("**Version:** 1.27\n", "**Version:** 1.28\n"),
        ("**Supersedes:** v1.26\n", "**Supersedes:** v1.27\n"),
        ("**Date:** 2026-11-20\n", "**Date:** 2026-11-29\n"),
        (
            "**Depends on:** `Arbor Problem Definition & Goals v1.4` + `Arbor Scenarios S1–S4 v1.12`",
            "**Depends on:** `Arbor Problem Definition & Goals v1.4` + `Arbor Scenarios S1–S4 v1.13`",
        ),
    ],
    "docs/design/03-detailed-implementation-design.md": [
        ("**Version:** 1.68\\\n", "**Version:** 1.69\\\n"),
        ("**Supersedes:** v1.67\\\n", "**Supersedes:** v1.68\\\n"),
        ("**Date:** 2026-11-20\\\n", "**Date:** 2026-11-29\\\n"),
        (
            "**Depends on:** `Arbor System Design Specification v1.27`",
            "**Depends on:** `Arbor System Design Specification v1.28`",
        ),
    ],
}

diffs = []
files = []

for path, content in landings.items():
    original = (ROOT / path).read_text(encoding="utf-8")
    updated = original
    for old, new in header_changes.get(path, []):
        if updated.count(old) != 1:
            raise ValueError(f"ambiguous owning header: {path}: {old!r}")
        updated = updated.replace(old, new, 1)
    marker = (
        "\n\n## v1.0.0 backend contract alignment supplement (B1–B6)\n\n"
        "Accepted under `ACCEPT_V1_BACKEND_CONTRACT_ALIGNMENT`; proposal "
        f"SHA-256 `{proposal_hash}`.\n\n"
        "This supplement owns only the `v1.0.0` backend contract clauses "
        "(B1–B6) assigned to this document. It aligns upgrade baselines, Linux "
        "Workspace Network V2 + local preview, 12 built-in tools, 4 native "
        "provider adapters, dual-axis 3-tier permissions + `OutcomeUnknown` "
        "non-replay, and Linux release deliverables without modifying `P13/**`, "
        "`P14/**`, or `apps/web/**`.\n\n"
    )
    nested = lower_headings(content)
    updated = updated.rstrip() + marker + nested + "\n"
    diffs.extend(
        "\n" if line == " \n" else line
        for line in difflib.unified_diff(
            original.splitlines(keepends=True),
            updated.splitlines(keepends=True),
            fromfile=f"a/{path}",
            tofile=f"b/{path}",
            n=1,
        )
    )
    files.append(
        {
            "path": path,
            "beforeSha256": hashlib.sha256(original.encode("utf-8")).hexdigest(),
            "afterSha256": hashlib.sha256(updated.encode("utf-8")).hexdigest(),
        }
    )

patch = "".join(diffs)
(OUT / "landing.patch").write_text(patch, encoding="utf-8")
manifest = {
    "status": "PREPARED_NOT_ACCEPTED",
    "proposal": str(PROPOSAL.relative_to(ROOT)),
    "proposalSha256": proposal_hash,
    "preparerSha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
    "patchSha256": hashlib.sha256(patch.encode("utf-8")).hexdigest(),
    "files": files,
    "designFilesModifiedByPreparation": False,
}
(OUT / "manifest.json").write_text(
    json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
    encoding="utf-8",
)

for file in files:
    assert (
        hashlib.sha256((ROOT / file["path"]).read_bytes()).hexdigest()
        == file["beforeSha256"]
    ), f"preparation unexpectedly modified an owning document: {file['path']}"

check = {
    "status": manifest["status"],
    "owners": len(files),
    "proposalSha256": proposal_hash,
    "patchSha256": manifest["patchSha256"],
    "designFilesModifiedByPreparation": False,
}
(OUT / "preparation-check.json").write_text(
    json.dumps(check, ensure_ascii=False, indent=2) + "\n",
    encoding="utf-8",
)
print(json.dumps(check, ensure_ascii=False, indent=2))
