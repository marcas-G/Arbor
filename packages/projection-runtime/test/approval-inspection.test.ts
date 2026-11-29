import { describe, expect, it } from "vitest";
import {
  inspectApprovalArguments,
  maskInlineSecrets,
} from "../src/approval-inspection.js";

const SHELL_SCHEMA = JSON.stringify({
  type: "object",
  required: ["command", "cwd"],
  properties: {
    command: { type: "string" },
    cwd: {
      type: "object",
      required: ["mount", "path"],
      properties: {
        mount: { type: "string" },
        path: { type: "string" },
      },
    },
  },
});

const SHELL_META = {
  toolName: "shell",
  toolVersion: "2",
  sideEffectSemantics: "Reconcilable",
} as const;

describe("approval-inspection KP-018 secret masking and schema validation", () => {
  it("masks prefixed CLI flags, short -p= flags, lowercase env vars, quoted Bearer/Cookie headers, and escaped quotes without hiding real paths", () => {
    const command = [
      "gh auth login --github-token=custom_pat_secret_123",
      "&& psql --db-password=hunter2_secret",
      "&& cli --my-api-key my_prefixed_api_key",
      "&& mysql -u root -p=mysql_short_secret",
      "&& openai_api_key=my_lower_secret_123 node src/auth/token-store.ts",
      '&& curl -H "Authorization: Bearer \\"my-quoted-secret-123\\"" -H \'Cookie: "session=quoted_cookie_secret"\' https://x.com',
      '&& tool --token "abc\\"def_secret_tail"',
      "&& mkdir -p src/auth/token-store.ts --target out --mount workspace --path src/index.ts",
      "&& mv proof.txt done.txt",
    ].join(" ");

    const maskedDirect = maskInlineSecrets(command);
    expect(maskedDirect).toContain("src/auth/token-store.ts");
    expect(maskedDirect).toContain("--target out");
    expect(maskedDirect).toContain("--mount workspace");
    expect(maskedDirect).toContain("--path src/index.ts");
    expect(maskedDirect).toContain("mv proof.txt");
    expect(maskedDirect).toContain("mkdir -p src/auth/token-store.ts");

    const inspected = inspectApprovalArguments(
      JSON.stringify({
        command,
        cwd: { mount: "workspace", path: `very/${"long/".repeat(200)}dir` },
      }),
      SHELL_SCHEMA,
      SHELL_META,
    );
    expect(inspected).not.toBeNull();
    expect(inspected?.inspectable).toBe(true);
    expect(inspected?.cwd).toBeDefined();
    expect((inspected?.cwd ?? "").length).toBeLessThanOrEqual(512);
    expect(inspected?.command).toContain("mv proof.txt");

    const serialized = JSON.stringify(inspected);
    for (const secret of [
      "custom_pat_secret_123",
      "hunter2_secret",
      "my_prefixed_api_key",
      "mysql_short_secret",
      "my_lower_secret_123",
      "my-quoted-secret-123",
      "quoted_cookie_secret",
      "def_secret_tail",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("marks type-mismatched and prototype-keyed required mismatches as inspectable: false", () => {
    const wrongType = inspectApprovalArguments(
      JSON.stringify({
        command: 123,
        cwd: { mount: "workspace", path: "." },
      }),
      SHELL_SCHEMA,
      SHELL_META,
    );
    expect(wrongType?.inspectable).toBe(false);

    const protoSchema = JSON.stringify({
      type: "object",
      required: ["toString"],
      properties: {
        toString: { type: "string" },
      },
    });
    const missingOwnProtoKey = inspectApprovalArguments(
      "{}",
      protoSchema,
      SHELL_META,
    );
    expect(missingOwnProtoKey?.inspectable).toBe(false);
  });

  it("masks inline secrets in linear time without ReDoS on unclosed escaped quotes followed by backslashes", () => {
    const payloads = [
      `Authorization: Bearer \\"${"\\\\".repeat(200)}`,
      `Authorization: Bearer \\"${"\\".repeat(200)}`,
      `curl -H "Cookie: \\"${"\\".repeat(200)}`,
      `cli --token=\\"${"\\".repeat(200)}`,
      `cli --token="\\"${"\\".repeat(200)}`,
    ];
    for (const payload of payloads) {
      const start = performance.now();
      const masked = maskInlineSecrets(payload);
      const elapsedMs = performance.now() - start;
      expect(typeof masked).toBe("string");
      expect(elapsedMs).toBeLessThan(50);
    }
  });

  it("masks underscore-prefixed CLI flags while preserving URLs after --no-auth / --no_auth", () => {
    const secretCmd =
      "tool --github_token=adv_underscore_secret_1 --db_password=adv_underscore_secret_3 --api_key adv_underscore_secret_2";
    const maskedSecrets = maskInlineSecrets(secretCmd);
    expect(maskedSecrets).toBe(
      "tool --github_token=[redacted] --db_password=[redacted] --api_key [redacted]",
    );

    const noAuthCmd =
      "curl --no-auth https://public.example.com/status && curl --no_auth https://public.example.com/health";
    expect(maskInlineSecrets(noAuthCmd)).toBe(noAuthCmd);

    const noAuthTokenCmd =
      "curl --no-auth-token=secret_token_val https://public.example.com/status";
    expect(maskInlineSecrets(noAuthTokenCmd)).toBe(
      "curl --no-auth-token=[redacted] https://public.example.com/status",
    );
  });

  it("aligns matchesReviewSchema additionalProperties and depth bounds with ResolveExecutableApproval while redacting unknown keys", () => {
    const openSchema = JSON.stringify({
      type: "object",
      additionalProperties: true,
      required: ["command"],
      properties: {
        command: { type: "string" },
      },
    });
    const openResult = inspectApprovalArguments(
      JSON.stringify({
        command: "git status",
        extra: "unknown_value_should_redact",
      }),
      openSchema,
      SHELL_META,
    );
    expect(openResult?.inspectable).toBe(true);
    expect(openResult?.command).toBe("git status");
    expect(openResult?.validatedArgumentsPreview).toContain(
      '"command":"git status"',
    );
    expect(openResult?.validatedArgumentsPreview).toContain(
      '"extra":"[redacted]"',
    );
    expect(openResult?.validatedArgumentsPreview).not.toContain(
      "unknown_value_should_redact",
    );

    const closedResult = inspectApprovalArguments(
      JSON.stringify({
        command: "git status",
        cwd: { mount: "workspace", path: "." },
        extra: "forbidden",
      }),
      SHELL_SCHEMA,
      SHELL_META,
    );
    expect(closedResult?.inspectable).toBe(false);

    const makeNestedSchema = (levels: number): Record<string, unknown> => {
      let node: Record<string, unknown> = { type: "string" };
      for (let i = 0; i < levels; i += 1) {
        node = {
          type: "object",
          required: ["next"],
          properties: { next: node },
        };
      }
      return node;
    };
    const makeNestedValue = (levels: number): Record<string, unknown> => {
      let node: unknown = "leaf";
      for (let i = 0; i < levels; i += 1) {
        node = { next: node };
      }
      return node as Record<string, unknown>;
    };

    const depth12 = inspectApprovalArguments(
      JSON.stringify(makeNestedValue(12)),
      JSON.stringify(makeNestedSchema(12)),
      SHELL_META,
    );
    expect(depth12?.inspectable).toBe(true);

    const depth18 = inspectApprovalArguments(
      JSON.stringify(makeNestedValue(18)),
      JSON.stringify(makeNestedSchema(18)),
      SHELL_META,
    );
    expect(depth18?.inspectable).toBe(false);
  });

  it("masks env vars in linear time without ReDoS on repeated secret keywords while preserving non-secret env vars and URL query structure", () => {
    const start = performance.now();
    const repeated = maskInlineSecrets("TOKEN".repeat(5000));
    const elapsedMs = performance.now() - start;
    expect(repeated).toBe("TOKEN".repeat(5000));
    expect(elapsedMs).toBeLessThan(50);

    const mixed = maskInlineSecrets(
      "OPENAI_API_KEY=sk-123 openai_api_key=my_lower_secret_123 GITHUB_TOKEN=ghp_123 NODE_ENV=production https://api.example.com/v1?page=1&token=secret",
    );
    expect(mixed).toBe(
      "OPENAI_API_KEY=[redacted] openai_api_key=[redacted] GITHUB_TOKEN=[redacted] NODE_ENV=production https://api.example.com/v1?page=1&token=[redacted]",
    );
  });

  it("rejects dangerous own keys and >16 nesting depth across additionalProperties and schemaless object nodes", () => {
    const openSchema = JSON.stringify({
      type: "object",
      additionalProperties: true,
      required: ["command"],
      properties: {
        command: { type: "string" },
      },
    });
    const metaObjectSchema = JSON.stringify({
      type: "object",
      required: ["meta"],
      properties: {
        meta: { type: "object" },
      },
    });
    const makeNestedValue = (levels: number): Record<string, unknown> => {
      let node: unknown = "leaf";
      for (let i = 0; i < levels; i += 1) {
        node = { next: node };
      }
      return node as Record<string, unknown>;
    };

    for (const rawJson of [
      '{"command":"ls","__proto__":{"x":1}}',
      '{"command":"ls","constructor":{"x":1}}',
      '{"command":"ls","prototype":{"x":1}}',
      JSON.stringify({ command: "ls", extra: makeNestedValue(18) }),
    ]) {
      const result = inspectApprovalArguments(rawJson, openSchema, SHELL_META);
      expect(result?.inspectable).toBe(false);
    }

    for (const rawJson of [
      '{"meta":{"__proto__":{"x":1}}}',
      JSON.stringify({ meta: makeNestedValue(18) }),
    ]) {
      const result = inspectApprovalArguments(
        rawJson,
        metaObjectSchema,
        SHELL_META,
      );
      expect(result?.inspectable).toBe(false);
    }
  });
});
