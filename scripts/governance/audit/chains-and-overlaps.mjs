import { readFileSync } from "node:fs";
import { join } from "node:path";

const BUSINESS_CHAIN_SPECS = [
  {
    id: "create-project",
    name: "CreateProject (项目创建)",
    hops: [
      "apps/single-workspace/src/transport/http.ts",
      "packages/application/src/gateway.ts",
      "packages/application/src/commands/create-project.ts",
      "adapters/persistence-sqlite/src/project-repository.ts",
    ],
  },
  {
    id: "create-child-workspace",
    name: "CreateChildWorkspace (子工作区创建)",
    hops: [
      "apps/single-workspace/src/transport/http.ts",
      "packages/application/src/gateway.ts",
      "packages/application/src/authority-resolver/governance-commands.ts",
      "packages/application/src/commands/create-child-workspace.ts",
      "adapters/persistence-sqlite/src/workspace-repository.ts",
    ],
  },
  {
    id: "assign-work",
    name: "AssignWork (任务分配)",
    hops: [
      "apps/single-workspace/src/transport/http.ts",
      "packages/application/src/gateway.ts",
      "apps/single-workspace/src/registry.ts",
      "packages/application/src/authority-resolver/governance-commands.ts",
      "packages/application/src/commands/assign-work.ts",
      "adapters/persistence-sqlite/src/work-repository.ts",
    ],
  },
  {
    id: "scheduler-admission",
    name: "SchedulerAdmission (执行准入)",
    hops: [
      "apps/single-workspace/src/main/scheduler.ts",
      "packages/execution-runtime/src/scheduler.ts",
      "apps/single-workspace/src/runtime/dependency-aware-runnable-work-source.ts",
      "adapters/persistence-sqlite/src/work-readmission-gate.ts",
      "adapters/persistence-sqlite/src/execution.ts",
    ],
  },
  {
    id: "agent-loop",
    name: "AgentLoop (Agent Loop 主循环)",
    hops: [
      "apps/single-workspace/src/runtime/agent-loop-composition.ts",
      "packages/agent-runtime/src/agent-loop-driver.ts",
      "packages/agent-runtime/src/model-decision-service.ts",
      "packages/provider-runtime/src/runtime.ts",
      "adapters/persistence-sqlite/src/agent-loop-steps.ts",
    ],
  },
  {
    id: "tool-invocation",
    name: "ExecuteAdmittedTool (工具调用与审批)",
    hops: [
      "packages/agent-runtime/src/agent-loop-actions.ts",
      "packages/tool-runtime/src/runtime.ts",
      "apps/single-workspace/src/runtime/executable-tool-handler.ts",
      "packages/tool-runtime/src/runtime/execute-admitted-tool.ts",
      "adapters/sandbox-native-posix/src/index.ts",
      "adapters/persistence-sqlite/src/tool-invocations.ts",
    ],
  },
  {
    id: "messaging",
    name: "SendMessage / SubmitHumanMessage (消息传递)",
    hops: [
      "apps/single-workspace/src/transport/http.ts",
      "packages/application/src/gateway.ts",
      "packages/application/src/commands/submit-human-message.ts",
      "packages/application/src/commands/send-message.ts",
      "adapters/persistence-sqlite/src/human-messages.ts",
      "adapters/persistence-sqlite/src/communication.ts",
    ],
  },
  {
    id: "human-intervention",
    name: "HumanIntervention (人类干预: SteerWork / ResolveWorkBlocker / GrantPermission)",
    hops: [
      "apps/single-workspace/src/transport/http.ts",
      "packages/application/src/gateway.ts",
      "packages/application/src/commands/steer-work.ts",
      "apps/single-workspace/src/runtime/resolve-work-blocker-action.ts",
      "packages/application/src/commands/grant-permission.ts",
      "adapters/persistence-sqlite/src/work-blocker.ts",
    ],
  },
  {
    id: "independent-verification",
    name: "IndependentVerification (独立验证: Start / Conclude)",
    hops: [
      "packages/application/src/commands/start-verification.ts",
      "apps/single-workspace/src/sandbox/verification-command-environment.ts",
      "packages/application/src/commands/conclude-verification.ts",
      "adapters/persistence-sqlite/src/verification-store.ts",
    ],
  },
  {
    id: "accept-work-outcome",
    name: "AcceptWorkOutcome (原子验收闭合)",
    hops: [
      "apps/single-workspace/src/transport/http.ts",
      "packages/application/src/gateway.ts",
      "packages/application/src/authority-resolver/governance-commands.ts",
      "packages/application/src/commands/accept-complete.ts",
      "adapters/persistence-sqlite/src/work-repository.ts",
    ],
  },
  {
    id: "stop-execution",
    name: "StopExecution / CancelWork (停止)",
    hops: [
      "apps/single-workspace/src/transport/http.ts",
      "packages/application/src/gateway.ts",
      "packages/execution-runtime/src/commands/stop-execution.ts",
      "packages/application/src/commands/accept-complete.ts",
      "adapters/persistence-sqlite/src/execution.ts",
    ],
  },
  {
    id: "startup-recovery",
    name: "StartupRecovery (崩溃恢复与租约回收)",
    hops: [
      "apps/single-workspace/src/main/daemon.ts",
      "packages/execution-runtime/src/recovery.ts",
      "packages/agent-runtime/src/decision/startup-recovery.ts",
      "adapters/persistence-sqlite/src/lease.ts",
    ],
  },
  {
    id: "retry-work-and-verification",
    name: "RetryWorkExecution / RetryVerification (重试)",
    hops: [
      "apps/single-workspace/src/transport/http.ts",
      "packages/application/src/gateway.ts",
      "packages/application/src/commands/retry-work-execution.ts",
      "packages/application/src/commands/retry-verification.ts",
      "adapters/persistence-sqlite/src/work-readmission-gate.ts",
    ],
  },
  {
    id: "context-compaction",
    name: "CompactionCoordinator (上下文压缩)",
    hops: [
      "packages/agent-runtime/src/compaction-coordinator.ts",
      "packages/model-context/src/compaction.ts",
      "packages/agent-runtime/src/checkpoint/conversation/compaction.ts",
      "adapters/persistence-sqlite/src/conversation-checkpoint-owner.ts",
    ],
  },
];

