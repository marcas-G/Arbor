import type { SkillRegistryService } from "@arbor/ports";
import { Effect } from "effect";
import {
  type AuthorityRole,
  hashInstructionContent,
  type InstructionFragment,
} from "./prompt.js";
import { dataOnlyTrust } from "./resolver.js";

/** DID v1.7 §8.11/§8.14; P3 `02` §7 (C1). */
export const SKILL_AUTHORITY_ROLE: AuthorityRole = "A5";

const rank = (role: AuthorityRole): number => Number(role.slice(1));

/** A skill fragment may only override A4+ (Execution Strategy or weaker). */
export const skillMayOverride = (targetRole: AuthorityRole): boolean =>
  rank(targetRole) > rank("A3");

export interface SkillLoadPlan {
  readonly summary: string;
  readonly body: string | null;
}

/**
 * Progressive disclosure (DID v1.7 §8.14): load the summary first; load the
 * body only when explicitly needed.
 */
export const progressiveLoad = (
  registry: SkillRegistryService,
  skillId: string,
  needBody: boolean,
): Effect.Effect<SkillLoadPlan, import("@arbor/ports").SkillRegistryError> =>
  Effect.gen(function* () {
    const summary = yield* registry.load(skillId, "Summary");
    const body = needBody
      ? (yield* registry.load(skillId, "Body")).content
      : null;
    return { summary: summary.content, body };
  });

/** A skill-derived fragment must be A5 and non-replaceable below A4. */
export const skillFragment = (
  identity: string,
  contentRef: string,
): InstructionFragment => ({
  identity,
  revision: 1,
  hash: hashInstructionContent(contentRef),
  semanticKind: "SkillGuidance",
  source: "DynamicSurface",
  scope: "skill",
  authorityRole: SKILL_AUTHORITY_ROLE,
  strength: "Soft",
  compositionMode: "Specialize",
  activationCondition: "skill-loaded",
  lifetime: "Compressible",
  cacheClass: "SemiStable",
  budgetClass: "skill",
  modelCompatibility: [],
  contentRef,
  provenance: dataOnlyTrust("ModelDerived"),
});

export interface SkillSummaryCatalogEntry {
  readonly skillId: string;
  readonly name?: string;
  readonly description?: string;
  readonly summary: string;
}

/** Compile discovered skill summaries into a single A5 catalog fragment so
 * the model can discover and progressively load full skill bodies via
 * `load_skill` without inflating the prompt with every skill body upfront. */
export const skillSummaryCatalogFragment = (
  entries: ReadonlyArray<SkillSummaryCatalogEntry>,
): {
  readonly fragment: InstructionFragment;
  readonly content: string;
} | null => {
  if (entries.length === 0) return null;
  const lines = [
    "[Available Skills — call `load_skill` with `skillId` to load full instructions when relevant]",
    ...entries.map((entry) => {
      const label = entry.name ?? entry.skillId;
      const summary = (entry.description ?? entry.summary)
        .replace(/\s+/gu, " ")
        .trim();
      return `- \`${entry.skillId}\` (${label}): ${summary}`;
    }),
  ];
  const content = lines.join("\n");
  const contentRef = "skill-catalog:available";
  return {
    content,
    fragment: {
      identity: "skill-catalog:available",
      revision: 1,
      hash: hashInstructionContent(content),
      semanticKind: "SkillCatalog",
      source: "DynamicSurface",
      scope: "skill-catalog",
      authorityRole: SKILL_AUTHORITY_ROLE,
      strength: "Soft",
      compositionMode: "Advisory",
      activationCondition: "skills-discovered",
      lifetime: "Compressible",
      cacheClass: "SemiStable",
      budgetClass: "skill",
      modelCompatibility: [],
      contentRef,
      provenance: dataOnlyTrust("ImportedArtifact"),
    },
  };
};
