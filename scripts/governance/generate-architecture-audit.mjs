import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeRepository } from "./analyze-reachability-lib.mjs";
import {
  buildResponsibilityOverlaps,
  collectAuditMetadata,
  extractBusinessCallChains,
  extractPortInventory,
  extractServiceLayerGraph,
  extractStateMachines,
  validateAuditConsistency,
} from "./architecture-audit-lib.mjs";

const rootDir = fileURLToPath(new URL("../../", import.meta.url));
const outDir = join(rootDir, "docs/reports/architecture-audit");
mkdirSync(outDir, { recursive: true });

const trackedFiles = execFileSync("git", ["ls-files", "-z"], {
  cwd: rootDir,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
})
  .split("\0")
  .filter(Boolean);

// 1. Fail-closed 3-level reachability analysis
const reachability = analyzeRepository({
  rootDir,
  trackedFiles,
  failOnMissingEntrypoints: true,
});

// 2. Unified audit metadata
const auditMetadata = collectAuditMetadata({ rootDir, reachability });

// 3. Extract all 5 structured reports
const stateMachines = {
  auditMetadata,
  ...extractStateMachines({ rootDir, trackedFiles, reachability }),
};
const portInventory = {
  auditMetadata,
  ...extractPortInventory({ rootDir, trackedFiles, reachability }),
};
const serviceLayerGraph = {
  auditMetadata,
  ...extractServiceLayerGraph({ reachability }),
};
const businessCallChains = {
  auditMetadata,
  ...extractBusinessCallChains({ rootDir, trackedFiles, reachability }),
};
const responsibilityOverlaps = {
  auditMetadata,
  ...buildResponsibilityOverlaps({
    reachability,
    stateMachines,
    portInventory,
    serviceLayerGraph,
    businessCallChains,
  }),
};

