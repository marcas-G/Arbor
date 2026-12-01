#!/usr/bin/env node
// Content-hashed build task cache for Arbor workspace packages (27 TS + web).
// CodeQL safety: zero statSync/lstatSync/existsSync; uses readdirSync with
// withFileTypes, try/catch around direct ops, and atomic temp-dir + renameSync.
import { createHash, randomBytes } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, posix, resolve } from "node:path";

export const CACHE_SCHEMA_VERSION = 1;
export const DEFAULT_MAX_ENTRIES_PER_TARGET = 3;

const ROOT_GROUPS = ["packages", "adapters", "apps"];
const ROOT_FILES = ["tsconfig.json", "tsconfig.base.json", "pnpm-lock.yaml"];
const VALID_SCOPES = new Set(["ts", "web", "all"]);
const HASH_RE = /^[0-9a-f]{64}$/;
const WEB_CFG_RE =
  /^(?:index\.html|vite\.config\..+|postcss\.config\..+|tailwind\.config\..+|components\.json)$/;
const defaultRepoRoot = resolve(import.meta.dirname, "../..");
const copyOpts = { recursive: true, force: true, verbatimSymlinks: true };
const rmOpts = { recursive: true, force: true };

let lastTsMs = 0;
const nextIsoTs = () => {
  lastTsMs = Math.max(Date.now(), lastTsMs + 1);
  return new Date(lastTsMs).toISOString();
};
const uniqueTag = () => `${process.pid}-${randomBytes(6).toString("hex")}`;
const safe = (fn, fallback) => {
  try {
    return fn();
  } catch {
    return fallback;
  }
};
const readDirSafe = (dir) =>
  safe(() => readdirSync(dir, { withFileTypes: true }), []).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
const readBufSafe = (p) => safe(() => readFileSync(p), null);
const readJsonSafe = (p) =>
  safe(() => JSON.parse(readFileSync(p, "utf8")), null);

function walkFiles(dir, prefix = "") {
  const out = [];
  for (const e of readDirSafe(dir)) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    const abs = join(dir, e.name);
    if (e.isDirectory()) out.push(...walkFiles(abs, rel));
    else if (e.isFile()) out.push({ rel, abs });
  }
  return out;
}

export function targetKeyForPackage(name) {
  const key = String(name)
    .replace(/^@/, "")
    .replace(/[^a-zA-Z0-9._-]/g, "__");
  if (!key || key.includes("..") || key.includes("/") || key.includes("\\")) {
    throw new Error(`Invalid package name for cache key: ${name}`);
  }
  return key;
}

function resolveDeps(pkg, byName, nameByRelDir) {
  const deps = new Set();
  const declared = {
    ...pkg.pkgJson.dependencies,
    ...pkg.pkgJson.peerDependencies,
    ...pkg.pkgJson.optionalDependencies,
  };
  for (const d of Object.keys(declared))
    if (d !== pkg.name && byName.has(d)) deps.add(d);
  const tsCfg = readJsonSafe(join(pkg.dir, "tsconfig.json"));
  for (const ref of Array.isArray(tsCfg?.references) ? tsCfg.references : []) {
    if (typeof ref?.path !== "string") continue;
    const name = nameByRelDir.get(
      posix.normalize(posix.join(pkg.relDir, ref.path)),
    );
    if (name && name !== pkg.name) deps.add(name);
  }
  if (pkg.scope === "web" && byName.has("@arbor/api-contracts"))
    deps.add("@arbor/api-contracts");
  return [...deps].sort();
}

