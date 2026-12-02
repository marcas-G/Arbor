import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type Expression,
  isArrayLiteralExpression,
  isCallExpression,
  isComputedPropertyName,
  isExportAssignment,
  isIdentifier,
  isImportDeclaration,
  isImportSpecifier,
  isNamedImports,
  isObjectLiteralExpression,
  isPropertyAssignment,
  isSpreadAssignment,
  isStringLiteral,
  type ObjectLiteralElementLike,
  type ObjectLiteralExpression,
  type SourceFile as TypeScriptSourceFile,
} from "typescript/unstable/ast";
import { API as TypeScriptAPI } from "typescript/unstable/sync";

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");

export const requireFromTest = createRequire(import.meta.url);
export const requireFromVitest = createRequire(
  requireFromTest.resolve("vitest/package.json"),
);
export const picomatch = requireFromVitest("picomatch") as (
  pattern: string,
) => (path: string) => boolean;

export const parseArchitectureConfigArgument = (script: string) => {
  if (/[\r\n]/u.test(script) || !/^[A-Za-z0-9_./=:\t -]+$/u.test(script))
    return undefined;
  const tokens = script.trim().split(/[ \t]+/u);
  let argumentsStart: number;
  if (tokens[0] === "vitest" && tokens[1] === "run") {
    argumentsStart = 2;
  } else if (
    tokens[0] === "pnpm" &&
    tokens[1] === "exec" &&
    tokens[2] === "vitest" &&
    tokens[3] === "run"
  ) {
    argumentsStart = 4;
  } else {
    return undefined;
  }

  const arguments_ = tokens.slice(argumentsStart);
  const configOptions = arguments_.filter(
    (token) => token === "--config" || token.startsWith("--config="),
  );
  if (configOptions.length !== 1) return undefined;
  if (configOptions[0] === "--config") {
    if (arguments_.length !== 2) return undefined;
    const configPath = arguments_[1];
    return configPath !== undefined && !configPath.startsWith("-")
      ? configPath
      : undefined;
  }
  if (arguments_.length !== 1) return undefined;
  const configPath = configOptions[0]?.slice("--config=".length);
  return configPath !== undefined &&
    configPath.length > 0 &&
    !configPath.startsWith("-")
    ? configPath
    : undefined;
};

export const readUniqueStaticProperties = (object: ObjectLiteralExpression) => {
  const properties = new Map<string, ObjectLiteralElementLike>();
  for (const property of object.properties) {
    if (isSpreadAssignment(property)) return undefined;
    if (isComputedPropertyName(property.name)) return undefined;
    const propertyName =
      isIdentifier(property.name) || isStringLiteral(property.name)
        ? property.name.text
        : undefined;
    if (propertyName === undefined || properties.has(propertyName))
      return undefined;
    properties.set(propertyName, property);
  }
  return properties;
};

export const readStaticStringArray = (
  expression: Expression,
): ReadonlyArray<string> | undefined => {
  if (!isArrayLiteralExpression(expression)) return undefined;
  const values: string[] = [];
  for (const element of expression.elements) {
    if (!isStringLiteral(element)) return undefined;
    values.push(element.text);
  }
  return values;
};

export const hasTrustedDefineConfigImport = (
  sourceFile: TypeScriptSourceFile,
) => {
  const imports = sourceFile.statements.filter(isImportDeclaration);
  if (imports.length !== 1) return false;
  const declaration = imports[0];
  if (
    declaration === undefined ||
    !isStringLiteral(declaration.moduleSpecifier) ||
    declaration.moduleSpecifier.text !== "vitest/config" ||
    declaration.attributes !== undefined
  )
    return false;
  const clause = declaration.importClause;
  if (
    clause === undefined ||
    clause.name !== undefined ||
    clause.phaseModifier !== undefined ||
    clause.namedBindings === undefined ||
    !isNamedImports(clause.namedBindings) ||
    clause.namedBindings.elements.length !== 1
  )
    return false;
  const specifier = clause.namedBindings.elements[0];
  if (
    specifier === undefined ||
    !isImportSpecifier(specifier) ||
    specifier.isTypeOnly ||
    specifier.propertyName !== undefined ||
    specifier.name.text !== "defineConfig"
  )
    return false;

  let defineConfigIdentifierCount = 0;
  const visit = (node: import("typescript/unstable/ast").Node) => {
    if (isIdentifier(node) && node.text === "defineConfig")
      defineConfigIdentifierCount += 1;
    node.forEachChild(visit);
  };
  sourceFile.forEachChild(visit);
  return defineConfigIdentifierCount === 2;
};

