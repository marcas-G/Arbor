import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { join } from "node:path";

export const uuidV7 = () => {
  const chars = randomUUID().replaceAll("-", "").split("");
  chars[12] = "7";
  chars[16] = "8";
  return [
    chars.slice(0, 8).join(""),
    chars.slice(8, 12).join(""),
    chars.slice(12, 16).join(""),
    chars.slice(16, 20).join(""),
    chars.slice(20).join(""),
  ].join("-");
};

export const id = (prefix: string) => `${prefix}_${uuidV7()}`;

export interface ProviderCall {
  readonly messages: ReadonlyArray<{ role?: string; content?: string }>;
  readonly tools: ReadonlyArray<{
    function?: { name?: string };
  }>;
}

export const sse = (
  response: import("node:http").ServerResponse,
  delta: Record<string, unknown>,
  finishReason: "stop" | "tool_calls",
) => {
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  response.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-${randomUUID()}`,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason: null }],
      usage: null,
    })}\n\n`,
  );
  response.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-${randomUUID()}`,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
      },
    })}\n\n`,
  );
  response.end("data: [DONE]\n\n");
};

export const toolDelta = (name: string, args: unknown) => ({
  role: "assistant",
  tool_calls: [
    {
      index: 0,
      id: `call_${randomUUID().replaceAll("-", "")}`,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});

export const macRootGoalMarker = "MAC-P1-BLACKBOX-GOAL";
export const childFormationMarker = `MAC-P2-BLACKBOX-${randomUUID().slice(0, 8)}`;
export const childFormationName = `black-box-child-${randomUUID().slice(0, 8)}`;
export const s2SteerGoalMarker = `MAC-S2-BLACKBOX-${randomUUID().slice(0, 8)}`;
export const s2SteerGuidanceMarker = `MAC-S2-STEER-${randomUUID().slice(0, 8)}`;

export const startProvider = (getDirectory: () => string) =>
  new Promise<{ server: Server; port: number; calls: ProviderCall[] }>(
    (resolveStart) => {
      const calls: ProviderCall[] = [];
      let childFormationProposalSent = false;
      let childFormationFollowupResponded = false;
      const rootAssignmentsProposed = new Set<string>();
      const rootAssignmentFollowupsResponded = new Set<string>();
      const server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            messages?: ProviderCall["messages"];
            tools?: ProviderCall["tools"];
          };
          const call: ProviderCall = {
            messages: body.messages ?? [],
            tools: body.tools ?? [],
          };
          calls.push(call);
          const toolNames = new Set(
            call.tools
              .map((tool) => tool.function?.name)
              .filter((name): name is string => name !== undefined),
          );
          const serialized = JSON.stringify(call.messages);
          const latestUserContent = [...call.messages]
            .reverse()
            .find((message) => message.role === "user")?.content;
          const rootGoalMarker = [macRootGoalMarker, s2SteerGoalMarker].find(
            (marker) => latestUserContent?.includes(marker) === true,
          );

          if (
            toolNames.has("propose_workspace") &&
            serialized.includes(childFormationMarker)
          ) {
            if (!childFormationProposalSent) {
              childFormationProposalSent = true;
              sse(
                response,
                toolDelta("propose_workspace", {
                  name: childFormationName,
                  rationale:
                    "A durable child responsibility is needed for this independent area.",
                  responsibilityDraft: {
                    purpose: `Own the ${childFormationMarker} responsibility.`,
                    ownedResponsibilities: [childFormationMarker],
                    obligations: [],
                    includes: [],
                    excludes: [],
                    interfaces: [],
                  },
                  resourceBoundaryDraft: {
                    addresses: [
                      {
                        _tag: "FileTree",
                        path: join(getDirectory(), "workspace"),
                      },
                    ],
                  },
                  initialWork: {
                    objective: `Establish the ${childFormationMarker} responsibility.`,
                    why: "Start the newly approved responsibility with bounded work.",
                    constraints: [],
                    completionExpectation:
                      "The child responsibility is initialized.",
                    verificationMission: {
                      goal: "Verify the child responsibility is initialized.",
                      criteria: [
                        {
                          criterionId: "child-initialized",
                          requirement:
                            "The child Workspace has its initial Work.",
                          required: true,
                        },
                      ],
                      riskRequirements: [],
                    },
                  },
                }),
                "tool_calls",
              );
              return;
            }
            if (
              serialized.includes("ProposalRecorded(") &&
              !childFormationFollowupResponded
            ) {
              childFormationFollowupResponded = true;
              sse(
                response,
                { role: "assistant", content: "方案已提交给用户审批。" },
                "stop",
              );
              return;
            }
          }

          if (
            toolNames.has("claim_completion") &&
            serialized.includes(childFormationMarker) &&
            !serialized.includes(macRootGoalMarker) &&
            !serialized.includes(s2SteerGoalMarker)
          ) {
            sse(
              response,
              toolDelta("wait", {
                reason: `Hold initial Work for ${childFormationMarker}.`,
                waitSpec: { mode: "Any", conditions: [{ _tag: "Manual" }] },
              }),
              "tool_calls",
            );
            return;
          }

          if (
            toolNames.has("claim_completion") &&
            serialized.includes(s2SteerGoalMarker)
          ) {
            sse(
              response,
              toolDelta("wait", {
                reason: serialized.includes(s2SteerGuidanceMarker)
                  ? `Await follow-up after ${s2SteerGuidanceMarker}.`
                  : `Hold ${s2SteerGoalMarker} for the user's correction.`,
                waitSpec: { mode: "Any", conditions: [{ _tag: "Manual" }] },
              }),
              "tool_calls",
            );
            return;
          }

          if (
            toolNames.has("assign_work") &&
            !toolNames.has("claim_completion") &&
            rootGoalMarker !== undefined
          ) {
            if (!rootAssignmentsProposed.has(rootGoalMarker)) {
              rootAssignmentsProposed.add(rootGoalMarker);
              sse(
                response,
                toolDelta("assign_work", {
                  objective:
                    rootGoalMarker === macRootGoalMarker
                      ? `Claim ${rootGoalMarker} complete immediately.`
                      : `Hold ${rootGoalMarker} for the user's correction.`,
                  why:
                    rootGoalMarker === macRootGoalMarker
                      ? "exercise the complete MAC-P1 user path"
                      : "exercise the public S2 correction path",
                  constraints:
                    rootGoalMarker === macRootGoalMarker
                      ? ["do not place real orders"]
                      : [],
                  completionExpectation:
                    rootGoalMarker === macRootGoalMarker
                      ? "verified and accepted"
                      : "the Agent incorporates the public steer",
                  verificationMission: {
                    goal: "independently verify the black-box read observation",
                    criteria: [
                      {
                        criterionId: "bb-criterion",
                        requirement: "read observation contains BB_VERIFIED",
                        required: true,
                      },
                    ],
                    riskRequirements:
                      rootGoalMarker === macRootGoalMarker
                        ? ["do not place real orders"]
                        : [],
                  },
                  reason:
                    rootGoalMarker === macRootGoalMarker
                      ? "start the bounded goal from the root conversation"
                      : "start Work so the human can steer it",
                }),
                "tool_calls",
              );
              return;
            }
            if (!rootAssignmentFollowupsResponded.has(rootGoalMarker)) {
              rootAssignmentFollowupsResponded.add(rootGoalMarker);
              sse(
                response,
                {
                  role: "assistant",
                  content: "工作已提交，并可在审批后开始。",
                },
                "stop",
              );
              return;
            }
          }

          if (toolNames.has("record_verification_evidence")) {
            const successfulReadResult = call.messages.some(
              (message) =>
                message.role === "tool" &&
                (message.content ?? "").includes("BB_VERIFIED"),
            );
            const evidenceIds = [
              ...serialized.matchAll(/evd_[0-9a-f-]{36}/gu),
            ].map((match) => match[0]);
            if (!successfulReadResult) {
              sse(
                response,
                toolDelta("read", {
                  target: {
                    mount: "workspace",
                    path: "verification-marker.txt",
                  },
                }),
                "tool_calls",
              );
              return;
            }
            if (evidenceIds.length === 0) {
              sse(
                response,
                toolDelta("record_verification_evidence", {
                  criterionId: "bb-criterion",
                  sourceCallRef: "1",
                }),
                "tool_calls",
              );
              return;
            }
            sse(
              response,
              toolDelta("conclude_verification", {
                verdict: "Pass",
                criteriaResults: [
                  {
                    criterionId: "bb-criterion",
                    requirement: "read observation contains BB_VERIFIED",
                    required: true,
                    verdict: "Pass",
                    evidenceRefs: [evidenceIds.at(-1)],
                  },
                ],
                summary: "Black-box verifier read BB_VERIFIED.",
              }),
              "tool_calls",
            );
            return;
          }

          if (toolNames.has("claim_completion")) {
            sse(
              response,
              toolDelta("claim_completion", {
                claim: "black-box work complete",
              }),
              "tool_calls",
            );
            return;
          }

          const memory = serialized.match(/BB-MEMORY-[A-Z0-9-]+/u)?.[0];
          sse(
            response,
            {
              role: "assistant",
              content: memory === undefined ? "BLACKBOX_ACK" : memory,
            },
            "stop",
          );
        });
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        resolveStart({
          server,
          port:
            typeof address === "object" && address !== null ? address.port : -1,
          calls,
        });
      });
    },
  );

export const waitFor = async <A>(
  read: () => Promise<A>,
  predicate: (value: A) => boolean,
  timeoutMs = 30_000,
): Promise<A> => {
  const deadline = Date.now() + timeoutMs;
  let last: A | undefined;
  while (Date.now() < deadline) {
    try {
      last = await read();
      if (predicate(last)) return last;
    } catch {
      // startup/read races are retried until the public deadline
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 200));
  }
  throw new Error(`black-box timeout; last=${JSON.stringify(last)}`);
};

let _directory: string;
let _databaseFile: string;
let _httpPort: number;
