import { describe, expect, it } from "vitest";
import {
  collectIdentifierNames,
  collectModuleSpecifiers,
  collectPropertyCallSites,
  collectStringLiteralComparisons,
  collectStringLiterals,
  collectTypeAssertions,
  parseSourceFile,
  tryReadTextFile,
  walkSourceFiles,
} from "./ast-utils.js";

describe("architecture AST query utilities", () => {
  describe("collectModuleSpecifiers", () => {
    it("extracts static, single-quoted, multiline, re-export, import-equals, dynamic import, and import-type specifiers", () => {
      const source = [
        "import { readFileSync } from 'node:fs';",
        "import type {",
        "  Problem,",
        "  ViewRequestMap,",
        '} from "@arbor/api-contracts";',
        'import { type Foo, type Bar } from "@arbor/domain";',
        'import { type MixedType, runtimeVal } from "@arbor/ports";',
        "export * from './reexport-all.js';",
        'export type { PublicFace } from "./reexport-type.js";',
        'import legacyFs = require("node:path");',
        'import type legacyOs = require("node:os");',
        "const lazy = await import('node:crypto');",
        'type Snap = import("./env.js").EnvironmentSnapshot;',
        "type Queried = typeof import('node:http');",
      ].join("\n");

      const parsed = parseSourceFile("sample.ts", source);
      expect(collectModuleSpecifiers(parsed)).toEqual([
        { specifier: "node:fs", line: 1, kind: "import", typeOnly: false },
        {
          specifier: "@arbor/api-contracts",
          line: 2,
          kind: "import",
          typeOnly: true,
        },
        {
          specifier: "@arbor/domain",
          line: 6,
          kind: "import",
          typeOnly: true,
        },
        {
          specifier: "@arbor/ports",
          line: 7,
          kind: "import",
          typeOnly: false,
        },
        {
          specifier: "./reexport-all.js",
          line: 8,
          kind: "export",
          typeOnly: false,
        },
        {
          specifier: "./reexport-type.js",
          line: 9,
          kind: "export",
          typeOnly: true,
        },
        {
          specifier: "node:path",
          line: 10,
          kind: "import-equals",
          typeOnly: false,
        },
        {
          specifier: "node:os",
          line: 11,
          kind: "import-equals",
          typeOnly: true,
        },
        {
          specifier: "node:crypto",
          line: 12,
          kind: "dynamic-import",
          typeOnly: false,
        },
        {
          specifier: "./env.js",
          line: 13,
          kind: "import-type",
          typeOnly: true,
        },
        {
          specifier: "node:http",
          line: 14,
          kind: "import-type",
          typeOnly: true,
        },
      ]);
    });

    it("ignores commented-out imports and ordinary string or template literals", () => {
      const source = [
        '// import "node:fs";',
        '/* import { createServer } from "node:http";',
        '   export * from "node:net";',
        '   const x = await import("ws"); */',
        "const msg = 'import { bad } from \"node:fs\"';",
        'const tpl = `export * from "node:http"`;',
        'const fromPhrase = "loaded from \\"node:net\\"";',
        'import { Schema } from "effect";',
      ].join("\n");

      const parsed = parseSourceFile("comments-and-strings.ts", source);
      expect(collectModuleSpecifiers(parsed)).toEqual([
        { specifier: "effect", line: 8, kind: "import", typeOnly: false },
      ]);
    });
  });

  describe("collectPropertyCallSites", () => {
    it("detects standard, multiline, generic, optional-chained, and bracketed property calls while ignoring comments and strings", () => {
      const source = [
        "/* Effect.catch(() => fallback) */",
        "// Effect.catchCause(() => fallback)",
        'const note = "Effect.catch(() => fallback)";',
        "const a = Effect",
        "  .catch(() => fallback);",
        "const b = Effect?.catchCause<never>(() => fallback);",
        'const c = Effect["catchAll"](() => fallback);',
        "const ref = Context.unsafeGet;",
      ].join("\n");

      const parsed = parseSourceFile("calls.ts", source);
      expect(
        collectPropertyCallSites(parsed, "Effect", [
          "catch",
          "catchAll",
          "catchCause",
        ]),
      ).toEqual([
        { objectName: "Effect", methodName: "catch", line: 4 },
        { objectName: "Effect", methodName: "catchCause", line: 6 },
        { objectName: "Effect", methodName: "catchAll", line: 7 },
      ]);

      expect(
        collectPropertyCallSites(parsed, "Context", ["unsafeGet"], {
          includeReferences: true,
        }),
      ).toEqual([{ objectName: "Context", methodName: "unsafeGet", line: 8 }]);
    });
  });

  describe("collectTypeAssertions", () => {
    it("locates as-any, : any annotations, and double assertions while ignoring comments and string literals", () => {
      const source = [
        "// const safe = x as unknown as Danger;",
        "/* const nope: any = y as any; */",
        'const label = "value as unknown as Target or x as any";',
        "const dbl = value as unknown as Target;",
        "const sat = (value satisfies Base) as Derived;",
        "const castAny = value as any;",
        "const annotated: Array<any> = [];",
        "const single = value as ReadonlyArray<string>;",
      ].join("\n");

      const parsed = parseSourceFile("assertions.ts", source);
      expect(collectTypeAssertions(parsed)).toEqual([
        { kind: "double-assertion", viaUnknown: true, line: 4 },
        { kind: "double-assertion", viaUnknown: false, line: 5 },
        { kind: "as-any", viaUnknown: false, line: 6 },
        { kind: "any-type", viaUnknown: false, line: 7 },
      ]);
    });
  });

  describe("collectStringLiteralComparisons", () => {
    it("extracts binary equality and switch-case comparisons, grouping logical and fallthrough chains while ignoring logs and comments", () => {
      const targets = new Set(["Prepared", "OutputAccepted", "NextStepReady"]);
      const source = [
        '// step.state === "Prepared" || step.state === "OutputAccepted"',
        'console.log("Prepared", "OutputAccepted", `state === "Prepared"`);',
        "const isPair =",
        "  step.state === 'Prepared' ||",
        "  // comment inside multiline logical expression",
        '  "OutputAccepted" !== step.state;',
        'if (step.state === "NextStepReady") {}',
        "switch (step.state) {",
        '  case "Prepared":',
        '  case "OutputAccepted":',
        "    break;",
        '  case "NextStepReady":',
        "    break;",
        "}",
      ].join("\n");

      const parsed = parseSourceFile("states.ts", source);
      const sites = collectStringLiteralComparisons(parsed, targets);
      expect(
        sites.map(({ kind, operator, literal, line }) => ({
          kind,
          operator,
          literal,
          line,
        })),
      ).toEqual([
        { kind: "binary", operator: "===", literal: "Prepared", line: 4 },
        { kind: "binary", operator: "!==", literal: "OutputAccepted", line: 6 },
        { kind: "binary", operator: "===", literal: "NextStepReady", line: 7 },
        { kind: "switch-case", operator: "case", literal: "Prepared", line: 9 },
        {
          kind: "switch-case",
          operator: "case",
          literal: "OutputAccepted",
          line: 10,
        },
        {
          kind: "switch-case",
          operator: "case",
          literal: "NextStepReady",
          line: 12,
        },
      ]);

      expect(sites[0]?.chainId).toBe(sites[1]?.chainId);
      expect(sites[2]?.chainId).not.toBe(sites[0]?.chainId);
      expect(sites[3]?.chainId).toBe(sites[4]?.chainId);
      expect(sites[5]?.chainId).not.toBe(sites[3]?.chainId);
    });
  });

  describe("TSX, literals, identifiers, and filesystem helpers", () => {
    it("parses TSX components cleanly and ignores comments in collectStringLiterals and collectIdentifierNames", () => {
      const tsx = [
        "// UsageService INSERT INTO fake_table",
        'export const View = () => <div className="box">{"SELECT 1"}</div>;',
      ].join("\n");
      const parsed = parseSourceFile("Component.tsx", tsx);
      expect(collectStringLiterals(parsed)).toEqual(["box", "SELECT 1"]);
      expect(collectIdentifierNames(parsed).has("UsageService")).toBe(false);
      expect(collectIdentifierNames(parsed).has("View")).toBe(true);
    });

    it("safely handles missing files and directories without throwing", () => {
      expect(tryReadTextFile("/nonexistent-arbor-path/missing.ts")).toBe(
        undefined,
      );
      expect(walkSourceFiles("/nonexistent-arbor-path")).toEqual([]);
    });
  });
});
