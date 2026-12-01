import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CURRENT_SCHEMA_VERSION } from "../../../adapters/persistence-sqlite/src/index.js";
import {
  removeP39PrivateTestDirectory,
  setPrivateWindowsAcl,
} from "../windows-deployment-qualification.js";

export const PRIVATE_TEST_TEMP_ROOT_ENV = "ARBOR_P39_TEST_TEMP_ROOT";
export const CURRENT_SCHEMA_TEMPLATE_DIR_ENV =
  "ARBOR_CURRENT_SCHEMA_TEMPLATE_DIR";
const CURRENT_SCHEMA_TEMPLATE_METADATA_FILE = "template-metadata.json";

const SUPPORTED_LINUX_LOCAL_FS_TYPES = new Set([
  0x0000ef53, // ext2/3/4
  0x58465342, // XFS
  0x9123683e, // Btrfs
  0xf2f52010, // F2FS
  0x2011bab0, // exFAT
  0x00004d44, // FAT
]);

const registeredFallbackParents = new Set<string>();

export class Schema42TestDatabaseSetupError extends Error {
  readonly code: "P39_UNSUPPORTED_DEPLOYMENT" | "SCHEMA42_SETUP_FAILED";
  readonly databaseVersionAtFailure: number | undefined;

  constructor(
    code: Schema42TestDatabaseSetupError["code"],
    message: string,
    databaseVersionAtFailure?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "Schema42TestDatabaseSetupError";
    this.code = code;
    this.databaseVersionAtFailure = databaseVersionAtFailure;
  }
}

export const isSupportedLocalFilesystem = (path: string): boolean => {
  if (process.platform === "win32") return true;
  try {
    return SUPPORTED_LINUX_LOCAL_FS_TYPES.has(statfsSync(path).type);
  } catch {
    return false;
  }
};

export const ensurePrivateDirectory = (directory: string): string => {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    chmodSync(directory, 0o700);
  }
  return directory;
};

export const defaultSupportedTempParent = (): string => {
  if (process.platform === "win32") {
    return tmpdir();
  }
  // P39 report sidecar validation explicitly rejects paths inside os.tmpdir(),
  // and CI sets TMPDIR=$GITHUB_WORKSPACE/.ci-tmp in static jobs, so Linux test
  // roots must live in a sibling workspace directory outside .ci-tmp/tmpdir().
  const p39Base = ensurePrivateDirectory(
    join(process.cwd(), ".arbor-p39-test-tmp"),
  );
  const fallbackParent = ensurePrivateDirectory(
    join(p39Base, `schema42-${process.pid}`),
  );
  if (!registeredFallbackParents.has(fallbackParent)) {
    registeredFallbackParents.add(fallbackParent);
    process.once("exit", () => {
      rmSync(fallbackParent, { recursive: true, force: true });
    });
  }
  return fallbackParent;
};

export const resolveSchema42TempParent = (explicitParent?: string): string => {
  if (explicitParent !== undefined && explicitParent.trim().length > 0) {
    return explicitParent;
  }
  const envRoot = process.env[PRIVATE_TEST_TEMP_ROOT_ENV]?.trim();
  if (envRoot !== undefined && envRoot.length > 0) {
    return ensurePrivateDirectory(envRoot);
  }
  return defaultSupportedTempParent();
};

/** Creates a directory whose path remains owned while P39 ACL setup runs. */
export const createSchema42PrivateTestDirectory = (
  parent: string,
  prefix: string,
  setPrivateDirectoryAcl: (directory: string) => void = (directory) =>
    setPrivateWindowsAcl(directory, "directory"),
  removeDirectory: (directory: string) => void = removeP39PrivateTestDirectory,
): string => {
  const directory = mkdtempSync(join(parent, prefix));
  try {
    setPrivateDirectoryAcl(directory);
    return directory;
  } catch (cause) {
    try {
      removeDirectory(directory);
    } catch (cleanupCause) {
      throw new AggregateError(
        [cause, cleanupCause],
        "Schema-42 private test directory setup and cleanup both failed.",
      );
    }
    throw cause;
  }
};

interface CurrentSchemaTemplateMetadata {
  readonly version: 1;
  readonly schemaVersion: number;
}

