import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

export const newId = (prefix) => {
  const chars = randomUUID().replaceAll("-", "").split("");
  chars[12] = "7";
  return `${prefix}_${chars.slice(0, 8).join("")}-${chars.slice(8, 12).join("")}-${chars.slice(12, 16).join("")}-${chars.slice(16, 20).join("")}-${chars.slice(20).join("")}`;
};

export const withTimeout = (promise, timeoutMs, label) => {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Timeout after ${timeoutMs}ms (${label})`)),
      timeoutMs,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

export const snapshotRepoHashes = (rootDir) => {
  const result = {};
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.name === ".git" ||
        entry.name === "__pycache__" ||
        entry.name === ".pytest_cache"
      ) {
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        try {
          const rel = relative(rootDir, full).replaceAll("\\", "/");
          result[rel] = createHash("sha256")
            .update(readFileSync(full))
            .digest("hex");
        } catch {
          // Ignore files removed or inaccessible mid-walk.
        }
      }
    }
  };
  walk(rootDir);
  return result;
};

export const diffRepoHashes = (before, after) => {
  const added = [];
  const modified = [];
  const deleted = [];
  for (const [path, digest] of Object.entries(after)) {
    if (!(path in before)) added.push(path);
    else if (before[path] !== digest) modified.push(path);
  }
  for (const path of Object.keys(before)) {
    if (!(path in after)) deleted.push(path);
  }
  return {
    added: added.sort(),
    modified: modified.sort(),
    deleted: deleted.sort(),
    allChanged: [...new Set([...added, ...modified, ...deleted])].sort(),
  };
};
