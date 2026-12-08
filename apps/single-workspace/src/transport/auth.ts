import { createHash, timingSafeEqual } from "node:crypto";
import type { Principal } from "@arbor/domain";
import { Effect } from "effect";

/**
 * P12 `10` §3: authentication happens at the transport boundary. The
 * transport proves a principal; it never asserts authority. The authenticated
 * principal + raw submission context feed the composition-root Authority
 * Resolver (`02`), which produces the trusted authority fact.
 */

export interface TransportCredential {
  readonly token: string;
}

export type AuthenticationRejected = {
  readonly _tag: "AuthenticationRejected";
  readonly reason: "missing-token" | "unknown-token";
};

export interface AuthenticatorService {
  readonly authenticate: (
    credential: TransportCredential | null,
  ) => Effect.Effect<Principal, AuthenticationRejected>;
}

const sha256Digest = (value: string): Buffer =>
  createHash("sha256").update(value, "utf8").digest();

const ZERO_DIGEST = Buffer.alloc(32, 0);

/** A static token -> principal map. This is the transport-boundary proof
 * mechanism; production may replace it with an external IdP adapter without
 * changing the boundary contract. */
export const makeStaticAuthenticator = (
  principalsByToken: Readonly<Record<string, Principal>>,
): AuthenticatorService => {
  const tokenMap = new Map<string, Principal>();
  const entries: Array<{
    readonly token: string;
    readonly digest: Buffer;
    readonly principal: Principal;
  }> = [];
  for (const [token, principal] of Object.entries(principalsByToken)) {
    if (token.length === 0) continue;
    tokenMap.set(token, principal);
    entries.push({
      token,
      digest: sha256Digest(token),
      principal,
    });
  }
  return {
    authenticate: (credential) => {
      if (credential === null || credential.token.length === 0) {
        return Effect.fail({
          _tag: "AuthenticationRejected",
          reason: "missing-token",
        } as const);
      }
      const presentedDigest = sha256Digest(credential.token);
      let matchedPrincipal: Principal | undefined;
      if (entries.length === 0) {
        timingSafeEqual(presentedDigest, ZERO_DIGEST);
      } else {
        for (const entry of entries) {
          const digestMatch = timingSafeEqual(presentedDigest, entry.digest);
          if (digestMatch && entry.token === credential.token) {
            matchedPrincipal = entry.principal;
          }
        }
      }
      const principal =
        matchedPrincipal !== undefined
          ? tokenMap.get(credential.token)
          : undefined;
      return principal === undefined
        ? Effect.fail({
            _tag: "AuthenticationRejected",
            reason: "unknown-token",
          } as const)
        : Effect.succeed(principal);
    },
  };
};

/** The raw submission context the transport hands to the composition root.
 * External human/parent requests are the only origin a shell produces; it
 * carries the authenticated principal, never a model-supplied one. */
export const externalContext = (principal: Principal) => ({
  _tag: "External" as const,
  principal,
});

/** Local single-user form (product decision 2026-09-29): when no
 * authenticator is configured the daemon is a localhost desktop process.
 * Every request — with or without a bearer token — authenticates as the
 * local principal; there is no login. Configured static-map / IdP
 * authenticators keep full 401 semantics for multi-user deployments. */
export const LOCAL_PRINCIPAL = "user:local";
export const makeLocalAuthenticator = (): AuthenticatorService => ({
  authenticate: () => Effect.succeed(LOCAL_PRINCIPAL as Principal),
});

/** Parse a single-line `<scheme> <credential>` HTTP Authorization value in O(n)
 * time without regex backtracking. Only horizontal whitespace (` ` / `\t`) is
 * accepted between scheme and credential, matching HTTP header syntax. */
