import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeClarificationStore } from "../src/runtime/clarification-store.js";
import { makeNotificationSettingsStore } from "../src/settings/notification-settings.js";
import {
  buildWorkspaceCustomizations,
  collectWorkspaceMentionCandidates,
  resolveWorkspaceMentions,
} from "../src/transport/v1-workspace-interactions-handlers.js";

describe("Batch 1 (#210/#211): workspace mentions, clarifications & notification settings", () => {
  const dirs: string[] = [];
  const makeTmp = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "arbor-ws-interact-"));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("discovers and resolves workspace @file/@folder mentions safely without escaping root", () => {
    const root = makeTmp();
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "app.ts"), "export const answer = 42;\n");
    writeFileSync(join(root, "AGENTS.md"), "# Rules\n");

    const candidates = collectWorkspaceMentionCandidates(root, "app");
    expect(candidates.some((c) => c.label === "@src/app.ts")).toBe(true);

    const resolved = resolveWorkspaceMentions(root, [
      { kind: "file", path: "src/app.ts", label: "@src/app.ts" },
      { kind: "file", path: "../etc/passwd", label: "@../etc/passwd" },
      { kind: "folder", path: "src", label: "@src" },
    ]);
    expect(resolved).toHaveLength(2);
    expect(resolved[0]?.content).toContain("answer = 42");
    expect(resolved[1]?.content).toContain("app.ts");

    const customizations = buildWorkspaceCustomizations("ws_test", root);
    expect(
      customizations.projectInstructions.map((d) => d.relativePath),
    ).toContain("AGENTS.md");
  });

  it("persists and answers clarification requests cleanly", () => {
    const dataDir = makeTmp();
    const store = makeClarificationStore(dataDir);
    const created = store.create({
      workspaceId: "ws_test",
      questions: [
        {
          id: "q1",
          question: "Which transport?",
          multiSelect: false,
          options: [
            { label: "Streamable HTTP", recommended: true },
            { label: "stdio" },
          ],
        },
      ],
    });
    expect(created.status).toBe("Pending");
    expect(store.listForWorkspace("ws_test")).toHaveLength(1);

    const answered = store.answer({
      workspaceId: "ws_test",
      requestId: created.requestId,
      answers: { q1: ["Streamable HTTP"] },
    });
    expect(answered?.status).toBe("Answered");
    expect(answered?.answers).toEqual({ q1: ["Streamable HTTP"] });
  });

  it("stores notification settings with safe URL validation and dispatches webhooks only when opted in", async () => {
    const dataDir = makeTmp();
    const dispatched: Array<{ url: string; body: string }> = [];
    const store = makeNotificationSettingsStore(dataDir, (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      dispatched.push({
        url: String(url),
        body: String(init?.body ?? ""),
      });
      return new Response("ok", { status: 200 });
    }) as typeof fetch);

    // Zero outbound calls by default
    const initial = await store.dispatchWebhook({
      kind: "ActionRequired",
      workspaceId: "ws_test",
      title: "Approval needed",
      summary: "git push",
    });
    expect(initial.sent).toBe(false);
    expect(dispatched).toHaveLength(0);

    expect(() =>
      store.update({
        browserNotificationsEnabled: true,
        tabBadgeEnabled: true,
        soundEnabled: false,
        webhookUrl: "http://evil.example.com/hook",
        webhookEvents: ["ActionRequired"],
      }),
    ).toThrow();

    store.update({
      browserNotificationsEnabled: true,
      tabBadgeEnabled: true,
      soundEnabled: false,
      webhookUrl: "https://hooks.example.com/arbor",
      webhookEvents: ["ActionRequired"],
    });

    const sent = await store.dispatchWebhook({
      kind: "ActionRequired",
      workspaceId: "ws_test",
      title: "Approval needed",
      summary: "git push",
    });
    expect(sent.sent).toBe(true);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.url).toBe("https://hooks.example.com/arbor");
  });
});
