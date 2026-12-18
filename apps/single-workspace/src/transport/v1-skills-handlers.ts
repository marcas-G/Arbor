import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import type { UpsertSkillInputDto } from "@arbor/api-contracts";
import {
  deleteManagedSkill,
  listManagedSkills,
  makeSkillStateStore,
  readManagedSkill,
  upsertManagedSkill,
} from "../settings/skills-store.js";
import { isWorkspaceRootTrusted } from "../settings/workspace-customization-loader.js";
import { makeProblem } from "./errors.js";
import { sendMethodNotAllowed } from "./http-standards.js";
import {
  DEFAULT_MAX_BODY_BYTES,
  readStrictJsonBody,
  safeDecodePathSegment,
  sendJson,
  sendProblem,
  type V1TransportConfig,
} from "./v1-transport-common.js";
import { resolveWorkspaceInfo } from "./v1-workspace-terminal-handlers.js";

const resolveHostConfigDir = (config: V1TransportConfig): string => {
  if (config.modelSetup?.configPath !== undefined) {
    return dirname(config.modelSetup.configPath);
  }
  if (config.databaseFile !== undefined) {
    return dirname(config.databaseFile);
  }
  return join(process.cwd(), ".arbor");
};

const makeTrustChecker = (config: V1TransportConfig) => {
  const trustRegistryPath =
    config.trustedProjectDirectories?.registryPath ?? config.trustRegistryPath;
  return (workspaceRoot: string) =>
    isWorkspaceRootTrusted(
      workspaceRoot,
      trustRegistryPath !== undefined ? { trustRegistryPath } : undefined,
    );
};

const resolveWorkspaceRootOpt = async (
  config: V1TransportConfig,
  workspaceId: string | undefined,
): Promise<string | undefined> => {
  if (workspaceId === undefined || workspaceId.trim().length === 0) {
    return undefined;
  }
  try {
    return (
      (await resolveWorkspaceInfo(config, workspaceId.trim())).root ?? undefined
    );
  } catch {
    return undefined;
  }
};

export const isSkillsSettingsRoute = (path: string): boolean =>
  path === "/api/v1/settings/skills" ||
  /^\/api\/v1\/settings\/skills\/[^/]+$/u.test(path);