export function discoverWorkspacePackages(repoRoot = defaultRepoRoot) {
  const raw = [];
  const nameByRelDir = new Map();
  for (const group of ROOT_GROUPS) {
    for (const e of readDirSafe(join(repoRoot, group))) {
      if (!e.isDirectory()) continue;
      const relDir = `${group}/${e.name}`;
      const dir = join(repoRoot, group, e.name);
      const pkgJson = readJsonSafe(join(dir, "package.json"));
      if (typeof pkgJson?.name !== "string" || !pkgJson.name) continue;
      const scope =
        pkgJson.name === "@arbor/web" || relDir === "apps/web" ? "web" : "ts";
      raw.push({
        name: pkgJson.name,
        relDir,
        dir,
        scope,
        targetKey: targetKeyForPackage(pkgJson.name),
        pkgJson,
      });
      nameByRelDir.set(relDir, pkgJson.name);
    }
  }
  const byName = new Map(raw.map((p) => [p.name, p]));
  const inDeg = new Map();
  const rev = new Map(raw.map((p) => [p.name, []]));
  for (const p of raw) {
    p.deps = resolveDeps(p, byName, nameByRelDir);
    inDeg.set(p.name, p.deps.length);
    for (const d of p.deps) rev.get(d).push(p.name);
  }
  const ready = raw
    .filter((p) => inDeg.get(p.name) === 0)
    .map((p) => p.name)
    .sort();
  const ordered = [];
  while (ready.length > 0) {
    const name = ready.shift();
    ordered.push(byName.get(name));
    for (const next of rev.get(name)) {
      const rem = inDeg.get(next) - 1;
      inDeg.set(next, rem);
      if (rem === 0) {
        ready.push(next);
        ready.sort();
      }
    }
  }
  if (ordered.length !== raw.length) {
    throw new Error("Cycle detected in workspace package dependency graph");
  }
  const trans = new Map();
  return ordered.map(({ pkgJson: _, ...pkg }) => {
    const all = new Set();
    for (const d of pkg.deps) {
      all.add(d);
      for (const anc of trans.get(d) ?? []) all.add(anc);
    }
    const transitiveDeps = [...all].sort();
    trans.set(pkg.name, transitiveDeps);
    return { ...pkg, transitiveDeps };
  });
}

function hashFile(hasher, label, filePath) {
  const buf = readBufSafe(filePath);
  if (buf === null) return;
  hasher.update(`file\0${label}\0${buf.length}\0`);
  hasher.update(buf);
  hasher.update("\0");
}

export function computePackageHashes(repoRoot = defaultRepoRoot, options = {}) {
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const packages = discoverWorkspacePackages(repoRoot);
  const rootHasher = createHash("sha256");
  rootHasher.update(`schema\0${CACHE_SCHEMA_VERSION}\0node\0${nodeVersion}\0`);
  for (const name of ROOT_FILES)
    hashFile(rootHasher, name, join(repoRoot, name));
  const rootDigest = rootHasher.digest("hex");
  const hashByName = new Map();

  return packages.map((pkg) => {
    const h = createHash("sha256");
    h.update(
      `schema\0${CACHE_SCHEMA_VERSION}\0pkg\0${pkg.name}\0${pkg.relDir}\0${pkg.scope}\0root\0${rootDigest}\0`,
    );
    hashFile(h, "package.json", join(pkg.dir, "package.json"));
    for (const e of readDirSafe(pkg.dir)) {
      if (
        e.isFile() &&
        (/^tsconfig.*\.json$/.test(e.name) ||
          (pkg.scope === "web" && WEB_CFG_RE.test(e.name)))
      ) {
        hashFile(h, e.name, join(pkg.dir, e.name));
      }
    }
    for (const f of walkFiles(join(pkg.dir, "src"), "src"))
      hashFile(h, f.rel, f.abs);
    if (pkg.scope === "web") {
      for (const f of walkFiles(join(pkg.dir, "public"), "public"))
        hashFile(h, f.rel, f.abs);
    }
    for (const d of pkg.transitiveDeps)
      h.update(`dep\0${d}\0${hashByName.get(d)}\0`);
    const hash = h.digest("hex");
    hashByName.set(pkg.name, hash);
    return { ...pkg, hash };
  });
}

function selectTargets(repoRoot, scope, nodeVersion) {
  if (!VALID_SCOPES.has(scope))
    throw new Error(`Invalid scope "${scope}"; expected ts, web, or all`);
  const all = computePackageHashes(repoRoot, { nodeVersion });
  return scope === "all" ? all : all.filter((t) => t.scope === scope);
}

