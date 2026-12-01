import { readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { parse } from "@babel/parser";

const root = resolve(import.meta.dirname, "../..");

export const MAX_NEW_FUNCTION_COMPLEXITY = 80;

const toPosix = (filePath) => String(filePath).split(sep).join("/");

const branchNodes = new Set(
  "IfStatement ForStatement ForInStatement ForOfStatement WhileStatement DoWhileStatement SwitchCase ConditionalExpression CatchClause LogicalExpression".split(
    " ",
  ),
);
const functionNodes = new Set(
  "FunctionDeclaration FunctionExpression ArrowFunctionExpression ObjectMethod ClassMethod ClassPrivateMethod".split(
    " ",
  ),
);
const skippedAstKeys = new Set(
  "loc start end extra tokens comments".split(" "),
);

const inferFunctionName = (node, parent) => {
  if (node.id?.name) return node.id.name;
  if (node.key?.name) return node.key.name;
  if (node.key?.id?.name) return `#${node.key.id.name}`;
  if (typeof node.key?.value === "string") return node.key.value;
  if (parent?.type === "VariableDeclarator" && parent.id?.name)
    return parent.id.name;
  if (parent?.type === "ObjectProperty") {
    const key = parent.key?.name ?? parent.key?.value;
    if (key !== undefined) return String(key);
  }
  if (parent?.type === "AssignmentExpression") {
    return parent.left?.property?.name ?? parent.left?.name ?? "<anonymous>";
  }
  if (parent?.type === "CallExpression" && parent.callee) {
    const callee = parent.callee;
    const name =
      callee.type === "MemberExpression"
        ? `${callee.object?.name ?? ""}.${callee.property?.name ?? ""}`
        : callee.name;
    if (name && name !== ".") return `<${name}>`;
  }
  return "<anonymous>";
};

export const analyzeSourceComplexity = (source, filePath) => {
  const ast = parse(source, {
    sourceType: "module",
    plugins: ["typescript", "jsx", "importMeta", "topLevelAwait"],
  });
  let complexity = 1;
  let branches = 0;
  let functions = 0;
  const functionDetails = [];
  const fnStack = [];
  const seen = new Set();
  const visit = (node, parent) => {
    if (!node || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    const isFn = functionNodes.has(node.type);
    if (isFn) {
      functions += 1;
      const startLine = node.loc?.start?.line ?? 1;
      const endLine = node.loc?.end?.line ?? startLine;
      const record = {
        file: filePath,
        name: inferFunctionName(node, parent),
        startLine,
        endLine,
        lines: endLine - startLine + 1,
        branches: 0,
        complexity: 1,
      };
      functionDetails.push(record);
      fnStack.push(record);
    }
    if (branchNodes.has(node.type)) {
      complexity += 1;
      branches += 1;
      const currentFn = fnStack.at(-1);
      if (currentFn) {
        currentFn.branches += 1;
        currentFn.complexity += 1;
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (skippedAstKeys.has(key)) continue;
      if (Array.isArray(value)) for (const child of value) visit(child, node);
      else visit(value, node);
    }
    if (isFn) fnStack.pop();
  };
  visit(ast, null);
  let maxFunctionBranches = 0;
  for (const fn of functionDetails) {
    if (fn.branches > maxFunctionBranches) maxFunctionBranches = fn.branches;
  }
  return {
    file: filePath,
    lines: source.split(/\r?\n/).length,
    complexity,
    branches,
    functions,
    maxFunctionBranches,
    functionDetails,
  };
};

export const complexityFor = (file, repoRoot = root) =>
  analyzeSourceComplexity(
    readFileSync(file, "utf8"),
    toPosix(relative(repoRoot, file)),
  );

const buildBaselineBranchMap = (baselineSource, filePath) => {
  if (typeof baselineSource !== "string") return null;
  let base;
  try {
    base = analyzeSourceComplexity(baselineSource, filePath);
  } catch {
    return null;
  }
  const byName = new Map();
  for (const fn of base.functionDetails) {
    const list = byName.get(fn.name) ?? [];
    list.push(fn.branches);
    byName.set(fn.name, list);
  }
  for (const list of byName.values()) {
    list.sort((a, b) => b - a);
  }
  return byName;
};

export const evaluateFunctionComplexityRatchet = (opts) => {
  const maxAllowed = opts.maxFunctionBranches ?? MAX_NEW_FUNCTION_COMPLEXITY;
  const findings = [];
  const byBranch = (a, b) =>
    b.branches - a.branches || b.lines - a.lines || a.startLine - b.startLine;

  for (const analysis of opts.changedFilesAnalysis) {
    const overLimitFns = analysis.functionDetails
      .filter((fn) => fn.branches > maxAllowed)
      .sort(byBranch);
    if (overLimitFns.length === 0) continue;

    const baselineByName = buildBaselineBranchMap(
      opts.getBaselineSource(analysis.file),
      analysis.file,
    );

    for (const fn of overLimitFns) {
      const candidates = baselineByName?.get(fn.name);
      const baselineMax =
        candidates && candidates.length > 0 ? candidates.shift() : null;
      const grandfathered =
        baselineMax !== null &&
        baselineMax > maxAllowed &&
        fn.branches <= baselineMax;
      const { name: functionName, ...fnMetrics } = fn;
      findings.push({ ...fnMetrics, functionName, baselineMax, grandfathered });
    }
  }

  findings.sort(
    (a, b) =>
      b.branches - a.branches ||
      a.file.localeCompare(b.file) ||
      a.startLine - b.startLine,
  );
  return { findings, blocking: findings.filter((f) => !f.grandfathered) };
};
