import {
  hashInstructionContent,
  type InstructionFragment,
} from "@arbor/model-context";
import type { InformationTrustMetadata } from "@arbor/ports";
import { instructionAssetFragment } from "./prompt-assets.js";

export const MAX_USER_GLOBAL_INSTRUCTIONS_CHARS = 4000;

export type AgentResponseLanguage = "zh-CN" | "en";

export interface ResolvedAgentPreferences {
  readonly effectiveLanguage: AgentResponseLanguage | null;
  readonly globalInstructions?: string | undefined;
}

export interface AgentPreferenceFragmentSpec {
  readonly fragment: InstructionFragment;
  readonly contentRef: string;
  readonly text: string;
}

export interface BuiltAgentPreferenceFragments {
  readonly fragments: ReadonlyArray<InstructionFragment>;
  readonly contents: ReadonlyMap<string, string>;
  readonly languageFragment?: AgentPreferenceFragmentSpec;
  readonly globalInstructionsFragment?: AgentPreferenceFragmentSpec;
}

const USER_GLOBAL_INSTRUCTIONS_TRUST: InformationTrustMetadata = {
  provenanceKind: "AuthenticatedHuman",
  instructionCapability: "InstructionCandidate",
  epistemicStatus: "Supported",
};

export const buildResponseLanguageInstructionText = (
  language: AgentResponseLanguage,
): string =>
  language === "zh-CN"
    ? "Response Language Policy: Always write all user-facing replies, workspace proposals (rationale, initialPrompt, plannedSubdivisions), delegated Work descriptions/criteria, clarification questions, W2W child reports, escalations, verification summaries, and compaction summaries in Simplified Chinese (简体中文). Keep code identifiers, file paths, CLI commands, and JSON schema keys/enum values in their exact original form."
    : "Response Language Policy: Always write all user-facing replies, workspace proposals (rationale, initialPrompt, plannedSubdivisions), delegated Work descriptions/criteria, clarification questions, W2W child reports, escalations, verification summaries, and compaction summaries in English. Keep code identifiers, file paths, CLI commands, and JSON schema keys/enum values in their exact original form.";

export const resolveResponseLanguageInstruction = (
  prefs: ResolvedAgentPreferences | undefined,
): string | undefined =>
  prefs?.effectiveLanguage === "zh-CN" || prefs?.effectiveLanguage === "en"
    ? buildResponseLanguageInstructionText(prefs.effectiveLanguage)
    : undefined;

export const buildAgentPreferenceFragments = (
  prefs: ResolvedAgentPreferences | undefined,
): BuiltAgentPreferenceFragments => {
  const fragments: InstructionFragment[] = [];
  const contents = new Map<string, string>();
  if (prefs === undefined) {
    return { fragments, contents };
  }

  let languageFragment: AgentPreferenceFragmentSpec | undefined;
  if (prefs.effectiveLanguage === "zh-CN" || prefs.effectiveLanguage === "en") {
    const text = buildResponseLanguageInstructionText(prefs.effectiveLanguage);
    const contentRef = `prompt:user-preference:response-language:${prefs.effectiveLanguage}:v1`;
    const fragment = instructionAssetFragment("agent-response-language", {
      contentRef,
      revision: 1,
      text,
      hash: hashInstructionContent(text),
      semanticKind: "ResponseLanguagePolicy",
      scope: "agent-response-language",
      authorityRole: "A3",
    });
    languageFragment = { fragment, contentRef, text };
    fragments.push(fragment);
    contents.set(contentRef, text);
  }

  let globalInstructionsFragment: AgentPreferenceFragmentSpec | undefined;
  if (typeof prefs.globalInstructions === "string") {
    const trimmed = prefs.globalInstructions.trim();
    if (trimmed.length > 0) {
      const bounded =
        trimmed.length > MAX_USER_GLOBAL_INSTRUCTIONS_CHARS
          ? trimmed.slice(0, MAX_USER_GLOBAL_INSTRUCTIONS_CHARS)
          : trimmed;
      const text = `## User Global Instructions\n${bounded}`;
      const contentRef = "prompt:user-preference:global-instructions:v1";
      const fragment = instructionAssetFragment(
        "user-global-instructions",
        {
          contentRef,
          revision: 1,
          text,
          hash: hashInstructionContent(text),
          semanticKind: "UserGlobalInstructions",
          scope: "user-global-instructions",
          authorityRole: "A5",
        },
        {
          source: "DynamicSurface",
          strength: "Soft",
          compositionMode: "Advisory",
          lifetime: "Protected",
          cacheClass: "SemiStable",
          budgetClass: "user-preference",
          provenance: USER_GLOBAL_INSTRUCTIONS_TRUST,
        },
      );
      globalInstructionsFragment = { fragment, contentRef, text };
      fragments.push(fragment);
      contents.set(contentRef, text);
    }
  }

  return {
    fragments,
    contents,
    ...(languageFragment !== undefined ? { languageFragment } : {}),
    ...(globalInstructionsFragment !== undefined
      ? { globalInstructionsFragment }
      : {}),
  };
};
