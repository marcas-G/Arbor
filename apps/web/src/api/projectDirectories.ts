import type { Problem } from "@arbor/api-contracts";
import { z } from "zod";
import { formatMessage } from "../i18n/I18nProvider.js";
import { zhCNMessages } from "../i18n/locales/zh-CN/index.js";
import type { MessageKey } from "../i18n/types.js";
import { recordModelConfigStatus } from "./modelConfigurationEvents.js";

const listing = z.object({
  path: z.string(),
  parent: z.string(),
  entries: z.array(z.object({ name: z.string(), path: z.string() })),
  truncated: z.boolean(),
});

const prepared = z.object({
  path: z.string(),
  name: z.string(),
  selection: z.object({
    _tag: z.literal("Profile"),
    resourceProfileRef: z.string(),
    version: z.string(),
  }),
  existingProject: z
    .object({
      projectId: z.string(),
      rootWorkspaceId: z.string(),
      name: z.string(),
      lifecycle: z.enum(["Open", "Closed"]),
    })
    .nullable(),
});

export type ProjectDirectoryListing = z.infer<typeof listing>;
export type PreparedProjectDirectory = z.infer<typeof prepared>;

const messageKeys: Readonly<Record<string, MessageKey>> = {
  "invalid-path": "problems.directoryErrors.invalidPath",
  "not-found": "problems.directoryErrors.notFound",
  "not-directory": "problems.directoryErrors.notDirectory",
  "permission-denied": "problems.directoryErrors.permissionDenied",
  "parent-not-found": "problems.directoryErrors.parentNotFound",
  "registry-unavailable": "problems.directoryErrors.registryUnavailable",
  forbidden: "problems.directoryErrors.forbidden",
  unauthenticated: "problems.directoryErrors.unauthenticated",
};

export class ProjectDirectoryError extends Error {
  readonly messageKey: MessageKey;
  readonly code?: string | undefined;
  constructor(messageKey: MessageKey, code?: string) {
    super(formatMessage(zhCNMessages, messageKey));
    this.name = "ProjectDirectoryError";
    this.messageKey = messageKey;
    this.code = code;
  }
}

export interface ProjectDirectoryRequestOptions {
  readonly onUnauthenticated?: ((problem: Problem) => void) | undefined;
}

const problemShape = z.object({
  code: z.string(),
  category: z.string().optional(),
  message: z.string().optional(),
  correlationId: z.string().nullable().optional(),
  retryDisposition: z.enum(["retryable", "non-retryable"]).optional(),
  safeDetails: z.record(z.string(), z.unknown()).optional(),
});

const request = async <Value>(
  url: string,
  token: string,
  schema: z.ZodType<Value>,
  body?: unknown,
  options?: ProjectDirectoryRequestOptions,
): Promise<Value> => {
  let response: Response;
  try {
    response = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new ProjectDirectoryError(
      "problems.directoryErrors.connectFailed",
      "connect-failed",
    );
  }
  const envelope = z
    .object({
      ok: z.boolean(),
      body: z.unknown().optional(),
      problem: problemShape.optional(),
    })
    .safeParse(await response.json().catch(() => null));
  if (!envelope.success || !response.ok || !envelope.data.ok) {
    const serverProblem = envelope.success ? envelope.data.problem : undefined;
    const code = serverProblem?.code.split("/").at(-1) ?? "";
    if (
      response.status === 401 ||
      serverProblem?.category === "unauthenticated" ||
      code === "unauthenticated"
    ) {
      const problem: Problem = {
        code: serverProblem?.code ?? "project-directories/unauthenticated",
        category: "unauthenticated",
        message:
          serverProblem?.message ?? "project-directories/unauthenticated",
        correlationId: serverProblem?.correlationId ?? null,
        retryDisposition: "non-retryable",
        safeDetails: serverProblem?.safeDetails ?? {},
      };
      options?.onUnauthenticated?.(problem);
      throw new ProjectDirectoryError(
        "problems.directoryErrors.unauthenticated",
        "unauthenticated",
      );
    }
    if (serverProblem?.code === "model/configuration-required") {
      recordModelConfigStatus("unconfigured", "model/configuration-required");
      throw new ProjectDirectoryError(
        "settings.modelServices.gate.configurationRequiredBanner",
        "model/configuration-required",
      );
    }
    if (
      serverProblem?.code === "local-configuration-required" ||
      serverProblem?.code === "model-setup/local-configuration-required"
    ) {
      recordModelConfigStatus("unconfigured", "local-configuration-required");
      throw new ProjectDirectoryError(
        "settings.modelServices.gate.localConfigurationRequired",
        "local-configuration-required",
      );
    }
    if (!envelope.success && response.status >= 500) {
      throw new ProjectDirectoryError(
        "problems.directoryErrors.connectFailed",
        "connect-failed",
      );
    }
    throw new ProjectDirectoryError(
      messageKeys[code] ?? "problems.directoryErrors.genericFailed",
      serverProblem?.code,
    );
  }
  const value = schema.safeParse(envelope.data.body);
  if (!value.success) {
    throw new ProjectDirectoryError(
      "problems.directoryErrors.incompleteResponse",
    );
  }
  return value.data;
};

export const browseProjectDirectories = (
  token: string,
  path?: string,
  options?: ProjectDirectoryRequestOptions,
) =>
  request(
    `/project-directories${path === undefined || path === "" ? "" : `?path=${encodeURIComponent(path)}`}`,
    token,
    listing,
    undefined,
    options,
  );

export const prepareProjectDirectory = (
  token: string,
  path: string,
  create: boolean,
  options?: ProjectDirectoryRequestOptions,
) =>
  request("/project-directories", token, prepared, { path, create }, options);
