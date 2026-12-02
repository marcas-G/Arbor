/**
 * Headless CLI (`arbor run "<prompt>" --json`) & Interactive Terminal TUI
 * (`arbor tui`) over Arbor's canonical HTTP transport (Issue 217).
 */

export type ArborCliCommand =
  | {
      readonly kind: "run";
      readonly prompt: string;
      readonly json: boolean;
      readonly baseUrl: string;
      readonly projectId?: string;
      readonly workspaceId?: string;
      readonly token?: string;
    }
  | {
      readonly kind: "tui";
      readonly baseUrl: string;
      readonly projectId?: string;
      readonly workspaceId?: string;
      readonly token?: string;
    }
  | { readonly kind: "help" };

export const parseArborCliArgs = (
  argv: ReadonlyArray<string>,
): ArborCliCommand => {
  const args = [...argv];
  const sub = args[0];
  let json = false;
  let baseUrl = "http://127.0.0.1:4310";
  let projectId: string | undefined;
  let workspaceId: string | undefined;
  let token: string | undefined;
  const positional: string[] = [];

  for (let i = 1; i < args.length; i += 1) {
    const flag = args[i] ?? "";
    if (flag === "--json") {
      json = true;
    } else if (flag === "--url" && typeof args[i + 1] === "string") {
      baseUrl = args[i + 1] ?? baseUrl;
      i += 1;
    } else if (flag === "--project" && typeof args[i + 1] === "string") {
      projectId = args[i + 1];
      i += 1;
    } else if (flag === "--workspace" && typeof args[i + 1] === "string") {
      workspaceId = args[i + 1];
      i += 1;
    } else if (flag === "--token" && typeof args[i + 1] === "string") {
      token = args[i + 1];
      i += 1;
    } else {
      positional.push(flag);
    }
  }

  if (sub === "run" && positional.length > 0) {
    return {
      kind: "run",
      prompt: positional.join(" "),
      json,
      baseUrl: baseUrl.replace(/\/+$/u, ""),
      ...(projectId !== undefined ? { projectId } : {}),
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      ...(token !== undefined ? { token } : {}),
    };
  }
  if (sub === "tui") {
    return {
      kind: "tui",
      baseUrl: baseUrl.replace(/\/+$/u, ""),
      ...(projectId !== undefined ? { projectId } : {}),
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      ...(token !== undefined ? { token } : {}),
    };
  }
  return { kind: "help" };
};

export type CliFetch = (
  url: string,
  init?: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly text: () => Promise<string>;
}>;

export interface HeadlessRunResult {
  readonly ok: boolean;
  readonly status: number;
  readonly commandId?: string;
  readonly outputText: string;
  readonly rawBody?: unknown;
}

export const runHeadlessPrompt = async (
  cmd: Extract<ArborCliCommand, { readonly kind: "run" }>,
  fetchImpl?: CliFetch,
): Promise<HeadlessRunResult> => {
  const fetchFn: CliFetch =
    fetchImpl ?? ((url, init) => fetch(url, init) as ReturnType<CliFetch>);
  const commandId = `cmd_cli_${Date.now().toString(36)}`;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(cmd.token !== undefined
      ? { Authorization: `Bearer ${cmd.token}` }
      : {}),
  };
  const payload = {
    commandType: "SubmitHumanMessage",
    commandId,
    projectId: cmd.projectId ?? "default",
    actor: "user:local",
    issuedAt: new Date().toISOString(),
    payload: {
      workspaceId: cmd.workspaceId ?? "root",
      body: cmd.prompt,
    },
  };
  const res = await fetchFn(`${cmd.baseUrl}/commands`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // keep raw text
  }
  return {
    ok: res.ok,
    status: res.status,
    commandId,
    outputText: cmd.json
      ? JSON.stringify({ ok: res.ok, commandId, body: parsed })
      : text,
    rawBody: parsed,
  };
};

export const formatTuiStatusLine = (info: {
  readonly baseUrl: string;
  readonly workspaceId?: string;
  readonly permissionMode?: string;
}): string =>
  `[Arbor TUI] ${info.baseUrl} · workspace=${info.workspaceId ?? "root"} · mode=${info.permissionMode ?? "Ask"} (type /help or /quit)`;
