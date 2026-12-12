import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownContent } from "../src/components/MarkdownContent.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import {
  THEME_STORAGE_KEY,
  ThemeProvider,
} from "../src/theme/ThemeProvider.js";

afterEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  vi.restoreAllMocks();
});

describe("MarkdownContent", () => {
  it("renders GFM tables, lists, and blockquotes with explicit layout classes", () => {
    const md = [
      "> Quoted insight",
      "",
      "- Alpha item",
      "- Beta item",
      "",
      "| Col A | Col B |",
      "| --- | --- |",
      "| Cell 1 | Cell 2 |",
    ].join("\n");

    const { container } = render(
      <I18nProvider>
        <ThemeProvider>
          <MarkdownContent content={md} />
        </ThemeProvider>
      </I18nProvider>,
    );

    const quote = container.querySelector("blockquote");
    expect(quote).not.toBeNull();
    expect(quote?.className).toContain("border-l-[3px]");

    const ul = container.querySelector("ul");
    expect(ul?.className).toContain("list-disc");
    expect(ul?.className).toContain("pl-5");

    const table = container.querySelector("table");
    expect(table).not.toBeNull();
    expect(screen.getByText("Col A")).toBeTruthy();
    expect(screen.getByText("Cell 2")).toBeTruthy();
  });

  it("applies prose heading hierarchy, non-italic blockquotes, rounded tables, inline code border, and wrap-break-word", () => {
    const md = [
      "# Main Heading",
      "",
      "## Section Heading",
      "",
      "### Sub Heading",
      "",
      "Body copy with **bold** and `inlineCode()`.",
      "",
      "> 中文引用不应斜体渲染",
      "",
      "- [x] Completed task",
      "",
      "| 列名一 | Column Two |",
      "| --- | --- |",
      "| Value A | Value B |",
    ].join("\n");

    const { container } = render(
      <I18nProvider>
        <ThemeProvider>
          <MarkdownContent content={md} />
        </ThemeProvider>
      </I18nProvider>,
    );

    const root = container.firstElementChild as HTMLElement | null;
    expect(root?.className).toContain("wrap-break-word");
    expect(root?.className).toContain("text-prose-body");
    expect(root?.className).not.toContain("wrap-anywhere");

    expect(container.querySelector("h1")?.className).toContain("text-prose-h1");
    expect(container.querySelector("h2")?.className).toContain("text-prose-h2");
    expect(container.querySelector("h3")?.className).toContain("text-prose-h3");

    const quote = container.querySelector("blockquote");
    expect(quote?.className).toContain("border-l-[3px]");
    expect(quote?.className).toContain("not-italic");
    expect(quote?.className.split(/\s+/u)).not.toContain("italic");

    const inlineCode = container.querySelector("p code");
    expect(inlineCode?.className).toContain("border");

    const checkbox = container.querySelector('input[type="checkbox"]');
    expect(checkbox?.className).toContain("accent-primary");

    const tableWrapper = container.querySelector("table")?.parentElement;
    expect(tableWrapper?.className).toContain("rounded-lg");
    expect(tableWrapper?.className).toContain("border");

    const th = container.querySelector("th");
    expect(th?.className).toContain("whitespace-nowrap");
  });

  it("neutralizes raw HTML and unsafe javascript: links while securing external links", () => {
    const md = [
      '<script>window.__xss = true;</script><img src="x" onerror="alert(1)" />',
      "",
      "[Unsafe](javascript:alert(1))",
      "",
      "[Safe External](https://example.com/docs)",
      "",
      "[Safe Relative](/p/prj_1)",
      "",
      "[Safe Mail](mailto:team@example.com)",
    ].join("\n");

    const { container } = render(
      <I18nProvider>
        <ThemeProvider>
          <MarkdownContent content={md} />
        </ThemeProvider>
      </I18nProvider>,
    );

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();

    const unsafeText = screen.getByText("Unsafe");
    expect(unsafeText.tagName).toBe("SPAN");
    expect(unsafeText.closest("a")).toBeNull();

    const external = screen.getByRole("link", { name: "Safe External" });
    expect(external.getAttribute("href")).toBe("https://example.com/docs");
    expect(external.getAttribute("target")).toBe("_blank");
    expect(external.getAttribute("rel")).toBe("noopener noreferrer");

    const relative = screen.getByRole("link", { name: "Safe Relative" });
    expect(relative.getAttribute("href")).toBe("/p/prj_1");
    expect(relative.getAttribute("target")).toBeNull();

    const mail = screen.getByRole("link", { name: "Safe Mail" });
    expect(mail.getAttribute("href")).toBe("mailto:team@example.com");
  });

  it("lazy-loads Prism code block with language badge, token theme, and copy button", async () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const md = "```ts\nconst answer = 42;\n```\n\n```\nplain block\n```";
    const { container } = render(
      <I18nProvider>
        <ThemeProvider>
          <MarkdownContent content={md} />
        </ThemeProvider>
      </I18nProvider>,
    );

    await waitFor(() => expect(screen.getByText("ts")).toBeTruthy());
    expect(screen.getByText("代码")).toBeTruthy();

    const prismWrapper = container.querySelector('[data-prism-theme="dark"]');
    expect(prismWrapper).not.toBeNull();
    const pre = prismWrapper?.querySelector("pre");
    expect(pre?.style.color).toContain("var(--arbor-ink)");

    const copyButtons = screen.getAllByRole("button", { name: "复制代码" });
    expect(copyButtons).toHaveLength(2);
    expect(copyButtons[0]?.className).toContain("min-h-7");
    expect(copyButtons[0]?.className).toContain("min-w-7");

    fireEvent.click(copyButtons[0] as HTMLButtonElement);
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("const answer = 42;"),
    );
    await waitFor(() => expect(screen.getByText("已复制")).toBeTruthy());
  });

  it("supports line-wrap toggle and auto-collapses code blocks over 28 lines", async () => {
    const thirtyFiveLines = Array.from(
      { length: 35 },
      (_, i) => `const line_${String(i + 1)} = ${String(i + 1)};`,
    ).join("\n");
    const md = `\`\`\`ts\n${thirtyFiveLines}\n\`\`\``;
    render(
      <I18nProvider>
        <ThemeProvider>
          <MarkdownContent content={md} />
        </ThemeProvider>
      </I18nProvider>,
    );

    const expandBtn = await screen.findByRole("button", {
      name: "展开全部 (35 行)",
    });
    expect(screen.queryByText(/line_35/)).toBeNull();

    fireEvent.click(expandBtn);
    expect(screen.getByText(/line_35/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "收起代码" })).toBeTruthy();

    const wrapBtn = screen.getByRole("button", { name: "自动换行" });
    expect(wrapBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(wrapBtn);
    expect(
      screen
        .getByRole("button", { name: "取消换行" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });
});
