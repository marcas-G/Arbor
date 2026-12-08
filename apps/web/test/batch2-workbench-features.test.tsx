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

  it("defaults HTML and SVG artifacts to source and renders sandboxed iframe only after explicit preview click", () => {
    const { container, unmount } = render(
      <RichArtifactPreview language="html" code="<h1>Preview</h1>" />,
    );
    expect(container.querySelector("iframe")).toBeNull();
    expect(screen.getByText("<h1>Preview</h1>")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /预览|Preview/ }));
    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
    unmount();

    const svgRender = render(
      <RichArtifactPreview
        language="svg"
        code='<svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>'
      />,
    );
    expect(svgRender.container.querySelector("iframe")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /预览|Preview/ }));
    const svgIframe = svgRender.container.querySelector("iframe");
    expect(svgIframe).not.toBeNull();
    expect(svgIframe?.getAttribute("sandbox")).toBe("allow-scripts");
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
