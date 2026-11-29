import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "@babel/parser";

type AstFile = ReturnType<typeof parse>;
interface AstNode {
  readonly type: string;
  readonly loc?: { readonly start: { readonly line: number } } | null;
  readonly [key: string]: unknown;
}

export interface ParsedSourceFile {
  readonly filePath: string;
  readonly ast: AstFile;
}

type SpecifierKind =
  | "import"
  | "export"
  | "import-equals"
  | "dynamic-import"
  | "import-type";

export interface ModuleSpecifierSite {
  readonly specifier: string;
  readonly line: number;
  readonly kind: SpecifierKind;
  readonly typeOnly: boolean;
}

export interface PropertyCallSite {
  readonly objectName: string;
  readonly methodName: string;
  readonly line: number;
}

export interface TypeAssertionSite {
  readonly kind: "as-any" | "any-type" | "double-assertion";
  readonly viaUnknown: boolean;
  readonly line: number;
}

export interface StringLiteralComparisonSite {
  readonly kind: "binary" | "switch-case";
  readonly operator: "===" | "!==" | "==" | "!=" | "case";
  readonly literal: string;
  readonly line: number;
  readonly chainId: number;
}

const SKIPPED_KEYS = new Set(
  "loc start end extra comments tokens leadingComments trailingComments innerComments".split(
    " ",
  ),
);
const DEFAULT_IGNORED_DIRS = new Set(["dist", "node_modules"]);
const EQUALITY_OPS = new Set(["===", "!==", "==", "!="]);
const PAREN_AND_INST = new Set([
  "ParenthesizedExpression",
  "TSInstantiationExpression",
]);
const WRAPPER_TYPES = new Set([
  ...PAREN_AND_INST,
  "TSAsExpression",
  "TSTypeAssertion",
  "TSSatisfiesExpression",
]);

const toSet = (names?: ReadonlyArray<string> | ReadonlySet<string>) =>
  names === undefined || names instanceof Set ? names : new Set(names);

const isNode = (v: unknown): v is AstNode =>
  typeof v === "object" &&
  v !== null &&
  typeof (v as { type?: unknown }).type === "string";

const lineOf = (n: AstNode): number => n.loc?.start.line ?? 1;

const unwrap = (v: unknown, wrappers = WRAPPER_TYPES): AstNode | undefined => {
  let cur = isNode(v) ? v : undefined;
  while (cur !== undefined && wrappers.has(cur.type))
    cur = isNode(cur.expression) ? cur.expression : undefined;
  return cur;
};

const staticStr = (v: unknown): string | undefined => {
  const n = unwrap(v);
  if (n?.type === "StringLiteral" && typeof n.value === "string")
    return n.value;
  if (
    n?.type === "TemplateLiteral" &&
    Array.isArray(n.expressions) &&
    n.expressions.length === 0 &&
    Array.isArray(n.quasis) &&
    isNode(n.quasis[0])
  ) {
    return (n.quasis[0].value as { cooked?: string; raw?: string })?.cooked;
  }
  return undefined;
};

const matchMember = (
  m: AstNode | undefined,
  objectName: string,
  allowed?: ReadonlySet<string>,
): string | undefined => {
  if (m?.type !== "MemberExpression" && m?.type !== "OptionalMemberExpression")
    return undefined;
  const obj = unwrap(m.object);
  if (obj?.type !== "Identifier" || obj.name !== objectName) return undefined;
  const prop = m.property;
  const name = !isNode(prop)
    ? undefined
    : m.computed === true
      ? staticStr(prop)
      : prop.type === "Identifier"
        ? (prop.name as string | undefined)
        : undefined;
  return name !== undefined && (allowed === undefined || allowed.has(name))
    ? name
    : undefined;
};

const visitAst = (
  root: AstFile,
  visitor: (node: AstNode, ancestors: ReadonlyArray<AstNode>) => void,
): void => {
  const ancestors: AstNode[] = [];
  const walk = (node: AstNode): void => {
    visitor(node, ancestors);
    ancestors.push(node);
    for (const [k, v] of Object.entries(node)) {
      if (SKIPPED_KEYS.has(k)) continue;
      if (Array.isArray(v)) for (const i of v) isNode(i) && walk(i);
      else if (isNode(v)) walk(v);
    }
    ancestors.pop();
  };
  walk(root as unknown as AstNode);
};

export const tryReadTextFile = (filePath: string): string | undefined => {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
};