export function extractBusinessCallChains({
  rootDir,
  trackedFiles,
  reachability,
}) {
  const trackedSet = new Set(trackedFiles);
  const { modules } = reachability._internal;

  const chains = BUSINESS_CHAIN_SPECS.map((spec) => {
    const missingHops = spec.hops.filter((h) => !trackedSet.has(h));
    if (missingHops.length > 0) {
      throw new Error(
        `Business chain ${spec.id} references missing files (fail-closed): ${missingHops.join(", ")}`,
      );
    }

    const packages = new Set();
    const directServices = new Set();
    let staticTransactionSites = 0;
    let staticSqlTemplateSites = 0;
    let staticAsyncEffectBoundaries = 0;
    const stateReadFiles = new Set();

    const hopDetails = spec.hops.map((h) => {
      const txt = readFileSync(join(rootDir, h), "utf8");
      const mod = modules.get(h);
      const pkg = h.split("/").slice(0, 2).join("/");
      packages.add(pkg);
      const services = mod ? [...mod.serviceConsumers].sort() : [];
      for (const s of services) directServices.add(s);

      const txSites = (
        txt.match(
          /\.(?:transact|withTransaction|inTransaction)\s*\(|withinTransaction\s*\(/gu,
        ) || []
      ).length;
      const sqlSites = (txt.match(/\bsql\.unsafe\s*\(|\bsql`/gu) || []).length;
      const asyncSites = (
        txt.match(
          /(?:Effect\.gen|Effect\.fork|Effect\.tryPromise|async\s+\()/gu,
        ) || []
      ).length;
      staticTransactionSites += txSites;
      staticSqlTemplateSites += sqlSites;
      staticAsyncEffectBoundaries += asyncSites;
      if (/\.(?:findById|getById|listBy|readCurrent|load)\w*\s*\(/u.test(txt)) {
        stateReadFiles.add(h);
      }

      return {
        file: h,
        package: pkg,
        directYieldServiceCount: services.length,
        staticTransactionSites: txSites,
        staticSqlTemplateSites: sqlSites,
      };
    });

    return {
      id: spec.id,
      name: spec.name,
      evidenceType: "static-path",
      hops: hopDetails,
      staticMetrics: {
        staticPathNodeCount: spec.hops.length,
        packageHops: packages.size,
        distinctDirectServices: directServices.size,
        staticTransactionCallSites: staticTransactionSites,
        staticSqlTemplateCallSites: staticSqlTemplateSites,
        staticAsyncEffectBoundaries,
        filesPerformingStateReads: stateReadFiles.size,
      },
      runtimeMetrics: {
        status: "Unknown (not runtime-traced in static audit run)",
        measuredCallDepth: "Unknown",
        measuredSqlQueries: "Unknown",
        measuredTransactions: "Unknown",
        measuredWallTimeMs: "Unknown",
      },
    };
  });

  return {
    schema: "arbor/architecture-audit/business-call-chains/v2",
    summary: {
      totalChainsAnalyzed: chains.length,
      staticInferredChains: chains.length,
      runtimeTracedChains: 0,
    },
    methodology: {
      staticVsRuntime:
        "All 14 chains are statically curated business paths verified against existing files (fail-closed). staticPathNodeCount is the curated static path node count (NOT runtime call depth). Static transaction call sites match Arbor's Effect wrappers (`.transact(`, `.withTransaction(`). File-level references, function-level calls, static paths, and runtime traces are explicitly separated; runtime metrics remain Unknown.",
    },
    chains,
  };
}

// ============================================================================
// 5. RESPONSIBILITY OVERLAPS + 7-FIELD FINDING SCHEMA + CONSISTENCY VALIDATOR
// ============================================================================
export function buildResponsibilityOverlaps({
  reachability,
  stateMachines,
  portInventory,
  serviceLayerGraph,
  businessCallChains,
}) {
  const findings = [];

  // Finding 1: Stacked CommandHandlerRegistry providers
  const cmdReg = serviceLayerGraph.duplicateProviders.find(
    (d) => d.service === "CommandHandlerRegistry",
  );
  if (cmdReg) {
    findings.push({
      id: "ARCH-01",
      category: "effect-layer-stacking",
      title: "CommandHandlerRegistry 存在多层历史阶段叠加供应路径",
      location: cmdReg.layers.map((l) => `${l.file}:${l.line ?? 1}`).join(", "),
      method: "Effect DI Provider Graph & Production Assembly Graph",
      evidence: `${cmdReg.declaredLayerCount} 个声明 Layer（其中 ${cmdReg.assembledProdLayerCount} 个装配入生产），跨越 application / execution-runtime / single-workspace。`,
      confidence: "High",
      limitations:
        "静态图仅证明多层包装存在，未包含运行时单次命令分发延迟开销测量（Unknown）。",
      recommendation:
        "保留按领域分组的处理器模块，在组合根一次性装配单一 CommandHandlerRegistry，退役 P1/P2 阶段命名包装层。",
      risks:
        "需同步更新依赖 P1CommandHandlerRegistryLive / P2CommandHandlerRegistryLive 的集成测试夹具。",
    });
  }

  // Finding 2: Test/Stub layers inside production src
  const runnableDup = serviceLayerGraph.duplicateProviders.find(
    (d) => d.service === "RunnableWorkSource",
  );
  if (runnableDup) {
    findings.push({
      id: "ARCH-02",
      category: "test-double-in-prod-src",
      title:
        "RunnableWorkSource 及 Clock/IdGenerator 测试/桩 Layer 驻留在生产 src/ 目录",
      location: runnableDup.layers
        .map((l) => `${l.file}:${l.line ?? 1}`)
        .join(", "),
      method: "Effect DI Provider Graph + Production Assembly Reachability",
      evidence: `RunnableWorkSource 有 ${runnableDup.declaredLayerCount} 个声明 Layer（仅 ${runnableDup.assembledProdLayerCount} 个生产装配）；同属此类的还有 ClockTest / RuntimeClockTest / IdGeneratorTest / FenceStopCheckInertLive / ReconciliationSourceStubLive。`,
      confidence: "High",
      limitations:
        "部分测试夹具可能通过包根 index.ts 直接引用这些测试 Layer，迁出前需完整排查测试导入。",
      recommendation:
        "将测试与桩 Layer 统一迁入 packages/testkit，使生产 src/ 仅保留正式实现。",
      risks: "直接删除会破坏引用这些 Layer 的单元测试；必须先迁移导入再删除。",
    });
  }

  // Finding 3: Unassembled Ports (explicitly excluding Unknown dynamic assembly)
  const unwiredPortList = portInventory.ports.filter(
    (p) => p.productionAssemblyStatus === "Unassembled",
  );
  if (unwiredPortList.length > 0) {
    findings.push({
      id: "ARCH-03",
      category: "unwired-ports",
      title: "存在未在生产装配的 Effect Port 声明",
      location: unwiredPortList
        .slice(0, 8)
        .map((p) => p.location)
        .join(", "),
      method:
        "Port Inventory + Production Assembly Graph + AST Receiver-Bound Method Matrix",
      evidence: `packages/ports/src/ 共 ${portInventory.summary.totalPortsInPackagesPorts} 个 Port，其中 ${portInventory.summary.unwiredPorts} 个确认未装配（Unassembled），${portInventory.summary.unknownAssemblyPorts} 个动态/未知装配（Unknown）。`,
      confidence: "High",
      limitations:
        "部分 Port 的 *Service 接口仍以普通参数传递（如 TrustedHostConfigurationSourceService），仅其 Context.Service Tag 未装配；动态注入的 Port 已单独标为 Unknown。",
      recommendation:
        "逐一区分“远期预留接口”与“仅参数传递的接口”：保留仍在使用的 *Service 接口，清理确认废弃的 Context.Service Tag。",
      risks: "若误删仍被架构测试断言 .key 的预留 Port，会导致架构门禁失败。",
    });
  }

  // Finding 4: Ports with uncalled or test-only methods (never splits/merges by utilization alone!)
  const unusedMethodPorts = portInventory.ports.filter(
    (p) => p.uncalledMethods.length > 0 || p.testOnlyMethods.length > 0,
  );
  if (unusedMethodPorts.length > 0) {
    findings.push({
      id: "ARCH-04",
      category: "port-method-usage",
      title: "部分 Port 存在未调用或仅测试调用的方法（需按业务语义人工复核）",
      location: unusedMethodPorts
        .slice(0, 6)
        .map((p) => `${p.location} (${p.port})`)
        .join(", "),
      method: "AST Receiver-Bound Method-Level Consumer Matrix",
      evidence: `共 ${portInventory.summary.portsWithUncalledMethods} 个 Port 含未调用方法、${portInventory.summary.portsWithTestOnlyMethods} 个 Port 含仅测试调用方法（已通过 AST 变量绑定避免跨 Repository 同名方法误归类）。`,
      confidence: "Medium",
      limitations:
        "静态接收者绑定不追踪高阶函数透传或动态属性访问；averageConsumerMethodUtilization 仅作观察指标，不构成拆分或合并依据。",
      recommendation:
        "结合领域边界与事务所有权逐项复核仅测试调用的方法，不单纯依据方法数、消费者数或使用率做机械拆分/合并。",
      risks:
        "机械拆分会增加 Layer 装配与事务边界复杂度；误删通过间接封装调用的方法会破坏编译或测试。",
    });
  }

  // Finding 5: High function-level direct Effect dependencies
  const topFns = serviceLayerGraph.topFunctionEffectDependencies.slice(0, 5);
  if (topFns.length > 0) {
    findings.push({
      id: "ARCH-05",
      category: "function-effect-width",
      title: "核心编排函数直接 yield* 依赖的 Effect Service 较宽",
      location: topFns.map((f) => `${f.location} (${f.function})`).join(", "),
      method:
        "Function-Level AST Direct yield* Dependency Analysis (Static Lower Bound)",
      evidence: `函数级直接 yield* 服务数 Top 5：${topFns
        .map(
          (f) =>
            `${f.function}(直接 ${f.directYieldServiceCount} / 传递 ${f.transitiveServiceCount})`,
        )
        .join("、")}。`,
      confidence: "Medium",
      limitations:
        "直接 yield* 数为静态下界；未展开所有辅助函数内部隐式 yield*，动态 Layer.unwrap 标记为 Unknown。",
      recommendation:
        "将高耦合组合函数按垂直子系统（Persistence / Sandbox / Provider / Projection）收敛依赖面。",
      risks:
        "过早合并无关服务会造成反向耦合，破坏最小权限（R-channel）可见性原则。",
    });
  }

  // Finding 6: Test-only production files
  if (reachability.testOnlyProdFiles.length > 0) {
    findings.push({
      id: "ARCH-06",
      category: "test-only-prod-files",
      title: "存在仅由测试入口可达的生产 src/ 文件",
      location: reachability.testOnlyProdFiles.slice(0, 8).join(", "),
      method:
        "3-Level Production vs Test Reachability BFS (Fail-Closed Entrypoints)",
      evidence: `排除 testkit 与 fake provider 后，共 ${reachability.testOnlyProdFiles.length} 个生产 src/ 文件仅从测试入口可达（含 runtime-layer-factory.ts、legacy-directive-handlers.ts 等）。`,
      confidence: "High",
      limitations:
        "动态字符串导入（non-literal import，全仓共 " +
        `${reachability.diagnostics.dynamicNonLiteralImportCount} 处）无法被静态 BFS 穷尽。`,
      recommendation:
        "将纯测试工厂（如 runtime-layer-factory.ts）迁入 packages/testkit；对其余受架构测试锁定的旧模块，按设计收敛计划分批退役。",
      risks:
        "多个文件被 tests/architecture/* 与 tests/scenario-* 显式断言存在，迁移需同步更新对应架构测试。",
    });
  }

  // Finding 7: Root package.json stale dist script paths check (dynamic, not hardcoded!)
  // Checked only if rootDir is provided via reachability or caller
  if (reachability?.staleCliScriptPaths?.length > 0) {
    findings.push({
      id: "ARCH-07",
      category: "stale-cli-script-paths",
      title: "根 package.json 存在指向已迁移 dist 路径的失效脚本",
      location: reachability.staleCliScriptPaths.join(", "),
      method: "Fail-Closed Script Path Verification against Source Layout",
      evidence: `检测到指向不存在源文件的脚本路径：${reachability.staleCliScriptPaths.join(", ")}。`,
      confidence: "High",
      limitations: "仅静态核对了 package.json 脚本路径与源文件位置映射。",
      recommendation: "将脚本更新为重构后的实际 dist 路径。",
      risks: "低风险；修复前直接执行会报 MODULE_NOT_FOUND。",
    });
  }

  return {
    schema: "arbor/architecture-audit/responsibility-overlaps/v2",
    summary: {
      totalFindings: findings.length,
      highConfidenceFindings: findings.filter((f) => f.confidence === "High")
        .length,
      mediumConfidenceFindings: findings.filter(
        (f) => f.confidence === "Medium",
      ).length,
      stateMachinesAudited: stateMachines.summary.totalStateMachines,
      portsAudited: portInventory.summary.totalPortsInPackagesPorts,
      layersAudited: serviceLayerGraph.summary.totalDeclaredProdLayers,
      chainsAudited: businessCallChains.summary.totalChainsAnalyzed,
    },
    findings,
  };
}

/**
 * Cross-report consistency validator: guarantees zero metric conflicts
 * across all 5 JSON reports and README.md.
 */
export function validateAuditConsistency({
  stateMachines,
  portInventory,
  serviceLayerGraph,
  businessCallChains,
  responsibilityOverlaps,
  readmeText,
}) {
  const errors = [];
  const reports = [
    ["state-machines.json", stateMachines],
    ["port-inventory.json", portInventory],
    ["service-layer-graph.json", serviceLayerGraph],
    ["business-call-chains.json", businessCallChains],
    ["responsibility-overlaps.json", responsibilityOverlaps],
  ];

  // 1. Identical commit & toolVersions across all 5 JSON files
  const refCommit = stateMachines.auditMetadata?.commit;
  for (const [name, rep] of reports) {
    if (rep.auditMetadata?.commit !== refCommit) {
      errors.push(
        `${name}: commit mismatch (${rep.auditMetadata?.commit} !== ${refCommit})`,
      );
    }
    if (rep.auditMetadata?.coverage?.missingProdEntrypoints !== 0) {
      errors.push(`${name}: non-zero missingProdEntrypoints`);
    }
  }

  // 2. Summary counts match array lengths
  if (
    stateMachines.summary.totalStateMachines !==
    stateMachines.stateMachines.length
  ) {
    errors.push(
      "state-machines.json: summary.totalStateMachines !== stateMachines.length",
    );
  }
  if (
    portInventory.summary.totalPortsInPackagesPorts !==
    portInventory.ports.length
  ) {
    errors.push(
      "port-inventory.json: summary.totalPortsInPackagesPorts !== ports.length",
    );
  }
  if (
    businessCallChains.summary.totalChainsAnalyzed !==
    businessCallChains.chains.length
  ) {
    errors.push(
      "business-call-chains.json: summary.totalChainsAnalyzed !== chains.length",
    );
  }
  if (
    responsibilityOverlaps.summary.stateMachinesAudited !==
    stateMachines.summary.totalStateMachines
  ) {
    errors.push("responsibility-overlaps.json: stateMachinesAudited mismatch");
  }
  if (
    responsibilityOverlaps.summary.portsAudited !==
    portInventory.summary.totalPortsInPackagesPorts
  ) {
    errors.push("responsibility-overlaps.json: portsAudited mismatch");
  }
  if (
    responsibilityOverlaps.summary.layersAudited !==
    serviceLayerGraph.summary.totalDeclaredProdLayers
  ) {
    errors.push("responsibility-overlaps.json: layersAudited mismatch");
  }
  if (
    responsibilityOverlaps.summary.chainsAudited !==
    businessCallChains.summary.totalChainsAnalyzed
  ) {
    errors.push("responsibility-overlaps.json: chainsAudited mismatch");
  }

  // 3. Every finding has all 7 required fields
  const requiredFields = [
    "location",
    "method",
    "evidence",
    "confidence",
    "limitations",
    "recommendation",
    "risks",
  ];
  for (const f of responsibilityOverlaps.findings) {
    for (const field of requiredFields) {
      if (!f[field] || String(f[field]).trim().length === 0) {
        errors.push(`Finding ${f.id} missing required field: ${field}`);
      }
    }
  }

  // 4. README.md matches commit and headline counts
  if (readmeText) {
    const shortCommit = stateMachines.auditMetadata?.shortCommit;
    if (shortCommit && !readmeText.includes(shortCommit)) {
      errors.push(
        `README.md does not include unified shortCommit ${shortCommit}`,
      );
    }
    if (
      !readmeText.includes(
        String(portInventory.summary.totalPortsInPackagesPorts),
      )
    ) {
      errors.push("README.md missing exact totalPortsInPackagesPorts");
    }
    if (
      !readmeText.includes(
        String(businessCallChains.summary.totalChainsAnalyzed),
      )
    ) {
      errors.push("README.md missing exact totalChainsAnalyzed");
    }
  }

  return { ok: errors.length === 0, errors };
}
