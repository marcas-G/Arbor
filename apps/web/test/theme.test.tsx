import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  THEME_STORAGE_KEY,
  ThemeProvider,
  useTheme,
} from "../src/theme/ThemeProvider.js";

function ThemeProbe() {
  const { preference, resolvedTheme, setPreference } = useTheme();
  return (
    <div>
      <span data-testid="pref">{preference}</span>
      <span data-testid="resolved">{resolvedTheme}</span>
      <button type="button" onClick={() => setPreference("dark")}>
        切暗色
      </button>
      <button type="button" onClick={() => setPreference("light")}>
        切浅色
      </button>
      <button type="button" onClick={() => setPreference("system")}>
        跟随系统
      </button>
    </div>
  );
}

describe("ThemeProvider (system / light / deep-forest dark)", () => {
  let darkMatches = false;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();

  beforeEach(() => {
    darkMatches = false;
    listeners.clear();
    localStorage.clear();
    delete document.documentElement.dataset.theme;
    vi.stubGlobal(
      "matchMedia",
      vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("dark") ? darkMatches : false,
        media: query,
        onchange: null,
        addEventListener: (
          _type: string,
          cb: (event: MediaQueryListEvent) => void,
        ) => {
          listeners.add(cb);
        },
        removeEventListener: (
          _type: string,
          cb: (event: MediaQueryListEvent) => void,
        ) => {
          listeners.delete(cb);
        },
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => true,
      })),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("defaults to system mode and reflects OS dark scheme changes", async () => {
    darkMatches = true;
    render(
      <ThemeProvider>
        <ThemeProbe />
      </ThemeProvider>,
    );
    expect(screen.getByTestId("pref").textContent).toBe("system");
    expect(screen.getByTestId("resolved").textContent).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");

    act(() => {
      darkMatches = false;
      for (const listener of listeners) {
        listener({ matches: false } as MediaQueryListEvent);
      }
    });
    expect(screen.getByTestId("resolved").textContent).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("persists explicit light/dark choices in localStorage and updates data-theme", async () => {
    const user = userEvent.setup();
    render(
      <ThemeProvider>
        <ThemeProbe />
      </ThemeProvider>,
    );
    await user.click(screen.getByRole("button", { name: "切暗色" }));
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");

    await user.click(screen.getByRole("button", { name: "切浅色" }));
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
  });
});
