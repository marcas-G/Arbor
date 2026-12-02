import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const codePointCompare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function buildNpmPurl(name, version) {
  const encodedVersion = encodeURIComponent(version);
  if (name.startsWith("@")) {
    const slashIdx = name.indexOf("/");
    if (slashIdx <= 1 || slashIdx === name.length - 1) {
      throw new Error(`Invalid scoped npm package name: "${name}"`);
    }
    const scope = encodeURIComponent(name.slice(1, slashIdx));
    const pkgName = encodeURIComponent(name.slice(slashIdx + 1));
    return `pkg:npm/%40${scope}/${pkgName}@${encodedVersion}`;
  }
  return `pkg:npm/${encodeURIComponent(name)}@${encodedVersion}`;
}

function toLicenseEntry(rawValue) {
  if (typeof rawValue !== "string") return null;
  const trimmed = rawValue.trim();
  if (!trimmed) return null;
  if (/^[A-Za-z0-9.-]+$/u.test(trimmed)) {
    return { license: { id: trimmed } };
  }
  return { expression: trimmed };
}

export function parsePackageLicenses(pkgJson) {
  const entries = [];
  if (typeof pkgJson?.license === "string") {
    const entry = toLicenseEntry(pkgJson.license);
    if (entry) entries.push(entry);
  } else if (
    pkgJson?.license &&
    typeof pkgJson.license === "object" &&
    typeof pkgJson.license.type === "string"
  ) {
    const entry = toLicenseEntry(pkgJson.license.type);
    if (entry) entries.push(entry);
  } else if (Array.isArray(pkgJson?.licenses)) {
    for (const item of pkgJson.licenses) {
      const value =
        typeof item === "string"
          ? item
          : item && typeof item === "object"
            ? item.type
            : undefined;
      const entry = toLicenseEntry(value);
      if (entry) entries.push(entry);
    }
  }
  return entries.length > 0 ? entries : undefined;
}

function readPackageRecord(packageJsonPath, releaseVersion) {
  if (!existsSync(packageJsonPath)) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  } catch {
    return null;
  }
  if (typeof parsed?.name !== "string" || !parsed.name.trim()) return null;
  const name = parsed.name.trim();
  const rawVersion =
    typeof parsed?.version === "string" ? parsed.version.trim() : "";
  const version =
    name.startsWith("@arbor/") && (!rawVersion || rawVersion === "0.0.0")
      ? releaseVersion
      : rawVersion;
  if (!version) return null;
  const licenses = parsePackageLicenses(parsed);
  return { name, version, licenses };
}

export function collectBundlePackages(bundleDir, releaseVersion) {
  const appDir = join(bundleDir, "apps/single-workspace");
  const discovered = new Map();

  const recordPackage = (pkgDir) => {
    const rec = readPackageRecord(join(pkgDir, "package.json"), releaseVersion);
    if (!rec) return;
    const key = `${rec.name}@${rec.version}`;
    if (!discovered.has(key)) {
      discovered.set(key, rec);
    }
  };

  recordPackage(appDir);

  const scanNodeModules = (nodeModulesDir) => {
    if (!existsSync(nodeModulesDir)) return;
    const entries = readdirSync(nodeModulesDir, { withFileTypes: true }).sort(
      (a, b) => codePointCompare(a.name, b.name),
    );
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const fullPath = join(nodeModulesDir, entry.name);
      if (entry.name === ".pnpm") {
        const storeEntries = readdirSync(fullPath, {
          withFileTypes: true,
        }).sort((a, b) => codePointCompare(a.name, b.name));
        for (const storeEntry of storeEntries) {
          if (storeEntry.isSymbolicLink() || !storeEntry.isDirectory()) {
            continue;
          }
          scanNodeModules(join(fullPath, storeEntry.name, "node_modules"));
        }
        continue;
      }
      if (entry.name.startsWith("@")) {
        const scopedEntries = readdirSync(fullPath, {
          withFileTypes: true,
        }).sort((a, b) => codePointCompare(a.name, b.name));
        for (const scopedEntry of scopedEntries) {
          if (scopedEntry.isSymbolicLink() || !scopedEntry.isDirectory()) {
            continue;
          }
          const pkgDir = join(fullPath, scopedEntry.name);
          recordPackage(pkgDir);
          scanNodeModules(join(pkgDir, "node_modules"));
        }
        continue;
      }
      if (entry.name.startsWith(".")) continue;
      recordPackage(fullPath);
      scanNodeModules(join(fullPath, "node_modules"));
    }
  };

  scanNodeModules(join(appDir, "node_modules"));

  return [...discovered.values()].sort(
    (a, b) =>
      codePointCompare(a.name, b.name) ||
      codePointCompare(a.version, b.version),
  );
}

function deterministicUuidV5(seed) {
  const hex = createHash("sha256").update(seed).digest("hex");
  const variantNibble = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(
    16,
  );
  return `urn:uuid:${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variantNibble}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function generateCycloneDxSbom({
  bundleDir,
  version,
  commit,
  platform,
  nodeVersion,
}) {
  const cleanNodeVersion = String(nodeVersion).replace(/^v/u, "");
  const arch = platform.replace(/^linux-/u, "");
  const rootPurl = buildNpmPurl("@arbor/arbor", version);
  const nodePurl = `pkg:generic/nodejs@${encodeURIComponent(cleanNodeVersion)}?arch=${encodeURIComponent(arch)}&os=linux`;

  const packages = collectBundlePackages(bundleDir, version);
  const components = [
    {
      type: "platform",
      "bom-ref": nodePurl,
      name: "node",
      version: cleanNodeVersion,
      purl: nodePurl,
      licenses: [{ license: { id: "MIT" } }],
    },
    ...packages.map((pkg) => {
      const purl = buildNpmPurl(pkg.name, pkg.version);
      return {
        type:
          pkg.name === "@arbor/single-workspace" ? "application" : "library",
        "bom-ref": purl,
        name: pkg.name,
        version: pkg.version,
        purl,
        ...(pkg.licenses ? { licenses: pkg.licenses } : {}),
      };
    }),
  ].sort((a, b) => codePointCompare(a["bom-ref"], b["bom-ref"]));

  const metadata = {
    tools: {
      components: [
        {
          type: "application",
          name: "arbor-release-sbom-generator",
          version,
        },
      ],
    },
    component: {
      type: "application",
      "bom-ref": rootPurl,
      name: "@arbor/arbor",
      version,
      purl: rootPurl,
      licenses: [{ license: { id: "MIT" } }],
      properties: [
        { name: "arbor:commit", value: commit },
        { name: "arbor:platform", value: platform },
      ],
    },
  };

  const serialNumber = deterministicUuidV5(
    JSON.stringify({ version, commit, platform, cleanNodeVersion, components }),
  );

  return {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    serialNumber,
    version: 1,
    metadata,
    components,
  };
}
