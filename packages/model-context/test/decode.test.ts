import type { CanonicalProviderEvent } from "@arbor/ports";
import { describe, expect, it } from "vitest";
import { decodeTurn } from "../src/index.js";

const events = (
  extra: ReadonlyArray<CanonicalProviderEvent>,
): ReadonlyArray<CanonicalProviderEvent> => [
  {
    _tag: "TurnStarted",
    providerTurnId: "ptn_exe_018f2b3c-4d5e-7abc-8def-0123456789a1_0" as never,
    attemptNo: 0,
    modelRef: "m",
  },
  ...extra,
  { _tag: "TurnCompleted", finishReason: "Stop" },
];

describe("decodeTurn", () => {
  it("decodes text into ModelOutput without constructing an AgentAction", () => {
    const result = decodeTurn(events([{ _tag: "TextDelta", text: "hi" }]));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.output.text).toBe("hi");
      expect(result.output.toolInvocations).toEqual([]);
    }
  });

  it("preserves a provider-neutral typed ToolInvocation", () => {
    const result = decodeTurn(
      events([
        {
          _tag: "ToolCallProposed",
          callRef: "c1",
          toolName: "read",
          argumentsJson: '{"path":"README.md"}',
        },
      ]),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.output.toolInvocations).toEqual([
        {
          providerTurnId: "ptn_exe_018f2b3c-4d5e-7abc-8def-0123456789a1_0",
          outputPosition: 0,
          callRef: "c1",
          toolName: "read",
          argumentsJson: '{"path":"README.md"}',
        },
      ]);
    }
  });

  it("reassembles reasoning chunks byte-for-byte without parsing them", () => {
    const result = decodeTurn(
      events([
        { _tag: "ReasoningDelta", text: 'opaque:{"step":' },
        { _tag: "ReasoningDelta", text: "1}" },
        {
          _tag: "ToolCallProposed",
          callRef: "call-reasoned",
          toolName: "read",
          argumentsJson: '{"path":"README.md"}',
        },
      ]),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.output.reasoningOpaquePayload).toBe('opaque:{"step":1}');
    }
  });

  it("rejects tool calls without turn identity, arguments, or unique call identity", () => {
    expect(
      decodeTurn([
        {
          _tag: "ToolCallProposed",
          callRef: "c1",
          toolName: "read",
          argumentsJson: "{}",
        },
      ]).ok,
    ).toBe(false);
    expect(
      decodeTurn(
        events([
          {
            _tag: "ToolCallProposed",
            callRef: "",
            toolName: "read",
            argumentsJson: "{}",
          },
        ]),
      ).ok,
    ).toBe(false);
    expect(
      decodeTurn(
        events([
          {
            _tag: "ToolCallProposed",
            callRef: "same",
            toolName: "read",
            argumentsJson: "{}",
          },
          {
            _tag: "ToolCallProposed",
            callRef: "same",
            toolName: "list",
            argumentsJson: "{}",
          },
        ]),
      ).ok,
    ).toBe(false);
  });

  it("rejects an empty turn", () => {
    expect(decodeTurn(events([])).ok).toBe(false);
  });

  it("rejects malformed or non-object tool argumentsJson as ModelOutputContractViolation without leaking raw content", () => {
    const truncated = decodeTurn(
      events([
        {
          _tag: "ToolCallProposed",
          callRef: "c-bad-json",
          toolName: "read",
          argumentsJson: '{"secret":"TOP_SECRET_VALUE"',
        },
      ]),
    );
    expect(truncated.ok).toBe(false);
    if (!truncated.ok) {
      expect(truncated.violation).toBe("ProviderEventDecodeViolation");
      expect(truncated.reason).toContain("read");
      expect(truncated.reason).toContain("argumentsLength=28");
      expect(truncated.reason).not.toContain("TOP_SECRET_VALUE");
    }

    const nonObject = decodeTurn(
      events([
        {
          _tag: "ToolCallProposed",
          callRef: "c-array",
          toolName: "read",
          argumentsJson: '["not-an-object"]',
        },
      ]),
    );
    expect(nonObject.ok).toBe(false);
    if (!nonObject.ok) {
      expect(nonObject.violation).toBe("ProviderEventDecodeViolation");
      expect(nonObject.reason).toContain("JSON object");
    }
  });

  it("reports max_output_tokens truncation specifically when finishReason is MaxOutputTokens", () => {
    const result = decodeTurn([
      {
        _tag: "TurnStarted",
        providerTurnId:
          "ptn_exe_018f2b3c-4d5e-7abc-8def-0123456789a1_0" as never,
        attemptNo: 0,
        modelRef: "m",
      },
      {
        _tag: "ToolCallProposed",
        callRef: "c-trunc",
        toolName: "edit",
        argumentsJson:
          '{"target":{"mount":"workspace","path":"a.py"},"newText":"...',
      },
      { _tag: "TurnCompleted", finishReason: "MaxOutputTokens" },
    ]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.violation).toBe("ProviderEventDecodeViolation");
      expect(result.reason).toContain("max_output_tokens");
      expect(result.reason).toContain("edit");
      expect(result.reason).not.toContain("a.py");
    }
  });

  it("reports max_output_tokens reasoning exhaustion when finishReason is MaxOutputTokens with no text or tool calls", () => {
    const result = decodeTurn([
      {
        _tag: "TurnStarted",
        providerTurnId:
          "ptn_exe_018f2b3c-4d5e-7abc-8def-0123456789a2_0" as never,
        attemptNo: 0,
        modelRef: "m",
      },
      {
        _tag: "ReasoningDelta",
        text: "thinking for 16384 tokens...",
      },
      { _tag: "TurnCompleted", finishReason: "MaxOutputTokens" },
    ]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.violation).toBe("ProviderEventDecodeViolation");
      expect(result.reason).toContain("max_output_tokens");
      expect(result.reason).toContain("reasoning");
    }
  });
});