const inspectTemplateDirectory = (
  templateDir: string,
): { readonly valid: boolean; readonly hasMetadata: boolean } => {
  if (templateDir.length === 0 || !existsSync(templateDir)) {
    return { valid: false, hasMetadata: false };
  }
  const primary = join(templateDir, "primary.sqlite");
  const report = join(templateDir, "p39-report.sqlite");
  if (!existsSync(primary) || !existsSync(report)) {
    return { valid: false, hasMetadata: false };
  }
  if (
    existsSync(`${primary}-wal`) ||
    existsSync(`${primary}-shm`) ||
    existsSync(`${report}-wal`) ||
    existsSync(`${report}-shm`)
  ) {
    return { valid: false, hasMetadata: false };
  }
  const metadataPath = join(templateDir, CURRENT_SCHEMA_TEMPLATE_METADATA_FILE);
  if (!existsSync(metadataPath)) {
    return { valid: true, hasMetadata: false };
  }
  try {
    const parsed = JSON.parse(
      readFileSync(metadataPath, "utf8"),
    ) as Partial<CurrentSchemaTemplateMetadata>;
    if (
      parsed.version === 1 &&
      parsed.schemaVersion === CURRENT_SCHEMA_VERSION
    ) {
      return { valid: true, hasMetadata: true };
    }
    return { valid: false, hasMetadata: false };
  } catch {
    return { valid: false, hasMetadata: false };
  }
};

export const hasValidCurrentSchemaTemplate = (templateDir: string): boolean => {
  const inspected = inspectTemplateDirectory(templateDir);
  return inspected.valid && inspected.hasMetadata;
};

export const writeCurrentSchemaTemplateFiles = (input: {
  readonly sourceDatabaseFilename: string;
  readonly sourceReportFilename: string;
  readonly targetDirectory: string;
}): void => {
  ensurePrivateDirectory(input.targetDirectory);
  const targetPrimary = join(input.targetDirectory, "primary.sqlite");
  const targetReport = join(input.targetDirectory, "p39-report.sqlite");
  const metadataPath = join(
    input.targetDirectory,
    CURRENT_SCHEMA_TEMPLATE_METADATA_FILE,
  );
  copyFileSync(input.sourceDatabaseFilename, targetPrimary);
  setPrivateWindowsAcl(targetPrimary, "file");
  copyFileSync(input.sourceReportFilename, targetReport);
  setPrivateWindowsAcl(targetReport, "file");
  const metadata: CurrentSchemaTemplateMetadata = {
    version: 1,
    schemaVersion: CURRENT_SCHEMA_VERSION,
  };
  writeFileSync(metadataPath, JSON.stringify(metadata), { mode: 0o600 });
  setPrivateWindowsAcl(metadataPath, "file");
};

export const tryCloneCurrentSchemaFromTemplate = async (input: {
  readonly targetDirectory: string;
  readonly databaseFilename: string;
  readonly p39ReportFilename: string;
  readonly readUserVersion: (filename: string) => Promise<number>;
}): Promise<boolean> => {
  const templateDir = process.env[CURRENT_SCHEMA_TEMPLATE_DIR_ENV]?.trim();
  if (templateDir === undefined || templateDir.length === 0) {
    return false;
  }
  const inspected = inspectTemplateDirectory(templateDir);
  if (!inspected.valid) {
    return false;
  }
  if (!isSupportedLocalFilesystem(input.targetDirectory)) {
    return false;
  }
  const templatePrimary = join(templateDir, "primary.sqlite");
  const templateReport = join(templateDir, "p39-report.sqlite");
  copyFileSync(templatePrimary, input.databaseFilename);
  setPrivateWindowsAcl(input.databaseFilename, "file");
  copyFileSync(templateReport, input.p39ReportFilename);
  setPrivateWindowsAcl(input.p39ReportFilename, "file");
  if (!inspected.hasMetadata) {
    const version = await input.readUserVersion(input.databaseFilename);
    if (version !== CURRENT_SCHEMA_VERSION) {
      rmSync(input.databaseFilename, { force: true });
      rmSync(input.p39ReportFilename, { force: true });
      return false;
    }
  }
  return true;
};
