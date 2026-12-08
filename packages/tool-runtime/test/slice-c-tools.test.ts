import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { afterEach, describe, expect } from "vitest";
import {
  editExecutor,
  makeFetchExecutor,
  multiEditExecutor,
  readExecutor,
  websearchExecutor,
  writeExecutor,
} from "../src/index.js";
import { makeWebSearchPort } from "../src/tools/websearch.js";
import { executeFsTool, fsToolSandbox } from "./fs-tool-harness.js";

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Slice C core tool ergonomics & correctness", () => {
  it.effect(
    "write creates new files with readable 0644 permissions (not 0600)",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir("arbor-write-mode-");
        const sandbox = fsToolSandbox(root, "ReadWrite");
        const result = yield* executeFsTool(
          writeExecutor,
          {
            toolName: "write",
            toolVersion: "1",
            argumentsJson: JSON.stringify({
              target: { mount: "workspace", path: "public.txt" },
              content: "hello\n",
            }),
          },
          sandbox,
        );
        expect(result.settlement._tag).toBe("Success");
        const mode = lstatSync(join(root, "public.txt")).mode & 0o777;
        // Subject to process umask, group/other read bit is present unless umask strips 0o044.
        expect(mode & 0o600).toBe(0o600);
        expect(
          (mode & 0o044) !== 0 || (process.umask() & 0o044) === 0o044,
        ).toBe(true);
      }),
  );

  it.effect(
    "edit and multi_edit match LF oldString against CRLF files and preserve CRLF",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir("arbor-crlf-edit-");
        const sandbox = fsToolSandbox(root, "ReadWrite");
        const filePath = join(root, "crlf.txt");
        writeFileSync(filePath, "alpha\r\nbeta\r\ngamma\r\n");

        const editRes = yield* executeFsTool(
          editExecutor,
          {
            toolName: "edit",
            toolVersion: "1",
            argumentsJson: JSON.stringify({
              target: { mount: "workspace", path: "crlf.txt" },
              oldString: "alpha\nbeta",
              newString: "alpha\nBETA_UPDATED",
            }),
          },
          sandbox,
        );
        expect(editRes.settlement._tag).toBe("Success");
        expect(readFileSync(filePath, "utf8")).toBe(
          "alpha\r\nBETA_UPDATED\r\ngamma\r\n",
        );

        const multiRes = yield* executeFsTool(
          multiEditExecutor,
          {
            toolName: "multi_edit",
            toolVersion: "1",
            argumentsJson: JSON.stringify({
              target: { mount: "workspace", path: "crlf.txt" },
              edits: [
                {
                  oldString: "BETA_UPDATED\ngamma",
                  newString: "beta2\ngamma2",
                },
              ],
            }),
          },
          sandbox,
        );
        expect(multiRes.settlement._tag).toBe("Success");
        expect(readFileSync(filePath, "utf8")).toBe(
          "alpha\r\nbeta2\r\ngamma2\r\n",
        );
      }),
  );

  it.effect(
    "read sets nextOffset to the end of kept head slice when truncated mid-file",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir("arbor-read-nextoffset-");
        const sandbox = fsToolSandbox(root, "ReadOnly");
        const lines = Array.from(
          { length: 2000 },
          (_, i) => `line-${String(i).padStart(4, "0")} ${"x".repeat(40)}`,
        ).join("\n");
        writeFileSync(join(root, "large.txt"), lines);
        const result = yield* executeFsTool(
          readExecutor,
          {
            toolName: "read",
            toolVersion: "2",
            argumentsJson: JSON.stringify({
              target: { mount: "workspace", path: "large.txt" },
              offset: 0,
            }),
          },
          sandbox,
        );
        expect(result.settlement._tag).toBe("Success");
        const parsed = JSON.parse(result.observation.text) as {
          readonly truncated: boolean;
          readonly nextOffset: number;
        };
        expect(parsed.truncated).toBe(true);
        // Should advance by kept head slice, never jumping all the way past the omitted middle.
        expect(parsed.nextOffset).toBeGreaterThan(0);
        expect(parsed.nextOffset).toBeLessThan(20_000);
      }),
  );

  it.effect(
    "fetch strips #fragment before requesting and preserves HTML block newlines",
    () =>
      Effect.gen(function* () {
        let seenUrl = "";
        const fetchTool = makeFetchExecutor({
          download: async ({ url }) => {
            seenUrl = url;
            return {
              finalUrl: url,
              contentType: "text/html; charset=utf-8",
              bytes: Buffer.from(
                "<h1>Title</h1><p>First line<br>Second line</p><pre>const a = 1;\nconst b = 2;</pre>",
              ),
            };
          },
        });
        const result = yield* fetchTool.execute({
          intent: {
            toolName: "fetch",
            argumentsJson: JSON.stringify({
              url: "https://example.com/docs/page#section-2",
            }),
          } as never,
          definition: {} as never,
          context: {} as never,
          sandbox: {} as never,
          regions: [],
        });
        expect(seenUrl).toBe("https://example.com/docs/page");
        expect(result.settlement._tag).toBe("Success");
        const parsed = JSON.parse(result.observation.text) as {
          readonly content: string;
        };
        expect(parsed.content).toContain(
          "Title\nFirst line\nSecond line\n\nconst a = 1;\nconst b = 2;",
        );
      }),
  );

  it.effect("websearch reads Brave item.description into snippet", () =>
    Effect.gen(function* () {
      const port = makeWebSearchPort({
        providerKind: "brave",
        endpoint: "https://api.search.brave.com",
        apiKey: "brave-test-key",
        request: async () => ({
          status: 200,
          headers: { "content-type": "application/json" },
          body: (async function* () {
            yield new TextEncoder().encode(
              JSON.stringify({
                web: {
                  results: [
                    {
                      title: "Brave hit",
                      url: "https://example.com",
                      description: "Brave description snippet",
                    },
                  ],
                },
              }),
            );
          })(),
          close: () => undefined,
        }),
      });
      const res = yield* websearchExecutor.execute({
        intent: {
          toolName: "websearch",
          argumentsJson: JSON.stringify({ query: "arbor" }),
        } as never,
        definition: {} as never,
        context: {} as never,
        sandbox: {} as never,
        regions: [],
        webSearch: port,
      });
      expect(res.settlement._tag).toBe("Success");
      expect(res.observation.text).toContain("Brave description snippet");
    }),
  );
});
