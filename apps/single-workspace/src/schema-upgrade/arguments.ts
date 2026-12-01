import { SchemaUpgradeRefusal } from "../schema-upgrade-manifest.js";
import type { SchemaUpgradeArguments } from "./types.js";

const MAX_CLI_FAILURE_DETAIL_LENGTH = 512;

const safeErrorLabel = (value: unknown): string | undefined =>
  typeof value === "string"
    ? value.replace(/[^A-Za-z0-9_.-]/gu, "?").slice(0, 80)
    : undefined;

const safeSchemaRefusalMessage = (message: string): string =>
  message
    .replace(
      /\b(secret|token|password|api[_-]?key|authorization)\b\s*[:=]\s*[^\s,;]+/giu,
      "$1=<redacted>",
    )
    .replace(/(?:[A-Za-z]:[\\/]|\\\\)[\s\S]*$/u, "<path>")
    .replace(/(^|[^A-Za-z0-9._-])\/[\s\S]*$/u, "$1<path>")
    .slice(0, 180);

export const formatSchemaUpgradeCliFailure = (
  cause: unknown,
  depth = 0,
): string => {
  if (cause instanceof Error) {
    const name =
      safeErrorLabel(
        cause instanceof SchemaUpgradeRefusal ? cause._tag : cause.name,
      ) ?? "Error";
    const message =
      cause instanceof SchemaUpgradeRefusal
        ? safeSchemaRefusalMessage(cause.message)
        : undefined;
    const diagnostic =
      cause instanceof SchemaUpgradeRefusal ? cause.diagnostic : undefined;
    const labels = [
      name,
      safeErrorLabel(diagnostic?.phase),
      safeErrorLabel(diagnostic?.code),
      safeErrorLabel(diagnostic?.reasonCode),
    ].filter((field): field is string => field !== undefined);
    const summary = labels.join("/");
    return [summary, message]
      .filter(Boolean)
      .join(": ")
      .slice(0, MAX_CLI_FAILURE_DETAIL_LENGTH);
  }
  if (depth > 4) return "[nested failure]";
  if (typeof cause === "object" && cause !== null) {
    const fields = cause as Record<string, unknown>;
    const identity = [fields._tag, fields.code, fields.reasonCode]
      .map(safeErrorLabel)
      .filter((field): field is string => field !== undefined)
      .join("/");
    const message =
      fields._tag === "SchemaUpgradeRefusal" &&
      typeof fields.message === "string"
        ? safeSchemaRefusalMessage(fields.message)
        : undefined;
    const nested =
      "cause" in fields
        ? formatSchemaUpgradeCliFailure(fields.cause, depth + 1)
        : undefined;
    return (
      [identity || "structured failure", message, nested]
        .filter((field): field is string => field !== undefined && field !== "")
        .join(": ")
        .slice(0, MAX_CLI_FAILURE_DETAIL_LENGTH) || "unknown structured failure"
    );
  }
  return typeof cause === "string" ? "string failure" : String(cause);
};

export const findMaintenanceFailureCode = (
  cause: unknown,
  depth = 0,
): { code: string; reasonCode?: string } | undefined => {
  if (depth > 4 || typeof cause !== "object" || cause === null) {
    return undefined;
  }
  const fields = cause as Record<string, unknown>;
  if (
    fields._tag === "MaintenanceFailure" &&
    typeof fields.code === "string" &&
    /^P39_[A-Z0-9_]{1,72}$/u.test(fields.code)
  ) {
    const nested = findMaintenanceFailureCode(fields.cause, depth + 1);
    return {
      code: fields.code,
      ...(nested?.reasonCode === undefined
        ? {}
        : { reasonCode: nested.reasonCode }),
    };
  }
  if (
    fields._tag === "UnsupportedDeploymentDiagnostic" &&
    typeof fields.reasonCode === "string" &&
    /^P39_[A-Z0-9_]{1,72}$/u.test(fields.reasonCode)
  ) {
    return {
      code: "P39_UNSUPPORTED_DEPLOYMENT",
      reasonCode: fields.reasonCode,
    };
  }
  return "cause" in fields
    ? findMaintenanceFailureCode(fields.cause, depth + 1)
    : undefined;
};

export const schemaUpgradeUsage = (): string =>
  [
    "Offline P39–P57 schema upgrade (operator-selected disposable target)",
    "  --mode fresh --database <new-target> --p39-report-db <new-report> --copy-manifest <new-manifest>",
    "  --mode copy --source-database <offline-source> --database <new-copy> --p39-report-db <new-report> --copy-manifest <new-manifest>",
    "  --mode resume-copy --source-database <same-source> --database <same-copy> --p39-report-db <same-report> --copy-manifest <same-manifest>",
  ].join("\n");

export const parseSchemaUpgradeArguments = (
  args: ReadonlyArray<string>,
): SchemaUpgradeArguments => {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === "--help" || flag === "-h") {
      throw new SchemaUpgradeRefusal(schemaUpgradeUsage());
    }
    if (flag === undefined || !flag.startsWith("--")) {
      throw new SchemaUpgradeRefusal(
        `unexpected argument: ${flag ?? ""}\n${schemaUpgradeUsage()}`,
      );
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new SchemaUpgradeRefusal(
        `missing value for ${flag}\n${schemaUpgradeUsage()}`,
      );
    }
    if (values.has(flag))
      throw new SchemaUpgradeRefusal(`duplicate option: ${flag}`);
    values.set(flag, value);
    index += 1;
  }
  const allowed = new Set([
    "--mode",
    "--database",
    "--source-database",
    "--p39-report-db",
    "--copy-manifest",
  ]);
  for (const key of values.keys()) {
    if (!allowed.has(key))
      throw new SchemaUpgradeRefusal(`unknown option: ${key}`);
  }
  const mode = values.get("--mode");
  const database = values.get("--database");
  const p39ReportDatabase = values.get("--p39-report-db");
  const copyManifest = values.get("--copy-manifest");
  if (
    (mode !== "fresh" && mode !== "copy" && mode !== "resume-copy") ||
    database === undefined ||
    p39ReportDatabase === undefined ||
    copyManifest === undefined
  )
    throw new SchemaUpgradeRefusal(
      `mode, --database, --p39-report-db, and --copy-manifest are required\n${schemaUpgradeUsage()}`,
    );
  const sourceDatabase = values.get("--source-database");
  if (
    mode === "fresh"
      ? sourceDatabase !== undefined
      : sourceDatabase === undefined
  ) {
    throw new SchemaUpgradeRefusal(
      mode === "fresh"
        ? "fresh mode does not accept --source-database"
        : `${mode} mode requires --source-database`,
    );
  }
  return {
    mode,
    database,
    ...(sourceDatabase === undefined ? {} : { sourceDatabase }),
    p39ReportDatabase,
    copyManifest,
  };
};
