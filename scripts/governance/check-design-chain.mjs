import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkCommandContract } from "./check-command-contract.mjs";
import { checkDesignTraceability } from "./check-design-traceability.mjs";

export const designPaths = [
  "docs/design/00-problem-goals.md",
  "docs/design/01-scenarios.md",
  "docs/design/02-system-design.md",
  "docs/design/03-detailed-implementation-design.md",
];

const titles = [
  "Arbor Problem Definition & Goals",
  "Arbor Scenarios",
  "Arbor System Design Specification",
];

export const activeBaselineManifestPath =
  "docs/design/v4-baseline-manifest.json";

export const activeManifestSpecs = [];

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function checkBaselineManifest(readBytes, manifestPath) {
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

  if (
    typeof manifest.decisionRecord !== "string" ||
    manifest.decisionRecord.length === 0 ||
    typeof manifest.decisionSha256 !== "string" ||
    manifest.decisionSha256.length === 0
  ) {
    errors.push(`${manifestPath}: missing decisionRecord or decisionSha256`);
  } else {
    try {
      const actualDecisionSha = sha256Hex(readBytes(manifest.decisionRecord));
      if (actualDecisionSha !== manifest.decisionSha256) {
        errors.push(
          `${manifestPath}: decisionRecord (${manifest.decisionRecord}) SHA-256 mismatch: expected ${manifest.decisionSha256}, got ${actualDecisionSha}`,
        );
      }
    } catch (error) {
      errors.push(
        `${manifestPath}: cannot read decisionRecord (${manifest.decisionRecord}): ${String(error)}`,
      );
    }
  }

  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    errors.push(`${manifestPath}: missing files[] entries`);
  } else {
    for (const entry of manifest.files) {
      try {
        const actual = sha256Hex(readBytes(entry.path));
        if (actual !== entry.sha256) {
          errors.push(
            `${manifestPath}: target ${entry.path} sha256 mismatch: expected ${entry.sha256}, got ${actual}`,
          );
        }
      } catch (error) {
        errors.push(
          `${manifestPath}: cannot read target ${entry.path}: ${String(error)}`,
        );
      }
    }
  }

  return errors;
}

export function checkProposalManifest(
  readBytes,
  manifestPath,
  { verifyTargetFiles = true } = {},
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
      for (const entry of manifest.files) {
        try {
          const actual = sha256Hex(readBytes(entry.path));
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
  const readBytes = (path) => readFileSync(join(root, path));
  const readText = (path) => readFileSync(join(root, path), "utf8");
  const result = checkDesignChain(readText);
  const commandContract = checkCommandContract(readText);
  const traceability = checkDesignTraceability(readText, (path) =>
    existsSync(join(root, path)),
  );
  const manifestErrors = [
    ...checkBaselineManifest(readBytes, activeBaselineManifestPath),
  ];
  for (const spec of activeManifestSpecs) {
    if (!spec.required) {
      let manifestBytes;
      try {
        manifestBytes = readFileSync(join(root, spec.manifestPath));
      } catch (error) {
        if (error?.code === "ENOENT") continue;
        throw error;
      }
      manifestErrors.push(
        ...checkProposalManifest(
          (path) =>
            path === spec.manifestPath ? manifestBytes : readBytes(path),
          spec.manifestPath,
          { verifyTargetFiles: spec.verifyTargetFiles },
        ),
      );
      continue;
    }
    manifestErrors.push(
      ...checkProposalManifest(readBytes, spec.manifestPath, {
        verifyTargetFiles: spec.verifyTargetFiles,
      }),
    );
  }
  const output = {
    errors: [
      ...result.errors,
      ...manifestErrors,
      ...commandContract.errors,
      ...traceability.errors,
    ],
    versions: result.versions,
    verifiedBaseline: activeBaselineManifestPath,
    verifiedManifests: activeManifestSpecs.map((spec) => spec.manifestPath),
    commandContract: {
      payloadCommandCount: commandContract.payloadCommandCount,
      documentedActiveCount: commandContract.documentedActiveCount,
      documentedRetiredCount: commandContract.documentedRetiredCount,
      missingFromDesign: commandContract.missingFromDesign,
    },
    traceability: {
      invariantCount: traceability.invariantCount,
      scenarioCount: traceability.scenarioCount,
      verifiedTestPaths: traceability.verifiedTestPaths,
    },
  };
  console.log(JSON.stringify(output, null, 2));
  if (output.errors.length) process.exitCode = 1;
}
