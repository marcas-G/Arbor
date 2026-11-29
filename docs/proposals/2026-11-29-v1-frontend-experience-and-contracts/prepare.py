"""Prepare the reviewable frontend v1.0.0 contract patch without modifying docs/design/**."""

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
    for line in proposal[cursor:].splitlines(keepends=True):
        if line.startswith("#"):
            depth = len(line) - len(line.lstrip("#"))
            if depth <= level:
                return proposal[start:cursor].strip()
        cursor += len(line)
    return proposal[start:].strip()


s_scope = section("## 1. 提案目的与严格职责边界")
s_boundary_i1 = section("### 2.1 `@arbor/api-contracts` 共享运行时 Schema 导入（修订 `I1` / `EC-2`）")
s_boundary_i3 = section("### 2.2 本机受控宿主表面白名单与 `EC-9` 精确范围（修订 `I3` / `EC-9`）")
s_transport = section("### 2.3 开发态代理、有限退避重连与精确锁版本依赖集（修订 P13 `05` / `EC-12`）")
s_tokens = section("## 3. 双主题设计令牌与排版无障碍契约（归属 P13 `04` / `EC-10`）")
s_rendering = section("## 4. 视图呈现、双语国际化与治理交互契约（归属 P13 `03` & `06`）")
s_p14 = section("## 5. 工作台落地页与对话/运行记录双视图契约（归属 P14 `04`）")
s_acceptance = section("## 6. 验收与一致性要求（归属 P13 `06`）")

landings = {
    "docs/design/implementation/P13/00-contract-index.md": s_scope,
    "docs/design/implementation/P13/01-client-boundary-role.md": "\n\n".join(
        [s_scope, s_boundary_i1, s_boundary_i3]
    ),
    "docs/design/implementation/P13/03-view-rendering.md": s_rendering,
    "docs/design/implementation/P13/04-design-tokens.md": s_tokens,
    "docs/design/implementation/P13/05-transport-build.md": s_transport,
    "docs/design/implementation/P13/06-acceptance.md": "\n\n".join(
        [s_rendering, s_acceptance]
    ),
    "docs/design/implementation/P14/04-web-surface.md": s_p14,
}

diffs = []
files = []

for path, content in landings.items():
    original = (ROOT / path).read_text(encoding="utf-8")
    marker = (
        "\n\n## v1.0.0 frontend experience and contract supplement (TR-WPU-V1)\n\n"
        "Accepted under `ACCEPT_V1_FRONTEND_EXPERIENCE_AND_CONTRACTS`; proposal "
        f"SHA-256 `{proposal_hash}`.\n\n"
        "This supplement owns only the frontend presentation, client-boundary, "
        "token, dependency-pin, i18n, and browser-acceptance clauses assigned "
        "to this document. It adds no browser authority, domain interpreter, "
        "optimistic turn fabrication, or backend runtime change.\n\n"
    )
    nested = "\n".join(
        "##" + line if line.startswith("#") else line
        for line in content.splitlines()
    )
    updated = original.rstrip() + marker + nested + "\n"
    diffs.extend(
        difflib.unified_diff(
            original.splitlines(keepends=True),
            updated.splitlines(keepends=True),
            fromfile=f"a/{path}",
            tofile=f"b/{path}",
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