const hasValidDist = (distDir, scope) =>
  readDirSafe(distDir).length > 0 &&
  (scope !== "ts" ||
    (readBufSafe(join(distDir, ".tsbuildinfo"))?.length ?? 0) > 0);

function isValidEntry(entryDir, target) {
  const m = readJsonSafe(join(entryDir, "manifest.json"));
  return (
    m?.schemaVersion === CACHE_SCHEMA_VERSION &&
    m?.name === target.name &&
    m?.hash === target.hash &&
    typeof m?.savedAt === "string" &&
    hasValidDist(join(entryDir, "dist"), target.scope)
  );
}

export function restoreTaskCache({
  repoRoot = defaultRepoRoot,
  cacheDir,
  scope = "all",
  nodeVersion,
} = {}) {
  const targets = selectTargets(repoRoot, scope, nodeVersion);
  const hitPackages = [];
  const missPackages = [];
  let webHit = false;
  for (const target of targets) {
    const entryDir = cacheDir
      ? join(cacheDir, target.targetKey, target.hash)
      : "";
    if (!cacheDir || !isValidEntry(entryDir, target)) {
      missPackages.push(target.name);
      continue;
    }
    const staging = join(target.dir, `.dist.restore.${uniqueTag()}`);
    const dest = join(target.dir, "dist");
    try {
      cpSync(join(entryDir, "dist"), staging, copyOpts);
      if (target.scope === "ts") {
        const now = new Date();
        utimesSync(join(staging, ".tsbuildinfo"), now, now);
      }
      rmSync(dest, rmOpts);
      renameSync(staging, dest);
      hitPackages.push(target.name);
      if (target.scope === "web") webHit = true;
    } catch {
      rmSync(staging, rmOpts);
      missPackages.push(target.name);
    }
  }
  return {
    scope,
    cacheDir: cacheDir || null,
    total: targets.length,
    hits: hitPackages.length,
    misses: missPackages.length,
    restoredCount: hitPackages.length,
    webHit,
    hitPackages,
    missPackages,
  };
}

function pruneTargetCache(targetCacheDir, keepHash, maxEntries) {
  const entries = readDirSafe(targetCacheDir)
    .filter((e) => e.isDirectory() && HASH_RE.test(e.name))
    .map((e) => {
      const m = readJsonSafe(join(targetCacheDir, e.name, "manifest.json"));
      const ts = typeof m?.savedAt === "string" ? Date.parse(m.savedAt) : NaN;
      return {
        hash: e.name,
        current: e.name === keepHash,
        ms: Number.isFinite(ts) ? ts : 0,
      };
    })
    .sort((a, b) =>
      a.current !== b.current
        ? a.current
          ? -1
          : 1
        : b.ms - a.ms || b.hash.localeCompare(a.hash),
    );
  let pruned = 0;
  for (const stale of entries.slice(maxEntries)) {
    rmSync(join(targetCacheDir, stale.hash), rmOpts);
    pruned += 1;
  }
  return pruned;
}

function tryRename(src, dst) {
  return safe(() => {
    renameSync(src, dst);
    return true;
  }, false);
}

function publishAtomic(tmpDir, targetCacheDir, finalDir, target) {
  if (tryRename(tmpDir, finalDir)) return true;
  if (isValidEntry(finalDir, target)) {
    rmSync(tmpDir, rmOpts);
    return false;
  }
  const broken = join(targetCacheDir, `.broken-${uniqueTag()}`);
  tryRename(finalDir, broken);
  rmSync(broken, rmOpts);
  if (tryRename(tmpDir, finalDir)) return true;
  rmSync(tmpDir, rmOpts);
  return false;
}

