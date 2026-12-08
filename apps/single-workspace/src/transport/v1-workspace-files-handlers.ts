import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import {
  type FinOpsBudgetSettingsDto,
  UpsertFinOpsBudgetInputSchema,
} from "@arbor/api-contracts";
import { Schema } from "effect";
import { makeProblem } from "./errors.js";
import {
  allowedMethodsForKnownV1Path,
  sendMethodNotAllowed,
} from "./http-standards.js";
import {
  DEFAULT_MAX_BODY_BYTES,
  readStrictJsonBody,
  safeDecodePathSegment,
  sendJson,
  sendProblem,
  type V1TransportConfig,
} from "./v1-transport-common.js";
import { handleWorkspaceActivationSubRoute } from "./v1-workspace-activation-handlers.js";
import {
  createTarGzBuffer,
  dataDirOf,
  listWorkspaceDirectory,
  readWorkspaceFileForViewer,
  storeUploadedAttachment,
} from "./v1-workspace-files-io.js";
import {
  handleAttachmentUpload,
  handleFilesArchive,
  handleFilesDownload,
  handleFilesRead,
  handleFilesTree,
  handleFilesWrite,
} from "./v1-workspace-files-transfer-handlers.js";

export {
  createTarGzBuffer,
  listWorkspaceDirectory,
  readWorkspaceFileForViewer,
  storeUploadedAttachment,
};

export interface FinOpsBudgetStore {
  readonly read: () => FinOpsBudgetSettingsDto;
  readonly update: (input: {
    readonly maxWorkCostUsd: number | null;
    readonly maxDailyCostUsd: number | null;
    readonly maxWorkTokens: number | null;
    readonly warningRatio?: number | undefined;
  }) => FinOpsBudgetSettingsDto;
}

export const makeFinOpsBudgetStore = (dataDir: string): FinOpsBudgetStore => {
  const filePath = join(dataDir, "finops-budget-settings.json");
  const defaults = (): FinOpsBudgetSettingsDto => ({
    maxWorkCostUsd: null,
    maxDailyCostUsd: null,
    maxWorkTokens: null,
    warningRatio: 0.8,
    updatedAt: new Date(0).toISOString(),
  });
  return {
    read: () => {
      if (!existsSync(filePath)) return defaults();
      try {
        const parsed = JSON.parse(
          readFileSync(filePath, "utf8"),
        ) as Partial<FinOpsBudgetSettingsDto>;
        return {
          maxWorkCostUsd:
            typeof parsed.maxWorkCostUsd === "number"
              ? parsed.maxWorkCostUsd
              : null,
          maxDailyCostUsd:
            typeof parsed.maxDailyCostUsd === "number"
              ? parsed.maxDailyCostUsd
              : null,
          maxWorkTokens:
            typeof parsed.maxWorkTokens === "number"
              ? parsed.maxWorkTokens
              : null,
          warningRatio:
            typeof parsed.warningRatio === "number" ? parsed.warningRatio : 0.8,
          updatedAt:
            typeof parsed.updatedAt === "string"
              ? parsed.updatedAt
              : new Date().toISOString(),
        };
      } catch {
        return defaults();
      }
    },
    update: (input) => {
      const next: FinOpsBudgetSettingsDto = {
        maxWorkCostUsd:
          input.maxWorkCostUsd !== null && input.maxWorkCostUsd > 0
            ? input.maxWorkCostUsd
            : null,
        maxDailyCostUsd:
          input.maxDailyCostUsd !== null && input.maxDailyCostUsd > 0
            ? input.maxDailyCostUsd
            : null,
        maxWorkTokens:
          input.maxWorkTokens !== null && input.maxWorkTokens > 0
            ? Math.floor(input.maxWorkTokens)
            : null,
        warningRatio:
          input.warningRatio !== undefined &&
          input.warningRatio >= 0.5 &&
          input.warningRatio < 1
            ? input.warningRatio
            : 0.8,
        updatedAt: new Date().toISOString(),
      };
      mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
      const tmp = `${filePath}.tmp.${randomUUID()}`;
      writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, {
        mode: 0o600,
        encoding: "utf8",
      });
      renameSync(tmp, filePath);
      return next;
    },
  };
};

