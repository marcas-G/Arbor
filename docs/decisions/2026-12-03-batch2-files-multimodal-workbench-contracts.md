# 决策记录：批次 2 — 文件上传下载、原生多模态 Vision/PDF、工作台文件阅读器与 FinOps 预算控制

- **决策日期**：2026-12-03
- **裁决人**：项目负责人（Manual Governor，`/goal 完成四个batch 所有任务` 授权）
- **关联跟踪**：GitHub Milestone `#5`（Issues `#212`、`#213`）
- **基线范围**：
  - `docs/design/implementation/domains/05-tools-and-providers.md`（v2.0）
  - `docs/design/implementation/domains/07-transport-and-web-surface.md`（v2.0）
  - `docs/design/v2-baseline-manifest.json`

## 裁决结论

1. **多模态 `PortableAttachmentRef` 全协议打通（`#212`）**：
   - `PortableAttachmentRef` 支持可选内联 `base64Data` 与 `textExcerpt`，四大原生 Provider 适配器（OpenAI Chat Completions、OpenAI Responses、Anthropic Messages、Google Gemini）将已物化的图片（PNG/JPEG/WebP/GIF）与 PDF 编码为各自原生多模态块（未物化引用仍保持 fail-closed `400 portable_request_incompatible`）。
   - 内置 `read@2` 工具增强支持 `.ipynb` 单元格结构化读取与图片/PDF 受控元数据/摘要返回。
2. **受控文件上传、工作区浏览与下载端点（`#212`、`#213`）**：
   - 宿主平面新增 `/api/v1/workspaces/:id/attachments/upload`、`/api/v1/workspaces/:id/files/{tree,read,write,download,archive}`（及前端 `/host-workspace/attachments/upload`、`/host-workspace/files/*`），全部强制 `realpath` 边界约束与 `O_NOFOLLOW`，禁止触碰 `.git` 或逃逸工作区根。
3. **富媒体产物、Diff 行级批注与 FinOps 成本治理（`#213`）**：
   - Web 前端支持沙箱化 HTML/SVG/Mermaid/Math 产物预览、会话 Markdown/JSON 导出、Diff 面板行级批注汇总回传纠偏，以及版本化模型价格表与单任务/每日成本与 Token 预算上限配置（`/host-config/finops`）。
