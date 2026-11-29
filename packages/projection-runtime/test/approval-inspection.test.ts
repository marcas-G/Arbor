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
});
