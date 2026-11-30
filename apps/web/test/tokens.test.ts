import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DARK_TOKENS, statusTone, TOKENS } from "../src/tokens.js";

/**
 * P13 `04` §5 / `06` EC-10 + TR-WPU-V1: token single source (light + deep
 * forest dark), CJK monospace fallback, WCAG 2.1 AA contrast floors, and zero
 * color/font-size literals in component sources.
 */

function extractBlock(css: string, selectorPattern: RegExp): string {
  const match = css.match(selectorPattern);
  if (match === null || match[1] === undefined) {
    throw new Error(
      `src/tokens.css missing block for ${String(selectorPattern)}`,
    );
  }
  return match[1];
}

function extractArborDeclarations(block: string): Record<string, string> {
  const declared: Record<string, string> = {};
  for (const match of block.matchAll(/(--arbor-[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    declared[match[1] ?? ""] = (match[2] ?? "").trim().replace(/\s+/g, " ");
  }
  return declared;
}

function relativeLuminance(hex: string): number {
  const clean = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
    throw new Error(`Expected 6-digit hex color, got ${hex}`);
  }
  const channels = [0, 2, 4].map((offset) => {
    const srgb = Number.parseInt(clean.slice(offset, offset + 2), 16) / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return (
    0.2126 * (channels[0] ?? 0) +
    0.7152 * (channels[1] ?? 0) +
    0.0722 * (channels[2] ?? 0)
  );
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function collectSourceFiles(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      collectSourceFiles(path, found);
    } else if (/\.(tsx?|css)$/.test(entry)) {
      found.push(path);
    }
  }
  return found;
}

const srcRoot = join(process.cwd(), "src");
const tokenFiles = new Set([
  join(srcRoot, "tokens.css"),
  join(srcRoot, "tokens.ts"),
]);

describe("EC-10 design token single source (neutral light + dark)", () => {
  it("tokens.css :root and :root[data-theme='dark'] mirror TOKENS and DARK_TOKENS", () => {
    const css = readFileSync(join(srcRoot, "tokens.css"), {
      encoding: "utf8",
    });
    const lightBlock = extractBlock(css, /:root\s*\{([^}]*)\}/);
    const darkBlock = extractBlock(
      css,
      /:root\[data-theme="dark"\]\s*\{([^}]*)\}/,
    );
    expect(extractArborDeclarations(lightBlock)).toEqual(TOKENS);
    expect(extractArborDeclarations(darkBlock)).toEqual(DARK_TOKENS);
    expect(Object.keys(DARK_TOKENS).sort()).toEqual(Object.keys(TOKENS).sort());
    expect(lightBlock).toContain("color-scheme: light;");
    expect(darkBlock).toContain("color-scheme: dark;");
  });

  it("keeps navigation text legible on both sidebar surfaces", () => {
    for (const map of [TOKENS, DARK_TOKENS]) {
      for (const surface of [map["--arbor-rail"], map["--arbor-rail-raised"]]) {
        for (const text of [
          map["--arbor-rail-ink"],
          map["--arbor-rail-muted"],
        ]) {
          expect(contrastRatio(text, surface)).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
    // The shell is a neutral inset around the base panel in both themes.
    expect(TOKENS["--arbor-rail"]).toBe("#fafafa");
    expect(DARK_TOKENS["--arbor-rail"]).toBe("#080808");
  });

  it("includes CJK fallback on --arbor-font-mono to prevent Linux tofu boxes", () => {
    for (const map of [TOKENS, DARK_TOKENS]) {
      expect(map["--arbor-font-mono"]).toContain("Noto Sans Mono CJK SC");
      expect(map["--arbor-font-mono"]).toContain("Noto Sans SC Variable");
    }
  });

  it("differentiates nested surface elevation and satisfies WCAG 2.1 AA contrast in both themes", () => {
    for (const [themeName, map] of [
      ["light", TOKENS],
      ["dark", DARK_TOKENS],
    ] as const) {
      expect(
        map["--arbor-paper-2"],
        `${themeName}: nested surface must differ from primary card surface`,
      ).not.toBe(map["--arbor-surface"]);

      const surfaces = [
        map["--arbor-paper"],
        map["--arbor-paper-2"],
        map["--arbor-surface"],
        map["--arbor-leaf-pale"],
      ];
      const textTokens = [
        ["--arbor-ink", map["--arbor-ink"]],
        ["--arbor-ink-soft", map["--arbor-ink-soft"]],
        ["--arbor-muted", map["--arbor-muted"]],
        ["--arbor-leaf-bright", map["--arbor-leaf-bright"]],
        ["--arbor-attention", map["--arbor-attention"]],
        ["--arbor-danger-ink", map["--arbor-danger-ink"]],
      ] as const;

      for (const [tokenName, fg] of textTokens) {
        for (const bg of surfaces) {
          expect(
            contrastRatio(fg, bg),
            `${themeName} ${tokenName} (${fg}) on ${bg}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }

      for (const fill of [
        map["--arbor-leaf"],
        map["--arbor-leaf-hover"],
        map["--arbor-danger"],
        map["--arbor-danger-hover"],
      ]) {
        expect(
          contrastRatio(map["--arbor-on-primary"], fill),
          `${themeName} on-primary on ${fill}`,
        ).toBeGreaterThanOrEqual(4.5);
      }

      expect(
        contrastRatio(map["--arbor-line-strong"], map["--arbor-surface"]),
        `${themeName} control border contrast`,
      ).toBeGreaterThanOrEqual(3.0);
    }
  });

  it("component sources contain no hex/rgb/hsl colors and no px font sizes", () => {
    const scanned = collectSourceFiles(srcRoot).filter(
      (path) => !tokenFiles.has(path),
    );
    expect(scanned.length).toBeGreaterThan(0);
    const violations: string[] = [];
    for (const path of scanned) {
      const source = readFileSync(path, { encoding: "utf8" });
      if (
        /#[0-9a-fA-F]{6}(?![0-9a-fA-F])/.test(source) ||
        /#[0-9a-fA-F]{3}(?![0-9a-fA-F])/.test(source)
      ) {
        violations.push(`${path}: hex color literal`);
      }
      if (/rgba?\(|hsl\(/i.test(source)) {
        violations.push(`${path}: rgb()/rgba()/hsl() color literal`);
      }
      if (/font-size\s*:\s*\d+px/i.test(source)) {
        violations.push(`${path}: px font-size literal`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("TR-WPU-A/V1 keeps the product shell sans-first with botanical tokens", () => {
    const tokens = TOKENS as Readonly<Record<string, string>>;
    const css = readFileSync(join(srcRoot, "tokens.css"), {
      encoding: "utf8",
    });
    expect(tokens["--arbor-font-sans"]).toContain("sans-serif");
    expect(tokens["--arbor-radius"]).not.toBe("3px");
    expect(tokens["--arbor-radius-small"]).not.toBe("2px");
    expect(tokens["--arbor-paper"]).not.toBe("#f4efe6");
    expect(tokens["--arbor-surface"]).toBe("#ffffff");
    expect(tokens["--arbor-leaf"]).not.toBe(tokens["--arbor-branch"]);
    expect(tokens["--arbor-row-height"]).not.toBe("34px");
    expect(css).toMatch(
      /body\s*\{[\s\S]*?font-family:\s*var\(--arbor-font-sans\)/,
    );
  });

  it("uses serif in no UI primitive after the TR-WPU-A supersession", () => {
    const violations = collectSourceFiles(srcRoot)
      .filter((path) => !tokenFiles.has(path))
      .filter((path) =>
        /font-family\s*:\s*var\(--arbor-font-serif\)/.test(
          readFileSync(path, { encoding: "utf8" }),
        ),
      );
    expect(violations).toEqual([]);
  });

  it("statusTone maps label families per the frozen table", () => {
    expect(statusTone("Pass")).toBe("leaf");
    expect(statusTone("COMPLETED")).toBe("leaf");
    expect(statusTone("waiting-blocked")).toBe("danger");
    expect(statusTone("ActionRequired")).toBe("danger");
    expect(statusTone("pending")).toBe("attention");
    expect(statusTone("Unknown")).toBe("attention");
    expect(statusTone("retired")).toBe("muted");
    expect(statusTone("some-future-label")).toBe("muted");
  });
});