export const parseArchitectureConfigSource = (
  sourceFile: TypeScriptSourceFile,
) => {
  if (!hasTrustedDefineConfigImport(sourceFile)) return undefined;
  const exports = sourceFile.statements.filter(isExportAssignment);
  if (exports.length !== 1 || exports[0]?.isExportEquals !== false)
    return undefined;
  const expression = exports[0].expression;
  if (
    !isCallExpression(expression) ||
    !isIdentifier(expression.expression) ||
    expression.expression.text !== "defineConfig" ||
    expression.arguments.length !== 1
  )
    return undefined;
  const rootConfig = expression.arguments[0];
  if (rootConfig === undefined || !isObjectLiteralExpression(rootConfig))
    return undefined;
  const rootProperties = readUniqueStaticProperties(rootConfig);
  const testProperty = rootProperties?.get("test");
  if (
    testProperty === undefined ||
    !isPropertyAssignment(testProperty) ||
    !isObjectLiteralExpression(testProperty.initializer)
  )
    return undefined;
  const testProperties = readUniqueStaticProperties(testProperty.initializer);
  const includeProperty = testProperties?.get("include");
  if (includeProperty === undefined || !isPropertyAssignment(includeProperty))
    return undefined;
  const include = readStaticStringArray(includeProperty.initializer);
  if (include === undefined) return undefined;
  const excludeProperty = testProperties?.get("exclude");
  if (excludeProperty === undefined) return { include, exclude: [] };
  if (!isPropertyAssignment(excludeProperty)) return undefined;
  const exclude = readStaticStringArray(excludeProperty.initializer);
  return exclude === undefined ? undefined : { include, exclude };
};

export const parseArchitectureConfigFiles = (
  configPaths: ReadonlyArray<string>,
) => {
  const api = new TypeScriptAPI({ cwd: REPO_ROOT });
  try {
    const documents = configPaths.map((path) => ({
      uri: pathToFileURL(path).href,
    }));
    const snapshot = api.updateSnapshot({ openFiles: documents });
    return documents.map((document, index) => {
      const project = snapshot.getDefaultProjectForFile(document);
      if (project === undefined) return undefined;
      if (project.program.getSyntacticDiagnostics(document).length > 0)
        return undefined;
      const sourceFile = project.program.getSourceFile(document);
      if (sourceFile === undefined) return undefined;
      const configPath = configPaths[index];
      if (
        configPath === undefined ||
        sourceFile.text !== readFileSync(configPath, "utf8")
      )
        return undefined;
      return parseArchitectureConfigSource(sourceFile);
    });
  } catch {
    return configPaths.map(() => undefined);
  } finally {
    api.close();
  }
};
export const enumerateTestFilesRecursively = (
  directory: string,
  repositoryRelativeDirectory: string,
): ReadonlyArray<string> =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolutePath = join(directory, entry.name);
    const relativePath = `${repositoryRelativeDirectory}/${entry.name}`;
    if (entry.isDirectory())
      return enumerateTestFilesRecursively(absolutePath, relativePath);
    if (entry.isFile() && entry.name.endsWith(".test.ts"))
      return [relativePath];
    return [];
  });

export const isCoveredByVitestGlobs = (
  includeGlobs: ReadonlyArray<string>,
  excludeGlobs: ReadonlyArray<string>,
  testFiles: ReadonlyArray<string>,
) =>
  testFiles.every(
    (testFile) =>
      includeGlobs.some((pattern) => picomatch(pattern)(testFile)) &&
      !excludeGlobs.some((pattern) => picomatch(pattern)(testFile)),
  );

export const resolvesToRepositoryFile = (
  repositoryRoot: string,
  path: string,
) => {
  try {
    const realRepositoryRoot = realpathSync(repositoryRoot);
    const realCandidate = realpathSync(resolve(repositoryRoot, path));
    const relativeCandidate = relative(realRepositoryRoot, realCandidate);
    return (
      relativeCandidate !== "" &&
      relativeCandidate !== ".." &&
      !relativeCandidate.startsWith(`..${sep}`) &&
      !isAbsolute(relativeCandidate)
    );
  } catch {
    return false;
  }
};

export const hasArchitectureCheckSteps = (checkScript: string) => {
  const steps = checkScript.split("&&").map((step) => step.trim());
  const architectureIndex = steps.indexOf("pnpm architecture");
  const coreTestIndex = steps.indexOf("pnpm test");
  return (
    architectureIndex >= 0 &&
    coreTestIndex >= 0 &&
    architectureIndex < coreTestIndex
  );
};
