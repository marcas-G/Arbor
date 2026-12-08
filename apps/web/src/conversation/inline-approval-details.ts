import type { ExecutableApprovalInboxTarget } from "@arbor/api-contracts";

export interface TransparentApprovalDetails {
  readonly command: string;
  readonly cwd: string | null;
  readonly targets: ReadonlyArray<string>;
  readonly maskedSecret: boolean;
}

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(Bearer\s+)[^\s"'`]+/gi, "$1***"],
  [/\bsk-[A-Za-z0-9_-]{12,}\b/g, "sk-***"],
  [/\bgh[pousr]_[A-Za-z0-9]{12,}\b/g, "gh_***"],
  [/\bgithub_pat_[A-Za-z0-9_]{12,}\b/g, "github_pat_***"],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, "AIza***"],
  [/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1$2:***@"],
  [
    /\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PRIVATE_KEY|ACCESS_KEY|AUTH_KEY)[A-Z0-9_]*\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s"'&;]+)/gi,
    "$1***",
  ],
];

export function maskKnownSecrets(raw: string): string {
  let current = raw;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    current = current.replace(pattern, replacement);
  }
  return current;
}

export function extractTransparentApprovalDetails(
  target: ExecutableApprovalInboxTarget,
): TransparentApprovalDetails {
  const extraCommand: unknown = Reflect.get(target, "command");
  const extraCwd: unknown = Reflect.get(target, "cwd");
  const extraExternalTargets: unknown = Reflect.get(target, "externalTargets");
  let rawCommand =
    typeof extraCommand === "string" && extraCommand.length > 0
      ? extraCommand
      : null;
  let rawCwd =
    typeof extraCwd === "string" && extraCwd.length > 0 ? extraCwd : null;
  const collectedTargets = new Set<string>();

  for (const spaceId of target.targetResourceSpaceIds) {
    const normalized = spaceId.startsWith("network:")
      ? spaceId.slice("network:".length)
      : spaceId;
    if (normalized.length > 0) {
      collectedTargets.add(maskKnownSecrets(normalized));
    }
  }
  if (Array.isArray(extraExternalTargets)) {
    for (const entry of extraExternalTargets) {
      if (typeof entry === "string" && entry.length > 0) {
        collectedTargets.add(maskKnownSecrets(entry));
      }
    }
  }

  try {
    const parsed: unknown = JSON.parse(target.validatedArgumentsPreview);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      const args = parsed as Record<string, unknown>;
      if (rawCommand === null) {
        const candidateCmd =
          args.command ?? args.cmd ?? args.script ?? args.path ?? args.url;
        if (typeof candidateCmd === "string" && candidateCmd.length > 0) {
          rawCommand = candidateCmd;
        } else if (Array.isArray(args.argv)) {
          rawCommand = args.argv.map(String).join(" ");
        }
      }
      if (rawCwd === null) {
        const candidateCwd = args.cwd ?? args.workdir ?? args.workingDirectory;
        if (typeof candidateCwd === "string" && candidateCwd.length > 0) {
          rawCwd = candidateCwd;
        }
      }
      for (const field of ["destination", "url", "endpoint", "host"]) {
        const val = args[field];
        if (typeof val === "string" && val.length > 0) {
          collectedTargets.add(maskKnownSecrets(val));
        }
      }
    }
  } catch {
    // Non-JSON preview strings are rendered directly after secret masking.
  }

  const unmaskedCommand = rawCommand ?? target.validatedArgumentsPreview;
  const maskedCommand = maskKnownSecrets(unmaskedCommand);
  const maskedCwd = rawCwd === null ? null : maskKnownSecrets(rawCwd);

  return {
    command: maskedCommand,
    cwd: maskedCwd,
    targets: [...collectedTargets],
    maskedSecret:
      maskedCommand !== unmaskedCommand ||
      (rawCwd !== null && maskedCwd !== rawCwd),
  };
}
