import { z } from "zod";
import { formatMessage } from "../i18n/I18nProvider.js";
import { zhCNMessages } from "../i18n/locales/zh-CN/index.js";
import type { MessageKey } from "../i18n/types.js";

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
  constructor(messageKey: MessageKey) {
    super(formatMessage(zhCNMessages, messageKey));
    this.name = "ProjectDirectoryError";
    this.messageKey = messageKey;
  }
}

const request = async <Value>(
  url: string,
  token: string,
  schema: z.ZodType<Value>,
  body?: unknown,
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
    throw new ProjectDirectoryError("problems.directoryErrors.connectFailed");
  }
  const envelope = z
    .object({
      ok: z.boolean(),
      body: z.unknown().optional(),
      problem: z.object({ code: z.string() }).optional(),
    })
    .safeParse(await response.json().catch(() => null));
  if (!envelope.success || !response.ok || !envelope.data.ok) {
    const code = envelope.success
      ? (envelope.data.problem?.code.split("/").at(-1) ?? "")
      : "";
    throw new ProjectDirectoryError(
      messageKeys[code] ?? "problems.directoryErrors.genericFailed",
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

export const browseProjectDirectories = (token: string, path?: string) =>
  request(
    `/project-directories${path === undefined || path === "" ? "" : `?path=${encodeURIComponent(path)}`}`,
    token,
    listing,
  );

export const prepareProjectDirectory = (
  token: string,
  path: string,
  create: boolean,
) => request("/project-directories", token, prepared, { path, create });
