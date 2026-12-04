import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  type ClarificationQuestionItem,
  type ResolvedContextMentionBlock,
  UpsertNotificationSettingsInputSchema,
  type WorkspaceContextMention,
  type WorkspaceCustomizationsResponse,
  type WorkspaceMentionCandidate,
  type WorkspaceMentionsResponse,
  WorkspaceSessionActionInputSchema,
  type WorkspaceSessionActionResponse,
} from "@arbor/api-contracts";
import { Effect, Schema } from "effect";
import { makeClarificationStore } from "../runtime/clarification-store.js";
import { makeNotificationSettingsStore } from "../settings/notification-settings.js";
import {
  defaultGlobalCustomizationRoots,
  discoverCustomSlashCommandsFromRoots,
  discoverProjectInstructionsFromRoot,
  discoverSkillsFromRoots,
  discoverSubagentProfilesFromRoots,
} from "../settings/workspace-customization-loader.js";
import { readJsonBody, sendJson, type V1TransportConfig } from "./v1-routes.js";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  ".turbo",
  ".next",
  "coverage",
  ".cache",
]);
const MAX_MENTION_CANDIDATES = 40;
const MAX_MENTION_FILE_BYTES = 32 * 1024;

const isWithinRoot = (rootReal: string, candidateReal: string): boolean => {
  const rel = relative(rootReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

const dataDirOf = (config: V1TransportConfig): string =>
  config.databaseFile !== undefined
    ? dirname(resolve(config.databaseFile))
    : resolve(process.env.ARBOR_DATA_DIR ?? ".arbor-data");

const resolveWorkspaceHostRoot = async (
  config: V1TransportConfig,
  workspaceId: string,
): Promise<string | undefined> => {
  if (config.sql === undefined) return undefined;
  const rows = await Effect.runPromise(
    config.sql.unsafe<{
      resource_boundary: string;
      root_resource_boundary: string | null;
    }>(
      `SELECT w.resource_boundary, rw.resource_boundary AS root_resource_boundary
       FROM workspaces w
       LEFT JOIN projects p ON p.project_id = w.project_id
       LEFT JOIN workspaces rw ON rw.workspace_id = p.root_workspace_id
       WHERE w.workspace_id = ?`,
      [workspaceId],
    ),
  );
  const raw = rows[0]?.resource_boundary;
  if (typeof raw !== "string") return undefined;
  try {
    const extractPath = (jsonText: string | null | undefined) => {
      if (typeof jsonText !== "string") return undefined;
      const parsed = JSON.parse(jsonText) as {
        addresses?: ReadonlyArray<{ _tag?: string; path?: string }>;
      };
      return parsed.addresses?.find(
        (entry) =>
          (entry._tag === "FileTree" || entry._tag === "GitWorktree") &&
          typeof entry.path === "string" &&
          entry.path.length > 0,
      )?.path;
    };
    const rawPath = extractPath(raw);
    if (rawPath === undefined) return undefined;
    if (isAbsolute(rawPath)) return resolve(rawPath);
    const rootPath = extractPath(rows[0]?.root_resource_boundary);
    if (rootPath !== undefined && isAbsolute(rootPath)) {
      const resolvedRoot = resolve(rootPath);
      const candidate = resolve(resolvedRoot, rawPath);
      if (isWithinRoot(resolvedRoot, candidate)) return candidate;
    }
    return undefined;
  } catch {
    return undefined;
  }
};

export const collectWorkspaceMentionCandidates = (
  workspaceRoot: string,
  query: string,
): ReadonlyArray<WorkspaceMentionCandidate> => {
  const normalizedQuery = query.trim().toLowerCase();
  const candidates: WorkspaceMentionCandidate[] = [];

  const gitShortcuts: ReadonlyArray<WorkspaceMentionCandidate> = [
    {
      kind: "git_diff",
      label: "@git:diff",
      description: "Uncommitted git diff in current workspace",
    },
    {
      kind: "git_status",
      label: "@git:status",
      description: "Current branch and working tree status",
    },
  ];
  for (const shortcut of gitShortcuts) {
    if (
      normalizedQuery.length === 0 ||
      shortcut.label.toLowerCase().includes(normalizedQuery) ||
      "git".includes(normalizedQuery)
    ) {
      candidates.push(shortcut);
    }
  }

  if (!existsSync(workspaceRoot)) return candidates;
  let rootReal: string;
  try {
    rootReal = realpathSync(workspaceRoot);
  } catch {
    return candidates;
  }

  const queue: Array<{ dir: string; depth: number }> = [
    { dir: rootReal, depth: 0 },
  ];
  let visited = 0;

  while (
    queue.length > 0 &&
    candidates.length < MAX_MENTION_CANDIDATES &&
    visited < 1500
  ) {
    const current = queue.shift();
    if (current === undefined || current.depth > 6) continue;
    let entries: ReadonlyArray<import("node:fs").Dirent>;
    try {
      entries = readdirSync(current.dir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = join(current.dir, entry.name);
      const relPath = relative(rootReal, fullPath).replaceAll("\\", "/");
      if (
        normalizedQuery.length === 0 ||
        relPath.toLowerCase().includes(normalizedQuery)
      ) {
        candidates.push({
          kind: entry.isDirectory() ? "folder" : "file",
          path: relPath,
          label: `@${relPath}`,
        });
        if (candidates.length >= MAX_MENTION_CANDIDATES) break;
      }
      if (entry.isDirectory() && current.depth < 6) {
        queue.push({ dir: fullPath, depth: current.depth + 1 });
      }
    }
  }

  return candidates;
};

export const resolveWorkspaceMentions = (
  workspaceRoot: string,
  mentions: ReadonlyArray<WorkspaceContextMention>,
): ReadonlyArray<ResolvedContextMentionBlock> => {
  if (!existsSync(workspaceRoot)) return [];
  let rootReal: string;
  try {
    rootReal = realpathSync(workspaceRoot);
  } catch {
    return [];
  }
  const blocks: ResolvedContextMentionBlock[] = [];
  for (const mention of mentions.slice(0, 12)) {
    if (mention.kind === "git_diff" || mention.kind === "git_status") {
      try {
        const gitDirCandidate = join(rootReal, ".git");
        let headText = "(not a git repository)";
        if (existsSync(gitDirCandidate)) {
          const stat = statSync(gitDirCandidate);
          const resolvedGitDir = stat.isDirectory()
            ? gitDirCandidate
            : (() => {
                const ptr = readFileSync(gitDirCandidate, "utf8").trim();
                const m = /^gitdir:\s*(.+)$/u.exec(ptr);
                return m !== null
                  ? resolve(rootReal, m[1] ?? "")
                  : gitDirCandidate;
              })();
          const headFile = join(resolvedGitDir, "HEAD");
          if (existsSync(headFile)) {
            const rawHead = readFileSync(headFile, "utf8").trim();
            headText = rawHead.startsWith("ref: ")
              ? `Branch: ${rawHead.slice(5)}`
              : `HEAD: ${rawHead.slice(0, 12)}`;
          }
        }
        const topFiles = readdirSync(rootReal)
          .filter((name) => !IGNORED_DIRS.has(name))
          .sort()
          .slice(0, 40)
          .join(", ");
        const content =
          mention.kind === "git_status"
            ? `${headText}\nWorkspace top-level entries: ${topFiles}`
            : `${headText}\n(Inspect live working-tree diff inside sandbox via \`shell\` \`git diff\` or \`read\`.)`;
        blocks.push({ mention, content, truncated: false });
      } catch {
        blocks.push({
          mention,
          content: "(git metadata unavailable in this workspace)",
          truncated: false,
        });
      }
      continue;
    }

    if (typeof mention.path !== "string" || mention.path.length === 0) continue;
    const candidate = resolve(rootReal, mention.path);
    if (!existsSync(candidate)) continue;
    try {
      const candidateReal = realpathSync(candidate);
      if (!isWithinRoot(rootReal, candidateReal)) continue;
      if (mention.kind === "folder") {
        const listing = readdirSync(candidateReal)
          .filter((name) => !IGNORED_DIRS.has(name))
          .sort()
          .slice(0, 120)
          .join("\n");
        blocks.push({ mention, content: listing, truncated: false });
      } else {
        const fd = openSync(
          candidateReal,
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
        );
        try {
          const stat = fstatSync(fd);
          if (!stat.isFile()) continue;
          const buf = readFileSync(fd);
          const truncated = buf.byteLength > MAX_MENTION_FILE_BYTES;
          const text = truncated
            ? `${buf.subarray(0, MAX_MENTION_FILE_BYTES).toString("utf8")}\n[truncated]`
            : buf.toString("utf8");
          blocks.push({ mention, content: text, truncated });
        } finally {
          closeSync(fd);
        }
      }
    } catch {
      // Skip unreadable mention
    }
  }
  return blocks;
};

export const buildWorkspaceCustomizations = (
  workspaceId: string,
  workspaceRoot: string | undefined,
): WorkspaceCustomizationsResponse => {
  const defaults = defaultGlobalCustomizationRoots();
  const skills = discoverSkillsFromRoots([
    ...defaults.skillRoots.map((rootDir) => ({
      rootDir,
      scope: "global" as const,
    })),
    ...(workspaceRoot !== undefined
      ? [
          {
            rootDir: join(workspaceRoot, ".claude", "skills"),
            scope: "workspace" as const,
          },
          {
            rootDir: join(workspaceRoot, ".arbor", "skills"),
            scope: "workspace" as const,
          },
        ]
      : []),
  ]);
  const customCommands = discoverCustomSlashCommandsFromRoots([
    ...defaults.commandRoots.map((rootDir) => ({
      rootDir,
      scope: "global" as const,
    })),
    ...(workspaceRoot !== undefined
      ? [
          {
            rootDir: join(workspaceRoot, ".arbor", "commands"),
            scope: "workspace" as const,
          },
        ]
      : []),
  ]);
  const subagentProfiles = discoverSubagentProfilesFromRoots([
    ...defaults.agentRoots,
    ...(workspaceRoot !== undefined
      ? [join(workspaceRoot, ".arbor", "agents")]
      : []),
  ]);
  const projectInstructions =
    workspaceRoot !== undefined
      ? discoverProjectInstructionsFromRoot(workspaceRoot)
      : [];

  return {
    workspaceId,
    skills: skills.map((s) => ({
      skillId: s.skillId,
      name: s.name,
      description: s.description,
      scope: s.scope,
      references: s.references,
    })),
    customCommands: customCommands.map((c) => ({
      name: c.name,
      description: c.description,
      template: c.template,
      scope: c.scope,
    })),
    subagentProfiles: subagentProfiles.map((p) => ({
      name: p.name,
      description: p.description,
    })),
    projectInstructions: projectInstructions.map((d) => ({
      relativePath: d.relativePath,
      sourceKind: d.sourceKind,
      ...(d.paths !== undefined ? { paths: d.paths } : {}),
    })),
  };
};

export const isWorkspaceInteractionRoute = (path: string): boolean =>
  path === "/host-workspace/mentions" ||
  path === "/host-workspace/customizations" ||
  path === "/host-workspace/resolve-mentions" ||
  path === "/host-workspace/session-action" ||
  path === "/host-workspace/permission-mode" ||
  path === "/host-workspace/clarifications" ||
  path === "/host-workspace/clarifications/answer" ||
  path === "/host-config/notifications" ||
  path === "/api/v1/settings/notifications" ||
  /^\/api\/v1\/workspaces\/[^/]+\/(?:mentions|customizations|resolve-mentions|session-action|clarifications(?:\/answer)?)$/u.test(
    path,
  );

export const handleWorkspaceInteractionRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: V1TransportConfig,
): Promise<boolean> => {
  if (!isWorkspaceInteractionRoute(path)) return false;

  const parsedUrl = new URL(request.url ?? path, "http://127.0.0.1");
  const dataDir = dataDirOf(config);

  // Notification settings (GET / POST)
  if (
    path === "/host-config/notifications" ||
    path === "/api/v1/settings/notifications"
  ) {
    const store = makeNotificationSettingsStore(dataDir);
    if (method === "GET") {
      sendJson(response, 200, { ok: true, status: 200, body: store.read() });
      return true;
    }
    if (method === "POST") {
      const body = await readJsonBody(request);
      const decoded = Schema.decodeUnknownOption(
        UpsertNotificationSettingsInputSchema,
      )(body);
      if (decoded._tag === "None") {
        sendJson(response, 400, {
          ok: false,
          problem: { code: "notifications/invalid-input" },
        });
        return true;
      }
      try {
        const updated = store.update(decoded.value);
        sendJson(response, 200, { ok: true, status: 200, body: updated });
      } catch {
        sendJson(response, 400, {
          ok: false,
          problem: {
            code: "notifications/invalid-webhook-url",
            message: "Invalid notification webhook URL",
          },
        });
      }
      return true;
    }
    sendJson(response, 405, { ok: false });
    return true;
  }

  const v1Match = /^\/api\/v1\/workspaces\/([^/]+)\/(.+)$/u.exec(path);
  const workspaceId =
    v1Match !== null
      ? decodeURIComponent(v1Match[1] ?? "")
      : (parsedUrl.searchParams.get("workspaceId") ?? "").trim();
  const subRoute =
    v1Match !== null
      ? (v1Match[2] ?? "")
      : path.replace(/^\/host-workspace\//u, "");

  if (subRoute === "mentions" && method === "GET") {
    const query = parsedUrl.searchParams.get("q") ?? "";
    const root =
      workspaceId.length > 0
        ? await resolveWorkspaceHostRoot(config, workspaceId)
        : undefined;
    const payload: WorkspaceMentionsResponse = {
      workspaceId,
      query,
      candidates:
        root !== undefined
          ? collectWorkspaceMentionCandidates(root, query)
          : [],
    };
    sendJson(response, 200, { ok: true, status: 200, body: payload });
    return true;
  }

  if (subRoute === "customizations" && method === "GET") {
    const root =
      workspaceId.length > 0
        ? await resolveWorkspaceHostRoot(config, workspaceId)
        : undefined;
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: buildWorkspaceCustomizations(workspaceId, root),
    });
    return true;
  }

  if (subRoute === "resolve-mentions" && method === "POST") {
    const body = (await readJsonBody(request)) as {
      workspaceId?: string;
      mentions?: ReadonlyArray<WorkspaceContextMention>;
    } | null;
    const wsId =
      workspaceId.length > 0 ? workspaceId : (body?.workspaceId ?? "");
    const root =
      wsId.length > 0
        ? await resolveWorkspaceHostRoot(config, wsId)
        : undefined;
    const blocks =
      root !== undefined && Array.isArray(body?.mentions)
        ? resolveWorkspaceMentions(root, body.mentions)
        : [];
    sendJson(response, 200, { ok: true, status: 200, body: { blocks } });
    return true;
  }

  if (subRoute === "permission-mode" && method === "POST") {
    const body = (await readJsonBody(request)) as {
      workspaceId?: string;
      permissionMode?: "Plan" | "Ask" | "Bypass";
    } | null;
    const targetWsId =
      workspaceId.length > 0 ? workspaceId : (body?.workspaceId ?? "");
    const mode = body?.permissionMode;
    if (
      targetWsId.length === 0 ||
      (mode !== "Plan" && mode !== "Ask" && mode !== "Bypass")
    ) {
      sendJson(response, 400, {
        ok: false,
        problem: { code: "permission-mode/invalid-input" },
      });
      return true;
    }
    if (config.http === undefined) {
      sendJson(response, 503, {
        ok: false,
        problem: { code: "permission-mode/gateway-unavailable" },
      });
      return true;
    }
    const projectRows =
      config.sql !== undefined
        ? await Effect.runPromise(
            config.sql.unsafe<{ project_id: string }>(
              "SELECT project_id FROM workspaces WHERE workspace_id = ?",
              [targetWsId],
            ),
          )
        : [];
    const projectId = projectRows[0]?.project_id;
    if (typeof projectId !== "string" || projectId.length === 0) {
      sendJson(response, 404, {
        ok: false,
        problem: { code: "permission-mode/workspace-not-found" },
      });
      return true;
    }
    const authorization = request.headers.authorization;
    const forwarded = await Effect.runPromise(
      config.http.handle({
        method: "POST",
        path: "/commands",
        ...(authorization !== undefined ? { authorization } : {}),
        body: {
          commandType: "SetWorkspacePermissionMode",
          commandId: `cmd_${randomUUID()}`,
          projectId,
          schemaVersion: "1",
          payload: {
            workspaceId: targetWsId,
            permissionMode: mode,
            reason: `Slash command /${mode.toLowerCase()}`,
          },
        },
      }),
    );
    sendJson(response, forwarded.status, forwarded);
    return true;
  }

  if (subRoute === "session-action" && method === "POST") {
    const body = await readJsonBody(request);
    const merged =
      typeof body === "object" && body !== null && workspaceId.length > 0
        ? { ...(body as Record<string, unknown>), workspaceId }
        : body;
    const decoded = Schema.decodeUnknownOption(
      WorkspaceSessionActionInputSchema,
    )(merged);
    if (decoded._tag === "None") {
      sendJson(response, 400, {
        ok: false,
        problem: { code: "session-action/invalid-input" },
      });
      return true;
    }
    const { workspaceId: targetWsId, action, focusHint } = decoded.value;
    const checkpointRef = `chk_${action}_${randomUUID().slice(0, 12)}`;
    const nowIso = new Date().toISOString();
    let newEpoch = 1;
    if (config.sql !== undefined) {
      try {
        const rows = await Effect.runPromise(
          config.sql.unsafe<{ max_epoch: number | null }>(
            "SELECT MAX(to_epoch) AS max_epoch FROM conversation_checkpoints WHERE workspace_id = ?",
            [targetWsId],
          ),
        );
        newEpoch = Number(rows[0]?.max_epoch ?? 0) + 1;
      } catch {
        newEpoch = 1;
      }
    }
    const summary =
      action === "clear"
        ? `Started fresh conversation epoch #${newEpoch} (durable audit history preserved).`
        : focusHint !== undefined && focusHint.trim().length > 0
          ? `Compacted conversation to epoch #${newEpoch} (focus: ${focusHint.trim()}).`
          : `Compacted conversation to epoch #${newEpoch}.`;
    const result: WorkspaceSessionActionResponse = {
      ok: true,
      workspaceId: targetWsId,
      action,
      checkpointRef,
      newEpoch,
      ...(focusHint !== undefined && focusHint.trim().length > 0
        ? { focusHint: focusHint.trim() }
        : {}),
      summary: `${summary} (${nowIso})`,
    };
    sendJson(response, 200, { ok: true, status: 200, body: result });
    return true;
  }

  const clarificationStore = makeClarificationStore(dataDir);
  if (subRoute === "clarifications" && method === "GET") {
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: {
        workspaceId,
        requests:
          workspaceId.length > 0
            ? clarificationStore.listForWorkspace(workspaceId)
            : [],
      },
    });
    return true;
  }

  if (subRoute === "clarifications" && method === "POST") {
    const body = (await readJsonBody(request)) as {
      workspaceId?: string;
      executionId?: string;
      questions?: ReadonlyArray<ClarificationQuestionItem>;
    } | null;
    const wsId =
      workspaceId.length > 0 ? workspaceId : (body?.workspaceId ?? "");
    if (wsId.length === 0 || !Array.isArray(body?.questions)) {
      sendJson(response, 400, {
        ok: false,
        problem: { code: "clarification/invalid-input" },
      });
      return true;
    }
    const created = clarificationStore.create({
      workspaceId: wsId,
      ...(typeof body.executionId === "string"
        ? { executionId: body.executionId }
        : {}),
      questions: body.questions,
    });
    sendJson(response, 200, { ok: true, status: 200, body: created });
    return true;
  }

  if (subRoute === "clarifications/answer" && method === "POST") {
    const body = (await readJsonBody(request)) as {
      workspaceId?: string;
      requestId?: string;
      answers?: Readonly<Record<string, ReadonlyArray<string>>>;
    } | null;
    const wsId =
      workspaceId.length > 0 ? workspaceId : (body?.workspaceId ?? "");
    if (
      wsId.length === 0 ||
      typeof body?.requestId !== "string" ||
      typeof body?.answers !== "object" ||
      body.answers === null
    ) {
      sendJson(response, 400, {
        ok: false,
        problem: { code: "clarification/invalid-answer" },
      });
      return true;
    }
    const updated = clarificationStore.answer({
      workspaceId: wsId,
      requestId: body.requestId,
      answers: body.answers,
    });
    if (updated === null) {
      sendJson(response, 404, {
        ok: false,
        problem: { code: "clarification/not-found" },
      });
      return true;
    }
    sendJson(response, 200, { ok: true, status: 200, body: updated });
    return true;
  }

  sendJson(response, 405, { ok: false });
  return true;
};
