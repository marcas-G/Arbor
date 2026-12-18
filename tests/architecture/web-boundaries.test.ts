import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  collectIdentifierNames,
  collectModuleSpecifiers,
  collectStringLiterals,
  type ParsedSourceFile,
  parseSourceFile,
  walkSourceFiles,
} from "./ast-utils.js";

/**
 * P13 `01` §1/§5 + `06` EC-2/EC-9 — the apps/web boundary:
 *
 * I1/EC-2  zero backend imports except `@arbor/api-contracts` (type-only);
 *          no node builtins; no repo-package source reach-through.
 * I3       every network touch is a whitelist URL (`/views/...`, the exact
 *          local-authenticated GET `/project-resources`, `/commands`, `/ws`)
 *          — mutations ONLY via `/commands`.
 * EC-9     no `/search` surface anywhere in the client (out-of-v1).
 */

const repoRoot = join(import.meta.dirname, "..", "..");
const webRoot = join(repoRoot, "apps", "web");

const sourceFiles = walkSourceFiles(join(webRoot, "src"), [
  ".ts",
  ".tsx",
  ".css",
]);

const parsedCodeFiles: ReadonlyArray<{
  readonly file: string;
  readonly source: string;
  readonly parsed: ParsedSourceFile;
}> = sourceFiles
  .filter((file) => file.endsWith(".ts") || file.endsWith(".tsx"))
  .map((file) => {
    const source = readFileSync(file, "utf8");
    return { file, source, parsed: parseSourceFile(file, source) };
  });

