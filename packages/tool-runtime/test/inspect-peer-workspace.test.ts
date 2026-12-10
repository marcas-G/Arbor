import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  makeInspectPeerWorkspaceExecutor,
  type PeerWorkspaceSnapshot,
} from "../src/tools/inspect-peer-workspace.js";

describe("inspect_peer_workspace@1 (ReadOnly cross-workspace visibility)", () => {
  const sameProjectPeer: PeerWorkspaceSnapshot = {
    workspaceId: "ws_01960000-0000-7000-8000-000000000002" as never,
    name: "child-feature-b",
    parentWorkspaceId: "ws_01960000-0000-7000-8000-000000000001" as never,
    currentWorkObjective: "Add color option to click.confirm",
    changedPaths: ["src/click/termui.py", "tests/test_termui.py"],
    diffExcerpt:
      "diff --git a/src/click/termui.py b/src/click/termui.py\n+color=None\n",
  };

  const executor = makeInspectPeerWorkspaceExecutor({
    listPeersInProject: () => Effect.succeed([sameProjectPeer]),
    inspectPeerInProject: ({ targetWorkspaceId, includeDiff }) =>
      Effect.succeed(
        targetWorkspaceId === String(sameProjectPeer.workspaceId)
          ? {
              ...sameProjectPeer,
              diffExcerpt: includeDiff
                ? sameProjectPeer.diffExcerpt
                : undefined,
            }
          : null,
      ),
  });

  const makeCall = (argumentsJson: string) =>
    ({
      intent: {
        toolName: "inspect_peer_workspace",
        toolVersion: "1",
        argumentsJson,
      },
      context: {
        projectId: "prj_01960000-0000-7000-8000-000000000001",
        workspaceId: "ws_01960000-0000-7000-8000-000000000001",
        executionId: "exe_01960000-0000-7000-8000-000000000001",
      },
    }) as never;

  it("lists same-project peer workspaces when workspaceId is omitted", async () => {
    const res = await Effect.runPromise(executor.execute(makeCall("{}")));
    expect(res.settlement._tag).toBe("Success");
    const parsed = JSON.parse(res.observation.text);
    expect(parsed.peerCount).toBe(1);
    expect(parsed.peers[0].name).toBe("child-feature-b");
    expect(parsed.peers[0].changedPaths).toEqual([
      "src/click/termui.py",
      "tests/test_termui.py",
    ]);
  });

  it("returns bounded diff excerpt for a same-project peer workspace", async () => {
    const res = await Effect.runPromise(
      executor.execute(
        makeCall(
          JSON.stringify({
            workspaceId: sameProjectPeer.workspaceId,
            includeDiff: true,
          }),
        ),
      ),
    );
    expect(res.settlement._tag).toBe("Success");
    const parsed = JSON.parse(res.observation.text);
    expect(parsed.diffExcerpt).toContain("+color=None");
  });

  it("fails closed with AuthorityDenied for cross-project or unknown workspaceId", async () => {
    const res = await Effect.runPromise(
      executor.execute(
        makeCall(
          JSON.stringify({
            workspaceId: "ws_01960000-0000-7000-8000-999999999999",
            includeDiff: true,
          }),
        ),
      ),
    );
    expect(res.settlement._tag).toBe("ExpectedFailure");
    const parsed = JSON.parse(res.observation.text);
    expect(parsed.error).toBe("AuthorityDenied");
  });
});
