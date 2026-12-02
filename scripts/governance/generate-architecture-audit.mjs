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
  `- **Git Commit**：\`${auditMetadata.commit}\`（分支 \`${auditMetadata.branch}\`，工作树 dirty=\`${auditMetadata.gitDirty}\`）`,
  `- **复现命令**：\`${auditMetadata.reproduceCommand}\``,
  `- **工具版本（实装）**：Node \`${auditMetadata.toolVersions.node}\` · TypeScript \`${auditMetadata.toolVersions.typescript}\` · \`@babel/parser\` \`${auditMetadata.toolVersions.babelParser}\` · \`rev-dep\` \`${auditMetadata.toolVersions.revDep}\` · \`ast-grep\` \`${auditMetadata.toolVersions.astGrep}\` · \`jscpd\` \`${auditMetadata.toolVersions.jscpd}\` · \`knip\` \`${auditMetadata.toolVersions.knip}\` · Biome \`${auditMetadata.toolVersions.biome}\``,
  `- **覆盖范围**：总追踪文件 \`${auditMetadata.coverage.totalTrackedFiles}\`，代码文件 \`${auditMetadata.coverage.totalCodeFiles}\`（已解析 \`${auditMetadata.coverage.parsedCodeFiles}\`），生产 \`src/\` 文件 \`${auditMetadata.coverage.totalProdSrcFiles}\`（生产文件级可达 \`${auditMetadata.coverage.prodFileReachableSrcFiles}\`），声明生产入口 \`${auditMetadata.coverage.declaredProdEntrypoints}\`（缺失 \`${auditMetadata.coverage.missingProdEntrypoints}\`，失败关闭）`,
  `- **诊断统计**：解析错误 \`${auditMetadata.diagnostics.parseErrorCount}\` · 未解析相对导入 \`${auditMetadata.diagnostics.unresolvedRelativeImportCount}\` · 动态非字面量 \`import()\` \`${auditMetadata.diagnostics.dynamicNonLiteralImportCount}\``,
  `- **结构化报告**：[\`state-machines.json\`](state-machines.json) · [\`port-inventory.json\`](port-inventory.json) · [\`service-layer-graph.json\`](service-layer-graph.json) · [\`business-call-chains.json\`](business-call-chains.json) · [\`responsibility-overlaps.json\`](responsibility-overlaps.json)`,
  "",
  "---",
  "",
  `## 一、状态机复杂度审阅（共 ${stateMachines.summary.totalStateMachines} 个状态机 / ${stateMachines.summary.totalStates} 个状态）`,
  "",
  `> 可达性采用三值逻辑（\`Reachable\` / \`Unreachable\` / \`Unknown\`）：显式状态写入仅证明存在写入证据（\`writeEvidenceStates\`），**仅当存在完整静态领域转换图时才判定 \`Reachable\` / \`Unreachable\`，否则一律标记 \`Unknown\`；禁止依据当前静态分析结果删除状态**。`,
  "",
  "| 状态机 | 定义位置 | 状态数 | 领域转换数 | 完整转换模型 | 写入证据数 | 运行时 SQL 写入文件 | 单一持久化所有者 | Reachable / Unreachable / Unknown |",
  "|---|---|---:|---:|---|---:|---:|---|---|",
  ...stateMachines.stateMachines.map(
    (m) =>
      `| **${m.name}** | \`${m.location}\` | ${m.stateCount} | ${m.transitions.length} | ${m.hasCompleteTransitionModel ? "是" : "否"} | ${m.writeEvidenceStates.length} | ${m.sqlWriters.runtime.length} | ${m.singleRuntimePersistenceOwner ? "是" : "否"} | ${m.reachabilitySummary.reachable} / ${m.reachabilitySummary.unreachable} / ${m.reachabilitySummary.unknown} |`,
  ),
  "",
  "---",
  "",
  `## 二、Port 接口复杂度审阅（\`packages/ports/src/\` 共 ${portInventory.summary.totalPortsInPackagesPorts} 个 Port）`,
  "",
  `- **生产已装配 Port**：${portInventory.summary.productionWiredPorts} · **动态/未知装配 Port（Unknown）**：${portInventory.summary.unknownAssemblyPorts} · **确认未装配 Port（Unassembled）**：${portInventory.summary.unwiredPorts}`,
  `- **含未调用方法 Port**：${portInventory.summary.portsWithUncalledMethods} · **含仅测试调用方法 Port**：${portInventory.summary.portsWithTestOnlyMethods}`,
  "",
  "> 注：方法级消费者矩阵基于 AST 接收者变量绑定（`const x = yield* Port` / 类型注解），避免不同 Repository 的同名方法交叉误归类。`averageConsumerMethodUtilization` 仅为描述性统计，**不作为拆分或合并 Port 的依据**。",
  "",
  "| Port | 方法数 | 生产消费者 | 声明 / 已装配 / Unknown | 装配状态 | 平均消费者方法使用率 | 未调用 / 仅测试方法 |",
  "|---|---:|---:|---|---|---:|---|",
  ...portInventory.ports
    .filter(
      (p) =>
        p.productionAssemblyStatus !== "Assembled" ||
        p.uncalledMethods.length > 0 ||
        p.testOnlyMethods.length > 0,
    )
    .slice(0, 20)
    .map(
      (p) =>
        `| \`${p.port}\` | ${p.methodCount} | ${p.prodRuntimeConsumerCount} | ${p.declaredImplementationCount} / ${p.productionAssembledImplementationCount} / ${p.unknownAssemblyImplementationCount} | \`${p.productionAssemblyStatus}\` | ${p.averageConsumerMethodUtilization ?? "N/A"} | ${p.uncalledMethods.length} / ${p.testOnlyMethods.length} |`,
    ),
  "",
  "---",
  "",
  `## 三、Effect Service / Layer 复杂度审阅（四图分离）`,
  "",
  `- **声明生产 Layer**：${serviceLayerGraph.summary.totalDeclaredProdLayers} · **生产实际装配 Layer（Assembled）**：${serviceLayerGraph.summary.assembledProdLayers} · **动态/未知装配 Layer（Unknown）**：${serviceLayerGraph.summary.unknownAssemblyLayers} · **未装配声明 Layer（Unassembled）**：${serviceLayerGraph.summary.unwiredDeclaredLayers}`,
  `- **服务依赖图节点数**：${serviceLayerGraph.summary.servicesInDependencyGraph} · **多供应路径服务数**：${serviceLayerGraph.summary.duplicateProviderServices} · **已分析 Effect 函数数**：${serviceLayerGraph.summary.analyzedEffectFunctions}`,
  "",
  "> 注：显式区分声明、导入、组合引用、生产装配与运行时实例化（仅被导入不视为已装配；无法静态解析的动态装配标为 `Unknown`）。函数级直接 `yield*` 服务数为静态下界，传递依赖数为静态近似值，**不以文件级符号引用数冒充精确 Effect R 通道宽度**。",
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
  `> 当前 ${businessCallChains.summary.staticInferredChains} 条链路为静态业务路径（全部节点文件经 fail-closed 存在性校验）；**静态业务路径节点数不等于实际运行时调用深度**。静态事务点匹配 Arbor 实际 Effect 事务封装（\`.transact(\` / \`.withTransaction(\`）；运行时 Trace 指标均明确标注为 \`Unknown\`。`,
  "",
  "| 业务链路 | 静态路径节点数 | 跨 Package | 直接 Service | 静态事务点 | 静态 SQL 模板点 | 异步/Effect 边界 | 运行时指标 |",
  "|---|---:|---:|---:|---:|---:|---:|---|",
  ...businessCallChains.chains.map(
    (c) =>
      `| ${c.name} | ${c.staticMetrics.staticPathNodeCount} | ${c.staticMetrics.packageHops} | ${c.staticMetrics.distinctDirectServices} | ${c.staticMetrics.staticTransactionCallSites} | ${c.staticMetrics.staticSqlTemplateCallSites} | ${c.staticMetrics.staticAsyncEffectBoundaries} | \`${c.runtimeMetrics.measuredSqlQueries}\` |`,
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

// 5. Cross-report consistency check (fail-closed, including path & evidence checks)
const consistency = validateAuditConsistency({
  stateMachines,
  portInventory,
  serviceLayerGraph,
  businessCallChains,
  responsibilityOverlaps,
  readmeText,
  trackedFiles,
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
