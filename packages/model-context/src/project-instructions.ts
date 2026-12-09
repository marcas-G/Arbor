import type {
  PortableInstructionTrust,
  ProjectInstructionDocument,
} from "@arbor/ports";
import {
  type AuthorityRole,
  hashInstructionContent,
  type InstructionFragment,
} from "./prompt.js";
import { dataOnlyTrust } from "./resolver.js";

/** Batch 1 (#209): target project instructions & scoped rules compile at A5
 * (`Soft`, `Advisory`) and can never override `A0`–`A3` runtime safety,
 * permission ceilings, or sandbox boundaries. */
export const PROJECT_INSTRUCTION_AUTHORITY_ROLE: AuthorityRole = "A5";
export const PROJECT_INSTRUCTION_SCOPE = "project-instruction";
export const PROJECT_INSTRUCTION_TRUST: PortableInstructionTrust =
  "ImportedArtifact";
export const MAX_PROJECT_INSTRUCTION_FILE_BYTES = 32 * 1024;
export const MAX_PROJECT_INSTRUCTION_TOTAL_BYTES = 64 * 1024;

const normalizeRelPath = (value: string): string =>
  value
    .replaceAll("\\", "/")
    .replace(/^\.\/+/u, "")
    .replace(/\/+$/u, "");

const escapeRegex = (char: string): string =>
  /[\\^$.*+?()[\]{}|]/u.test(char) ? `\\${char}` : char;

/** Deterministic glob matcher supporting `**`, `*`, and `?` over POSIX paths. */
export const matchRuleGlob = (
  pattern: string,
  relativePath: string,
): boolean => {
  const normPattern = normalizeRelPath(pattern.trim());
  const normPath = normalizeRelPath(relativePath.trim());
  if (normPattern.length === 0 || normPath.length === 0) return false;
  let regex = "^";
  for (let i = 0; i < normPattern.length; i += 1) {
    const ch = normPattern[i] ?? "";
    const next = normPattern[i + 1];
    if (ch === "*" && next === "*") {
      const after = normPattern[i + 2];
      if (after === "/") {
        regex += "(?:.*/)?";
        i += 2;
      } else {
        regex += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      regex += "[^/]*";
    } else if (ch === "?") {
      regex += "[^/]";
    } else {
      regex += escapeRegex(ch);
    }
  }
  regex += "$";
  return new RegExp(regex, "u").test(normPath);
};

export const selectActiveProjectInstructions = (
  documents: ReadonlyArray<ProjectInstructionDocument>,
  activePaths: ReadonlyArray<string> = [],
): ReadonlyArray<ProjectInstructionDocument> =>
  documents.filter((doc) => {
    if (doc.sourceKind !== "ScopedRule") return true;
    if (doc.paths === undefined || doc.paths.length === 0) return true;
    if (activePaths.length === 0) return false;
    return doc.paths.some((pattern) =>
      activePaths.some((candidate) => matchRuleGlob(pattern, candidate)),
    );
  });

const utf8ByteLength = (text: string): number => {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
};

const truncateUtf8 = (
  text: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } => {
  if (utf8ByteLength(text) <= maxBytes) {
    return { text, truncated: false };
  }
  const suffix = "\n[truncated by Arbor project instruction budget]";
  const budget = Math.max(0, maxBytes - utf8ByteLength(suffix));
  let bytes = 0;
  let end = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    let step = 1;
    let charBytes = 1;
    if (code < 0x80) charBytes = 1;
    else if (code < 0x800) charBytes = 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      charBytes = 4;
      step = 2;
    } else charBytes = 3;
    if (bytes + charBytes > budget) break;
    bytes += charBytes;
    end = i + step;
    if (step === 2) i += 1;
  }
  return { text: `${text.slice(0, end)}${suffix}`, truncated: true };
};

export const projectInstructionFragment = (
  doc: ProjectInstructionDocument,
  bodyText: string,
): InstructionFragment => ({
  identity: doc.identity,
  revision: 1,
  hash: hashInstructionContent(bodyText),
  semanticKind: "ProjectInstruction",
  source: "DynamicSurface",
  scope: PROJECT_INSTRUCTION_SCOPE,
  authorityRole: PROJECT_INSTRUCTION_AUTHORITY_ROLE,
  strength: "Soft",
  compositionMode: "Advisory",
  activationCondition:
    doc.paths && doc.paths.length > 0
      ? `paths:${doc.paths.join(",")}`
      : "workspace-always",
  lifetime: "Compressible",
  cacheClass:
    doc.sourceKind === "ScopedRule" &&
    doc.paths !== undefined &&
    doc.paths.length > 0
      ? "TurnDynamic"
      : "SemiStable",
  budgetClass: "project-instruction",
  modelCompatibility: [],
  contentRef: `project-instruction:${doc.relativePath}`,
  provenance: dataOnlyTrust("ImportedArtifact"),
});

export interface CompiledProjectInstructions {
  readonly fragments: ReadonlyArray<InstructionFragment>;
  readonly contents: ReadonlyMap<string, string>;
  readonly totalBytes: number;
  readonly truncated: boolean;
}

export const compileProjectInstructionFragments = (
  documents: ReadonlyArray<ProjectInstructionDocument>,
  activePaths: ReadonlyArray<string> = [],
  limits: {
    readonly maxFileBytes?: number;
    readonly maxTotalBytes?: number;
  } = {},
): CompiledProjectInstructions => {
  const maxFileBytes =
    limits.maxFileBytes ?? MAX_PROJECT_INSTRUCTION_FILE_BYTES;
  const maxTotalBytes =
    limits.maxTotalBytes ?? MAX_PROJECT_INSTRUCTION_TOTAL_BYTES;
  const selected = selectActiveProjectInstructions(documents, activePaths);
  const fragments: InstructionFragment[] = [];
  const contents = new Map<string, string>();
  let totalBytes = 0;
  let anyTruncated = false;

  for (const doc of selected) {
    const remaining = maxTotalBytes - totalBytes;
    if (remaining <= 0) {
      anyTruncated = true;
      break;
    }
    const header = `[Project Instruction: ${doc.relativePath} (${doc.sourceKind})]\n`;
    const bodyLimit = Math.min(maxFileBytes, remaining);
    const bounded = truncateUtf8(`${header}${doc.content}`, bodyLimit);
    if (bounded.truncated || doc.truncated) anyTruncated = true;
    const byteLen = utf8ByteLength(bounded.text);
    totalBytes += byteLen;
    const fragment = projectInstructionFragment(doc, bounded.text);
    fragments.push(fragment);
    contents.set(fragment.contentRef, bounded.text);
  }

  return {
    fragments,
    contents,
    totalBytes,
    truncated: anyTruncated,
  };
};
