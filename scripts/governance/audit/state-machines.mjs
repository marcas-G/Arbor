import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_EXCLUDED_PACKAGES,
  parseModuleAst,
  walkAst,
} from "../analyze-reachability-lib.mjs";

const isExcludedPkg = (filePath) =>
  DEFAULT_EXCLUDED_PACKAGES.some((prefix) => filePath.startsWith(`${prefix}/`));

export const STATE_MACHINE_SPECS = [
  {
    name: "Work",
    domainFile: "packages/domain/src/work.ts",
    stateTypeName: "WorkLifecycle",
    interfaceName: "Work",
    stateField: "lifecycle",
    sqlTable: "works",
  },
  {
    name: "Workspace",
    domainFile: "packages/domain/src/workspace.ts",
    stateTypeName: "WorkspaceLifecycle",
    interfaceName: "Workspace",
    stateField: "lifecycle",
    sqlTable: "workspaces",
  },
  {
    name: "Execution",
    domainFile: "packages/domain/src/execution.ts",
    stateTypeName: "ExecutionState",
    interfaceName: "Execution",
    stateField: "state",
    sqlTable: "executions",
  },
  {
    name: "AgentLoopStep",
    domainFile: "packages/ports/src/agent-loop-step.ts",
    stateTypeName: "AgentLoopStepState",
    interfaceName: "AgentLoopStepRecord",
    stateField: "state",
    sqlTable: "agent_loop_steps",
  },
  {
    name: "Verification",
    domainFile: "packages/domain/src/verification.ts",
    stateTypeName: "VerificationState",
    interfaceName: "Verification",
    stateField: "status",
    sqlTable: "verifications",
  },
  {
    name: "ExecutableApproval",
    domainFile: "packages/ports/src/executable-approval.ts",
    stateTypeName: "ExecutableApprovalState",
    interfaceName: "ExecutableApprovalRecord",
    stateField: "state",
    sqlTable: "action_approvals",
  },
  {
    name: "ControlApproval",
    domainFile: "packages/ports/src/control-approval.ts",
    stateTypeName: "ControlApprovalState",
    interfaceName: "ControlApprovalRecord",
    stateField: "state",
    sqlTable: "control_action_approvals",
  },
  {
    name: "WorkBlocker",
    domainFile: "packages/domain/src/blocker.ts",
    stateTypeName: "WorkBlockerState",
    interfaceName: "WorkBlocker",
    stateField: "state",
    sqlTable: "work_blockers",
  },
  {
    name: "Dependency",
    domainFile: "packages/domain/src/dependency.ts",
    stateTypeName: "DependencyLifecycle",
    interfaceName: "Dependency",
    stateField: "state",
    sqlTable: "dependencies",
  },
  {
    name: "ConversationResponseJob",
    domainFile: "packages/ports/src/conversation-response.ts",
    stateTypeName: "ConversationResponseJobState",
    interfaceName: "ConversationResponseJob",
    stateField: "state",
    sqlTable: "conversation_response_jobs",
  },
];

function collectStringLiteralsFromTypeNode(typeNode, out) {
  if (!typeNode) return;
  if (typeNode.type === "TSUnionType") {
    for (const t of typeNode.types) collectStringLiteralsFromTypeNode(t, out);
  } else if (
    typeNode.type === "TSLiteralType" &&
    typeNode.literal?.type === "StringLiteral"
  ) {
    out.push(typeNode.literal.value);
  } else if (typeNode.type === "TSTypeLiteral") {
    for (const m of typeNode.members) {
      if (
        m.type === "TSPropertySignature" &&
        (m.key?.name === "status" ||
          m.key?.name === "_tag" ||
          m.key?.name === "state" ||
          m.key?.name === "lifecycle")
      ) {
        collectStringLiteralsFromTypeNode(
          m.typeAnnotation?.typeAnnotation,
          out,
        );
      }
    }
  }
}