export const walkSourceFiles = (
  directory: string,
  extensions: ReadonlyArray<string> = [".ts", ".tsx"],
  ignored: ReadonlySet<string> = DEFAULT_IGNORED_DIRS,
): ReadonlyArray<string> => {
  const results: string[] = [];
  const visitDir = (dir: string): void => {
    try {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (ignored.has(e.name)) continue;
        const full = join(dir, e.name);
        if (e.isDirectory()) visitDir(full);
        else if (e.isFile() && extensions.some((x) => e.name.endsWith(x)))
          results.push(full);
      }
    } catch {}
  };
  visitDir(directory);
  return results.sort();
};

export const parseSourceFile = (
  filePath: string,
  sourceText: string,
): ParsedSourceFile => ({
  filePath,
  ast: parse(sourceText, {
    sourceType: "unambiguous",
    plugins: /\.(?:tsx|jsx)$/iu.test(filePath)
      ? ["typescript", "jsx"]
      : ["typescript"],
  }),
});

const allTypeSpecs = (specs: unknown, specType: string, field: string) =>
  Array.isArray(specs) &&
  specs.length > 0 &&
  specs.every((s) => isNode(s) && s.type === specType && s[field] === "type");

export const collectModuleSpecifiers = (
  sourceFile: ParsedSourceFile,
): ReadonlyArray<ModuleSpecifierSite> => {
  const sites: ModuleSpecifierSite[] = [];
  const add = (
    spec: string | undefined,
    line: number,
    kind: ModuleSpecifierSite["kind"],
    typeOnly = false,
  ) => {
    if (spec !== undefined)
      sites.push({ specifier: spec, line, kind, typeOnly });
  };
  visitAst(sourceFile.ast, (n) => {
    const line = lineOf(n);
    if (n.type === "ImportDeclaration" && isNode(n.source)) {
      const t =
        n.importKind === "type" ||
        allTypeSpecs(n.specifiers, "ImportSpecifier", "importKind");
      add(staticStr(n.source), line, "import", t);
    } else if (
      (n.type === "ExportNamedDeclaration" ||
        n.type === "ExportAllDeclaration") &&
      isNode(n.source)
    ) {
      const t =
        n.exportKind === "type" ||
        allTypeSpecs(n.specifiers, "ExportSpecifier", "exportKind");
      add(staticStr(n.source), line, "export", t);
    } else if (
      n.type === "TSImportEqualsDeclaration" &&
      isNode(n.moduleReference) &&
      n.moduleReference.type === "TSExternalModuleReference"
    ) {
      const t = n.importKind === "type" || n.isType === true;
      add(staticStr(n.moduleReference.expression), line, "import-equals", t);
    } else if (
      ((n.type === "CallExpression" || n.type === "OptionalCallExpression") &&
        isNode(n.callee) &&
        n.callee.type === "Import") ||
      n.type === "ImportExpression"
    ) {
      const arg =
        n.type === "ImportExpression"
          ? n.source
          : Array.isArray(n.arguments)
            ? n.arguments[0]
            : undefined;
      add(staticStr(arg), line, "dynamic-import");
    } else if (n.type === "TSImportType") {
      const raw =
        isNode(n.argument) && n.argument.type === "TSLiteralType"
          ? n.argument.literal
          : n.argument;
      add(staticStr(raw), line, "import-type", true);
    }
  });
  return sites;
};

export const collectPropertyCallSites = (
  sourceFile: ParsedSourceFile,
  objectName: string,
  methodNames?: ReadonlyArray<string> | ReadonlySet<string>,
  options?: { readonly includeReferences?: boolean },
): ReadonlyArray<PropertyCallSite> => {
  const allowed = toSet(methodNames);
  const sites: PropertyCallSite[] = [];
  visitAst(sourceFile.ast, (n, ancestors) => {
    if (options?.includeReferences) {
      const methodName = matchMember(n, objectName, allowed);
      if (methodName !== undefined)
        sites.push({ objectName, methodName, line: lineOf(n) });
      return;
    }
    if (n.type !== "CallExpression" && n.type !== "OptionalCallExpression")
      return;
    void ancestors;
    const callee = unwrap(n.callee, PAREN_AND_INST);
    const methodName = matchMember(callee, objectName, allowed);
    if (methodName !== undefined)
      sites.push({ objectName, methodName, line: lineOf(n) });
  });
  return sites;
};

