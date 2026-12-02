import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxHandle, ToolExecutionContext } from "@arbor/ports";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  deleteExecutor,
  editExecutor,
  makeFetchExecutor,
  makeWebSearchPort,
  moveExecutor,
  websearchExecutor,
} from "../src/index.js";
import type {
  ToolExecutionResult,
  ToolExecutor,
} from "../src/runtime/types.js";
import type { NetworkDownload } from "../src/tools/network-safety.js";

let root: string;

const sandbox = (
  access: "ReadOnly" | "ReadWrite" = "ReadWrite",
): SandboxHandle => ({
  handleId: "part-3b",
  rootPath: root,
  writableRegions: [],
  mounts: [
    {
      ref: "workspace",
      rootPath: root,
      region: { resourceSpaceId: "filesystem", normalizedRegion: {} },
      access,
    },
  ],
});

const invoke = (
  executor: ToolExecutor,
  input: unknown,
  extra: Partial<Parameters<ToolExecutor["execute"]>[0]> = {},
): Promise<ToolExecutionResult> =>
  Effect.runPromise(
    executor.execute({
      intent: {
        invocationId: "tin_part_3b" as never,
        callRef: "call",
        toolName: executor.name,
        toolVersion: "1",
        argumentsJson: JSON.stringify(input),
        approvalId: null,
      },
      definition: {} as never,
      context: {} as ToolExecutionContext,
      sandbox: sandbox(),
      regions: [],
      ...extra,
    } as Parameters<ToolExecutor["execute"]>[0]),
  );

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "arbor-part-3b-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("Part 3B filesystem tools", () => {
  it("edits one exact match and requires replaceAll for repeated matches", async () => {
    writeFileSync(join(root, "value.txt"), "one two one\n");
    const ambiguous = await invoke(editExecutor, {
      target: { mount: "workspace", path: "value.txt" },
      oldString: "one",
      newString: "ONE",
    });
    expect(ambiguous.settlement._tag).toBe("ExpectedFailure");
    expect(readFileSync(join(root, "value.txt"), "utf8")).toBe("one two one\n");

    const replaced = await invoke(editExecutor, {
      target: { mount: "workspace", path: "value.txt" },
      oldString: "one",
      newString: "ONE",
      replaceAll: true,
    });
    expect(replaced.settlement._tag).toBe("Success");
    expect(readFileSync(join(root, "value.txt"), "utf8")).toBe("ONE two ONE\n");
  });

  it("rejects edit through a symlink", async () => {
    const outside = mkdtempSync(join(tmpdir(), "arbor-part-3b-outside-"));
    try {
      writeFileSync(join(outside, "secret.txt"), "secret");
      symlinkSync(join(outside, "secret.txt"), join(root, "secret.txt"));
      const result = await invoke(editExecutor, {
        target: { mount: "workspace", path: "secret.txt" },
        oldString: "secret",
        newString: "changed",
      });
      expect(result.settlement._tag).toBe("ExpectedFailure");
      expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("secret");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("protects the workspace root and .git from delete", async () => {
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, "keep.txt"), "keep");
    const rootResult = await invoke(deleteExecutor, {
      target: { mount: "workspace", path: "." },
    });
    const gitResult = await invoke(deleteExecutor, {
      target: { mount: "workspace", path: ".git" },
      recursive: true,
    });
    expect(rootResult.settlement._tag).toBe("ExpectedFailure");
    expect(gitResult.settlement._tag).toBe("ExpectedFailure");
    expect(lstatSync(join(root, "keep.txt")).isFile()).toBe(true);
  });

  it("moves files with overwrite control and rejects descendant targets", async () => {
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, "dst"));
    writeFileSync(join(root, "src", "value.txt"), "source");
    writeFileSync(join(root, "dst", "value.txt"), "existing");
    const denied = await invoke(moveExecutor, {
      source: { mount: "workspace", path: "src/value.txt" },
      target: { mount: "workspace", path: "dst/value.txt" },
    });
    expect(denied.settlement._tag).toBe("ExpectedFailure");

    const moved = await invoke(moveExecutor, {
      source: { mount: "workspace", path: "src/value.txt" },
      target: { mount: "workspace", path: "dst/value.txt" },
      overwrite: true,
    });
    expect(moved.settlement._tag).toBe("Success");
    expect(readFileSync(join(root, "dst", "value.txt"), "utf8")).toBe("source");

    mkdirSync(join(root, "folder"));
    const descendant = await invoke(moveExecutor, {
      source: { mount: "workspace", path: "folder" },
      target: { mount: "workspace", path: "folder/nested" },
    });
    expect(descendant.settlement._tag).toBe("ExpectedFailure");
  });
});