export const handleSkillsSettingsRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: V1TransportConfig,
): Promise<boolean> => {
  const hostConfigDir = resolveHostConfigDir(config);
  const isTrusted = makeTrustChecker(config);
  const parsedUrl = new URL(request.url ?? path, "http://127.0.0.1");
  const queryWorkspaceId =
    parsedUrl.searchParams.get("workspaceId") ?? undefined;

  const itemMatch = /^\/api\/v1\/settings\/skills\/([^/]+)$/u.exec(path);
  if (itemMatch !== null) {
    const skillId = safeDecodePathSegment(itemMatch[1] ?? "");
    if (skillId === null || skillId.trim().length === 0) {
      sendProblem(
        response,
        makeProblem("skills/invalid-id", "validation", "non-retryable", {
          detail: "Invalid skillId",
        }),
      );
      return true;
    }

    if (method === "GET") {
      const workspaceRoot = await resolveWorkspaceRootOpt(
        config,
        queryWorkspaceId,
      );
      const skill = readManagedSkill({
        skillId,
        hostConfigDir,
        ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
        isWorkspaceRootTrusted: isTrusted,
      });
      if (skill === null) {
        sendProblem(
          response,
          makeProblem("skills/not-found", "not-found", "non-retryable", {
            skillId,
          }),
        );
        return true;
      }
      sendJson(response, 200, { ok: true, status: 200, body: { skill } });
      return true;
    }

    if (method === "PUT") {
      const read = await readStrictJsonBody(
        request,
        response,
        DEFAULT_MAX_BODY_BYTES,
        { requireObject: true },
      );
      if (!read.ok) return true;
      const body = read.body as Partial<UpsertSkillInputDto> | undefined;
      const workspaceRoot = await resolveWorkspaceRootOpt(
        config,
        body?.workspaceId ?? queryWorkspaceId,
      );
      // Support toggle-only payloads (`{ enabled: boolean }`) for any scope including plugins.
      if (typeof body?.enabled === "boolean" && typeof body.body !== "string") {
        makeSkillStateStore(hostConfigDir).setEnabled(skillId, body.enabled);
        const skill = readManagedSkill({
          skillId,
          hostConfigDir,
          ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
          isWorkspaceRootTrusted: isTrusted,
        });
        const list = listManagedSkills({
          hostConfigDir,
          ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
          isWorkspaceRootTrusted: isTrusted,
        });
        sendJson(response, 200, {
          ok: true,
          status: 200,
          body: { skill, ...list },
        });
        return true;
      }

      if (typeof body?.body !== "string") {
        sendProblem(
          response,
          makeProblem("skills/invalid-body", "validation", "non-retryable", {
            detail: "Skill body markdown is required",
          }),
        );
        return true;
      }

      const saved = upsertManagedSkill({
        hostConfigDir,
        ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
        isWorkspaceRootTrusted: isTrusted,
        input: {
          skillId,
          body: body.body,
          ...(typeof body.name === "string" ? { name: body.name } : {}),
          ...(typeof body.description === "string"
            ? { description: body.description }
            : {}),
          ...(body.scope === "global" || body.scope === "workspace"
            ? { scope: body.scope }
            : {}),
          ...(typeof body.enabled === "boolean"
            ? { enabled: body.enabled }
            : {}),
        },
      });
      if (!saved.ok) {
        sendProblem(
          response,
          makeProblem(saved.code, "validation", "non-retryable", {
            detail: saved.detail,
          }),
        );
        return true;
      }
      const list = listManagedSkills({
        hostConfigDir,
        ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
        isWorkspaceRootTrusted: isTrusted,
      });
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: { skill: saved.skill, ...list },
      });
      return true;
    }

    if (method === "DELETE") {
      const workspaceRoot = await resolveWorkspaceRootOpt(
        config,
        queryWorkspaceId,
      );
      const removed = deleteManagedSkill({
        skillId,
        hostConfigDir,
        ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
        isWorkspaceRootTrusted: isTrusted,
      });
      if (!removed.ok) {
        const category =
          removed.code === "skills/not-found" ? "not-found" : "validation";
        sendProblem(
          response,
          makeProblem(removed.code, category, "non-retryable", {
            detail: removed.detail,
          }),
        );
        return true;
      }
      const list = listManagedSkills({
        hostConfigDir,
        ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
        isWorkspaceRootTrusted: isTrusted,
      });
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: { deleted: true, skillId, ...list },
      });
      return true;
    }

    sendMethodNotAllowed(response, ["GET", "PUT", "DELETE"]);
    return true;
  }

  if (path === "/api/v1/settings/skills") {
    if (method === "GET") {
      const workspaceRoot = await resolveWorkspaceRootOpt(
        config,
        queryWorkspaceId,
      );
      const list = listManagedSkills({
        hostConfigDir,
        ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
        isWorkspaceRootTrusted: isTrusted,
      });
      sendJson(response, 200, { ok: true, status: 200, body: list });
      return true;
    }

    if (method === "POST") {
      const read = await readStrictJsonBody(
        request,
        response,
        DEFAULT_MAX_BODY_BYTES,
        { requireObject: true },
      );
      if (!read.ok) return true;
      const body = read.body as Partial<UpsertSkillInputDto> | undefined;
      if (typeof body?.skillId !== "string" || typeof body.body !== "string") {
        sendProblem(
          response,
          makeProblem("skills/invalid-input", "validation", "non-retryable", {
            detail: "skillId and body are required",
          }),
        );
        return true;
      }
      const workspaceRoot = await resolveWorkspaceRootOpt(
        config,
        body.workspaceId ?? queryWorkspaceId,
      );
      const saved = upsertManagedSkill({
        hostConfigDir,
        ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
        isWorkspaceRootTrusted: isTrusted,
        input: {
          skillId: body.skillId,
          body: body.body,
          ...(typeof body.name === "string" ? { name: body.name } : {}),
          ...(typeof body.description === "string"
            ? { description: body.description }
            : {}),
          ...(body.scope === "global" || body.scope === "workspace"
            ? { scope: body.scope }
            : {}),
          ...(typeof body.enabled === "boolean"
            ? { enabled: body.enabled }
            : {}),
        },
      });
      if (!saved.ok) {
        sendProblem(
          response,
          makeProblem(saved.code, "validation", "non-retryable", {
            detail: saved.detail,
          }),
        );
        return true;
      }
      const list = listManagedSkills({
        hostConfigDir,
        ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
        isWorkspaceRootTrusted: isTrusted,
      });
      sendJson(
        response,
        201,
        { ok: true, status: 201, body: { skill: saved.skill, ...list } },
        {
          location: `/api/v1/settings/skills/${encodeURIComponent(saved.skill.skillId)}`,
        },
      );
      return true;
    }

    sendMethodNotAllowed(response, ["GET", "POST"]);
    return true;
  }

  return false;
};