export const collectTypeAssertions = (
  sourceFile: ParsedSourceFile,
): ReadonlyArray<TypeAssertionSite> => {
  const sites: TypeAssertionSite[] = [];
  visitAst(sourceFile.ast, (n, ancestors) => {
    if (n.type === "TSAsExpression" || n.type === "TSTypeAssertion") {
      if (isNode(n.typeAnnotation) && n.typeAnnotation.type === "TSAnyKeyword")
        sites.push({ kind: "as-any", viaUnknown: false, line: lineOf(n) });
      const inner = unwrap(n.expression, PAREN_AND_INST);
      if (
        inner?.type === "TSAsExpression" ||
        inner?.type === "TSTypeAssertion" ||
        inner?.type === "TSSatisfiesExpression"
      ) {
        const viaUnknown =
          inner.type !== "TSSatisfiesExpression" &&
          isNode(inner.typeAnnotation) &&
          inner.typeAnnotation.type === "TSUnknownKeyword";
        sites.push({ kind: "double-assertion", viaUnknown, line: lineOf(n) });
      }
    } else if (n.type === "TSAnyKeyword") {
      const p = ancestors.at(-1);
      if (
        !(
          (p?.type === "TSAsExpression" || p?.type === "TSTypeAssertion") &&
          p.typeAnnotation === n
        )
      )
        sites.push({ kind: "any-type", viaUnknown: false, line: lineOf(n) });
    }
  });
  return sites;
};

export const collectStringLiteralComparisons = (
  sourceFile: ParsedSourceFile,
  targetLiterals: ReadonlyArray<string> | ReadonlySet<string>,
): ReadonlyArray<StringLiteralComparisonSite> => {
  const targets = toSet(targetLiterals) ?? new Set<string>();
  const sites: StringLiteralComparisonSite[] = [];
  const chainMap = new WeakMap<AstNode, number>();
  let nextId = 1;
  const idFor = (n: AstNode) => {
    const id = chainMap.get(n) ?? nextId++;
    chainMap.set(n, id);
    return id;
  };
  const addSite = (
    kind: "binary" | "switch-case",
    operator: StringLiteralComparisonSite["operator"],
    literal: string,
    line: number,
    chainId: number,
  ) => sites.push({ kind, operator, literal, line, chainId });
  visitAst(sourceFile.ast, (n, ancestors) => {
    if (
      n.type === "BinaryExpression" &&
      typeof n.operator === "string" &&
      EQUALITY_OPS.has(n.operator)
    ) {
      const literal = [staticStr(n.right), staticStr(n.left)].find(
        (s): s is string => s !== undefined && targets.has(s),
      );
      if (literal === undefined) return;
      let root = n;
      for (let i = ancestors.length - 1; i >= 0; i -= 1) {
        const anc = ancestors[i];
        if (anc?.type === "LogicalExpression") root = anc;
        else if (
          anc?.type !== "ParenthesizedExpression" &&
          anc?.type !== "UnaryExpression"
        )
          break;
      }
      const op = n.operator as "===" | "!==" | "==" | "!=";
      addSite("binary", op, literal, lineOf(n), idFor(root));
    } else if (n.type === "SwitchStatement" && Array.isArray(n.cases)) {
      let fallthrough: number | undefined;
      for (const c of n.cases) {
        if (!isNode(c) || c.type !== "SwitchCase") continue;
        const chainId = fallthrough ?? nextId++;
        const literal = staticStr(c.test);
        if (literal !== undefined && targets.has(literal))
          addSite("switch-case", "case", literal, lineOf(c), chainId);
        fallthrough =
          Array.isArray(c.consequent) && c.consequent.length > 0
            ? undefined
            : chainId;
      }
    }
  });
  return sites;
};

export const collectStringLiterals = (
  sourceFile: ParsedSourceFile,
): ReadonlyArray<string> => {
  const values: string[] = [];
  visitAst(sourceFile.ast, (n) => {
    if (n.type === "StringLiteral" && typeof n.value === "string")
      values.push(n.value);
    else if (n.type === "TemplateLiteral" && Array.isArray(n.quasis)) {
      for (const q of n.quasis) {
        const val = isNode(q)
          ? (q.value as { cooked?: string; raw?: string } | undefined)
          : undefined;
        const text = val?.cooked ?? val?.raw;
        if (text) values.push(text);
      }
    }
  });
  return values;
};

export const collectIdentifierNames = (
  sourceFile: ParsedSourceFile,
): ReadonlySet<string> => {
  const names = new Set<string>();
  visitAst(sourceFile.ast, (n) => {
    if (n.type === "Identifier" && typeof n.name === "string")
      names.add(n.name);
  });
  return names;
};
