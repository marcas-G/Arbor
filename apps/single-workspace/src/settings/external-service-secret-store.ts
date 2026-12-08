import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { ArborProviderSecretConfig } from "./provider-config.js";

export type ExternalServiceSettingsErrorCode =
  | "invalid-request"
  | "settings/api-key-required-on-endpoint-change"
  | "not-found"
  | "conflict"
  | "storage-failed";

export class ExternalServiceSettingsError extends Error {
  constructor(
    readonly code: ExternalServiceSettingsErrorCode,
    readonly detail: string,
  ) {
    super(`${code}: ${detail}`);
  }
}

export const failSettingsError = (
  code: ExternalServiceSettingsErrorCode,
  detail: string,
): never => {
  throw new ExternalServiceSettingsError(code, detail);
};

export const assertSafe = (p: string, isDir: boolean, mask: number): void => {
  if (!isDir && !existsSync(p)) return;
  const s = lstatSync(p);
  if (
    (isDir ? !s.isDirectory() : !s.isFile()) ||
    (process.getuid && s.uid !== process.getuid()) ||
    (s.mode & mask) !== 0
  ) {
    failSettingsError("storage-failed", "unsafe permissions");
  }
};

export const writeWx = (p: string, content: string): void => {
  const fd = openSync(p, "wx", 0o600);
  try {
    writeFileSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

export const atomicReplace = (
  dir: string,
  target: string,
  tmpName: string,
  content: string,
  mask: number,
  createGitignore?: boolean,
): void => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertSafe(dir, true, mask);
  assertSafe(target, false, mask);
  if (createGitignore && !existsSync(join(dir, ".gitignore"))) {
    writeWx(join(dir, ".gitignore"), "*\n");
  }
  const tmp = join(dir, tmpName);
  try {
    writeWx(tmp, content);
    renameSync(tmp, target);
    const d = openSync(dir, "r");
    try {
      fsyncSync(d);
    } finally {
      closeSync(d);
    }
  } catch (error) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {}
    if (error instanceof ExternalServiceSettingsError) throw error;
    failSettingsError("storage-failed", "atomic write failed");
  }
};

export const unlinkIfExists = (targetPath: string): void => {
  try {
    const stat = lstatSync(targetPath);
    if (stat.isFile()) unlinkSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      failSettingsError("storage-failed", "unlink failed");
    }
  }
};

export const unlinkOwnedSecret = (
  root: string,
  secret: ArborProviderSecretConfig | undefined,
  remaining: ReadonlyArray<{ readonly secret?: ArborProviderSecretConfig }>,
): void => {
  if (
    secret?.kind !== "file" ||
    secret.root !== root ||
    !secret.ref ||
    secret.ref.includes("/") ||
    secret.ref.includes("\\") ||
    secret.ref.includes("..") ||
    remaining.some(
      (entry) =>
        entry.secret?.kind === "file" && entry.secret.ref === secret.ref,
    )
  ) {
    return;
  }
  try {
    const p = join(root, secret.ref);
    if (lstatSync(p).isFile()) unlinkSync(p);
  } catch {}
};

export const writeSecretAtomically = (
  secretRoot: string,
  filename: string,
  material: string,
): void => {
  if (!filename || /[/\\]/u.test(filename) || filename.includes("..")) {
    failSettingsError("invalid-request", "invalid secret ref");
  }
  atomicReplace(
    secretRoot,
    join(secretRoot, filename),
    `.tmp-${randomUUID()}`,
    material,
    0o077,
    true,
  );
};

export const writeConfigAtomically = (
  configPath: string,
  doc: Readonly<Record<string, unknown>>,
): void =>
  atomicReplace(
    dirname(configPath),
    configPath,
    `.arbor-config-${randomUUID()}.pending`,
    `${JSON.stringify(doc, null, 2)}\n`,
    0o022,
  );

export const readSecret = (
  s: ArborProviderSecretConfig | undefined,
): string | undefined => {
  if (!s) return undefined;
  try {
    if (s.kind === "inline") return s.value?.trim() || undefined;
    if (s.kind === "env") {
      return (s.ref ? process.env[s.ref] : undefined)?.trim() || undefined;
    }
    if (!s.ref || (!isAbsolute(s.ref) && !s.root)) return undefined;
    const full = resolve(s.root ?? process.cwd(), s.ref);
    const dir = s.root ? resolve(s.root) : dirname(full);
    assertSafe(dir, true, 0o077);
    if (dirname(full) !== dir) {
      assertSafe(dirname(full), true, 0o077);
    }
    assertSafe(full, false, 0o077);
    return readFileSync(full, "utf8").trim() || undefined;
  } catch (error) {
    if (error instanceof ExternalServiceSettingsError) throw error;
    return undefined;
  }
};

export const pathExistsSync = (targetPath: string): boolean => {
  try {
    statSync(targetPath);
    return true;
  } catch {
    return false;
  }
};

export const readJsonObjectOrMissing = (
  filePath: string,
  label: string,
): Record<string, unknown> | undefined => {
  let raw = "";
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    return failSettingsError("storage-failed", `unreadable ${label} json`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    failSettingsError("storage-failed", `invalid ${label} json`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    failSettingsError("storage-failed", `invalid ${label} root`);
  }
  return parsed as Record<string, unknown>;
};

export interface SiblingConfigPaths {
  readonly servicesPath: string;
  readonly legacyServicesPath?: string;
  readonly secretRoot: string;
  readonly legacySecretRoot?: string;
}

export const resolveSiblingConfigPaths = (
  configPath: string,
): SiblingConfigPaths => {
  const dir = dirname(configPath);
  const base = basename(configPath);
  if (base === "config.json") {
    return {
      servicesPath: join(dir, "services.json"),
      legacyServicesPath: join(dir, "arbor.config.json.services.json"),
      secretRoot: join(dir, "secrets"),
      legacySecretRoot: join(dir, "arbor.config.json.secrets"),
    };
  }
  if (base === "arbor.config.json") {
    const normSvc = join(dir, "services.json");
    const normSec = join(dir, "secrets");
    const hasNormSvc = pathExistsSync(normSvc);
    const hasNormSec = pathExistsSync(normSec);
    return {
      servicesPath: hasNormSvc ? normSvc : `${configPath}.services.json`,
      ...(hasNormSvc
        ? { legacyServicesPath: `${configPath}.services.json` }
        : {}),
      secretRoot: hasNormSec ? normSec : `${configPath}.secrets`,
      ...(hasNormSec ? { legacySecretRoot: `${configPath}.secrets` } : {}),
    };
  }
  return {
    servicesPath: `${configPath}.services.json`,
    secretRoot: `${configPath}.secrets`,
  };
};
