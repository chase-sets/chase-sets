import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { AuthSecurityLifetimesMs } from "../../features/sessions/domain/auth-flow";
import { readAuthOperatorAuthority, type AuthServices } from "../runtime-support/services";

type OAuthSecretAdapters = Pick<AuthServices["auth"], "hashSecret" | "issueOpaqueToken">;
type OAuthSecurityLifetimes = Pick<
  AuthSecurityLifetimesMs,
  "ucpAccessTokenTtlMs" | "ucpRefreshTokenTtlMs" | "ucpAuthorizationCodeTtlMs"
>;

export type UcpOAuthAuthServices = Readonly<{
  db: PgQueryable;
  auth: OAuthSecretAdapters;
  identity?: Pick<AuthServices["identity"], "operatorAuthority">;
  securityLifetimes?: OAuthSecurityLifetimes;
}>;

function hasQuery(value: unknown): value is PgQueryable {
  return !!value && typeof value === "object" && "query" in value && typeof value.query === "function";
}

function hasHashSecret(value: unknown): value is Pick<OAuthSecretAdapters, "hashSecret"> {
  return !!value && typeof value === "object" && "hashSecret" in value && typeof value.hashSecret === "function";
}

function hasIssueOpaqueToken(value: unknown): value is Pick<OAuthSecretAdapters, "issueOpaqueToken"> {
  return (
    !!value && typeof value === "object" && "issueOpaqueToken" in value && typeof value.issueOpaqueToken === "function"
  );
}

function readLifetime(lifetimes: object, key: keyof OAuthSecurityLifetimes): number {
  const value: unknown = Reflect.get(lifetimes, key);
  if (typeof value !== "number") throw new Error(`Auth OAuth lifetime ${key} is unavailable.`);
  return value;
}

export function readAuthUcpOAuthServices(services: unknown): UcpOAuthAuthServices {
  const mount = services && typeof services === "object" ? services : undefined;
  const readSecretAdapters = () => (mount && "auth" in mount ? mount.auth : undefined);

  // Routes can validate or deny a request before touching storage or token adapters.
  // Keep each capability's check at its first use, including the outbox's queries.
  return {
    db: {
      query<Row>(...args: Parameters<PgQueryable["query"]>) {
        const candidate = mount && "db" in mount ? mount.db : undefined;
        if (!hasQuery(candidate)) throw new Error("Auth OAuth database is unavailable.");
        const db: PgQueryable = candidate;
        return db.query<Row>(...args);
      },
    },
    auth: {
      hashSecret(secret) {
        const auth = readSecretAdapters();
        if (!hasHashSecret(auth)) throw new Error("Auth OAuth token hashing is unavailable.");
        return auth.hashSecret(secret);
      },
      issueOpaqueToken(prefix) {
        const auth = readSecretAdapters();
        if (!hasIssueOpaqueToken(auth)) throw new Error("Auth OAuth token issuance is unavailable.");
        return auth.issueOpaqueToken(prefix);
      },
    },
    identity: {
      get operatorAuthority() {
        return readAuthOperatorAuthority(mount);
      },
    },
    get securityLifetimes() {
      const lifetimes = mount && "securityLifetimes" in mount ? mount.securityLifetimes : undefined;
      if (lifetimes == null) return undefined;
      if (typeof lifetimes !== "object") throw new Error("Auth OAuth lifetimes are unavailable.");
      return {
        get ucpAccessTokenTtlMs() {
          return readLifetime(lifetimes, "ucpAccessTokenTtlMs");
        },
        get ucpRefreshTokenTtlMs() {
          return readLifetime(lifetimes, "ucpRefreshTokenTtlMs");
        },
        get ucpAuthorizationCodeTtlMs() {
          return readLifetime(lifetimes, "ucpAuthorizationCodeTtlMs");
        },
      };
    },
  };
}