export const parseAuthorizationHeader = (
  authorization: string | undefined,
): {
  readonly scheme: "Basic" | "Bearer";
  readonly credential: string;
} | null => {
  if (authorization === undefined) return null;
  let separatorIndex = -1;
  for (let index = 0; index < authorization.length; index += 1) {
    const ch = authorization.charCodeAt(index);
    if (ch === 32 || ch === 9) {
      separatorIndex = index;
      break;
    }
  }
  if (separatorIndex < 0) return null;
  const scheme = authorization.slice(0, separatorIndex);
  if (scheme !== "Basic" && scheme !== "Bearer") return null;

  let credentialStart = separatorIndex;
  while (
    credentialStart < authorization.length &&
    (authorization.charCodeAt(credentialStart) === 32 ||
      authorization.charCodeAt(credentialStart) === 9)
  ) {
    credentialStart += 1;
  }
  if (credentialStart === authorization.length) return null;

  const credential = authorization.slice(credentialStart);
  if (
    credential.includes("\r") ||
    credential.includes("\n") ||
    credential.trim().length === 0
  ) {
    return null;
  }
  return { scheme, credential };
};

/** OpenCode-style optional Basic gate (product decision 2026-09-29): a
 * lightweight HTTP access gate for remote exposure — set
 * ARBOR_SERVER_PASSWORD (non-empty) to enable. Direct string comparison,
 * no JWT/session/cookie; NOT an identity system — an authorized request
 * authenticates as the configured single principal. Loopback + no
 * password = the local single-user form; the OS user + loopback isolation
 * is the security boundary there (same model as `opencode`). */
const constantTimeEqualUtf8 = (a: string, b: string): boolean => {
  const bufferA = Buffer.from(a, "utf8");
  const bufferB = Buffer.from(b, "utf8");
  return bufferA.length === bufferB.length && timingSafeEqual(bufferA, bufferB);
};

export const makeBasicAuthenticator = (options: {
  readonly username: string;
  readonly password: string;
  readonly principal?: Principal;
}): AuthenticatorService => ({
  authenticate: (credential) => {
    const rawToken = credential?.token;
    if (
      rawToken === undefined ||
      rawToken.includes("\r") ||
      rawToken.includes("\n") ||
      rawToken.trim().length === 0
    ) {
      return Effect.fail({
        _tag: "AuthenticationRejected",
        reason: "missing-token",
      });
    }
    const parsed = parseAuthorizationHeader(rawToken);
    if (parsed === null) {
      if (
        rawToken === "Basic" ||
        rawToken === "Bearer" ||
        rawToken.startsWith("Basic ") ||
        rawToken.startsWith("Basic\t") ||
        rawToken.startsWith("Bearer ") ||
        rawToken.startsWith("Bearer\t")
      ) {
        return Effect.fail({
          _tag: "AuthenticationRejected",
          reason: "missing-token",
        });
      }
      if (constantTimeEqualUtf8(rawToken, options.password)) {
        return Effect.succeed(
          options.principal ?? (LOCAL_PRINCIPAL as Principal),
        );
      }
      return Effect.fail({
        _tag: "AuthenticationRejected",
        reason: "unknown-token",
      });
    }
    if (parsed.scheme !== "Basic") {
      return Effect.fail({
        _tag: "AuthenticationRejected",
        reason: "missing-token",
      });
    }
    let decoded = "";
    try {
      decoded = Buffer.from(parsed.credential, "base64").toString("utf8");
    } catch {
      return Effect.fail({
        _tag: "AuthenticationRejected",
        reason: "unknown-token",
      });
    }
    const separator = decoded.indexOf(":");
    const username = decoded.slice(0, separator);
    const password = decoded.slice(separator + 1);
    if (
      constantTimeEqualUtf8(username, options.username) &&
      constantTimeEqualUtf8(password, options.password)
    ) {
      return Effect.succeed(
        options.principal ?? (LOCAL_PRINCIPAL as Principal),
      );
    }
    return Effect.fail({
      _tag: "AuthenticationRejected",
      reason: "unknown-token",
    });
  },
});
