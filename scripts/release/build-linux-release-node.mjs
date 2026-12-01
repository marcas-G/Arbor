import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";

function downloadFileVerified(
  url,
  destinationPath,
  expectedSha256,
  { nodeDistBaseUrl, sha256File },
) {
  if (!url.startsWith(`${nodeDistBaseUrl}/`)) {
    throw new Error(`Refusing unexpected download URL: ${url}`);
  }
  mkdirSync(dirname(destinationPath), { recursive: true });
  const tempPath = `${destinationPath}.tmp.${process.pid}`;
  try {
    execFileSync("curl", [
      "-fsSL",
      "--proto",
      "=https",
      "--tlsv1.2",
      "-o",
      tempPath,
      url,
    ]);
    const actual = sha256File(tempPath);
    if (actual !== expectedSha256) {
      throw new Error(
        `SHA-256 mismatch for ${url}: expected ${expectedSha256}, got ${actual}`,
      );
    }
    renameSync(tempPath, destinationPath);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
}

function copyNodeRuntimeFiles(nodeBinary, nodeLicense, runtimeDir) {
  mkdirSync(join(runtimeDir, "bin"), { recursive: true });
  copyFileSync(nodeBinary, join(runtimeDir, "bin/node"));
  chmodSync(join(runtimeDir, "bin/node"), 0o755);
  copyFileSync(nodeLicense, join(runtimeDir, "LICENSE"));
}

function extractNodeFromTarball(tarballPath, bundleRuntimeDir) {
  const listing = execFileSync("tar", ["-tf", tarballPath], {
    encoding: "utf8",
  })
    .split(/\r?\n/u)
    .filter(Boolean);
  const nodeEntry = listing.find((e) => /(?:^|\/)bin\/node$/u.test(e));
  const licenseEntry = listing.find((e) => /(?:^|\/)LICENSE$/u.test(e));
  if (!nodeEntry || !licenseEntry) {
    throw new Error(
      `Node archive ${tarballPath} missing bin/node or LICENSE entry`,
    );
  }
  const temp = mkdtempSync(join(dirname(bundleRuntimeDir), "node-extract-"));
  try {
    execFileSync(
      "tar",
      ["-xf", tarballPath, "-C", temp, nodeEntry, licenseEntry],
      { stdio: "inherit" },
    );
    copyNodeRuntimeFiles(
      join(temp, nodeEntry),
      join(temp, licenseEntry),
      bundleRuntimeDir,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function installNodeBinary(binaryPath, bundleRuntimeDir) {
  if (!existsSync(binaryPath)) {
    throw new Error(`Node binary not found: ${binaryPath}`);
  }
  const nodeLicense = [
    join(dirname(dirname(binaryPath)), "LICENSE"),
    join(dirname(binaryPath), "LICENSE"),
  ].find((p) => existsSync(p));
  if (!nodeLicense) {
    throw new Error(`Node LICENSE not found next to ${binaryPath}`);
  }
  copyNodeRuntimeFiles(binaryPath, nodeLicense, bundleRuntimeDir);
}

export async function resolveAndInstallNode({
  platform,
  options,
  bundleRuntimeDir,
  cachedShasums,
  nodeVersion,
  nodeDistBaseUrl,
  parseNodeShasums,
  sha256File,
}) {
  const explicit =
    platform === "linux-x64" ? options.nodeX64 : options.nodeArm64;
  if (explicit !== undefined) {
    if (!existsSync(explicit)) {
      throw new Error(
        `Explicit node path for ${platform} does not exist: ${explicit}`,
      );
    }
    if (/\.(?:tar\.xz|tar\.gz|tgz)$/u.test(explicit)) {
      extractNodeFromTarball(explicit, bundleRuntimeDir);
    } else {
      installNodeBinary(explicit, bundleRuntimeDir);
    }
    return { source: explicit };
  }
  if (options.useHostNode) {
    const hostPlatform = `linux-${process.arch}`;
    if (process.platform !== "linux" || platform !== hostPlatform) {
      throw new Error(
        `--use-host-node cannot supply ${platform} on ${process.platform}/${process.arch}.`,
      );
    }
    installNodeBinary(process.execPath, bundleRuntimeDir);
    return { source: process.execPath };
  }

  mkdirSync(options.nodeCacheDir, { recursive: true });
  const shasumsPath = join(
    options.nodeCacheDir,
    `node-v${nodeVersion}-SHASUMS256.txt`,
  );
  if (cachedShasums.text === undefined) {
    try {
      cachedShasums.text = readFileSync(shasumsPath, "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      const tempShasums = `${shasumsPath}.tmp.${process.pid}`;
      try {
        execFileSync("curl", [
          "-fsSL",
          "--proto",
          "=https",
          "--tlsv1.2",
          "-o",
          tempShasums,
          `${nodeDistBaseUrl}/SHASUMS256.txt`,
        ]);
        const fetchedText = readFileSync(tempShasums, "utf8");
        parseNodeShasums(fetchedText, nodeVersion);
        renameSync(tempShasums, shasumsPath);
        cachedShasums.text = fetchedText;
      } catch (downloadError) {
        rmSync(tempShasums, { force: true });
        throw downloadError;
      }
    }
  }
  const expectedSha256 = parseNodeShasums(cachedShasums.text, nodeVersion)[
    platform
  ];
  const archiveName = `node-v${nodeVersion}-${platform}.tar.xz`;
  const cachedArchive = join(options.nodeCacheDir, archiveName);
  let archiveValid = false;
  try {
    archiveValid = sha256File(cachedArchive) === expectedSha256;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  if (!archiveValid) {
    downloadFileVerified(
      `${nodeDistBaseUrl}/${archiveName}`,
      cachedArchive,
      expectedSha256,
      { nodeDistBaseUrl, sha256File },
    );
  }
  extractNodeFromTarball(cachedArchive, bundleRuntimeDir);
  return {
    source: `${nodeDistBaseUrl}/${archiveName}`,
    sha256: expectedSha256,
  };
}
