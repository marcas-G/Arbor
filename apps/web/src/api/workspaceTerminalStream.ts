import type { BackgroundProcessDto } from "@arbor/api-contracts";
import { authHeaders, readOnlyHeaders } from "./mcpHooksTerminalHelpers.js";

export interface WorkspaceTerminalSessionDto {
  readonly workspaceId: string;
  readonly cwd: string;
  readonly envKeys: ReadonlyArray<string>;
  readonly running: boolean;
  readonly activeRunId: string | null;
  readonly activeCommand: string | null;
}

export interface WorkspaceTerminalStreamExitEvent {
  readonly runId: string;
  readonly processId: string;
  readonly exitCode: number | null;
  readonly cwd: string;
  readonly truncated: boolean;
  readonly background: boolean;
  readonly cancelled?: boolean;
}

const terminalWorkspaceUrl = (
  workspaceId: string,
  ...segments: ReadonlyArray<string>
): string => {
  const encoded = [encodeURIComponent(workspaceId), ...segments].join("/");
  return `/api/v1/workspaces/${encoded}`;
};

const parseSessionBody = (
  workspaceId: string,
  body: Partial<WorkspaceTerminalSessionDto> | undefined,
): WorkspaceTerminalSessionDto | null => {
  if (body === undefined || typeof body.cwd !== "string") return null;
  return {
    workspaceId: body.workspaceId ?? workspaceId,
    cwd: body.cwd,
    envKeys: Array.isArray(body.envKeys) ? body.envKeys : [],
    running: body.running === true,
    activeRunId: body.activeRunId ?? null,
    activeCommand: body.activeCommand ?? null,
  };
};

export const fetchWorkspaceProcessesAndSession = async (
  workspaceId: string,
  token?: string | null,
): Promise<{
  readonly processes: ReadonlyArray<BackgroundProcessDto>;
  readonly terminalSession: WorkspaceTerminalSessionDto | null;
}> => {
  try {
    const res = await fetch(
      terminalWorkspaceUrl(workspaceId, "background-processes"),
      {
        headers: readOnlyHeaders(token),
      },
    );
    if (!res.ok) return { processes: [], terminalSession: null };
    const json = (await res.json()) as {
      readonly ok?: boolean;
      readonly body?: {
        readonly processes?: ReadonlyArray<BackgroundProcessDto>;
        readonly terminalSession?: Partial<WorkspaceTerminalSessionDto>;
      };
    };
    if (json.ok !== true || json.body === undefined) {
      return { processes: [], terminalSession: null };
    }
    return {
      processes: Array.isArray(json.body.processes) ? json.body.processes : [],
      terminalSession: parseSessionBody(workspaceId, json.body.terminalSession),
    };
  } catch {
    return { processes: [], terminalSession: null };
  }
};

export const cancelWorkspaceTerminalCommand = async (
  workspaceId: string,
  runId: string | null,
  token?: string | null,
): Promise<boolean> => {
  try {
    const res = await fetch(
      terminalWorkspaceUrl(workspaceId, "terminal", "cancel"),
      {
        method: "POST",
        headers: authHeaders(token),
        body: JSON.stringify(runId ? { runId } : {}),
      },
    );
    if (!res.ok) return false;
    const json = (await res.json()) as {
      readonly ok?: boolean;
      readonly body?: { readonly cancelled?: boolean };
    };
    return json.ok === true && json.body?.cancelled === true;
  } catch {
    return false;
  }
};

const parseSseBlock = (
  block: string,
): { readonly event: string; readonly data: unknown } | null => {
  let eventName = "message";
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/u)) {
    if (line.startsWith("event:")) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (dataLines.length === 0) return null;
  try {
    return { event: eventName, data: JSON.parse(dataLines.join("\n")) };
  } catch {
    return null;
  }
};

