import { describe, it } from "vitest";
import { ah10GenRecoverCommittedAcceptResultReceipt } from "./phases-accept-recovery.js";
import { ah10GenTakeoverAcceptResult } from "./phases-accept-takeover.js";

describe("real daemon generation takeover", () => {
  it("takes over review_delivery after killing the old owner before its FencingRejected receipt commits", async () => {
    await ah10GenTakeoverAcceptResult("before");
  }, 120_000);

  it("recovers a committed review_delivery receipt when its Action is still Pending", async () => {
    await ah10GenRecoverCommittedAcceptResultReceipt();
  }, 180_000);

  it("takes over review_delivery when the old FencingRejected receipt is interrupted after commit", async () => {
    await ah10GenTakeoverAcceptResult("after");
  }, 120_000);
});