// 4. Render README.md directly from the 5 JSON reports (single source of truth)
const mdLines = [
  `# Arbor 架构复杂度专项审阅报告（\`${auditMetadata.shortCommit}\`）`,
  "",
  "## 零、审阅基线与可复现元数据",
  "",
  `- **Git Commit**：\`${auditMetadata.commit}\`（分支 \`${auditMetadata.branch}\`）`,
  `- **复现命令**：\`${auditMetadata.reproduceCommand}\``,
  `- **工具版本**：Node \`${auditMetadata.toolVersions.node}\` · TypeScript \`${auditMetadata.toolVersions.typescript}\` · \`@babel/parser\` \`${auditMetadata.toolVersions.babelParser}\` · \`rev-dep\` \`${auditMetadata.toolVersions.revDep}\` · \`ast-grep\` \`${auditMetadata.toolVersions.astGrep}\` · \`jscpd\` \`${auditMetadata.toolVersions.jscpd}\` · \`knip\` \`${auditMetadata.toolVersions.knip}\` · Biome \`${auditMetadata.toolVersions.biome}\``,
  `- **覆盖范围**：总追踪文件 \`${auditMetadata.coverage.totalTrackedFiles}\`，代码文件 \`${auditMetadata.coverage.totalCodeFiles}\`（已解析 \`${auditMetadata.coverage.parsedCodeFiles}\`），生产 \`src/\` 文件 \`${auditMetadata.coverage.totalProdSrcFiles}\`（生产文件级可达 \`${auditMetadata.coverage.prodFileReachableSrcFiles}\`），声明生产入口 \`${auditMetadata.coverage.declaredProdEntrypoints}\`（缺失 \`${auditMetadata.coverage.missingProdEntrypoints}\`，失败关闭）`,
  `- **诊断统计**：解析错误 \`${auditMetadata.diagnostics.parseErrorCount}\` · 未解析相对导入 \`${auditMetadata.diagnostics.unresolvedRelativeImportCount}\` · 动态非字面量 \`import()\` \`${auditMetadata.diagnostics.dynamicNonLiteralImportCount}\``,
  `- **结构化报告**：[\`state-machines.json\`](state-machines.json) · [\`port-inventory.json\`](port-inventory.json) · [\`service-layer-graph.json\`](service-layer-graph.json) · [\`business-call-chains.json\`](business-call-chains.json) · [\`responsibility-overlaps.json\`](responsibility-overlaps.json)`,
  "",
  "---",
  "",
  `## 一、状态机复杂度审阅（共 ${stateMachines.summary.totalStateMachines} 个状态机 / ${stateMachines.summary.totalStates} 个状态）`,
  "",
  `> 可达性采用三值逻辑（\`Reachable\` / \`Unreachable\` / \`Unknown\`），仅以生产可达路径中的显式属性写入、领域转换或 SQL 写入为依据，**不使用字符串出现次数证明可达**。`,
  "",
  "| 状态机 | 定义位置 | 状态数 | 领域转换数 | 运行时 SQL 写入文件 | 单一持久化所有者 | Reachable / Unreachable / Unknown |",
  "|---|---|---:|---:|---:|---|---|",
  ...stateMachines.stateMachines.map(
    (m) =>
      `| **${m.name}** | \`${m.location}\` | ${m.stateCount} | ${m.transitions.length} | ${m.sqlWriters.runtime.length} | ${m.singleRuntimePersistenceOwner ? "是" : "否"} | ${m.reachabilitySummary.reachable} / ${m.reachabilitySummary.unreachable} / ${m.reachabilitySummary.unknown} |`,
  ),
  "",
  "---",
  "",
  `## 二、Port 接口复杂度审阅（\`packages/ports/src/\` 共 ${portInventory.summary.totalPortsInPackagesPorts} 个 Port）`,
  "",
  `- **生产已装配 Port**：${portInventory.summary.productionWiredPorts} · **未在生产装配 Port**：${portInventory.summary.unwiredPorts}`,
  `- **含未调用方法 Port**：${portInventory.summary.portsWithUncalledMethods} · **含仅测试调用方法 Port**：${portInventory.summary.portsWithTestOnlyMethods} · **低内聚宽 Port（≥8 方法且平均单消费者方法占比 < 35%）**：${portInventory.summary.lowCohesionWidePorts}`,
  "",
  "| Port | 方法数 | 生产消费者 | 声明实现 / 生产装配 | 内聚度 | 未调用 / 仅测试方法 |",
  "|---|---:|---:|---|---:|---|",
  ...portInventory.ports
    .filter(
      (p) =>
        !p.productionWired ||
        (p.methodCount >= 8 &&
          p.consumerCohesion !== null &&
          p.consumerCohesion < 0.35),
    )
    .slice(0, 20)
    .map(
      (p) =>
        `| \`${p.port}\` | ${p.methodCount} | ${p.prodRuntimeConsumerCount} | ${p.declaredImplementationCount} / ${p.productionAssembledImplementationCount} | ${p.consumerCohesion ?? "N/A"} | ${p.uncalledMethods.length} / ${p.testOnlyMethods.length} |`,
    ),
  "",
  "---",
  "",
  `## 三、Effect Service / Layer 复杂度审阅（四图分离）`,
  "",
  `- **声明生产 Layer**：${serviceLayerGraph.summary.totalDeclaredProdLayers} · **生产实际装配 Layer**：${serviceLayerGraph.summary.assembledProdLayers} · **未装配声明 Layer**：${serviceLayerGraph.summary.unwiredDeclaredLayers}`,
  `- **服务依赖图节点数**：${serviceLayerGraph.summary.servicesInDependencyGraph} · **多供应路径服务数**：${serviceLayerGraph.summary.duplicateProviderServices} · **已分析 Effect 函数数**：${serviceLayerGraph.summary.analyzedEffectFunctions}`,
  "",
  "> 注：函数级直接 `yield*` 服务数为静态下界，传递依赖数为静态近似值，遇到 `Layer.unwrap` / `Layer.suspend` 明确标为 `Unknown`；**不以文件级符号引用数冒充精确 Effect R 通道宽度**。",
  "",
  "| 函数 | 位置 | 直接 `yield*` 服务数（静态下界） | 传递服务数（静态近似） |",
  "|---|---|---:|---:|",
  ...serviceLayerGraph.topFunctionEffectDependencies
    .slice(0, 10)
    .map(
      (f) =>
        `| \`${f.function}\` | \`${f.location}\` | ${f.directYieldServiceCount} | ${f.transitiveServiceCount} |`,
    ),
  "",
  "---",
  "",
  `## 四、跨模块业务调用链审阅（共 ${businessCallChains.summary.totalChainsAnalyzed} 条主干链路）`,
  "",
  `> 当前 ${businessCallChains.summary.staticInferredChains} 条链路为静态推断（全部跳点文件经 fail-closed 存在性校验）；运行时 Trace 指标均明确标注为 \`Unknown\`，绝不编造运行时数值。`,
  "",
  "| 业务链路 | 调用深度 | 跨 Package | 直接 Service | 静态事务点 | 静态 SQL 模板点 | 异步/Effect 边界 | 运行时指标 |",
  "|---|---:|---:|---:|---:|---:|---:|---|",
  ...businessCallChains.chains.map(
    (c) =>
      `| ${c.name} | ${c.staticMetrics.callDepth} | ${c.staticMetrics.packageHops} | ${c.staticMetrics.distinctDirectServices} | ${c.staticMetrics.staticTransactionCallSites} | ${c.staticMetrics.staticSqlTemplateCallSites} | ${c.staticMetrics.staticAsyncEffectBoundaries} | \`${c.runtimeMetrics.measuredSqlQueries}\` |`,
  ),
  "",
  "---",
  "",
  `## 五、核心架构发现与责任重叠判断（共 ${responsibilityOverlaps.summary.totalFindings} 项）`,
  "",
  ...responsibilityOverlaps.findings.flatMap((f) => [
    `### ${f.id}：${f.title}`,
    `- **源码位置**：\`${f.location}\``,
    `- **分析方法**：${f.method}`,
    `- **证据**：${f.evidence}`,
    `- **置信度**：\`${f.confidence}\``,
    `- **分析局限**：${f.limitations}`,
    `- **建议动作**：${f.recommendation}`,
    `- **潜在风险**：${f.risks}`,
    "",
  ]),
];

