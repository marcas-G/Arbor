import type { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { parse, WorkspaceId } from "@arbor/domain";
import { afterEach, describe, expect, it } from "vitest";
import { discoverProjectInstructionsFromRoot } from "../src/settings/workspace-customization-loader.js";
import { handleWave2PreviewRoute } from "../src/transport/v1-preview-handlers.js";
import { makeWorkspacePreviewGateway } from "../src/transport/workspace-preview-gateway.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Slice B — MEMORY.md discovery & preview enabled/disabled endpoint", () => {
  it("discovers root MEMORY.md always and .arbor/MEMORY.md only when workspace is trusted", () => {
    const repo = mkdtempSync(join(tmpdir(), "arbor-slice-b-mem-"));
    tempDirs.push(repo);
    writeFileSync(join(repo, "AGENTS.md"), "# Agent instructions\n");
    writeFileSync(
      join(repo, "MEMORY.md"),
      "Remember Postgres migration conventions.\n",
    );
    mkdirSync(join(repo, ".arbor"), { recursive: true });
    writeFileSync(
      join(repo, ".arbor", "MEMORY.md"),
      "Trusted workspace note.\n",
    );

    const untrusted = discoverProjectInstructionsFromRoot(repo, {
      trusted: false,
    });
    expect(untrusted.map((d) => [d.relativePath, d.sourceKind])).toEqual([
      ["AGENTS.md", "AgentsMd"],
      ["MEMORY.md", "MemoryMd"],
    ]);

    const trusted = discoverProjectInstructionsFromRoot(repo, {
      trusted: true,
    });
    expect(trusted.map((d) => [d.relativePath, d.sourceKind])).toEqual([
      ["AGENTS.md", "AgentsMd"],
      ["MEMORY.md", "MemoryMd"],
      [".arbor/MEMORY.md", "MemoryMd"],
    ]);
  });

  it("supports POST /api/v1/workspaces/:id/preview with enabled: true (start) and enabled: false (stop)", async () => {
    const wsId = parse(WorkspaceId)("ws_00000000-0000-7000-8000-000000000077");
    const gateway = makeWorkspacePreviewGateway({
      bridge: {
        connect: async () => new PassThrough(),
      },
      isWorkspaceAuthorized: async () => true,
      now: () => "2026-12-08T12:00:00Z",
    });

    const invoke = async (method: string, body?: unknown) => {
      const req = new PassThrough() as unknown as EventEmitter & {
        headers: Record<string, string>;
      };
      req.headers = {};
      let status = 0;
      const chunks: Buffer[] = [];
      let done!: () => void;
      const finished = new Promise<void>((r) => {
        done = r;
      });
      const res = {
        writeHead(code: number) {
          status = code;
          return res;
        },
        end(data?: Buffer | string) {
          if (data !== undefined) {
            chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
          }
          done();
        },
      };
      const handling = handleWave2PreviewRoute(
        req as never,
        res as never,
        `/api/v1/workspaces/${wsId}/preview`,
        method,
        {
          authenticatorConfigured: false,
          previewGateway: gateway,
        },
      );
      if (body !== undefined) {
        (req as unknown as PassThrough).end(JSON.stringify(body));
      } else {
        (req as unknown as PassThrough).end();
      }
      await handling;
      await finished;
      return {
        status,
        json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
          string,
          unknown
        >,
      };
    };

    try {
      const startRes = await invoke("POST", {
        workspaceId: wsId,
        port: 5173,
        enabled: true,
      });
      expect(startRes.status).toBe(200);
      const startBody = startRes.json.body as {
        readonly sandboxPort: number;
        readonly status: string;
        readonly sessions: ReadonlyArray<unknown>;
      };
      expect(startBody.sandboxPort).toBe(5173);
      expect(startBody.status).toBe("Active");
      expect(startBody.sessions).toHaveLength(1);

      const stopRes = await invoke("POST", {
        workspaceId: wsId,
        port: 5173,
        enabled: false,
      });
      expect(stopRes.status).toBe(200);
      const stopBody = stopRes.json.body as {
        readonly stopped: Record<string, unknown>;
        readonly session: unknown;
        readonly sessions: ReadonlyArray<unknown>;
      };
      expect(stopBody.stopped).toMatchObject({
        workspaceId: wsId,
        sandboxPort: 5173,
        status: "Stopped",
      });
      expect(stopBody.session).toBeNull();
      expect(stopBody.sessions).toHaveLength(0);
    } finally {
      await gateway.closeAll();
    }
  });
});