export function extractStateDefinitionFromSource(source, filePath, spec) {
  const { ast } = parseModuleAst(source, filePath);
  const states = [];
  const transitions = [];
  let definitionLine = null;

  for (const stmt of ast.program.body) {
    if (stmt.type !== "ExportNamedDeclaration" || !stmt.declaration) continue;
    const decl = stmt.declaration;

    // 1. Named type alias (e.g. export type WorkLifecycle = "Open" | "Completed" | "Cancelled")
    if (
      decl.type === "TSTypeAliasDeclaration" &&
      decl.id.name === spec.stateTypeName
    ) {
      definitionLine = decl.loc?.start.line ?? null;
      collectStringLiteralsFromTypeNode(decl.typeAnnotation, states);
    }

    // 2. Inline property on interface (e.g. export interface WorkBlocker { readonly state: "Open" | "Resolved" | ... })
    if (
      decl.type === "TSInterfaceDeclaration" &&
      decl.id.name === spec.interfaceName &&
      states.length === 0
    ) {
      for (const member of decl.body.body) {
        if (
          member.type === "TSPropertySignature" &&
          member.key?.name === spec.stateField
        ) {
          definitionLine = member.loc?.start.line ?? null;
          collectStringLiteralsFromTypeNode(
            member.typeAnnotation?.typeAnnotation,
            states,
          );
        }
      }
    }

    // 3. Schema.Literals / const array OR transition functions
    if (decl.type === "VariableDeclaration") {
      for (const d of decl.declarations) {
        if (d.id?.type !== "Identifier") continue;
        const n = d.id.name;
        if (n === spec.stateTypeName && states.length === 0) {
          definitionLine = d.loc?.start.line ?? null;
          walkAst(d.init, (node) => {
            if (node.type === "StringLiteral") states.push(node.value);
          });
        } else if (
          d.init &&
          (d.init.type === "ArrowFunctionExpression" ||
            d.init.type === "FunctionExpression")
        ) {
          const info = inspectTransitionFunction(
            n,
            d.init,
            filePath,
            d.loc?.start.line ?? null,
            spec.stateField,
          );
          if (info) transitions.push(info);
        }
      }
    }
    if (decl.type === "FunctionDeclaration" && decl.id) {
      const info = inspectTransitionFunction(
        decl.id.name,
        decl,
        filePath,
        decl.loc?.start.line ?? null,
        spec.stateField,
      );
      if (info) transitions.push(info);
    }
  }

  return {
    states: [...new Set(states)],
    definitionLine,
    transitions,
  };
}

function inspectTransitionFunction(name, fnNode, filePath, line, stateField) {
  const writtenStates = new Set();
  const guardedStates = new Set();
  let hasDynamicStateWrite = false;

  walkAst(fnNode, (node) => {
    // Object literal property assignment: { state: "Completed" } or { lifecycle: "Open" } or { status: "Passed" }
    if (
      node.type === "ObjectProperty" &&
      node.key?.type === "Identifier" &&
      (node.key.name === stateField ||
        node.key.name === "state" ||
        node.key.name === "status" ||
        node.key.name === "lifecycle")
    ) {
      if (node.value?.type === "StringLiteral") {
        writtenStates.add(node.value.value);
      } else if (
        node.value?.type === "TSAsExpression" &&
        node.value.expression?.type === "StringLiteral"
      ) {
        writtenStates.add(node.value.expression.value);
      } else if (node.value?.type === "Identifier") {
        hasDynamicStateWrite = true;
      }
    }
    // Guard checks: x.lifecycle !== "Open", x.state === "Pending"
    if (
      node.type === "BinaryExpression" &&
      (node.operator === "===" || node.operator === "!==")
    ) {
      const left = node.left;
      const right = node.right;
      if (
        left?.type === "MemberExpression" &&
        (left.property?.name === stateField ||
          left.property?.name === "state" ||
          left.property?.name === "status" ||
          left.property?.name === "lifecycle") &&
        right?.type === "StringLiteral"
      ) {
        guardedStates.add(right.value);
      }
    }
  });

  if (writtenStates.size === 0 && guardedStates.size === 0) return null;
  return {
    name,
    file: filePath,
    line,
    guardedStates: [...guardedStates].sort(),
    writtenStates: [...writtenStates].sort(),
    hasDynamicStateWrite,
  };
}

