import { Layer } from "effect";
import {
  ClockLive,
  layer,
  SessionRepositoryLive,
  TransactionPortLive,
} from "../src/index.js";
import { seedWorkspaceGraph } from "./support/seed-workspace.js";

export const projectId = "prj_018f2b3c-4d5e-7abc-8def-0123456789a1";
export const workspaceId = "ws_018f2b3c-4d5e-7abc-8def-0123456789a1";
export const sessionId = "ses_018f2b3c-4d5e-7abc-8def-0123456789a1";
export const workId = "wrk_018f2b3c-4d5e-7abc-8def-0123456789a1";
export const conversationExecutionId =
  "exe_018f2b3c-4d5e-7abc-8def-0123456789a2";
export const priorWorkExecutionId = "exe_018f2b3c-4d5e-7abc-8def-0123456789a3";
export const activeWorkExecutionId = "exe_018f2b3c-4d5e-7abc-8def-0123456789a4";
export const conversationTurnId = `ptn_${conversationExecutionId}_0`;
export const conversationCheckpointTurnId = `ptn_${conversationExecutionId}_0_compact_0`;
export const priorWorkTurnId = `ptn_${priorWorkExecutionId}_0`;
export const priorPlainWorkTurnId = `ptn_${priorWorkExecutionId}_1`;
export const activeWorkTurnId = `ptn_${activeWorkExecutionId}_0`;

export const makeApp = () => {
  const base = layer({ filename: ":memory:" });
  const infra = Layer.mergeAll(base, ClockLive);
  return Layer.mergeAll(
    infra,
    Layer.provide(TransactionPortLive, infra),
    Layer.provide(SessionRepositoryLive, infra),
  );
};

export const seed = seedWorkspaceGraph({ projectId, workspaceId, sessionId });
