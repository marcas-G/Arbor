import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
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
import { newUuid7 } from "@arbor/application";
import { Effect, Schema } from "effect";
import { makeClarificationStore } from "../runtime/clarification-store.js";
import { makeNotificationSettingsStore } from "../settings/notification-settings.js";
import {
  defaultGlobalCustomizationRoots,
  discoverCustomSlashCommandsFromRoots,
  discoverProjectInstructionsFromRoot,
  discoverSkillsFromRoots,
  discoverSubagentProfilesFromRoots,
  isWorkspaceRootTrusted,
  type WorkspaceTrustOptions,
} from "../settings/workspace-customization-loader.js";
import { makeWorkspaceSessionActionStore } from "../settings/workspace-session-actions.js";
import { LOCAL_PRINCIPAL } from "./auth.js";
import { makeProblem } from "./errors.js";
import {
  allowedMethodsForKnownV1Path,
  sendMethodNotAllowed,
} from "./http-standards.js";
import {
  DEFAULT_MAX_BODY_BYTES,
  readStrictJsonBody,
  runSerializedSqlRead,
  safeDecodePathSegment,
  sendJson,
  sendProblem,
  type V1TransportConfig,
} from "./v1-transport-common.js";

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
): Promise<{ readonly exists: boolean; readonly root: string | undefined }> => {
  if (config.sql === undefined) return { exists: true, root: undefined };
  const rows = await runSerializedSqlRead(
    config.sql,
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
  if (rows.length === 0) return { exists: false, root: undefined };
  const raw = rows[0]?.resource_boundary;
  if (typeof raw !== "string") return { exists: true, root: undefined };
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
    if (rawPath === undefined) return { exists: true, root: undefined };
    if (isAbsolute(rawPath)) return { exists: true, root: resolve(rawPath) };
    const rootPath = extractPath(rows[0]?.root_resource_boundary);
    if (rootPath !== undefined && isAbsolute(rootPath)) {
      const resolvedRoot = resolve(rootPath);
      const candidate = resolve(resolvedRoot, rawPath);
      if (isWithinRoot(resolvedRoot, candidate)) {
        return { exists: true, root: candidate };
      }
    }
    return { exists: true, root: undefined };
  } catch {
    return { exists: true, root: undefined };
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

const MAX_GIT_POINTER_BYTES = 4096;

const readBoundedTextFile = (
  targetPath: string,
  maxBytes: number,
): string | null => {
  let fd: number;
  try {
    fd = openSync(
      targetPath,
      constants.O_RDONLY |
        (constants.O_NONBLOCK ?? 0) |
        (constants.O_NOFOLLOW ?? 0),
    );
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const buf = Buffer.alloc(Math.min(Math.max(st.size, 0), maxBytes));
    const bytesRead = readSync(fd, buf, 0, buf.byteLength, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    closeSync(fd);
  }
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
          const lstat = lstatSync(gitDirCandidate);
          if (!lstat.isSymbolicLink()) {
            const stat = statSync(gitDirCandidate);
            let resolvedGitDir: string | null = null;
            if (stat.isDirectory()) {
              resolvedGitDir = gitDirCandidate;
            } else if (stat.isFile()) {
              const ptr = readBoundedTextFile(
                gitDirCandidate,
                MAX_GIT_POINTER_BYTES,
              )?.trim();
              const m =
                ptr !== undefined ? /^gitdir:\s*(.+)$/u.exec(ptr) : null;
              if (m !== null) {
                const candidateDir = resolve(rootReal, (m[1] ?? "").trim());
                if (isWithinRoot(rootReal, candidateDir)) {
                  if (existsSync(candidateDir)) {
                    const realGitDir = realpathSync(candidateDir);
                    if (isWithinRoot(rootReal, realGitDir)) {
                      resolvedGitDir = realGitDir;
                    }
                  } else {
                    resolvedGitDir = candidateDir;
                  }
                }
              }
            }
            if (resolvedGitDir !== null) {
              const headFile = join(resolvedGitDir, "HEAD");
              if (existsSync(headFile)) {
                const headReal = realpathSync(headFile);
                if (isWithinRoot(rootReal, headReal)) {
                  const rawHead = readBoundedTextFile(
                    headReal,
                    MAX_GIT_POINTER_BYTES,
                  )?.trim();
                  if (rawHead !== undefined) {
                    headText = rawHead.startsWith("ref: ")
                      ? `Branch: ${rawHead.slice(5)}`
                      : `HEAD: ${rawHead.slice(0, 12)}`;
                  }
                }
              }
            }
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
      if (lstatSync(candidate).isSymbolicLink()) continue;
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
          constants.O_RDONLY |
            (constants.O_NONBLOCK ?? 0) |
            (constants.O_NOFOLLOW ?? 0),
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
  trustOptions?: WorkspaceTrustOptions,
): WorkspaceCustomizationsResponse => {
  const defaults = defaultGlobalCustomizationRoots();
  const trustedWorkspaceRoot =
    workspaceRoot !== undefined &&
    isWorkspaceRootTrusted(workspaceRoot, trustOptions)
      ? workspaceRoot
      : undefined;
  const skills = discoverSkillsFromRoots([
    ...defaults.skillRoots.map((rootDir) => ({
      rootDir,
      scope: "global" as const,
    })),
    ...(trustedWorkspaceRoot !== undefined
      ? [
          {
            rootDir: join(trustedWorkspaceRoot, ".claude", "skills"),
            scope: "workspace" as const,
          },
          {
            rootDir: join(trustedWorkspaceRoot, ".arbor", "skills"),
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
    ...(trustedWorkspaceRoot !== undefined
      ? [
          {
            rootDir: join(trustedWorkspaceRoot, ".arbor", "commands"),
            scope: "workspace" as const,
          },
        ]
      : []),
  ]);
  const subagentProfiles = discoverSubagentProfilesFromRoots([
    ...defaults.agentRoots,
    ...(trustedWorkspaceRoot !== undefined
      ? [join(trustedWorkspaceRoot, ".arbor", "agents")]
      : []),
  ]);
  const projectInstructions =
    workspaceRoot !== undefined
      ? discoverProjectInstructionsFromRoot(workspaceRoot, trustOptions)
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
  /^\/api\/v1\/workspaces\/[^/]+\/(?:mentions|customizations|resolve-mentions|session-action|clarifications(?:\/(?:[^/]+\/)?answer)?)$/u.test(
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
    if (method === "POST" || method === "PUT") {
      const read = await readStrictJsonBody(
        request,
        response,
        DEFAULT_MAX_BODY_BYTES,
        { requireObject: true },
      );
      if (!read.ok) return true;
      const decoded = Schema.decodeUnknownOption(
        UpsertNotificationSettingsInputSchema,
      )(read.body);
      if (decoded._tag === "None") {
        sendProblem(
          response,
          makeProblem(
            "notifications/invalid-input",
            "validation",
            "non-retryable",
          ),
        );
        return true;
      }
      try {
        const updated = store.update(decoded.value);
        sendJson(response, 200, { ok: true, status: 200, body: updated });
      } catch {
        sendProblem(
          response,
          makeProblem(
            "notifications/invalid-webhook-url",
            "validation",
            "non-retryable",
          ),
        );
      }
      return true;
    }
    sendMethodNotAllowed(response, ["GET", "POST", "PUT"]);
    return true;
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

  if (subRoute === "mentions" && method === "GET") {
    const query = parsedUrl.searchParams.get("q") ?? "";
    let root: string | undefined;
    if (workspaceId.length > 0) {
      try {
        const resolved = await resolveWorkspaceHostRoot(config, workspaceId);
        if (!resolved.exists) {
          sendProblem(
            response,
            makeProblem("workspace/not-found", "not-found", "non-retryable"),
          );
          return true;
        }
        root = resolved.root;
      } catch {
        sendProblem(
          response,
          makeProblem("persistence/unavailable", "unavailable", "retryable", {
            detail: "failed to resolve workspace root",
          }),
        );
        return true;
      }
    }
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
    let root: string | undefined;
    if (workspaceId.length > 0) {
      try {
        const resolved = await resolveWorkspaceHostRoot(config, workspaceId);
        if (!resolved.exists) {
          sendProblem(
            response,
            makeProblem("workspace/not-found", "not-found", "non-retryable"),
          );
          return true;
        }
        root = resolved.root;
      } catch {
        sendProblem(
          response,
          makeProblem("persistence/unavailable", "unavailable", "retryable", {
            detail: "failed to resolve workspace root",
          }),
        );
        return true;
      }
    }
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: buildWorkspaceCustomizations(workspaceId, root),
    });
    return true;
  }

  if (subRoute === "resolve-mentions" && method === "POST") {
    const read = await readStrictJsonBody(
      request,
      response,
      DEFAULT_MAX_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    const body = read.body as
      | {
          workspaceId?: string;
          mentions?: ReadonlyArray<WorkspaceContextMention>;
        }
      | undefined;
    if (
      workspaceId.length > 0 &&
      typeof body?.workspaceId === "string" &&
      body.workspaceId.length > 0 &&
      body.workspaceId !== workspaceId
    ) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          { detail: "workspaceId in body does not match path" },
        ),
      );
      return true;
    }
    const wsId =
      workspaceId.length > 0 ? workspaceId : (body?.workspaceId ?? "");
    let root: string | undefined;
    if (wsId.length > 0) {
      try {
        const resolved = await resolveWorkspaceHostRoot(config, wsId);
        if (!resolved.exists) {
          sendProblem(
            response,
            makeProblem("workspace/not-found", "not-found", "non-retryable"),
          );
          return true;
        }
        root = resolved.root;
      } catch {
        sendProblem(
          response,
          makeProblem("persistence/unavailable", "unavailable", "retryable", {
            detail: "failed to resolve workspace root",
          }),
        );
        return true;
      }
    }
    const blocks =
      root !== undefined && Array.isArray(body?.mentions)
        ? resolveWorkspaceMentions(root, body.mentions)
        : [];
    sendJson(response, 200, { ok: true, status: 200, body: { blocks } });
    return true;
  }

  if (subRoute === "permission-mode" && method === "POST") {
    const read = await readStrictJsonBody(
      request,
      response,
      DEFAULT_MAX_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    const body = read.body as
      | {
          workspaceId?: string;
          permissionMode?: "Plan" | "Ask" | "Bypass";
        }
      | undefined;
    const targetWsId =
      workspaceId.length > 0 ? workspaceId : (body?.workspaceId ?? "");
    const mode = body?.permissionMode;
    if (
      targetWsId.length === 0 ||
      (mode !== "Plan" && mode !== "Ask" && mode !== "Bypass")
    ) {
      sendProblem(
        response,
        makeProblem(
          "permission-mode/invalid-input",
          "validation",
          "non-retryable",
        ),
      );
      return true;
    }
    if (config.http === undefined) {
      sendProblem(
        response,
        makeProblem(
          "permission-mode/gateway-unavailable",
          "unavailable",
          "retryable",
        ),
      );
      return true;
    }
    let projectRows: ReadonlyArray<{ project_id: string }> = [];
    if (config.sql !== undefined) {
      try {
        projectRows = await runSerializedSqlRead(
          config.sql,
          config.sql.unsafe<{ project_id: string }>(
            "SELECT project_id FROM workspaces WHERE workspace_id = ?",
            [targetWsId],
          ),
        );
      } catch {
        sendProblem(
          response,
          makeProblem("persistence/unavailable", "unavailable", "retryable", {
            detail: "failed to resolve workspace project",
          }),
        );
        return true;
      }
    }
    const projectId = projectRows[0]?.project_id;
    if (typeof projectId !== "string" || projectId.length === 0) {
      sendProblem(
        response,
        makeProblem(
          "permission-mode/workspace-not-found",
          "not-found",
          "non-retryable",
        ),
      );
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
          commandId: `cmd_${newUuid7("host-permission-mode", `${targetWsId}:${randomUUID()}`)}`,
          projectId,
          actor: LOCAL_PRINCIPAL,
          issuedAt: new Date().toISOString(),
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
    const read = await readStrictJsonBody(
      request,
      response,
      DEFAULT_MAX_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    const body = read.body;
    const merged =
      typeof body === "object" && body !== null && workspaceId.length > 0
        ? { ...(body as Record<string, unknown>), workspaceId }
        : body;
    const decoded = Schema.decodeUnknownOption(
      WorkspaceSessionActionInputSchema,
    )(merged);
    if (decoded._tag === "None") {
      sendProblem(
        response,
        makeProblem(
          "session-action/invalid-input",
          "validation",
          "non-retryable",
        ),
      );
      return true;
    }
    const { workspaceId: targetWsId, action, focusHint } = decoded.value;
    const trimmedHint =
      focusHint !== undefined && focusHint.trim().length > 0
        ? focusHint.trim()
        : undefined;
    const checkpointRef = `chk_${action}_${randomUUID().slice(0, 12)}`;
    const nowIso = new Date().toISOString();
    let ownerEpoch = 0;
    let cutoffCreatedAt: string | undefined;
    let cutoffMessageId: string | undefined;
    if (config.sql !== undefined) {
      const sql = config.sql;
      try {
        const snapshot = await runSerializedSqlRead(
          sql,
          Effect.gen(function* () {
            const wsRows = yield* sql.unsafe<{
              readonly workspace_id: string;
            }>(
              "SELECT workspace_id FROM workspaces WHERE workspace_id = ? LIMIT 1",
              [targetWsId],
            );
            if (wsRows.length === 0) return null;
            const ownerRows = yield* sql.unsafe<{
              readonly context_epoch: number;
            }>(
              "SELECT context_epoch FROM conversation_checkpoint_owners WHERE root_workspace_id = ? LIMIT 1",
              [targetWsId],
            );
            const msgRows = yield* sql.unsafe<{
              readonly message_id: string;
              readonly created_at: string;
            }>(
              "SELECT message_id, created_at FROM human_messages WHERE root_workspace_id = ? ORDER BY created_at DESC, message_id DESC LIMIT 1",
              [targetWsId],
            );
            return { ownerRows, msgRows };
          }),
        );
        if (snapshot === null) {
          sendProblem(
            response,
            makeProblem(
              "session-action/workspace-not-found",
              "not-found",
              "non-retryable",
            ),
          );
          return true;
        }
        if (snapshot.ownerRows[0] !== undefined) {
          ownerEpoch = Math.max(
            0,
            Number(snapshot.ownerRows[0].context_epoch ?? 0),
          );
        }
        if (snapshot.msgRows[0] !== undefined) {
          cutoffMessageId = snapshot.msgRows[0].message_id;
          cutoffCreatedAt = snapshot.msgRows[0].created_at;
        }
      } catch {
        sendProblem(
          response,
          makeProblem("persistence/unavailable", "unavailable", "retryable", {
            detail: "failed to read workspace session state",
          }),
        );
        return true;
      }
    }
    const actionStore = makeWorkspaceSessionActionStore(dataDir);
    const priorEpoch = actionStore.get(targetWsId)?.epoch ?? 0;
    const newEpoch = Math.max(ownerEpoch, priorEpoch) + 1;
    actionStore.save({
      workspaceId: targetWsId,
      epoch: newEpoch,
      action,
      checkpointRef,
      ...(trimmedHint !== undefined ? { focusHint: trimmedHint } : {}),
      ...(cutoffCreatedAt !== undefined ? { cutoffCreatedAt } : {}),
      ...(cutoffMessageId !== undefined ? { cutoffMessageId } : {}),
      updatedAt: nowIso,
    });
    const summary =
      action === "clear"
        ? `Started fresh conversation epoch #${newEpoch} (durable audit history preserved).`
        : trimmedHint !== undefined
          ? `Compacted conversation to epoch #${newEpoch} (focus: ${trimmedHint}).`
          : `Compacted conversation to epoch #${newEpoch}.`;
    const result: WorkspaceSessionActionResponse = {
      ok: true,
      workspaceId: targetWsId,
      action,
      checkpointRef,
      newEpoch,
      ...(trimmedHint !== undefined ? { focusHint: trimmedHint } : {}),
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
    const read = await readStrictJsonBody(
      request,
      response,
      DEFAULT_MAX_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    const body = read.body as
      | {
          workspaceId?: string;
          executionId?: string;
          questions?: ReadonlyArray<ClarificationQuestionItem>;
        }
      | undefined;
    if (
      workspaceId.length > 0 &&
      typeof body?.workspaceId === "string" &&
      body.workspaceId.length > 0 &&
      body.workspaceId !== workspaceId
    ) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          { detail: "workspaceId in body does not match path" },
        ),
      );
      return true;
    }
    const wsId =
      workspaceId.length > 0 ? workspaceId : (body?.workspaceId ?? "");
    if (wsId.length === 0 || !Array.isArray(body?.questions)) {
      sendProblem(
        response,
        makeProblem(
          "clarification/invalid-input",
          "validation",
          "non-retryable",
        ),
      );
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

  const clarificationAnswerMatch = /^clarifications\/([^/]+)\/answer$/u.exec(
    subRoute,
  );
  if (
    (subRoute === "clarifications/answer" ||
      clarificationAnswerMatch !== null) &&
    method === "POST"
  ) {
    const read = await readStrictJsonBody(
      request,
      response,
      DEFAULT_MAX_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    const body = read.body as
      | {
          workspaceId?: string;
          requestId?: string;
          answers?: Readonly<Record<string, ReadonlyArray<string>>>;
        }
      | undefined;
    const wsId =
      workspaceId.length > 0 ? workspaceId : (body?.workspaceId ?? "");
    const requestId =
      clarificationAnswerMatch !== null
        ? safeDecodePathSegment(clarificationAnswerMatch[1] ?? "")
        : body?.requestId;
    if (
      wsId.length === 0 ||
      typeof requestId !== "string" ||
      requestId.length === 0 ||
      typeof body?.answers !== "object" ||
      body.answers === null
    ) {
      sendProblem(
        response,
        makeProblem(
          "clarification/invalid-answer",
          "validation",
          "non-retryable",
        ),
      );
      return true;
    }
    const updated = clarificationStore.answer({
      workspaceId: wsId,
      requestId,
      answers: body.answers,
    });
    if (updated === null) {
      sendProblem(
        response,
        makeProblem("clarification/not-found", "not-found", "non-retryable"),
      );
      return true;
    }
    sendJson(response, 200, { ok: true, status: 200, body: updated });
    return true;
  }

  if (path.startsWith("/host-workspace/") && subRoute === "permission-mode") {
    sendMethodNotAllowed(response, ["POST"]);
    return true;
  }
  const allowed = allowedMethodsForKnownV1Path(
    `/api/v1/workspaces/ws/${subRoute}`,
  ) ?? ["GET", "POST"];
  sendMethodNotAllowed(response, [...allowed]);
  return true;
};