export function extractStateMachines({ rootDir, trackedFiles, reachability }) {
  const { prodFileReachable } = reachability._internal;
  const prodSrcFiles = trackedFiles.filter(
    (f) =>
      /^(?:packages|adapters|apps)\/[^/]+\/src\/.+\.(?:ts|tsx)$/u.test(f) &&
      !f.endsWith(".d.ts") &&
      !isExcludedPkg(f),
  );
  const fileText = new Map();
  for (const f of prodSrcFiles) {
    fileText.set(f, readFileSync(join(rootDir, f), "utf8"));
  }

  const allMachineNames = STATE_MACHINE_SPECS.map((s) => s.name);

  const machines = STATE_MACHINE_SPECS.map((spec) => {
    const src = fileText.get(spec.domainFile);
    if (!src) {
      throw new Error(
        `State machine source file missing (fail-closed): ${spec.domainFile}`,
      );
    }
    const { states, definitionLine, transitions } =
      extractStateDefinitionFromSource(src, spec.domainFile, spec);

    // SQL writers across production-reachable files (excluding historical migrations & DR drills from runtime writers)
    const allSqlWriters = [];
    const runtimeSqlWriters = [];
    const sqlWriteStates = new Set();
    let hasDynamicSqlStateWrite = false;
    const sqlWriteRe = new RegExp(
      `(?:UPDATE|INSERT\\s+(?:OR\\s+\\w+\\s+)?INTO)\\s+${spec.sqlTable}\\b`,
      "iu",
    );

    for (const [f, txt] of fileText) {
      if (!sqlWriteRe.test(txt)) continue;
      allSqlWriters.push(f);
      const isMigrationOrDrill =
        f.includes("/migrations/") || f.includes("restore-drill");
      if (!isMigrationOrDrill && prodFileReachable.has(f)) {
        runtimeSqlWriters.push(f);
      }
      // Check explicit state literals written in SQL strings or bindings in this writer file
      for (const st of states) {
        const sqlAssignRe = new RegExp(
          `(?:${spec.stateField}|state|status|lifecycle)\\s*=\\s*['"]${st}['"]`,
          "u",
        );
        if (sqlAssignRe.test(txt)) sqlWriteStates.add(st);
      }
      if (
        new RegExp(
          `(?:${spec.stateField}|state|status|lifecycle)\\s*=\\s*\\$\\{`,
          "u",
        ).test(txt)
      ) {
        hasDynamicSqlStateWrite = true;
      }
    }

    // Production-reachable object-property state writes (NOT bare string mentions!)
    const prodConstructedStates = new Set([...sqlWriteStates]);
    let hasDynamicProdStateWrite = hasDynamicSqlStateWrite;
    const prodWriterFiles = new Set(runtimeSqlWriters);
    const crossMachineDeps = new Set();

    const propWritePatterns = states.map((st) => ({
      state: st,
      re: new RegExp(
        `(?:${spec.stateField}|state|status|lifecycle)\\s*:\\s*["']${st}["']`,
        "u",
      ),
    }));

    for (const [f, txt] of fileText) {
      if (!prodFileReachable.has(f)) continue;
      const mentionsThisMachine =
        f === spec.domainFile ||
        txt.includes(spec.interfaceName) ||
        txt.includes(spec.stateTypeName) ||
        txt.includes(spec.sqlTable);
      if (!mentionsThisMachine) continue;

      let writesHere = false;
      for (const { state, re } of propWritePatterns) {
        if (re.test(txt)) {
          prodConstructedStates.add(state);
          writesHere = true;
        }
      }
      if (writesHere) {
        prodWriterFiles.add(f);
        for (const other of allMachineNames) {
          if (other !== spec.name && txt.includes(`${other}Repository`)) {
            crossMachineDeps.add(other);
          }
        }
      }
    }

    for (const t of transitions) {
      for (const s of t.writtenStates) prodConstructedStates.add(s);
      if (t.hasDynamicStateWrite) hasDynamicProdStateWrite = true;
    }

    // Infer initial states & terminal states from transition structure
    const initialStates = [
      ...new Set(
        transitions
          .filter((t) =>
            /^(?:create|declare|open|start|enqueue|record|make|new)/iu.test(
              t.name,
            ),
          )
          .flatMap((t) => t.writtenStates),
      ),
    ];
    const outgoingFrom = new Set(transitions.flatMap((t) => t.guardedStates));
    const terminalStates =
      transitions.length > 0
        ? states.filter(
            (s) => !outgoingFrom.has(s) && !initialStates.includes(s),
          )
        : [];

    // Strict 3-valued state reachability: Reachable | Unreachable | Unknown
    // Explicit state writes ONLY prove write evidence (writeEvidenceStates), NOT reachability!
    // Only judge Reachable / Unreachable when a complete domain transition graph is statically extracted;
    // otherwise mark Unknown. Never recommend deleting states from static analysis alone.
    const hasCompleteTransitionModel =
      transitions.length > 0 &&
      initialStates.length > 0 &&
      !hasDynamicProdStateWrite &&
      transitions.every(
        (t) =>
          t.writtenStates.length > 0 &&
          (t.guardedStates.length > 0 ||
            /^(?:create|declare|open|start|enqueue|record|make|new)/iu.test(
              t.name,
            )),
      );

    const bfsReachable = new Set();
    if (hasCompleteTransitionModel) {
      const queue = [...initialStates];
      while (queue.length > 0) {
        const cur = queue.pop();
        if (bfsReachable.has(cur)) continue;
        bfsReachable.add(cur);
        for (const t of transitions) {
          if (t.guardedStates.includes(cur)) {
            for (const nxt of t.writtenStates) {
              if (!bfsReachable.has(nxt)) queue.push(nxt);
            }
          }
        }
      }
    }

    const writeEvidenceStates = [...prodConstructedStates].sort();
    const stateReachability = {};
    for (const st of states) {
      if (hasCompleteTransitionModel) {
        if (bfsReachable.has(st)) {
          stateReachability[st] = "Reachable";
        } else if (!prodConstructedStates.has(st)) {
          stateReachability[st] = "Unreachable";
        } else {
          stateReachability[st] = "Unknown";
        }
      } else {
        stateReachability[st] = "Unknown";
      }
    }

    const reachableCount = Object.values(stateReachability).filter(
      (v) => v === "Reachable",
    ).length;
    const unreachableStates = Object.entries(stateReachability)
      .filter(([, v]) => v === "Unreachable")
      .map(([k]) => k);
    const unknownStates = Object.entries(stateReachability)
      .filter(([, v]) => v === "Unknown")
      .map(([k]) => k);

    return {
      name: spec.name,
      location: `${spec.domainFile}:${definitionLine ?? 1}`,
      stateTypeName: spec.stateTypeName,
      stateField: spec.stateField,
      sqlTable: spec.sqlTable,
      stateCount: states.length,
      states,
      initialStates,
      terminalStates,
      transitions,
      hasCompleteTransitionModel,
      writeEvidenceStates,
      sqlWriters: {
        runtime: runtimeSqlWriters.sort(),
        migrationsAndDrills: allSqlWriters
          .filter((f) => !runtimeSqlWriters.includes(f))
          .sort(),
      },
      prodWriterFiles: [...prodWriterFiles].sort(),
      singleRuntimePersistenceOwner: runtimeSqlWriters.length <= 1,
      crossMachineDependencies: [...crossMachineDeps].sort(),
      stateReachability,
      reachabilitySummary: {
        reachable: reachableCount,
        unreachable: unreachableStates.length,
        unknown: unknownStates.length,
        unreachableStates,
        unknownStates,
      },
    };
  });

  return {
    schema: "arbor/architecture-audit/state-machines/v2",
    summary: {
      totalStateMachines: machines.length,
      totalStates: machines.reduce((acc, m) => acc + m.stateCount, 0),
      totalUnreachableStates: machines.reduce(
        (acc, m) => acc + m.reachabilitySummary.unreachable,
        0,
      ),
      totalUnknownStates: machines.reduce(
        (acc, m) => acc + m.reachabilitySummary.unknown,
        0,
      ),
      multiRuntimeSqlOwnerMachines: machines
        .filter((m) => !m.singleRuntimePersistenceOwner)
        .map((m) => m.name),
    },
    methodology: {
      reachabilityRule:
        "3-valued logic (Reachable / Unreachable / Unknown). Reachable requires an explicit property/SQL write of the state literal in a production-reachable module or domain transition; Unknown is assigned when dynamic/parameterized writes prevent static proof; bare string mentions in comparisons or comments are NEVER used as proof of reachability.",
    },
    stateMachines: machines,
  };
}

// ============================================================================
// 2. PORT INVENTORY EXTRACTOR (Method-level consumer matrix & cohesion)
// ============================================================================
