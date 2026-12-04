import { ProviderTurnId, parse, WorkspaceId } from "@arbor/domain";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { decodeWaitControl } from "../src/control-decode-wait.js";

const TURN = parse(ProviderTurnId)("ptn_018f2b3c-4d5e-7abc-8def-0123456789c1");
const WS = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789c1");

const waitInvocation = {
  callRef: "call_wait_inbox",
  toolName: "wait",
  argumentsJson: "{}",
  outputPosition: 0,
  providerTurnId: TURN,
};

describe("decodeWaitControl InboxAdvanced", () => {
  it("accepts InboxAdvanced without observedSequence so Runtime can bind it automatically", async () => {
    const decoded = await Effect.runPromise(
      decodeWaitControl(waitInvocation, {
        disposition: "Yielded",
        reason: "wait for incoming workspace inbox event",
        waitSpec: {
          mode: "Any",
          conditions: [
            {
              _tag: "InboxAdvanced",
              workspaceId: WS,
            },
          ],
        },
      }),
    );
    expect(decoded.action).toEqual({
      _tag: "Wait",
      disposition: "Yielded",
      reason: "wait for incoming workspace inbox event",
      waitSpec: {
        mode: "Any",
        conditions: [
          {
            _tag: "InboxAdvanced",
            workspaceId: WS,
          },
        ],
      },
    });
  });

  it("rejects negative or non-integer observedSequence when explicitly provided", async () => {
    const exit = await Effect.runPromise(
      Effect.exit(
        decodeWaitControl(waitInvocation, {
          disposition: "Yielded",
          reason: "invalid sequence",
          waitSpec: {
            mode: "Any",
            conditions: [
              {
                _tag: "InboxAdvanced",
                workspaceId: WS,
                observedSequence: -1,
              },
            ],
          },
        }),
      ),
    );
    expect(exit._tag).toBe("Failure");
  });
});