describe("-web-boundaries", () => {
  it("I1/EC-2: apps/web imports no backend package except @arbor/api-contracts (type-only)", () => {
    for (const { file, parsed } of parsedCodeFiles) {
      for (const site of collectModuleSpecifiers(parsed)) {
        if (site.specifier.startsWith("@arbor/")) {
          expect(
            site.specifier,
            `${file}:${site.line}: only @arbor/api-contracts is importable`,
          ).toBe("@arbor/api-contracts");
        }
        expect(
          site.specifier.startsWith("node:"),
          `${file}:${site.line}: node builtins are forbidden in the browser client`,
        ).toBe(false);
      }
    }
  });

  it("I1/EC-2: api-contracts is imported type-only", () => {
    for (const { file, parsed } of parsedCodeFiles) {
      for (const site of collectModuleSpecifiers(parsed)) {
        if (site.specifier === "@arbor/api-contracts") {
          expect(
            site.typeOnly,
            `${file}:${site.line}: @arbor/api-contracts must be a type-only import`,
          ).toBe(true);
        }
      }
    }
  });

  it("I3: network URLs are exactly the whitelist plus the governed local host surfaces (TR-WPU-V1)", () => {
    const allowed = new Set([
      "/auth/exchange",
      "/auth/logout",
      "/commands",
      "/project-directories",
      "/project-resources",
      "/projects",
      "/ws",
      "/conversation-progress/",
      "/model-setup",
      "/host-config/models",
      "/host-config/websearch",
      "/host-config/external-services",
      "/host-config/notifications",
      "/host-config/finops",
      "/host-config/mcp",
      "/host-config/plugins",
      "/host-config/hooks",
      "/host-config/memory",
      "/host-config/migrate",
      "/host-config/routing",
      "/host-config/ollama",
      "/host-config/schedules",
      "/host-preview",
      "/host-maintenance/backups",
      "/host-maintenance/version-check",
      "/api/v1/environment/recheck",
      "/api/v1/global-search",
      "/api/v1/settings/agent-preferences",
      "/api/v1/settings/dreaming-policy",
      "/api/v1/settings/models",
      "/api/v1/settings/search",
      "/api/v1/settings/git-credentials",
      "/api/v1/settings/external-services",
      "/api/v1/settings/notifications",
      "/api/v1/settings/notifications/test",
      "/api/v1/settings/finops",
      "/api/v1/settings/mcp",
      "/api/v1/settings/mcp/import",
      "/api/v1/settings/skills",
      "/api/v1/settings/plugins",
      "/api/v1/settings/hooks",
      "/api/v1/settings/hooks/test",
      "/api/v1/settings/memory",
      "/api/v1/settings/migrate",
      "/api/v1/settings/routing",
      "/api/v1/settings/ollama",
      "/api/v1/settings/schedules",
      "/api/v1/settings/trusted-directories",
    ]);
    const transportApis = [
      "fetch",
      "WebSocket",
      "EventSource",
      "XMLHttpRequest",
    ];
    for (const { file, parsed } of parsedCodeFiles) {
      const identifiers = collectIdentifierNames(parsed);
      const usesTransport = transportApis.some((api) => identifiers.has(api));
      if (!usesTransport) continue;
      for (const literal of collectStringLiterals(parsed)) {
        if (!/^\/[a-z][a-z0-9/_-]*$/.test(literal)) continue;
        const isAllowed =
          literal.startsWith("/views/") ||
          literal.startsWith("/conversation-progress/") ||
          literal.startsWith("/host-workspace/") ||
          literal.startsWith("/host-preview") ||
          literal.startsWith("/host-maintenance/") ||
          literal.startsWith("/api/v1/maintenance/") ||
          literal.startsWith("/api/v1/settings/models/") ||
          literal.startsWith("/api/v1/settings/mcp/") ||
          literal.startsWith("/api/v1/settings/skills/") ||
          literal.startsWith("/api/v1/settings/plugins/") ||
          literal.startsWith("/api/v1/settings/memory/") ||
          literal.startsWith("/api/v1/settings/schedules/") ||
          literal.startsWith("/api/v1/blobs/") ||
          literal.startsWith("/api/v1/workspaces/") ||
          literal.startsWith("/api/v1/works/") ||
          literal.startsWith("/api/v1/projects/") ||
          allowed.has(literal);
        expect(
          isAllowed,
          `${file}: non-whitelisted network literal "${literal}" in transport module`,
        ).toBe(true);
      }
    }

    const resourceCatalog = readFileSync(
      join(webRoot, "src", "api", "transport.ts"),
      "utf8",
    );
    const requestStart = resourceCatalog.indexOf(
      'fetch("/project-resources", {',
    );
    expect(requestStart).toBeGreaterThanOrEqual(0);
    const requestEnd = resourceCatalog.indexOf("});", requestStart);
    expect(requestEnd).toBeGreaterThan(requestStart);
    const requestInit = resourceCatalog.slice(requestStart, requestEnd);
    expect(requestInit).toContain("Authorization");
    expect(requestInit).not.toMatch(/\bmethod\s*:/);
    expect(requestInit).not.toMatch(/\bbody\s*:/);

    const setup = readFileSync(
      join(webRoot, "src", "pages", "ModelSetupGate.tsx"),
      "utf8",
    );
    expect(setup).toContain('fetch("/model-setup"');
    expect(setup).toContain('method: "POST"');
    expect(setup).toContain("apiKey");
  });

  it("I3/EC-6: domain mutations go through POST /commands only — REST PUT/DELETE restricted to governed /api/v1/* clients", () => {
    const restApiClientsAllowedPutDelete = new Set([
      join(webRoot, "src", "api", "agentPreferences.ts"),
      join(webRoot, "src", "api", "batch4Platform.ts"),
      join(webRoot, "src", "api", "hostConfig.ts"),
      join(webRoot, "src", "api", "mcpHooksTerminal.ts"),
      join(webRoot, "src", "api", "workspaceInteractions.ts"),
      join(webRoot, "src", "api", "workspaceMemory.ts"),
      join(webRoot, "src", "api", "workspacePermissionMode.ts"),
    ]);
    for (const { file, parsed } of parsedCodeFiles) {
      const literals = collectStringLiterals(parsed);
      expect(
        literals.includes("PATCH"),
        `${file}: non-POST mutation method "PATCH"`,
      ).toBe(false);
      if (restApiClientsAllowedPutDelete.has(file)) {
        expect(
          literals.includes("/commands") ||
            literals.some((literal) => literal.startsWith("/views/")),
          `${file}: governed REST /api/v1/* client must not mix with /commands or /views/`,
        ).toBe(false);
        continue;
      }
      for (const method of ["PUT", "DELETE"] as const) {
        expect(
          literals.includes(method),
          `${file}: non-POST mutation method "${method}"`,
        ).toBe(false);
      }
    }
  });

  it("EC-9: no content search surface in the client (websearch host credential config allowed per TR-WPU-V1)", () => {
    for (const { file, parsed } of parsedCodeFiles) {
      for (const literal of collectStringLiterals(parsed)) {
        if (literal === "/api/v1/settings/search") continue;
        expect(
          /(?:^|(?<!:))\/search(?:\/|$|\?)/i.test(literal),
          `${file}: search surface "${literal}" is out-of-v1`,
        ).toBe(false);
      }
    }
    for (const file of sourceFiles.filter((f) => f.endsWith(".css"))) {
      expect(
        /(?:^|(?<!:))\/search(?:\/|$|\?)/i.test(readFileSync(file, "utf8")),
        `${file}: search surface is out-of-v1`,
      ).toBe(false);
    }
  });

  it("TR-W2: the daemon static face serves only files — no API route addition", () => {
    const staticFacePath = join(
      repoRoot,
      "apps/single-workspace/src/transport/static-assets.ts",
    );
    const staticFaceParsed = parseSourceFile(
      staticFacePath,
      readFileSync(staticFacePath, "utf8"),
    );
    for (const literal of collectStringLiterals(staticFaceParsed)) {
      expect(literal).not.toMatch(/\/views|\/commands/);
    }
  });
});
