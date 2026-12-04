import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { RichArtifactPreview } from "../src/components/RichArtifactPreview.js";
import { InlineDiffCommentsPanel } from "../src/views/InlineDiffCommentsPanel.js";

describe("Batch 2 (Issue 213) Web UI: rich artifacts & inline diff comments", () => {
  it("renders Mermaid flowchart nodes/edges and toggles raw source", () => {
    render(
      <RichArtifactPreview
        language="mermaid"
        code={"flowchart LR\n  A[Start] --> B[Verify]\n"}
      />,
    );
    expect(screen.getByText("Start")).toBeTruthy();
    expect(screen.getByText("Verify")).toBeTruthy();
    expect(screen.getByText(/A → B/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText(/flowchart LR/)).toBeTruthy();
  });

  it("renders sandboxed iframe for HTML artifacts", () => {
    const { container } = render(
      <RichArtifactPreview language="html" code="<h1>Preview</h1>" />,
    );
    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
  });

  it("adds line-anchored inline diff review comments and dispatches formatted guidance", () => {
    const onDispatch = vi.fn();
    render(
      <InlineDiffCommentsPanel
        filePaths={["src/app.ts", "src/utils.ts"]}
        onDispatchGuidance={onDispatch}
      />,
    );
    fireEvent.change(screen.getByLabelText("Line number"), {
      target: { value: "42" },
    });
    fireEvent.change(
      screen.getByPlaceholderText(/输入行级修改意见|Add line comment/),
      {
        target: { value: "Handle empty array case" },
      },
    );
    fireEvent.click(screen.getByRole("button", { name: /添加批注|Add/ }));
    expect(screen.getByText(/src\/app\.ts:L42/)).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", {
        name: /汇总为纠偏意见|Export Review Guidance/,
      }),
    );
    expect(onDispatch).toHaveBeenCalledWith(
      "- src/app.ts#L42: Handle empty array case",
    );
  });
});