describe("Part 3B network tools", () => {
  it("fetches bounded untrusted text and strips executable HTML content", async () => {
    const download = async (): Promise<NetworkDownload> => ({
      finalUrl: "https://example.com/",
      contentType: "text/html",
      bytes: new TextEncoder().encode(
        "<html><style>hidden</style><body>Hello&nbsp;world<script>alert(1)</script></body></html>",
      ),
    });
    const executor = makeFetchExecutor({ download });
    const result = await invoke(executor, {
      url: "https://example.com/",
      format: "text",
    });
    expect(result.settlement._tag).toBe("Success");
    expect(result.observation.text).toContain("Hello world");
    expect(result.observation.text).toContain("ExternalUntrustedWebContent");
    expect(result.observation.text).not.toContain("alert(1)");
  });

  it("rejects private and non-standard HTTP targets before a request", async () => {
    const executor = makeFetchExecutor({
      download: async () => {
        throw new Error("request should not run");
      },
    });
    for (const url of [
      "file:///etc/passwd",
      "https://127.0.0.1/",
      "https://169.254.169.254/latest",
      "https://example.com:8080/",
    ]) {
      const result = await invoke(executor, { url });
      expect(result.settlement._tag, url).toBe("ExpectedFailure");
    }
  });

  it("uses a configured web search provider and fails closed without one", async () => {
    const port = makeWebSearchPort({
      providerKind: "custom-json",
      endpoint: "https://search.example.test/",
      apiKey: "secret",
      request: async () => ({
        status: 200,
        headers: { "content-type": "application/json" },
        body: (async function* () {
          yield new TextEncoder().encode(
            JSON.stringify({
              results: [
                {
                  title: "A result",
                  url: "https://example.com/a",
                  snippet: "text",
                },
              ],
            }),
          );
        })(),
        close: () => undefined,
      }),
    });
    const configured = await invoke(
      websearchExecutor,
      { query: "arbor", maxResults: 1 },
      { webSearch: port },
    );
    expect(configured.settlement._tag).toBe("Success");
    expect(configured.observation.text).toContain("https://example.com/a");
    expect(JSON.parse(configured.observation.text).truncated).toBe(false);

    // BE-P0-18: truncated must be true when provider returns more than maxResults
    const multiPort = makeWebSearchPort({
      providerKind: "custom-json",
      endpoint: "https://search.example.test/",
      apiKey: "secret",
      request: async () => ({
        status: 200,
        headers: { "content-type": "application/json" },
        body: (async function* () {
          yield new TextEncoder().encode(
            JSON.stringify({
              results: [
                { title: "A", url: "https://example.com/a", snippet: "a" },
                { title: "B", url: "https://example.com/b", snippet: "b" },
              ],
            }),
          );
        })(),
        close: () => undefined,
      }),
    });
    const truncatedRes = await invoke(
      websearchExecutor,
      { query: "arbor", maxResults: 1 },
      { webSearch: multiPort },
    );
    expect(truncatedRes.settlement._tag).toBe("Success");
    const parsedTruncated = JSON.parse(truncatedRes.observation.text) as {
      results: ReadonlyArray<unknown>;
      truncated: boolean;
    };
    expect(parsedTruncated.results).toHaveLength(1);
    expect(parsedTruncated.truncated).toBe(true);

    const unavailable = await invoke(websearchExecutor, { query: "arbor" });
    expect(unavailable.settlement._tag).toBe("ExpectedFailure");
  });
});
