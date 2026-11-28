import { describe, it } from "vitest";
import { ah10GenTakeoverAcceptResult } from "./phases-accept-takeover.js";
import { ah10GenRecoverCommittedDeliverableReceipt } from "./phases-deliverable-recovery.js";
import { ah10GenTakeoverDeclareDependency } from "./phases-dependency-takeover.js";
import { ah10GenTakeoverFenceReceipt } from "./phases-fence-receipt.js";

describe("real daemon generation takeover", () => {
  it("crashes the old owner before its fence receipt commit, then lets the new owner commit once", async () => {
    await ah10GenTakeoverFenceReceipt("before");
  }, 120_000);

  it("recovers a committed Deliverable receipt when its Action is still Pending", async () => {
    await ah10GenRecoverCommittedDeliverableReceipt();
  }, 180_000);

  it("takes over DeclareDependency after killing the old owner before its FencingRejected receipt commits", async () => {
    await ah10GenTakeoverDeclareDependency("before");
  }, 120_000);

  it("takes over AcceptResult when the old FencingRejected receipt is interrupted after commit", async () => {
    await ah10GenTakeoverAcceptResult("after");
  }, 120_000);
});
