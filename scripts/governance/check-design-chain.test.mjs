import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  checkBaselineManifest,
  checkDesignChain,
  checkProposalManifest,
  designPaths,
} from "./check-design-chain.mjs";

const fixture = [
  "**Version:** 2.0\n**Status:** FROZEN",
  "**Version:** 2.0\n**Status:** FROZEN\n**Depends on:** `Arbor Problem Definition & Goals v2.0`",
  "**Version:** 2.0\n**Status:** FROZEN\n**Depends on:** `Arbor Problem Definition & Goals v2.0`, `Arbor Scenarios S1–S4 v2.0`",
  "**Version:** 2.0\n**Status:** FROZEN\n**Depends on:** `Arbor System Design Specification v2.0`",
];

function sha256(text) {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function makeManifestFixture(overrides = {}) {
  const proposalPath = "docs/proposals/sample.md";
  const manifestPath = "docs/proposals/sample/manifest.json";
  const preparePath = "docs/proposals/sample/prepare.py";
  const patchPath = "docs/proposals/sample/landing.patch";
  const targetPath = "docs/design/sample.md";
  const proposalText = "# Sample Proposal\n";
  const prepareText = "print('prepare')\n";
  const patchText =
    "--- a/docs/design/sample.md\n+++ b/docs/design/sample.md\n";
  const targetText = "# Sample Design\n";
  const manifest = {
    status: "ACCEPTED_AND_APPLIED",
    proposal: proposalPath,
    proposalSha256: sha256(proposalText),
    preparerSha256: sha256(prepareText),
    patchSha256: sha256(patchText),
    files: [
      {
        path: targetPath,
        beforeSha256: sha256("# Before\n"),
        afterSha256: sha256(targetText),
      },
    ],
    ...overrides,
  };
  const files = new Map([
    [proposalPath, proposalText],
    [preparePath, prepareText],
    [patchPath, patchText],
    [targetPath, targetText],
    [manifestPath, JSON.stringify(manifest)],
  ]);
  return {
    manifestPath,
    files,
    readBytes: (p) => {
      const value = files.get(p);
      if (value === undefined) throw new Error(`missing: ${p}`);
      return Buffer.from(value, "utf8");
    },
  };
}

test("valid design metadata and dependency chain", () => {
  const result = checkDesignChain((path) => fixture[designPaths.indexOf(path)]);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.versions, ["2.0", "2.0", "2.0", "2.0"]);
});

test("reject stale dependency header", () => {
  const result = checkDesignChain((path) =>
    path === designPaths[3]
      ? fixture[3].replace("v2.0", "v1.28")
      : fixture[designPaths.indexOf(path)],
  );
  assert.ok(
    result.errors.some((message) => message.includes("expected dependency")),
  );
});

test("report missing source rather than silently passing", () => {
  const result = checkDesignChain((path) => {
    if (path === designPaths[0]) throw new Error("missing file");
    return fixture[designPaths.indexOf(path)];
  });
  assert.ok(result.errors.some((message) => message.includes("cannot read")));
});

test("reject missing version", () => {
  const result = checkDesignChain((path) =>
    path === designPaths[0]
      ? "**Status:** FROZEN"
      : fixture[designPaths.indexOf(path)],
  );
  assert.ok(
    result.errors.some((message) => message.includes("invalid version")),
  );
});

test("accepts valid ACCEPTED_AND_APPLIED proposal manifest", () => {
  const fx = makeManifestFixture();
  assert.deepEqual(checkProposalManifest(fx.readBytes, fx.manifestPath), []);
});

test("rejects PREPARED_NOT_ACCEPTED manifest and target hash mismatch", () => {
  const fx = makeManifestFixture({ status: "PREPARED_NOT_ACCEPTED" });
  fx.files.set("docs/design/sample.md", "# Tampered\n");
  const errors = checkProposalManifest(fx.readBytes, fx.manifestPath);
  assert.ok(errors.some((e) => e.includes("ACCEPTED_AND_APPLIED")));
  assert.ok(errors.some((e) => e.includes("afterSha256 mismatch")));
});

test("skips target file check when verifyTargetFiles is false for superseded historical manifests", () => {
  const fx = makeManifestFixture();
  fx.files.set("docs/design/sample.md", "# Evolved later\n");
  assert.deepEqual(
    checkProposalManifest(fx.readBytes, fx.manifestPath, {
      verifyTargetFiles: false,
    }),
    [],
  );
});

test("validates baseline manifest decision record and target hashes", () => {
  const decisionPath = "docs/decisions/sample-decision.md";
  const targetPath = "docs/design/00-problem-goals.md";
  const manifestPath = "docs/design/v2-baseline-manifest.json";
  const decisionText = "# Accepted Decision\n";
  const targetText = "# Problem Goals v2.0\n";
  const manifest = {
    status: "ACCEPTED_AND_APPLIED",
    version: "2.0",
    decisionRecord: decisionPath,
    decisionSha256: sha256(decisionText),
    files: [{ path: targetPath, sha256: sha256(targetText) }],
  };
  const files = new Map([
    [decisionPath, decisionText],
    [targetPath, targetText],
    [manifestPath, JSON.stringify(manifest)],
  ]);
  const readBytes = (p) => {
    const value = files.get(p);
    if (value === undefined) throw new Error(`missing: ${p}`);
    return Buffer.from(value, "utf8");
  };
  assert.deepEqual(checkBaselineManifest(readBytes, manifestPath), []);
  files.set(targetPath, "# Unapproved edit\n");
  const tamperErrors = checkBaselineManifest(readBytes, manifestPath);
  assert.ok(tamperErrors.some((e) => e.includes("sha256 mismatch")));
});
