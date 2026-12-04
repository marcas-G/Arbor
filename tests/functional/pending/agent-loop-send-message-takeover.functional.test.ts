import { describe, it } from "vitest";
import { ah10SendMsgTakeOverDecisionRequest } from "../process/sendmsg/phases-decision-takeover.js";
import { ah10SendMsgRecoverReceiptState } from "../process/sendmsg/phases-message-receipt-state.js";
import { ah10SendMsgTakeOverQuery } from "../process/sendmsg/phases-query-takeover.js";
import { ah10SendMsgReplyScenario } from "../process/sendmsg/phases-reply-seed.js";
import { ah10SendMsgReplyTakeover } from "../process/sendmsg/phases-reply-takeover.js";

describe("real daemon SendMessage generation takeover", () => {
  it.each([
    { kind: "Report", crashSide: "before" },
    { kind: "Report", crashSide: "committed" },
  ] as const)(
    "recovers SendMessage($kind) with gen0 $crashSide receipt state",
    async ({ kind, crashSide }) => {
      await ah10SendMsgRecoverReceiptState({ kind, crashSide });
    },
    180_000,
  );

  it("takes over a Query after killing gen0 before its FencingRejected receipt commits", async () => {
    await ah10SendMsgTakeOverQuery("before");
  }, 180_000);

  it("recovers a Reply after gen0 committed its Gateway transaction", async () => {
    const s = await ah10SendMsgReplyScenario("committed");
    await ah10SendMsgReplyTakeover(s);
  }, 180_000);

  it("takes over a DecisionRequest after killing gen0 after its FencingRejected receipt commits", async () => {
    await ah10SendMsgTakeOverDecisionRequest("after");
  }, 120_000);
});