export const streamWorkspaceTerminalCommand = async (
  input: {
    readonly workspaceId: string;
    readonly command: string;
    readonly cwd?: string;
    readonly background?: boolean;
  },
  callbacks: {
    readonly onStart?: (meta: {
      readonly runId: string;
      readonly cwd: string;
    }) => void;
    readonly onChunk?: (stream: "stdout" | "stderr", text: string) => void;
    readonly onExit?: (exit: WorkspaceTerminalStreamExitEvent) => void;
  },
  options?: {
    readonly token?: string | null | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<WorkspaceTerminalStreamExitEvent | null> => {
  let res: Response;
  try {
    res = await fetch(
      terminalWorkspaceUrl(input.workspaceId, "terminal", "stream"),
      {
        method: "POST",
        headers: {
          ...authHeaders(options?.token),
          Accept: "text/event-stream, application/json",
        },
        body: JSON.stringify(input),
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      },
    );
  } catch {
    return null;
  }

  if (!res.ok) {
    return null;
  }

  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream") || res.body === null) {
    try {
      const json = (await res.json()) as {
        readonly ok?: boolean;
        readonly body?: {
          readonly processId?: string;
          readonly exitCode?: number | null;
          readonly stdout?: string;
          readonly stderr?: string;
          readonly cwd?: string;
          readonly truncated?: boolean;
          readonly background?: boolean;
        };
      };
      if (json.ok !== true || json.body === undefined) return null;
      const body = json.body;
      const hasTerminalPayload =
        typeof body.stdout === "string" ||
        typeof body.stderr === "string" ||
        typeof body.exitCode === "number";
      if (!hasTerminalPayload) return null;
      if (typeof body.stdout === "string" && body.stdout.length > 0) {
        callbacks.onChunk?.("stdout", body.stdout);
      }
      if (typeof body.stderr === "string" && body.stderr.length > 0) {
        callbacks.onChunk?.("stderr", body.stderr);
      }
      const exitEvent: WorkspaceTerminalStreamExitEvent = {
        runId: body.processId ?? "sync",
        processId: body.processId ?? "sync",
        exitCode: body.exitCode ?? 0,
        cwd: typeof body.cwd === "string" ? body.cwd : (input.cwd ?? "."),
        truncated: body.truncated === true,
        background: body.background === true,
      };
      callbacks.onExit?.(exitEvent);
      return exitEvent;
    } catch {
      return null;
    }
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finalExit: WorkspaceTerminalStreamExitEvent | null = null;

  const dispatchBlock = (block: string): void => {
    const parsed = parseSseBlock(block);
    if (
      parsed === null ||
      typeof parsed.data !== "object" ||
      parsed.data === null
    ) {
      return;
    }
    const payload = parsed.data as Record<string, unknown>;
    if (parsed.event === "start") {
      callbacks.onStart?.({
        runId: String(payload.runId ?? ""),
        cwd: typeof payload.cwd === "string" ? payload.cwd : ".",
      });
    } else if (parsed.event === "stdout" && typeof payload.text === "string") {
      callbacks.onChunk?.("stdout", payload.text);
    } else if (parsed.event === "stderr" && typeof payload.text === "string") {
      callbacks.onChunk?.("stderr", payload.text);
    } else if (parsed.event === "exit") {
      finalExit = {
        runId: String(payload.runId ?? ""),
        processId: String(payload.processId ?? ""),
        exitCode:
          typeof payload.exitCode === "number" ? payload.exitCode : null,
        cwd: typeof payload.cwd === "string" ? payload.cwd : ".",
        truncated: payload.truncated === true,
        background: payload.background === true,
        ...(payload.cancelled === true ? { cancelled: true } : {}),
      };
      callbacks.onExit?.(finalExit);
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf("\n\n");
      while (idx >= 0) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        dispatchBlock(block);
        idx = buffer.indexOf("\n\n");
      }
    }
    if (buffer.trim().length > 0) {
      dispatchBlock(buffer);
    }
  } catch {
    return finalExit;
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore stream cancel error.
    }
  }
  return finalExit;
};
