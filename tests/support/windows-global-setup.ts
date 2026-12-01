import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CURRENT_SCHEMA_TEMPLATE_DIR_ENV,
  isSupportedLocalFilesystem,
  P39_TEST_TEMP_ROOT_ENV,
  prepareCurrentSchemaTemplateDirectory,
} from "./schema44-database.js";
import {
  createP39PrivateTestTempRoot,
  removeP39PrivateTestDirectory,
  removeP39PrivateTestTempRoot,
  setPrivateWindowsAcl,
  windowsTestEnvironment,
} from "./windows-deployment-qualification.js";

const environmentKeys = [
  "TEMP",
  "TMP",
  "TMPDIR",
  "PSModulePath",
  P39_TEST_TEMP_ROOT_ENV,
  CURRENT_SCHEMA_TEMPLATE_DIR_ENV,
] as const;

const createLinuxInvocationTempRoot = (): string => {
  const systemTemp = tmpdir();
  if (isSupportedLocalFilesystem(systemTemp)) {
    const directory = mkdtempSync(join(systemTemp, "arbor-vitest-p39-"));
    chmodSync(directory, 0o700);
    return directory;
  }
  const ciTmp = join(process.cwd(), ".ci-tmp");
  mkdirSync(ciTmp, { recursive: true, mode: 0o700 });
  chmodSync(ciTmp, 0o700);
  const directory = join(ciTmp, `vitest-${process.pid}-${randomUUID()}`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  return directory;
};

/** Keep one protected temp root and one prebuilt closed current-schema
 * template for the whole Vitest invocation. */
export default async function p39WindowsGlobalSetup() {
  const previousEnvironment = new Map(
    environmentKeys.map((key) => [key, process.env[key]]),
  );
  const privateTempRoot = createP39PrivateTestTempRoot();
  let ownedP39TempRoot: string | undefined;
  let ownedTemplateDir: string | undefined;
  let cleaned = false;

  const restoreEnvironment = () => {
    for (const key of environmentKeys) {
      const value = previousEnvironment.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    try {
      if (ownedTemplateDir !== undefined) {
        removeP39PrivateTestDirectory(ownedTemplateDir);
      }
      if (ownedP39TempRoot !== undefined) {
        removeP39PrivateTestDirectory(ownedP39TempRoot);
      }
      if (privateTempRoot !== null) {
        removeP39PrivateTestTempRoot(privateTempRoot);
      }
    } finally {
      restoreEnvironment();
    }
  };

  const onSignal = () => cleanup();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    if (privateTempRoot !== null) {
      process.env.TEMP = privateTempRoot.path;
      process.env.TMP = privateTempRoot.path;
      process.env.TMPDIR = privateTempRoot.path;
    }
    windowsTestEnvironment();

    let effectiveP39TempRoot = process.env[P39_TEST_TEMP_ROOT_ENV]?.trim();
    if (
      effectiveP39TempRoot === undefined ||
      effectiveP39TempRoot.length === 0
    ) {
      if (privateTempRoot !== null) {
        effectiveP39TempRoot = mkdtempSync(
          join(privateTempRoot.path, "p39-root-"),
        );
        setPrivateWindowsAcl(effectiveP39TempRoot, "directory");
      } else {
        effectiveP39TempRoot = createLinuxInvocationTempRoot();
        ownedP39TempRoot = effectiveP39TempRoot;
      }
      process.env[P39_TEST_TEMP_ROOT_ENV] = effectiveP39TempRoot;
    } else {
      mkdirSync(effectiveP39TempRoot, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") chmodSync(effectiveP39TempRoot, 0o700);
    }

    const existingTemplateDir =
      process.env[CURRENT_SCHEMA_TEMPLATE_DIR_ENV]?.trim();
    if (existingTemplateDir !== undefined && existingTemplateDir.length > 0) {
      await prepareCurrentSchemaTemplateDirectory(existingTemplateDir);
    } else {
      ownedTemplateDir = mkdtempSync(
        join(effectiveP39TempRoot, "current-schema-template-"),
      );
      setPrivateWindowsAcl(ownedTemplateDir, "directory");
      await prepareCurrentSchemaTemplateDirectory(ownedTemplateDir);
      process.env[CURRENT_SCHEMA_TEMPLATE_DIR_ENV] = ownedTemplateDir;
    }
  } catch (error) {
    cleanup();
    throw error;
  }

  return cleanup;
}
