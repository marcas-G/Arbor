export { deriveProjectAttention } from "./attention-loader/derive.js";
export { loadAttentionFacts } from "./attention-loader/load-facts.js";
export type {
  AttentionProjectionIntegrityFailure,
  AttentionReadDeps,
  AttentionSourceExecutionBinding,
  ConversationNeedsAttentionReadFact,
  ExecutionSettlementReadFact,
  OutcomeUnknownAttentionDetail,
  TerminalProviderFailureAttentionFact,
  TerminalProviderFailureIntegrityAttentionFact,
  TerminalProviderFailureReadFact,
} from "./attention-loader/types.js";
