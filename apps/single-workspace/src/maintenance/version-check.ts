import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface VersionManifestPayload {
  readonly latestVersion?: string;
  readonly releaseUrl?: string;
  readonly releaseSummary?: string;
  readonly sha256?: string;
  readonly upgradeCommand?: string;
  readonly tag_name?: string;
  readonly html_url?: string;
  readonly body?: string;
}

export interface VersionCheckResult {
  readonly currentVersion: string;
  readonly latestVersion: string;
  readonly updateAvailable: boolean;
  readonly releaseUrl?: string;
  readonly releaseSummary?: string;
  readonly sha256?: string;
  readonly upgradeCommand?: string;
  readonly commitSha?: string;
  readonly sandboxQualification?: string;
  readonly checkStatus?: "ok" | "unconfigured" | "error";
  readonly checkError?: string;
  readonly checkedAt: string;
  readonly manualOnly: true;
}

export type VersionFetcher = (
  url: string,
  init?: { readonly signal?: AbortSignal },
) => Promise<{
  readonly ok: boolean;
  readonly status?: number;
  readonly json: () => Promise<unknown>;
}>;

const readPackageVersion = (): string => {
  try {
    const pkgPath = resolve(import.meta.dirname, "../../../../package.json");
    if (existsSync(pkgPath)) {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        readonly version?: unknown;
      };
      if (typeof parsed.version === "string" && parsed.version.length > 0) {
        return parsed.version;
      }
    }
  } catch {
    // Fallback below if package.json is absent in a bundled layout.
  }
  return "1.0.0";
};

const compareSemver = (left: string, right: string): number => {
  const parseParts = (v: string) =>
    (v.replace(/^v/iu, "").split("-")[0] ?? "")
      .split(".")
      .map((n) => Number.parseInt(n, 10) || 0);
  const a = parseParts(left);
  const b = parseParts(right);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av > bv ? 1 : -1;
  }
  return 0;
};

const isAllowedManifestUrl = (rawUrl: string): boolean => {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "https:") return true;
    return (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
    );
  } catch {
    return false;
  }
};

export const checkVersionManual = async (
  input: {
    readonly currentVersion?: string;
    readonly manifestUrl?: string;
    readonly commitSha?: string;
    readonly sandboxQualification?: string;
    readonly fetcher?: VersionFetcher;
  } = {},
): Promise<VersionCheckResult> => {
  const currentVersion = input.currentVersion ?? readPackageVersion();
  const checkedAt = new Date().toISOString();
  const rawManifestUrl =
    input.manifestUrl ?? process.env.ARBOR_RELEASE_MANIFEST_URL;
  const manifestUrl =
    rawManifestUrl !== undefined &&
    rawManifestUrl.trim().toLowerCase() !== "off"
      ? rawManifestUrl.trim()
      : undefined;
  const localMeta = {
    ...(input.commitSha !== undefined && input.commitSha.length > 0
      ? { commitSha: input.commitSha }
      : {}),
    ...(input.sandboxQualification !== undefined &&
    input.sandboxQualification.length > 0
      ? { sandboxQualification: input.sandboxQualification }
      : {}),
  };

  if (
    manifestUrl === undefined ||
    manifestUrl.length === 0 ||
    !isAllowedManifestUrl(manifestUrl)
  ) {
    return {
      currentVersion,
      latestVersion: currentVersion,
      updateAvailable: false,
      ...localMeta,
      checkStatus: "unconfigured",
      checkedAt,
      manualOnly: true,
    };
  }

  const doFetch: VersionFetcher =
    input.fetcher ?? ((url, init) => fetch(url, init));

  try {
    const response = await doFetch(manifestUrl, {
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      return {
        currentVersion,
        latestVersion: currentVersion,
        updateAvailable: false,
        ...localMeta,
        checkStatus: "error",
        checkError: `Release check failed (HTTP ${typeof response.status === "number" ? response.status : "error"})`,
        checkedAt,
        manualOnly: true,
      };
    }
    const body = (await response.json()) as Partial<VersionManifestPayload>;
    const rawLatest =
      typeof body.latestVersion === "string" &&
      body.latestVersion.trim().length > 0
        ? body.latestVersion.trim()
        : typeof body.tag_name === "string" && body.tag_name.trim().length > 0
          ? body.tag_name.trim().replace(/^v/u, "")
          : currentVersion;
    const releaseUrl =
      typeof body.releaseUrl === "string" && body.releaseUrl.trim().length > 0
        ? body.releaseUrl.trim()
        : typeof body.html_url === "string" && body.html_url.trim().length > 0
          ? body.html_url.trim()
          : undefined;
    const releaseSummary =
      typeof body.releaseSummary === "string" &&
      body.releaseSummary.trim().length > 0
        ? body.releaseSummary.trim().slice(0, 600)
        : typeof body.body === "string" && body.body.trim().length > 0
          ? body.body.trim().slice(0, 600)
          : undefined;
    const updateAvailable = compareSemver(rawLatest, currentVersion) > 0;
    return {
      currentVersion,
      latestVersion: rawLatest,
      updateAvailable,
      ...(releaseUrl !== undefined ? { releaseUrl } : {}),
      ...(releaseSummary !== undefined ? { releaseSummary } : {}),
      ...(typeof body.sha256 === "string" && body.sha256.trim().length > 0
        ? { sha256: body.sha256.trim() }
        : {}),
      ...(typeof body.upgradeCommand === "string" &&
      body.upgradeCommand.trim().length > 0
        ? { upgradeCommand: body.upgradeCommand.trim() }
        : updateAvailable
          ? { upgradeCommand: `arbor upgrade --to v${rawLatest}` }
          : {}),
      ...localMeta,
      checkStatus: "ok",
      checkedAt,
      manualOnly: true,
    };
  } catch (error) {
    return {
      currentVersion,
      latestVersion: currentVersion,
      updateAvailable: false,
      ...localMeta,
      checkStatus: "error",
      checkError:
        error instanceof Error
          ? error.message.slice(0, 200)
          : "Release check network error",
      checkedAt,
      manualOnly: true,
    };
  }
};
