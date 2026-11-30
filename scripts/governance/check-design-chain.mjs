import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const designPaths = [
  "docs/design/00-problem-goals.md",
  "docs/design/01-scenarios.md",
  "docs/design/02-system-design.md",
  "docs/design/03-detailed-implementation-design.md",
];

const titles = [
  "Arbor Problem Definition & Goals",
  "Arbor Scenarios S1–S4",
  "Arbor System Design Specification",
];

const retirementManifest =
  "docs/proposals/2026-11-30-retire-conversation-only/manifest.json";
export const activeManifestSpecs = [
  { manifestPath: retirementManifest, verifyTargetFiles: true, required: true },
  {
    manifestPath:
      "docs/proposals/2026-11-29-v1-backend-contract-alignment/manifest.json",
    successorManifest: retirementManifest,
    verifyTargetFiles: true,
    required: true,
  },
  {
    manifestPath:
      "docs/proposals/2026-11-15-linux-workspace-network-v2/manifest.json",
    verifyTargetFiles: false,
    required: true,
  },
];

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function checkProposalManifest(
  readBytes,
  manifestPath,
  { verifyTargetFiles = true, successorManifest } = {},
) {
  const errors = [];
  let manifest;
  try {
    manifest = JSON.parse(
      Buffer.from(readBytes(manifestPath)).toString("utf8"),
    );
  } catch (error) {
    return [`${manifestPath}: cannot parse manifest: ${String(error)}`];
  }

  if (manifest.status !== "ACCEPTED_AND_APPLIED") {
    errors.push(
      `${manifestPath}: expected status ACCEPTED_AND_APPLIED, got ${String(manifest.status)}`,
    );
  }

  const proposalDir = dirname(manifestPath);
  const artifactChecks = [
    ["proposal", manifest.proposal, "proposalSha256"],
    ["preparer", `${proposalDir}/prepare.py`, "preparerSha256"],
    ["patch", `${proposalDir}/landing.patch`, "patchSha256"],
  ];

  for (const [label, targetPath, hashField] of artifactChecks) {
    const expected = manifest[hashField];
    if (typeof expected !== "string" || expected.length === 0) {
      errors.push(`${manifestPath}: missing ${hashField}`);
      continue;
    }
    try {
      const actual = sha256Hex(readBytes(targetPath));
      if (actual !== expected) {
        errors.push(
          `${manifestPath}: ${label} (${targetPath}) SHA-256 mismatch: expected ${expected}, got ${actual}`,
        );
      }
    } catch (error) {
      errors.push(
        `${manifestPath}: cannot read ${label} (${targetPath}): ${String(error)}`,
      );
    }
  }

  if (verifyTargetFiles) {
    if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
      errors.push(`${manifestPath}: missing files[] entries`);
    } else {
      // For overlapping targets verify the previous landing against the next
      // accepted preimage. Non-overlapping targets still verify the live file.
      const preimages = new Map();
      if (successorManifest) {
        try {
          const successor = JSON.parse(
            readBytes(successorManifest).toString("utf8"),
          );
          for (const file of successor.files)
            preimages.set(file.path, file.beforeSha256);
        } catch (error) {
          errors.push(`${successorManifest}: cannot read successor: ${error}`);
        }
      }
      for (const entry of manifest.files) {
        try {
          const actual =
            preimages.get(entry.path) ?? sha256Hex(readBytes(entry.path));
          if (actual !== entry.afterSha256) {
            errors.push(
              `${manifestPath}: target ${entry.path} afterSha256 mismatch: expected ${entry.afterSha256}, got ${actual}`,
            );
          }
        } catch (error) {
          errors.push(
            `${manifestPath}: cannot read target ${entry.path}: ${String(error)}`,
          );
        }
      }
    }
  }

  return errors;
}

export function checkDesignChain(read) {
  const errors = [];
  const versions = designPaths.map((path) => {
    let header;
    try {
      header = read(path).split(/\r?\n/).slice(0, 35);
    } catch (error) {
      errors.push(`${path}: cannot read: ${String(error)}`);
      return undefined;
    }
    const version = header
      .find((line) => line.startsWith("**Version:**"))
      ?.match(/^\*\*Version:\*\*\s*([0-9]+(?:\.[0-9]+)+)\s*\\?\s*$/)?.[1];
    if (!version) errors.push(`${path}: missing/invalid version header`);
    if (!header.some((line) => /^\*\*Status:\*\*/.test(line))) {
      errors.push(`${path}: missing status header`);
    }
    return { version, header };
  });
  for (const [index, required] of [
    [1, [0]],
    [2, [0, 1]],
    [3, [2]],
  ]) {
    const current = versions[index];
    if (!current) continue;
    const dependency =
      current.header.find((line) => line.startsWith("**Depends on:**")) ?? "";
    for (const owner of required) {
      const version = versions[owner]?.version;
      if (!version) continue;
      if (!dependency.includes(`${titles[owner]} v${version}\``)) {
        errors.push(
          designPaths[index] +
            ": expected dependency " +
            titles[owner] +
            " v" +
            version,
        );
      }
    }
  }
  return { errors, versions: versions.map((item) => item?.version ?? null) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const result = checkDesignChain((path) =>
    readFileSync(join(root, path), "utf8"),
  );
  const manifestErrors = [];
  for (const spec of activeManifestSpecs) {
    if (!spec.required && !existsSync(join(root, spec.manifestPath))) continue;
    manifestErrors.push(
      ...checkProposalManifest(
        (path) => readFileSync(join(root, path)),
        spec.manifestPath,
        spec,
      ),
    );
  }
  const output = {
    errors: [...result.errors, ...manifestErrors],
    versions: result.versions,
    verifiedManifests: activeManifestSpecs.map((spec) => spec.manifestPath),
  };
  console.log(JSON.stringify(output, null, 2));
  if (output.errors.length) process.exitCode = 1;
}
