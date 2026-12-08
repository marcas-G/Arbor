import { describe, expect, it } from "vitest";
import { handleWave5V1Request } from "../src/transport/v1-maintenance-sealing-handlers.js";
import { buildAttachmentContentDisposition } from "../src/transport/v1-workspace-files-transfer-handlers.js";

describe("Slice D transport fixes", () => {
  it("preserves CJK filenames via RFC 5987 UTF-8 encoding while sanitizing header injection", () => {
    const cjkHeader = buildAttachmentContentDisposition("设计说明 2026.md");
    expect(cjkHeader).toContain('filename="_____2026.md"');
    expect(cjkHeader).toContain(
      "filename*=UTF-8''%E8%AE%BE%E8%AE%A1%E8%AF%B4%E6%98%8E%202026.md",
    );

    const injected = buildAttachmentContentDisposition('bad\r\n"name".txt');
    expect(injected).not.toMatch(/[\r\n]/u);
    expect(injected).toContain('filename="badname.txt"');
  });

  it("includes backup path and canonical arbor backup restore CLI command in GET /api/v1/maintenance/backups", async () => {
    let statusCode = 0;
    let bodyText = "";
    const response = {
      statusCode: 0,
      setHeader: () => undefined,
      writeHead: (code: number) => {
        statusCode = code;
        return response;
      },
      end: (chunk?: string | Buffer) => {
        if (chunk !== undefined) {
          bodyText += String(chunk);
        }
      },
    } as unknown as Parameters<typeof handleWave5V1Request>[1];

    await handleWave5V1Request(
      { headers: {} } as unknown as Parameters<typeof handleWave5V1Request>[0],
      response,
      "/api/v1/maintenance/backups",
      "GET",
      {
        maintenance: {
          listBackups: () => [
            {
              backupId: "bkp_manual_1",
              kind: "manual",
              createdAt: "2026-12-08T10:00:00Z",
              schemaVersion: 59,
              sha256: "abc123",
              sizeBytes: 2048,
              blobCount: 4,
              directory: "/var/lib/arbor/backups/manual/bkp_manual_1",
            },
          ],
        } as never,
      } as never,
    );

    expect(statusCode).toBe(200);
    const parsed = JSON.parse(bodyText) as {
      readonly body: {
        readonly backups: ReadonlyArray<{
          readonly backupId: string;
          readonly path: string;
          readonly restoreCommand: string;
        }>;
      };
    };
    expect(parsed.body.backups[0]?.path).toBe(
      "/var/lib/arbor/backups/manual/bkp_manual_1",
    );
    expect(parsed.body.backups[0]?.restoreCommand).toBe(
      'arbor backup restore "/var/lib/arbor/backups/manual/bkp_manual_1" --data-dir "<new-dir>"',
    );
  });
});
