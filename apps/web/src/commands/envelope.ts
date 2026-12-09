/**
 * P13 `02` §3 envelope construction. `ExternalCommandEnvelope` mirrors the
 * composition-root transport contract verbatim (parity kept by reading
 * `apps/single-workspace/src/transport/contracts.ts`; never imported from
 * there — the web app may only depend on `@arbor/api-contracts` types).
 */
import type {
  HumanActionableCommandPayloadMap,
  HumanActionableCommandType,
} from "@arbor/api-contracts";
import { uuidv7 } from "./uuid7.js";

export interface ExternalCommandEnvelope<
  C extends HumanActionableCommandType = HumanActionableCommandType,
> {
  readonly commandType: C;
  readonly commandId: string;
  readonly projectId: string;
  readonly actor: string;
  readonly issuedAt: string;
  readonly payload: HumanActionableCommandPayloadMap[C];
}

/** DID Appendix A id vocabulary: `cmd_<uuid-v7>`. */
export function newCommandId(): string {
  return `cmd_${uuidv7()}`;
}

export function buildEnvelope<C extends HumanActionableCommandType>(input: {
  readonly commandType: C;
  readonly commandId: string;
  readonly projectId: string;
  readonly actor: string;
  readonly payload: HumanActionableCommandPayloadMap[C];
}): ExternalCommandEnvelope<C> {
  return {
    commandType: input.commandType,
    commandId: input.commandId,
    projectId: input.projectId,
    actor: input.actor,
    issuedAt: new Date().toISOString(),
    payload: input.payload,
  };
}
