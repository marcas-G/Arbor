import { describe, expect, it, vi } from "vitest";

const resolve4Mock = vi.fn<() => Promise<string[]>>();
const resolve6Mock = vi.fn<() => Promise<string[]>>();

vi.mock("node:dns/promises", () => ({
  Resolver: class {
    resolve4 = resolve4Mock;
    resolve6 = resolve6Mock;
    cancel = vi.fn();
  },
}));

describe("public-http-client IPv4-only DNS resolution", () => {
  it("resolves IPv4-only domains when AAAA lookup fails with ENODATA", async () => {
    resolve4Mock.mockResolvedValueOnce(["127.0.0.1"]);
    resolve6Mock.mockRejectedValueOnce(
      Object.assign(new Error("queryAaaa ENODATA ipv4-only.example"), {
        code: "ENODATA",
      }),
    );

    const { downloadPublicHttp } = await import(
      "../src/transport/public-http-client.js"
    );
    // Reaches SSRF check ("resolved address denied") rather than failing with ENODATA
    await expect(
      downloadPublicHttp({ url: "https://ipv4-only.example/" }),
    ).rejects.toThrow("resolved address denied");
  });

  it("rejects when both A and AAAA lookups fail", async () => {
    resolve4Mock.mockRejectedValueOnce(
      Object.assign(new Error("queryA ENOTFOUND missing.example"), {
        code: "ENOTFOUND",
      }),
    );
    resolve6Mock.mockRejectedValueOnce(
      Object.assign(new Error("queryAaaa ENOTFOUND missing.example"), {
        code: "ENOTFOUND",
      }),
    );

    const { downloadPublicHttp } = await import(
      "../src/transport/public-http-client.js"
    );
    await expect(
      downloadPublicHttp({ url: "https://missing.example/" }),
    ).rejects.toThrow("ENOTFOUND");
  });
});
