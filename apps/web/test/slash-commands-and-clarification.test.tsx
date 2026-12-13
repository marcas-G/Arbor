import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { parseComposerSlashInput } from "../src/commands/forms/slashCommandParser.js";
import { ClarificationCard } from "../src/conversation/ClarificationCard.js";
import { InlineToolActivityCard } from "../src/conversation/InlineToolActivityCard.js";

describe("Batch 1 (#210/#211) Web UI: slash commands, clarification & tool cards", () => {
  it("parses built-in slash commands and skill chains in composer", () => {
    expect(parseComposerSlashInput("/compact keep tests", [], [])).toEqual({
      kind: "session-action",
      action: "compact",
      focusHint: "keep tests",
    });
    expect(parseComposerSlashInput("/plan", [], [])).toEqual({
      kind: "permission-mode",
      mode: "Plan",
    });
    const skillCmd = parseComposerSlashInput(
      "/grill-me refine MCP auth",
      [
        {
          skillId: "grill-me",
          name: "Grill Me",
          description: "Interview",
          scope: "workspace",
          references: [],
        },
      ],
      [],
    );
    expect(skillCmd.kind).toBe("expanded");
    if (skillCmd.kind === "expanded") {
      expect(skillCmd.text).toContain("`grill-me`");
      expect(skillCmd.text).toContain("refine MCP auth");
    }
  });

  it("toggles InlineToolActivityCard details cleanly", () => {
    render(
      <InlineToolActivityCard
        reasoningSummaries={["Checking workspace boundary"]}
        toolEvents={[
          {
            toolName: "read",
            status: "done",
            durationMs: 12,
            summary: "AGENTS.md",
          },
        ]}
      />,
    );
    const toggle = screen.getByRole("button");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText(/AGENTS\.md/)).toBeTruthy();
    expect(screen.getByText("Checking workspace boundary")).toBeTruthy();
  });

  it("renders ClarificationCard and submits selected answers", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          body: {
            requestId: "clr_1",
            workspaceId: "ws_1",
            status: "Answered",
            createdAt: "2026-12-03T00:00:00.000Z",
            questions: [],
            answers: { q1: ["Option A"] },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const onAnswered = vi.fn();
    render(
      <ClarificationCard
        request={{
          requestId: "clr_1",
          workspaceId: "ws_1",
          status: "Pending",
          createdAt: "2026-12-03T00:00:00.000Z",
          questions: [
            {
              id: "q1",
              question: "Choose approach?",
              multiSelect: false,
              options: [
                { label: "Option A", recommended: true },
                { label: "Option B" },
              ],
            },
          ],
        }}
        token="tok"
        onAnswered={onAnswered}
      />,
    );
    fireEvent.click(screen.getByText(/Option A/));
    fireEvent.click(
      screen.getByRole("button", { name: /提交回复|Submit Answers/ }),
    );
    await vi.waitFor(() => expect(onAnswered).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("clarification-collapse-toggle")).toBeNull();
    fetchSpy.mockRestore();
  });

  it("supports native uncontrolled collapse/expand in ClarificationCard while preserving selection", () => {
    render(
      <ClarificationCard
        collapsible
        defaultCollapsed
        request={{
          requestId: "clr_col_1",
          workspaceId: "ws_1",
          status: "Pending",
          createdAt: "2026-12-03T00:00:00.000Z",
          questions: [
            {
              id: "q1",
              question: "Pick storage backend?",
              multiSelect: false,
              options: [
                { label: "SQLite", recommended: true },
                { label: "Memory" },
              ],
            },
          ],
        }}
        token="tok"
        onAnswered={vi.fn()}
      />,
    );

    const toggle = screen.getByTestId("clarification-collapse-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getAllByText(/Pick storage backend\?/)).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "SQLite" })).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getAllByText(/Pick storage backend\?/)).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Memory" }));
    expect(
      screen
        .getByRole("button", { name: "Memory" })
        .getAttribute("aria-pressed"),
    ).toBe("true");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByTestId("clarification-answered-progress")).toBeTruthy();

    fireEvent.click(toggle);
    expect(
      screen
        .getByRole("button", { name: "Memory" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });
});
