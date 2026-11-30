import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { MobileTabbar } from "../src/shell/MobileTabbar.js";

const sessionValue: SessionContextValue = {
  token: "tok",
  actor: "user:test",
  projectId: "prj_1",
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("MobileTabbar", () => {
  it("keeps project switching reachable from the More menu", async () => {
    const onOpenProjects = vi.fn();
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SessionContext.Provider value={sessionValue}>
          <MobileTabbar
            route={{ name: "workbench", projectId: "prj_1" }}
            onOpenProjects={onOpenProjects}
          />
        </SessionContext.Provider>
      </QueryClientProvider>,
    );

    await user.click(screen.getByRole("button", { name: "更多" }));
    await user.click(screen.getByRole("menuitem", { name: "项目中心" }));

    expect(onOpenProjects).toHaveBeenCalledTimes(1);
  });
});