const readmeText = `${mdLines.join("\n").trimEnd()}\n`;

// 5. Cross-report consistency check (fail-closed)
const consistency = validateAuditConsistency({
  stateMachines,
  portInventory,
  serviceLayerGraph,
  businessCallChains,
  responsibilityOverlaps,
  readmeText,
});
if (!consistency.ok) {
  console.error("Cross-report consistency validation failed:");
  for (const err of consistency.errors) console.error(`  - ${err}`);
  process.exit(1);
}

// 6. Write all 6 artifacts atomically
writeFileSync(
  join(outDir, "state-machines.json"),
  `${JSON.stringify(stateMachines, null, 2)}\n`,
);
writeFileSync(
  join(outDir, "port-inventory.json"),
  `${JSON.stringify(portInventory, null, 2)}\n`,
);
writeFileSync(
  join(outDir, "service-layer-graph.json"),
  `${JSON.stringify(serviceLayerGraph, null, 2)}\n`,
);
writeFileSync(
  join(outDir, "business-call-chains.json"),
  `${JSON.stringify(businessCallChains, null, 2)}\n`,
);
writeFileSync(
  join(outDir, "responsibility-overlaps.json"),
  `${JSON.stringify(responsibilityOverlaps, null, 2)}\n`,
);
writeFileSync(join(outDir, "README.md"), readmeText);

console.log(
  JSON.stringify(
    {
      ok: true,
      commit: auditMetadata.shortCommit,
      consistency: consistency.ok,
      stateMachines: stateMachines.summary.totalStateMachines,
      ports: portInventory.summary.totalPortsInPackagesPorts,
      layers: serviceLayerGraph.summary.totalDeclaredProdLayers,
      chains: businessCallChains.summary.totalChainsAnalyzed,
      findings: responsibilityOverlaps.summary.totalFindings,
    },
    null,
    2,
  ),
);