export const isWorkspaceFilesFinOpsRoute = (path: string): boolean =>
  path === "/host-config/finops" ||
  path === "/api/v1/settings/finops" ||
  path === "/host-workspace/attachments/upload" ||
  path === "/host-workspace/files/tree" ||
  path === "/host-workspace/files/read" ||
  path === "/host-workspace/files/write" ||
  path === "/host-workspace/files/download" ||
  path === "/host-workspace/files/archive" ||
  path === "/host-workspace/resources/activation-status" ||
  path === "/host-workspace/resources/activate" ||
  /^\/api\/v1\/workspaces\/[^/]+\/(?:attachments\/upload|resources\/(?:activation-status|activate)|files\/(?:tree|read|write|download|archive))$/u.test(
    path,
  );

const handleFinOpsSettingsRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  dataDir: string,
): Promise<boolean> => {
  const store = makeFinOpsBudgetStore(dataDir);
  if (method === "GET") {
    sendJson(response, 200, { ok: true, status: 200, body: store.read() });
    return true;
  }
  if (method === "POST" || method === "PUT") {
    const read = await readStrictJsonBody(
      request,
      response,
      DEFAULT_MAX_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    const decoded = Schema.decodeUnknownOption(UpsertFinOpsBudgetInputSchema)(
      read.body,
    );
    if (decoded._tag === "None") {
      sendProblem(
        response,
        makeProblem("finops/invalid-input", "validation", "non-retryable"),
      );
      return true;
    }
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: store.update(decoded.value),
    });
    return true;
  }
  sendMethodNotAllowed(response, ["GET", "POST", "PUT"]);
  return true;
};

export const handleWorkspaceFilesFinOpsRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: V1TransportConfig,
): Promise<boolean> => {
  if (!isWorkspaceFilesFinOpsRoute(path)) return false;
  const parsedUrl = new URL(request.url ?? path, "http://127.0.0.1");
  const dataDir = dataDirOf(config);

  if (path === "/host-config/finops" || path === "/api/v1/settings/finops") {
    return handleFinOpsSettingsRoute(request, response, method, dataDir);
  }

  const v1Match = /^\/api\/v1\/workspaces\/([^/]+)\/(.+)$/u.exec(path);
  let workspaceId = "";
  if (v1Match !== null) {
    const decodedWs = safeDecodePathSegment(v1Match[1] ?? "");
    if (decodedWs === null) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          { detail: "invalid workspaceId" },
        ),
      );
      return true;
    }
    workspaceId = decodedWs;
  } else {
    workspaceId = (parsedUrl.searchParams.get("workspaceId") ?? "").trim();
  }
  const subRoute =
    v1Match !== null
      ? (v1Match[2] ?? "")
      : path.replace(/^\/host-workspace\//u, "");

  if (
    await handleWorkspaceActivationSubRoute(
      request,
      response,
      subRoute,
      method,
      workspaceId,
      config,
    )
  ) {
    return true;
  }

  if (subRoute === "attachments/upload" && method === "POST") {
    return handleAttachmentUpload(request, response, config);
  }
  if (subRoute === "files/tree" && method === "GET") {
    return handleFilesTree(response, parsedUrl, workspaceId, config);
  }
  if (subRoute === "files/read" && method === "GET") {
    return handleFilesRead(response, parsedUrl, workspaceId, config);
  }
  if (subRoute === "files/write" && (method === "POST" || method === "PUT")) {
    return handleFilesWrite(request, response, workspaceId, config);
  }

  const headOnly = request.method?.toUpperCase() === "HEAD";
  if (subRoute === "files/download" && method === "GET") {
    return handleFilesDownload(
      response,
      parsedUrl,
      workspaceId,
      config,
      headOnly,
    );
  }
  if (subRoute === "files/archive" && method === "GET") {
    return handleFilesArchive(
      response,
      parsedUrl,
      workspaceId,
      config,
      headOnly,
    );
  }

  const allowed = allowedMethodsForKnownV1Path(
    `/api/v1/workspaces/${workspaceId || "ws"}/${subRoute}`,
  ) ?? ["GET", "POST"];
  sendMethodNotAllowed(response, [...allowed]);
  return true;
};