export function saveTaskCache({
  repoRoot = defaultRepoRoot,
  cacheDir,
  scope = "all",
  maxEntries = DEFAULT_MAX_ENTRIES_PER_TARGET,
  nodeVersion,
} = {}) {
  const targets = selectTargets(repoRoot, scope, nodeVersion);
  const savedPackages = [];
  const canWrite =
    Boolean(cacheDir) &&
    safe(() => {
      mkdirSync(cacheDir, { recursive: true });
      return true;
    }, false);
  let skippedCount = canWrite ? 0 : targets.length;
  let prunedCount = 0;
  for (const target of canWrite ? targets : []) {
    const pkgDist = join(target.dir, "dist");
    if (!hasValidDist(pkgDist, target.scope)) {
      skippedCount += 1;
      continue;
    }
    const targetCacheDir = join(cacheDir, target.targetKey);
    const finalDir = join(targetCacheDir, target.hash);
    if (isValidEntry(finalDir, target)) {
      skippedCount += 1;
      prunedCount += pruneTargetCache(targetCacheDir, target.hash, maxEntries);
      continue;
    }
    const tmpDir = join(targetCacheDir, `.tmp-${uniqueTag()}`);
    try {
      mkdirSync(tmpDir, { recursive: true });
      cpSync(pkgDist, join(tmpDir, "dist"), copyOpts);
      const manifest = {
        schemaVersion: CACHE_SCHEMA_VERSION,
        name: target.name,
        hash: target.hash,
        savedAt: nextIsoTs(),
      };
      writeFileSync(
        join(tmpDir, "manifest.json"),
        `${JSON.stringify(manifest, null, 2)}\n`,
      );
      if (publishAtomic(tmpDir, targetCacheDir, finalDir, target))
        savedPackages.push(target.name);
      else skippedCount += 1;
      prunedCount += pruneTargetCache(targetCacheDir, target.hash, maxEntries);
    } catch {
      rmSync(tmpDir, rmOpts);
      skippedCount += 1;
    }
  }
  return {
    scope,
    cacheDir: cacheDir || null,
    total: targets.length,
    savedCount: savedPackages.length,
    skippedCount,
    prunedCount,
    savedPackages,
  };
}

export function checkWebHit({
  repoRoot = defaultRepoRoot,
  cacheDir,
  nodeVersion,
} = {}) {
  if (!cacheDir) return false;
  const targets = selectTargets(repoRoot, "web", nodeVersion);
  return (
    targets.length > 0 &&
    targets.every(
      (t) =>
        isValidEntry(join(cacheDir, t.targetKey, t.hash), t) &&
        hasValidDist(join(t.dir, "dist"), "web"),
    )
  );
}

function parseCliArgs(args) {
  const [command, ...rest] = args;
  const opts = {
    command,
    scope: "all",
    cacheDir: process.env.ARBOR_TASK_CACHE_DIR || "",
    repoRoot: defaultRepoRoot,
    maxEntries: DEFAULT_MAX_ENTRIES_PER_TARGET,
  };
  for (let i = 0; i < rest.length; i += 2) {
    const [flag, val] = [rest[i], rest[i + 1]];
    if (flag === "--scope" && val && VALID_SCOPES.has(val)) opts.scope = val;
    else if (flag === "--cache-dir" && val) opts.cacheDir = resolve(val);
    else if (flag === "--repo-root" && val) opts.repoRoot = resolve(val);
    else if (flag === "--max-entries" && val && /^[1-9]\d*$/.test(val))
      opts.maxEntries = Number(val);
    else throw new Error(`Invalid or incomplete argument: ${flag}`);
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.command === "restore")
      console.log(JSON.stringify(restoreTaskCache(opts)));
    else if (opts.command === "save")
      console.log(JSON.stringify(saveTaskCache(opts)));
    else if (opts.command === "web-hit")
      console.log(checkWebHit(opts) ? "true" : "false");
    else
      throw new Error(
        "Usage: task-cache.mjs <restore|save|web-hit> [--scope ts|web|all] [--cache-dir <dir>]",
      );
  } catch (error) {
    console.error(
      `task-cache: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
