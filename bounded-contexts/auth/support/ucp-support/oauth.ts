import { createHash, randomUUID } from "node:crypto";
import type { LookupAddress } from "node:dns";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type {
  LinkedPlatformAuthorizationRow,
  RevocationBinding,
  RevocationState,
  UcpOAuthAgentGrantRevocations,
  UcpOAuthLinkedPlatformAuthorizations,
} from "@chase-sets/identity/server";
import { resumeAgentGrantRevocation } from "../../features/agent-grants/api/revocation";
import { Hono, type Context } from "hono";
import {
  AGENT_OAUTH_COMMERCE_SCOPE_FAMILIES,
  AGENT_OAUTH_COMMERCE_SCOPES,
  isAgentOAuthOperatorScope,
  isAgentOAuthScope,
  normalizeAgentOAuthScopes,
  resolveAgentOAuthScopedPermissions,
  resolveRecentAuthenticationStatus,
  type AgentOAuthScope,
} from "@chase-sets/auth-context";
import { publicClientRequestKey } from "@chase-sets/http/rate-limit";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { RevokeAgentGrantPaymentInstruments } from "../../features/agent-grants/api/payment-instrument-revocation";
import type { ResolvedActor } from "@chase-sets/platform-runtime/auth";
import {
  isAgentGrantRail,
  type AgentGrantConsentDirectory,
  type AgentSpendingMandate,
} from "@chase-sets/platform-runtime/agent-guardrails";
import type { AgentGrantActivityDirectory } from "@chase-sets/platform-runtime/mcp-audit-log";
import { resolvePublicRequestOrigin } from "@chase-sets/platform-runtime/http";
import { pinnedRequestOptions, resolveOutboundDestination } from "@chase-sets/platform-runtime/outbound-destination";
import { createId, type AccountId } from "@chase-sets/primitives/typed-ids";
import { DEFAULT_AUTH_SECURITY_LIFETIMES_MS } from "../../features/sessions/domain/auth-flow";
import { evidenceOf, isEndedByFirstProof, readSignInClock } from "../auth-support/store";
import { isGuestCheckoutActor } from "../runtime-support/runtime";
import { createAuthRateLimit } from "../../features/sign-in/api/rate-limits";
import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";
import type { UcpOAuthAuthServices } from "./oauth-services";
import {
  AGENT_WEBHOOK_PROBLEM_DELIVERIES,
  agentWebhookDeliveryProblem,
} from "./agent-webhooks/agent-webhook-delivery-problem";
import type { AgentWebhookOutbox } from "./agent-webhooks/agent-webhook-outbox";
import { generateAgentWebhookSigningSecret, previewAgentWebhookSigningSecret } from "./agent-webhooks/webhook-signing";
import {
  agentWebhookLoopbackAllowed,
  isAcceptedAgentWebhookCallbackUrl,
  parseWebhookConfiguration,
  parseWebhookRegistration,
  type AgentWebhookCallbackPolicy,
} from "./agent-webhooks/agent-webhook-registration";

const consentSchemaStatements = [
  `CREATE TABLE IF NOT EXISTS identity_ucp_oauth_consent_requests (
    token_hash text PRIMARY KEY,
    session_id text NOT NULL,
    user_id text NOT NULL,
    account_id text NOT NULL,
    client_id text NOT NULL,
    redirect_uri text NOT NULL,
    scopes jsonb NOT NULL,
    state text NULL,
    code_challenge text NOT NULL,
    code_challenge_method text NOT NULL,
    expires_at timestamptz NOT NULL,
    consumed_at timestamptz NULL
  );`,
  `CREATE INDEX IF NOT EXISTS identity_ucp_oauth_consent_requests_expires_at_idx
    ON identity_ucp_oauth_consent_requests (expires_at);`,
] as const;

export const authUcpOAuthConsentSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261012_auth_ucp_oauth_consent",
    description: "Store session-bound single-use OAuth consent requests before code issuance.",
    statements: consentSchemaStatements,
  },
];

const ucpOAuthRegistrationIpRateLimiter = createAuthRateLimit("auth.ucp-oauth.register.ip", {
  max: 120,
  windowMs: 60 * 60 * 1000,
});
const ucpOAuthAuthorizeIpRateLimiter = createAuthRateLimit("auth.ucp-oauth.authorize.ip", {
  max: 60,
  windowMs: 60 * 1000,
});
// Hosted agents renew many people's tokens from a few addresses, so this one is wider than the others.
const ucpOAuthTokenIpRateLimiter = createAuthRateLimit("auth.ucp-oauth.token.ip", {
  max: 300,
  windowMs: 60 * 1000,
});
const ucpOAuthConsentUserRateLimiter = createAuthRateLimit("auth.ucp-oauth.consent.user", {
  max: 30,
  windowMs: 60 * 1000,
});

function oauthRateLimitResponse(response: Response): Response {
  if (response.status !== 429) return response;
  return new Response(
    JSON.stringify({
      error: "temporarily_unavailable",
      error_description: "Too many OAuth requests. Please retry after the rate-limit window.",
    }),
    {
      status: 429,
      headers: {
        "Content-Type": "application/json",
        "Retry-After": response.headers.get("Retry-After") ?? "60",
      },
    },
  );
}

async function checkOAuthRateLimit(
  limiter: ReturnType<typeof createAuthRateLimit>,
  db: UcpOAuthAuthServices["db"],
  key: string,
) {
  const response = await limiter.check(db, key);
  return response ? oauthRateLimitResponse(response) : null;
}

export const authUcpOAuthSchemaSql = `
CREATE TABLE IF NOT EXISTS identity_ucp_oauth_clients (
  client_id text PRIMARY KEY,
  client_name text NULL,
  client_uri text NULL,
  platform_profile_url text NOT NULL,
  redirect_uris jsonb NOT NULL DEFAULT '[]'::jsonb,
  scopes jsonb NOT NULL DEFAULT '[]'::jsonb,
  grant_types jsonb NOT NULL DEFAULT '["authorization_code","refresh_token"]'::jsonb,
  response_types jsonb NOT NULL DEFAULT '["code"]'::jsonb,
  token_endpoint_auth_method text NOT NULL DEFAULT 'none',
  client_id_issued_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS identity_ucp_oauth_authorization_codes (
  code_id text PRIMARY KEY,
  code_hash text NOT NULL UNIQUE,
  client_id text NOT NULL,
  platform_profile_url text NOT NULL,
  redirect_uri text NOT NULL,
  user_id text NOT NULL,
  account_id text NOT NULL,
  scopes jsonb NOT NULL DEFAULT '[]'::jsonb,
  state text NULL,
  code_challenge text NOT NULL DEFAULT '',
  code_challenge_method text NOT NULL DEFAULT 'S256',
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE identity_ucp_oauth_authorization_codes
  ADD COLUMN IF NOT EXISTS code_challenge text NOT NULL DEFAULT '';

ALTER TABLE identity_ucp_oauth_authorization_codes
  ADD COLUMN IF NOT EXISTS code_challenge_method text NOT NULL DEFAULT 'S256';

CREATE INDEX IF NOT EXISTS identity_ucp_oauth_authorization_codes_expires_at_idx
  ON identity_ucp_oauth_authorization_codes (expires_at);

${consentSchemaStatements.join("\n")}
`;

export type UcpOAuthRoutesOptions = Readonly<{
  auth: UcpOAuthAuthServices;
  linkedPlatformAuthorizations: UcpOAuthLinkedPlatformAuthorizations;
  agentGrantRevocations?: UcpOAuthAgentGrantRevocations;
  resolveActor: (request: Request) => Promise<ResolvedActor | null>;
  fetchClientIdMetadata?: (url: string) => Promise<unknown>;
  /** Test-only seams for the production pinned HTTPS transport. Never wire these in a deployable. */
  lookupClientIdMetadata?: (hostname: string) => Promise<readonly LookupAddress[]>;
  requestClientIdMetadata?: CimdRequest;
  // Per-grant spending mandates (agent consent state). Surfaced in introspection and the
  // connected-agents listing, and configured through the mandate endpoint.
  agentGrantConsent?: AgentGrantConsentDirectory;
  revokeStoredPaymentMethodsForAgentGrant?: RevokeAgentGrantPaymentInstruments;
  // Read model over the MCP audit sink (infrastructure/platform-runtime/mcp-audit-log.ts),
  // filtered to one grant. Powers the connected-agents activity view.
  agentGrantActivity?: AgentGrantActivityDirectory;
  /** Auth-owned delivery summaries for the connected-agent endpoint and ops consumers. */
  agentWebhookOutbox?: AgentWebhookOutbox;
  /** Accept loopback webhook callbacks. Defaults to the deployment environment: local development only. */
  allowLoopbackWebhookCallbacks?: boolean;
}>;

export const MAX_CLIENT_METADATA_URL_LENGTH = 2048;
export const CIMD_FETCH_DEADLINE_MS = 5_000;
export const CIMD_RESPONSE_MAX_BYTES = 32_768;
/** How many Client ID Metadata Documents one process reads at once. The next one waits for a place, at most a read's time. */
export const CIMD_MAX_CONCURRENT_FETCHES = 16;
const cimdPlaces = { taken: 0, waiting: [] as (() => void)[] };

async function takeCimdPlace(): Promise<boolean> {
  if (cimdPlaces.taken < CIMD_MAX_CONCURRENT_FETCHES) {
    cimdPlaces.taken++;
    return true;
  }
  return new Promise((resolve) => {
    const take = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      cimdPlaces.waiting.splice(cimdPlaces.waiting.indexOf(take), 1);
      resolve(false);
    }, CIMD_FETCH_DEADLINE_MS);
    cimdPlaces.waiting.push(take);
  });
}

function leaveCimdPlace() {
  const next = cimdPlaces.waiting.shift();
  if (next) next();
  else cimdPlaces.taken--;
}
const MAX_CLIENT_NAME_LENGTH = 120;
const MAX_REDIRECT_URIS = 10;
const OPERATOR_GRANT_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

function createAgentGrantRevocationContext(accountId: AccountId): EventStoreContext {
  return {
    tenantId: "tnt_identity" as EventStoreContext["tenantId"],
    audit: {
      performedByUserId: "usr_identity_system" as EventStoreContext["audit"]["performedByUserId"],
      forAccountId: accountId,
    },
  };
}

const UCP_OAUTH_DEFAULT_SCOPES = [
  "catalog:read",
  "dev.ucp.shopping.order:read",
] as const satisfies readonly AgentOAuthScope[];

// Advertised lists only: registration and authorize also recognize the unadvertised operator scopes.
export const UCP_OAUTH_SUPPORTED_SCOPES = AGENT_OAUTH_COMMERCE_SCOPES;
export const UCP_OAUTH_SCOPE_FAMILIES = AGENT_OAUTH_COMMERCE_SCOPE_FAMILIES;

type CimdRequest = (...args: Parameters<typeof httpsRequest>) => ReturnType<typeof httpsRequest>;

type AuthorizationCodeRow = Readonly<{
  code_id: string;
  client_id: string;
  platform_profile_url: string;
  redirect_uri: string;
  user_id: string;
  account_id: string;
  scopes: readonly string[];
  state: string | null;
  code_challenge: string;
  code_challenge_method: string;
  expires_at: string;
  created_at?: Date | string;
}>;

type OAuthClientMetadata = Readonly<{
  clientId: string;
  clientName?: string | null;
  clientUri?: string | null;
  platformProfileUrl: string;
  redirectUris: readonly string[];
  scopes: readonly string[];
  grantTypes: readonly string[];
  responseTypes: readonly string[];
  tokenEndpointAuthMethod: "none";
}>;

type OAuthClientRow = Readonly<{
  client_id: string;
  client_name: string | null;
  client_uri: string | null;
  platform_profile_url: string;
  redirect_uris: readonly string[];
  scopes: readonly string[];
  grant_types: readonly string[];
  response_types: readonly string[];
  token_endpoint_auth_method: string;
}>;

type ConsentRequestRow = Readonly<{
  token_hash: string;
  session_id: string;
  user_id: string;
  account_id: string;
  client_id: string;
  redirect_uri: string;
  scopes: readonly string[];
  state: string | null;
  code_challenge: string;
  code_challenge_method: string;
}>;

function isInteractiveSessionActor(actor: ResolvedActor | null): actor is ResolvedActor {
  return Boolean(actor?.sessionId && !actor.agentGrant && !isGuestCheckoutActor(actor));
}

async function readConsentRequest(auth: UcpOAuthAuthServices, token: string, actor: ResolvedActor) {
  if (!token) return null;
  const result = await auth.db.query<ConsentRequestRow>(
    `SELECT * FROM identity_ucp_oauth_consent_requests
     WHERE token_hash = $1 AND session_id = $2 AND user_id = $3 AND account_id = $4
       AND consumed_at IS NULL AND expires_at > now()`,
    [auth.auth.hashSecret(token), actor.sessionId, actor.userId, actor.accountId],
  );
  return result.rows[0] ?? null;
}

function clientDocumentsBusy(c: Context) {
  c.header("Retry-After", String(CIMD_FETCH_DEADLINE_MS / 1_000));
  return c.json(
    {
      error: "temporarily_unavailable",
      error_description: "Too many OAuth clients are being checked right now. Please retry in a few seconds.",
    },
    503,
  );
}

async function resolveConsentClient(options: UcpOAuthRoutesOptions, consent: ConsentRequestRow) {
  const client = await resolveOAuthClientMetadata(options, consent.client_id);
  if (client === "busy") return client;
  return client?.responseTypes.includes("code") &&
    client.grantTypes.includes("authorization_code") &&
    client.redirectUris.includes(consent.redirect_uri) &&
    isScopeSubset(
      consent.scopes.filter((scope) => !isAgentOAuthOperatorScope(scope)),
      client.scopes,
    )
    ? client
    : null;
}

function consentAuthorizePath(consent: ConsentRequestRow) {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: consent.client_id,
    redirect_uri: consent.redirect_uri,
    scope: consent.scopes.join(" "),
    code_challenge: consent.code_challenge,
    code_challenge_method: consent.code_challenge_method,
  });
  if (consent.state !== null) query.set("state", consent.state);
  return `/ucp/oauth/authorize?${query}`;
}

export function resolveUcpScopedPermissions(
  scopes: readonly string[],
  membershipPermissions: readonly string[],
): readonly string[] {
  return resolveAgentOAuthScopedPermissions(scopes, membershipPermissions);
}

export function createUcpOAuthMetadataRoutes() {
  const app = new Hono();

  app.get("/oauth-authorization-server", (c) => {
    const origin = requestOrigin(c.req.raw);
    return c.json({
      issuer: origin,
      authorization_endpoint: `${origin}/ucp/oauth/authorize`,
      token_endpoint: `${origin}/ucp/oauth/token`,
      introspection_endpoint: `${origin}/ucp/oauth/introspect`,
      revocation_endpoint: `${origin}/ucp/oauth/revoke`,
      registration_endpoint: `${origin}/ucp/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      scopes_supported: UCP_OAUTH_SUPPORTED_SCOPES,
      scope_families_supported: UCP_OAUTH_SCOPE_FAMILIES,
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
    });
  });

  return app;
}

export function createUcpOAuthRoutes(options: UcpOAuthRoutesOptions) {
  const app = new Hono();
  const marketplaceUrl = URL.parse(process.env.CHASE_SETS_MARKETPLACE_ORIGIN?.trim() ?? "");
  const marketplaceOrigin =
    marketplaceUrl &&
    (marketplaceUrl.protocol === "https:" ||
      (marketplaceUrl.protocol === "http:" && isLocalHost(marketplaceUrl.hostname)))
      ? marketplaceUrl.origin
      : undefined;
  const webhookCallbackPolicy: AgentWebhookCallbackPolicy = {
    allowLoopback: options.allowLoopbackWebhookCallbacks ?? agentWebhookLoopbackAllowed(),
  };

  // The continuation stays a path: sign-in only returns to paths on its own site, and the
  // marketplace ingress sends its /ucp/oauth/authorize to this API.
  function signInLocation(request: Request, authorizeUrl: URL) {
    const origin = marketplaceOrigin && marketplaceOrigin !== requestOrigin(request) ? marketplaceOrigin : "";
    const returnTo = `${authorizeUrl.pathname}${authorizeUrl.search}`;
    return `${origin}/sign-in?${new URLSearchParams({ returnTo })}`;
  }

  app.post("/register", async (c) => {
    const rateLimitResponse = await checkOAuthRateLimit(
      ucpOAuthRegistrationIpRateLimiter,
      options.auth.db,
      publicClientRequestKey(c.req.raw),
    );
    if (rateLimitResponse) return rateLimitResponse;
    const contentType = c.req.raw.headers.get("content-type") ?? "";
    if (!contentType.includes("application/json")) {
      return c.json(
        {
          error: "invalid_request",
          error_description: "OAuth client registration requires application/json metadata.",
        },
        400,
      );
    }

    const body = readObject(await c.req.json().catch(() => null));
    if (!body) {
      return c.json({ error: "invalid_client_metadata", error_description: "Client metadata is required." }, 400);
    }

    const metadataResult = parseClientRegistrationMetadata(body, "dynamic-registration");
    if (!metadataResult.ok) {
      return c.json({ error: "invalid_client_metadata", error_description: metadataResult.error }, 400);
    }

    const webhookResult = parseWebhookRegistration(body, webhookCallbackPolicy);
    if (!webhookResult.ok) {
      return c.json({ error: "invalid_client_metadata", error_description: webhookResult.error }, 400);
    }

    const clientId = createId("ocl");
    const issuedAt = new Date();
    const metadata = { ...metadataResult.metadata, clientId };
    // The signing secret is returned exactly once, here, and is otherwise only
    // ever read by the delivery dispatcher — never echoed in list/detail reads.
    const signingSecret = webhookResult.registration ? generateAgentWebhookSigningSecret() : null;
    await options.auth.db.query(
      `INSERT INTO identity_ucp_oauth_clients (
         client_id,
         client_name,
         client_uri,
         platform_profile_url,
         redirect_uris,
         scopes,
         grant_types,
         response_types,
         token_endpoint_auth_method,
         client_id_issued_at,
         webhook_callback_url,
         webhook_signing_secret,
         webhook_signing_secret_created_at
       ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, $9, $10::timestamptz, $11, $12, $13::timestamptz)`,
      [
        clientId,
        metadata.clientName ?? null,
        metadata.clientUri ?? null,
        metadata.platformProfileUrl,
        JSON.stringify(metadata.redirectUris),
        JSON.stringify(metadata.scopes),
        JSON.stringify(metadata.grantTypes),
        JSON.stringify(metadata.responseTypes),
        metadata.tokenEndpointAuthMethod,
        issuedAt.toISOString(),
        webhookResult.registration?.callbackUrl ?? null,
        signingSecret,
        signingSecret ? issuedAt.toISOString() : null,
      ],
    );

    return c.json(
      {
        client_id: clientId,
        client_id_issued_at: Math.floor(issuedAt.getTime() / 1000),
        client_name: metadata.clientName ?? undefined,
        client_uri: metadata.clientUri ?? undefined,
        platform_profile_url: metadata.platformProfileUrl,
        redirect_uris: metadata.redirectUris,
        scope: metadata.scopes.join(" "),
        grant_types: metadata.grantTypes,
        response_types: metadata.responseTypes,
        token_endpoint_auth_method: "none",
        webhook:
          webhookResult.registration && signingSecret
            ? {
                callback_url: webhookResult.registration.callbackUrl,
                signing_secret: signingSecret,
                signing_secret_preview: previewAgentWebhookSigningSecret(signingSecret),
              }
            : undefined,
      },
      201,
    );
  });

  app.get("/authorize", async (c) => {
    const rateLimitResponse = await checkOAuthRateLimit(
      ucpOAuthAuthorizeIpRateLimiter,
      options.auth.db,
      publicClientRequestKey(c.req.raw),
    );
    if (rateLimitResponse) return rateLimitResponse;
    const url = new URL(c.req.url);
    const redirectUri = url.searchParams.get("redirect_uri")?.trim() ?? "";
    const clientId = url.searchParams.get("client_id")?.trim() ?? "";
    const responseType = url.searchParams.get("response_type")?.trim() ?? "";
    const state = url.searchParams.get("state")?.trim() ?? null;
    const scopes = normalizeRequestedScopes(url.searchParams.get("scope"));
    const codeChallenge = url.searchParams.get("code_challenge")?.trim() ?? "";
    const codeChallengeMethod = url.searchParams.get("code_challenge_method")?.trim() ?? "";

    if (!scopes) {
      return c.json({ error: "invalid_scope", error_description: "Requested scopes are not supported." }, 400);
    }
    if (
      responseType !== "code" ||
      !clientId ||
      !isTrustedHttpUrl(redirectUri) ||
      codeChallengeMethod !== "S256" ||
      !isPkceChallenge(codeChallenge)
    ) {
      return c.json(
        {
          error: "invalid_request",
          error_description: "response_type=code, client_id, trusted redirect_uri, and PKCE S256 are required.",
        },
        400,
      );
    }

    const client = await resolveOAuthClientMetadata(options, clientId);
    if (client === "busy") return clientDocumentsBusy(c);
    if (!client) {
      return c.json(
        {
          error: "invalid_client",
          error_description:
            "client_id must identify a registered public OAuth client or a trusted Client ID Metadata Document.",
        },
        400,
      );
    }
    if (!client.responseTypes.includes("code") || !client.grantTypes.includes("authorization_code")) {
      return c.json({ error: "unauthorized_client" }, 400);
    }
    if (!client.redirectUris.includes(redirectUri)) {
      return c.json(
        { error: "invalid_request", error_description: "redirect_uri is not registered for this client." },
        400,
      );
    }
    if (
      !isScopeSubset(
        scopes.filter((scope) => !isAgentOAuthOperatorScope(scope)),
        client.scopes,
      )
    ) {
      return c.json(
        { error: "invalid_scope", error_description: "Requested scopes exceed the registered client metadata." },
        400,
      );
    }

    if (scopesContainOperatorScope(scopes) && !options.auth?.identity?.operatorAuthority) {
      return c.json({ error: "invalid_scope", error_description: "Requested scopes cannot be authorized." }, 400);
    }

    const actor = await options.resolveActor(c.req.raw);
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    if (!isInteractiveSessionActor(actor)) {
      return c.redirect(signInLocation(c.req.raw, url), 302);
    }
    if (scopesContainOperatorScope(scopes)) {
      const authority = await resolveOperatorAuthority(options, actor);
      if (!authority.granted) {
        return c.json({ error: "invalid_scope", error_description: "Requested scopes cannot be authorized." }, 400);
      }
      if (!resolveRecentAuthenticationStatus(actor, { maxAgeMinutes: 10 }).recentlyAuthenticated) {
        return c.redirect(signInLocation(c.req.raw, url), 302);
      }
    }

    const token = options.auth.auth.issueOpaqueToken("ucp_consent");
    await options.auth.db.query(
      `INSERT INTO identity_ucp_oauth_consent_requests (
        token_hash, session_id, user_id, account_id, client_id, redirect_uri, scopes, state,
        code_challenge, code_challenge_method, expires_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11::timestamptz)`,
      [
        options.auth.auth.hashSecret(token),
        actor.sessionId,
        actor.userId,
        actor.accountId,
        clientId,
        redirectUri,
        JSON.stringify(scopes),
        state,
        codeChallenge,
        codeChallengeMethod,
        new Date(Date.now() + 10 * 60 * 1_000).toISOString(),
      ],
    );
    return c.redirect(`/account/agents/consent?${new URLSearchParams({ consent_token: token })}`, 302);
  });

  app.get("/consent", async (c) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    const actor = await options.resolveActor(c.req.raw);
    if (!isInteractiveSessionActor(actor)) return c.json({ error: "login_required" }, 401);
    const rateLimitResponse = await checkOAuthRateLimit(
      ucpOAuthConsentUserRateLimiter,
      options.auth.db,
      `user:${actor.userId}`,
    );
    if (rateLimitResponse) return rateLimitResponse;
    const consent = await readConsentRequest(options.auth, c.req.query("consent_token") ?? "", actor);
    if (!consent) return c.json({ error: "invalid_request" }, 400);
    const client = await resolveConsentClient(options, consent);
    if (client === "busy") return clientDocumentsBusy(c);
    if (!client) return c.json({ error: "invalid_request" }, 400);
    if (scopesContainOperatorScope(consent.scopes)) {
      if (!options.auth?.identity?.operatorAuthority) return c.json({ error: "invalid_scope" }, 400);
      const authority = await resolveOperatorAuthority(options, actor);
      if (!authority.granted) return c.json({ error: "invalid_scope" }, 400);
      if (!resolveRecentAuthenticationStatus(actor, { maxAgeMinutes: 10 }).recentlyAuthenticated) {
        return c.json({ error: "login_required" }, 401);
      }
    }
    const memberships = await options.auth.db.query<{ accountId: string; accountName: string }>(
      `SELECT accounts.account_id AS "accountId", accounts.display_name AS "accountName"
       FROM auth_identity_user_memberships AS memberships
       JOIN auth_identity_accounts AS accounts ON accounts.account_id = memberships.account_id
       WHERE memberships.user_id = $1 AND memberships.status = 'active' AND accounts.status = 'active'
       ORDER BY accounts.display_name, accounts.account_id`,
      [actor.userId],
    );
    return c.json({
      consent: {
        clientName: client.clientName ?? client.clientId,
        redirectOrigin: new URL(consent.redirect_uri).origin,
        sessionId: actor.sessionId,
        accountId: actor.accountId,
        accountName:
          memberships.rows.find((membership) => membership.accountId === actor.accountId)?.accountName ??
          actor.accountId,
        scopes: consent.scopes,
        operatorGrantExpiresAt: scopesContainOperatorScope(consent.scopes)
          ? new Date(Date.now() + OPERATOR_GRANT_TTL_MS).toISOString()
          : null,
        memberships: memberships.rows,
        authorizePath: consentAuthorizePath(consent),
      },
    });
  });

  app.post("/authorize", async (c) => {
    const rateLimitResponse = await checkOAuthRateLimit(
      ucpOAuthAuthorizeIpRateLimiter,
      options.auth.db,
      publicClientRequestKey(c.req.raw),
    );
    if (rateLimitResponse) return rateLimitResponse;
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    if (
      c.req.header("origin") !== resolvePublicRequestOrigin(c.req.raw) ||
      c.req.header("sec-fetch-site") === "cross-site"
    ) {
      return c.json({ error: "invalid_request" }, 403);
    }
    const actor = await options.resolveActor(c.req.raw);
    if (!isInteractiveSessionActor(actor)) return c.json({ error: "login_required" }, 401);
    const body = await readFormOrJson(c.req.raw);
    const decision = readString(body.decision);
    if (decision !== "approve" && decision !== "deny") return c.json({ error: "invalid_request" }, 400);
    const consent = await readConsentRequest(options.auth, readString(body.consent_token) ?? "", actor);
    if (!consent) return c.json({ error: "invalid_request" }, 400);
    const client = await resolveConsentClient(options, consent);
    if (client === "busy") return clientDocumentsBusy(c);
    if (!client) return c.json({ error: "invalid_request" }, 400);
    if (scopesContainOperatorScope(consent.scopes)) {
      if (!options.auth?.identity?.operatorAuthority) return c.json({ error: "invalid_scope" }, 400);
      const authority = await resolveOperatorAuthority(options, actor);
      if (!authority.granted) {
        return c.json({ error: "invalid_scope", error_description: "Requested scopes cannot be authorized." }, 400);
      }
      if (!resolveRecentAuthenticationStatus(actor, { maxAgeMinutes: 10 }).recentlyAuthenticated) {
        return c.redirect(`/sign-in?${new URLSearchParams({ returnTo: consentAuthorizePath(consent) })}`, 302);
      }
    }
    const consumed = await options.auth.db.query<ConsentRequestRow>(
      `UPDATE identity_ucp_oauth_consent_requests SET consumed_at = now()
       WHERE token_hash = $1 AND session_id = $2 AND user_id = $3 AND account_id = $4
         AND consumed_at IS NULL AND expires_at > now()
       RETURNING *`,
      [consent.token_hash, actor.sessionId, actor.userId, actor.accountId],
    );
    const bound = consumed.rows[0];
    if (!bound) return c.json({ error: "invalid_request" }, 400);
    const redirect = new URL(bound.redirect_uri);
    redirect.searchParams.delete("code");
    redirect.searchParams.delete("error");
    if (bound.state !== null) redirect.searchParams.set("state", bound.state);
    if (decision === "deny") {
      redirect.searchParams.set("error", "access_denied");
      return c.redirect(redirect.toString(), 302);
    }
    const code = options.auth.auth.issueOpaqueToken("ucp_code");
    const expiresAt = new Date(
      Date.now() + (options.auth.securityLifetimes ?? DEFAULT_AUTH_SECURITY_LIFETIMES_MS).ucpAuthorizationCodeTtlMs,
    ).toISOString();
    await options.auth.db.query(
      `INSERT INTO identity_ucp_oauth_authorization_codes (
         code_id,
         code_hash,
         client_id,
         platform_profile_url,
         redirect_uri,
         user_id,
         account_id,
         scopes,
         state,
         code_challenge,
         code_challenge_method,
         expires_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12::timestamptz)`,
      [
        createId("cmd"),
        options.auth.auth.hashSecret(code),
        bound.client_id,
        client.platformProfileUrl,
        bound.redirect_uri,
        bound.user_id,
        bound.account_id,
        JSON.stringify(bound.scopes),
        bound.state,
        bound.code_challenge,
        bound.code_challenge_method,
        expiresAt,
      ],
    );
    // A first proof deletes the codes it finds; one recorded before this code was stored is found here.
    if (await isEndedByFirstProof(options.auth.db, actor.userId, actor.authenticatedAt ?? null)) {
      return c.json({ error: "login_required" }, 401);
    }

    redirect.searchParams.set("code", code);
    return c.redirect(redirect.toString(), 302);
  });

  // RFC 6749 section 5.1, for refusals and failures too.
  app.use("/token", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
    c.header("Pragma", "no-cache");
  });

  app.post("/token", async (c) => {
    const rateLimitResponse = await checkOAuthRateLimit(
      ucpOAuthTokenIpRateLimiter,
      options.auth.db,
      publicClientRequestKey(c.req.raw),
    );
    if (rateLimitResponse) return rateLimitResponse;
    const body = await readFormOrJson(c.req.raw);
    const grantType = readString(body.grant_type);
    if (grantType === "refresh_token") {
      return refreshAccessToken(c, options, body);
    }
    if (grantType !== "authorization_code") {
      return c.json(
        {
          error: "unsupported_grant_type",
          error_description: "UCP identity linking supports authorization_code and refresh_token.",
        },
        400,
      );
    }

    const code = readString(body.code);
    const redirectUri = readString(body.redirect_uri);
    const codeVerifier = readString(body.code_verifier);
    if (!code) {
      return c.json({ error: "invalid_request", error_description: "code is required." }, 400);
    }
    if (!codeVerifier) {
      return c.json({ error: "invalid_request", error_description: "code_verifier is required." }, 400);
    }

    const codeRow = await consumeAuthorizationCode(
      options.auth,
      options.auth.auth.hashSecret(code),
      { clientId: readString(body.client_id), redirectUri },
      codeVerifier,
    );
    if (!codeRow) {
      return c.json({ error: "invalid_grant", error_description: "Authorization code is invalid or expired." }, 400);
    }

    const accessToken = options.auth.auth.issueOpaqueToken("ucp_at");
    const refreshToken = options.auth.auth.issueOpaqueToken("ucp_rt");
    // By the clock a first proof is recorded by, because the proof ends the grants made up to it.
    const now = new Date(await readSignInClock(options.auth.db));
    const tokenLifetimes = options.auth.securityLifetimes ?? DEFAULT_AUTH_SECURITY_LIFETIMES_MS;
    const accessTokenExpiresAt = new Date(now.getTime() + tokenLifetimes.ucpAccessTokenTtlMs).toISOString();
    const refreshTokenExpiresAt = new Date(now.getTime() + tokenLifetimes.ucpRefreshTokenTtlMs).toISOString();
    const scopes = normalizeScopes(codeRow.scopes);
    const absoluteExpiresAt = scopesContainOperatorScope(scopes)
      ? new Date(now.getTime() + OPERATOR_GRANT_TTL_MS).toISOString()
      : null;
    const authorization = await options.linkedPlatformAuthorizations.grant({
      authorizationId: createId("lpa"),
      platformProfileUrl: codeRow.platform_profile_url,
      clientId: codeRow.client_id,
      userId: codeRow.user_id,
      accountId: codeRow.account_id,
      scopes,
      accessTokenHash: options.auth.auth.hashSecret(accessToken),
      refreshTokenHash: options.auth.auth.hashSecret(refreshToken),
      accessTokenExpiresAt,
      refreshTokenExpiresAt,
      absoluteExpiresAt,
      grantedAt: now.toISOString(),
    });
    // The first proof deletes unused codes and ends the grants it finds. One recorded between this code's use and the
    // grant found neither, so the grant is taken back here, before anybody holds its tokens.
    if (await isEndedByFirstProof(options.auth.db, codeRow.user_id, evidenceOf(codeRow).since)) {
      const tokenHash = options.auth.auth.hashSecret(refreshToken);
      const withMode =
        options.agentGrantRevocations?.withMode ?? (async <T>(work: (active: boolean) => Promise<T>) => work(false));
      await withMode((activated) =>
        activated
          ? revokeActivatedGrant(
              options,
              authorization,
              tokenHash,
              legacyRevocationAttempt([authorization.account_id, authorization.authorization_id, tokenHash]),
            )
          : options.linkedPlatformAuthorizations.revokeToken(tokenHash, new Date().toISOString()),
      );
      return c.json({ error: "invalid_grant", error_description: "Authorization code is invalid or expired." }, 400);
    }

    return c.json({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: expiresInSeconds(authorization.access_token_expires_at, now),
      refresh_token: refreshToken,
      scope: normalizeScopes(codeRow.scopes).join(" "),
    });
  });

  app.post("/introspect", async (c) => {
    const body = await readFormOrJson(c.req.raw);
    const token = readString(body.token);
    if (!token) {
      return c.json({ active: false });
    }

    const authorization = await options.linkedPlatformAuthorizations.resolveToken(options.auth.auth.hashSecret(token));
    if (!authorization) {
      return c.json({ active: false });
    }

    const scopes = normalizeScopes(authorization.scopes);
    const mandate = await options.agentGrantConsent?.resolveMandate(authorization.authorization_id);
    const current = await options.linkedPlatformAuthorizations.resolveToken(options.auth.auth.hashSecret(token));
    if (
      !current ||
      current.authorization_id !== authorization.authorization_id ||
      current.account_id !== authorization.account_id
    )
      return c.json({ active: false });
    return c.json({
      active: true,
      client_id: authorization.client_id,
      username: authorization.user_id,
      sub: authorization.user_id,
      account_id: authorization.account_id,
      platform_profile_url: authorization.platform_profile_url,
      scope: scopes.join(" "),
      exp: Math.floor(new Date(authorization.access_token_expires_at).getTime() / 1000),
      ...(mandate ? { spending_mandate: mandateToJson(mandate) } : {}),
    });
  });

  app.post("/revoke", async (c) => {
    const body = await readFormOrJson(c.req.raw);
    const token = readString(body.token);
    if (!Object.hasOwn(body, "token")) {
      return c.json({ error: "invalid_request", error_description: "token is required." }, 400);
    }
    if (!token || token.length > 1024) return c.body(null, 200);

    const tokenHash = options.auth.auth.hashSecret(token);
    const authorization = await options.linkedPlatformAuthorizations.resolveRevocationToken(tokenHash);
    if (!authorization) return c.body(null, 200);
    const withMode =
      options.agentGrantRevocations?.withMode ?? (async <T>(work: (active: boolean) => Promise<T>) => work(false));
    return withMode(async (activated) => {
      if (!activated) {
        await options.linkedPlatformAuthorizations.revokeToken(tokenHash, new Date().toISOString());
        return c.body(null, 200);
      }
      try {
        const attemptId = readRevocationAttempt(
          c.req.raw,
          body,
          legacyRevocationAttempt([authorization.account_id, authorization.authorization_id, tokenHash]),
        );
        const revoked = await revokeActivatedGrant(options, authorization, tokenHash, attemptId);
        return revoked ? c.body(null, 200) : c.json({ error: "temporarily_unavailable" }, 503);
      } catch {
        return c.json({ error: "temporarily_unavailable" }, 503);
      }
    });
  });

  app.get("/authorizations", async (c) => {
    const actor = await resolveInteractiveSessionActor(options, c.req.raw);
    if (!actor) {
      return c.json({ error: "login_required" }, 401);
    }

    const authorizations = (await options.linkedPlatformAuthorizations.listForAccount(actor.accountId)).filter(
      (authorization) => authorization.account_id === actor.accountId,
    );
    const clientDisplay = await resolveClientDisplayMap(
      options.auth,
      authorizations.map((authorization) => authorization.client_id),
    );
    return c.json({
      authorizations: await Promise.all(
        authorizations.map((authorization) => authorizationToJson(options, authorization, clientDisplay)),
      ),
    });
  });

  // Single-grant detail read, backing the connected-agents detail page. Ownership is enforced
  // the same way the mandate route enforces it: the grant must appear in the account's list.
  app.get("/authorizations/:id", async (c) => {
    const actor = await resolveInteractiveSessionActor(options, c.req.raw);
    if (!actor) {
      return c.json({ error: "login_required" }, 401);
    }

    const authorizationId = c.req.param("id");
    const authorization = await resolveAccountAuthorization(options, actor.accountId, authorizationId);
    if (!authorization) {
      return c.json({ error: "not_found", error_description: "No linked agent grant matches this account." }, 404);
    }

    const clientDisplay = await resolveClientDisplayMap(options.auth, [authorization.client_id]);
    const revocationActivated = (await options.agentGrantRevocations?.isActivated()) ?? false;
    return c.json({
      authorization: await authorizationToJson(options, authorization, clientDisplay),
      revocation_active: revocationActivated,
      revocation_available: revocationActivated
        ? (await options.agentGrantRevocations?.readProgress(actor.accountId, authorizationId)) !== "completed"
        : authorization.status === "active",
    });
  });

  // Activity view: a read model over the MCP audit sink, filtered to one grant. Backs the
  // "watches tool activity accrue" acceptance criterion for the connected-agents UI.
  app.get("/authorizations/:id/activity", async (c) => {
    const actor = await resolveInteractiveSessionActor(options, c.req.raw);
    if (!actor) {
      return c.json({ error: "login_required" }, 401);
    }

    if (!options.agentGrantActivity) {
      return c.json({ error: "unsupported", error_description: "Agent grant activity is not configured." }, 404);
    }

    const authorizationId = c.req.param("id");
    const authorizations = await options.linkedPlatformAuthorizations.listForAccount(actor.accountId);
    if (!authorizations.some((authorization) => authorization.authorization_id === authorizationId)) {
      return c.json({ error: "not_found", error_description: "No linked agent grant matches this account." }, 404);
    }

    const limit = readPositiveIntOrDefault(c.req.query("limit"), 50);
    const offset = readPositiveIntOrDefault(c.req.query("offset"), 0);
    const page = await options.agentGrantActivity.listForGrant({
      accountId: actor.accountId,
      grantId: authorizationId,
      limit,
      offset,
    });
    return c.json({
      activity: page.items.map((item) => ({
        id: item.id,
        occurred_at: item.occurredAt,
        outcome: item.outcome,
        method: item.method,
        tool_name: item.toolName,
        resource_uri: item.resourceUri,
        audit_event_name: item.auditEventName,
        target_type: item.targetType,
        reason_code: item.reasonCode,
        limit_kind: item.limitKind,
      })),
      total: page.total,
    });
  });

  // Webhook configuration is owned by the OAuth client, but the connected-agent
  // surface addresses it through a grant so account ownership is checked before
  // the client registration is read or replaced.
  app.get("/authorizations/:id/webhook", async (c) => {
    const actor = await resolveInteractiveSessionActor(options, c.req.raw);
    if (!actor) {
      return c.json({ error: "login_required" }, 401);
    }

    const authorization = await resolveAccountAuthorization(options, actor.accountId, c.req.param("id"));
    if (!authorization) {
      return c.json({ error: "not_found", error_description: "No linked agent grant matches this account." }, 404);
    }

    const client = await resolveWebhookClient(options.auth.db, authorization.client_id);
    if (!client) {
      return c.json({ error: "not_found", error_description: "The OAuth client registration no longer exists." }, 404);
    }
    const webhook = webhookConfigurationToJson(client, webhookCallbackPolicy);
    if (!webhook) return c.json({ webhook });
    const deliveries = await options.agentWebhookOutbox?.listForClient(
      authorization.client_id,
      AGENT_WEBHOOK_PROBLEM_DELIVERIES,
      actor.accountId,
    );
    return c.json({
      webhook: {
        ...webhook,
        delivery_problem: agentWebhookDeliveryProblem(deliveries ?? [], {
          url: webhook.callback_url,
          savedAt: webhook.signing_secret_created_at,
        }),
      },
    });
  });

  app.put("/authorizations/:id/webhook", async (c) => {
    const actor = await resolveInteractiveSessionActor(options, c.req.raw);
    if (!actor) {
      return c.json({ error: "login_required" }, 401);
    }

    const authorization = await resolveAccountAuthorization(options, actor.accountId, c.req.param("id"));
    if (!authorization) {
      return c.json({ error: "not_found", error_description: "No linked agent grant matches this account." }, 404);
    }

    const parsed = parseWebhookConfiguration(readObject(await c.req.json().catch(() => null)), webhookCallbackPolicy);
    if (!parsed.ok) {
      return c.json({ error: "invalid_request", error_description: parsed.error }, 400);
    }

    const updatedAt = new Date().toISOString();
    const signingSecret = parsed.configuration.callbackUrl ? generateAgentWebhookSigningSecret() : null;
    if (!options.agentGrantRevocations) return c.json({ error: "temporarily_unavailable" }, 503);
    const updated = await options.agentGrantRevocations.withActiveGrant(
      actor.accountId,
      authorization.authorization_id,
      () =>
        options.auth.db.query(
          `UPDATE identity_ucp_oauth_clients
       SET webhook_callback_url = $1,
           webhook_signing_secret = $2,
           webhook_signing_secret_created_at = $3::timestamptz
       WHERE client_id = $4
       RETURNING webhook_callback_url, webhook_signing_secret, webhook_signing_secret_created_at`,
          [parsed.configuration.callbackUrl, signingSecret, signingSecret ? updatedAt : null, authorization.client_id],
        ),
    );
    if (!updated) return c.json({ error: "grant_revoked" }, 409);
    if (updated.rows.length === 0) {
      return c.json({ error: "not_found", error_description: "The OAuth client registration no longer exists." }, 404);
    }

    return c.json({
      webhook: signingSecret
        ? {
            callback_url: parsed.configuration.callbackUrl,
            signing_secret: signingSecret,
            signing_secret_preview: previewAgentWebhookSigningSecret(signingSecret),
          }
        : null,
    });
  });

  app.get("/authorizations/:id/webhook-deliveries", async (c) => {
    const actor = await resolveInteractiveSessionActor(options, c.req.raw);
    if (!actor) {
      return c.json({ error: "login_required" }, 401);
    }
    if (!options.agentWebhookOutbox) {
      return c.json({ error: "unsupported", error_description: "Webhook delivery history is not configured." }, 404);
    }

    const authorization = await resolveAccountAuthorization(options, actor.accountId, c.req.param("id"));
    if (!authorization) {
      return c.json({ error: "not_found", error_description: "No linked agent grant matches this account." }, 404);
    }

    const requestedLimit = Number.parseInt(c.req.query("limit") ?? "50", 10);
    const limit = Number.isInteger(requestedLimit) ? Math.min(100, Math.max(1, requestedLimit)) : 50;
    const status = c.req.query("status");
    const deliveries = await options.agentWebhookOutbox.listForClient(authorization.client_id, limit, actor.accountId);
    return c.json({
      deliveries: deliveries
        .filter((delivery) => delivery.accountId === actor.accountId)
        .filter((delivery) => status !== "dead-letter" || delivery.status === "failed"),
    });
  });

  app.post("/authorizations/:id/revoke", async (c) => {
    const actor = await resolveInteractiveSessionActor(options, c.req.raw);
    if (!actor) {
      return c.json({ error: "login_required" }, 401);
    }

    const agentGrantId = c.req.param("id");
    const withMode =
      options.agentGrantRevocations?.withMode ?? (async <T>(work: (active: boolean) => Promise<T>) => work(false));
    return withMode(async (activated) => {
      if (!activated) {
        const revokedAt = new Date().toISOString();
        const revoked = await options.linkedPlatformAuthorizations.revokeAuthorization({
          authorizationId: agentGrantId,
          accountId: actor.accountId,
          revokedAt,
          reason: "account_consent_revoked",
        });
        if (revoked)
          await options.revokeStoredPaymentMethodsForAgentGrant?.(
            {
              accountId: actor.accountId as AccountId,
              agentGrantId,
              revokedAt,
            },
            createAgentGrantRevocationContext(actor.accountId as AccountId),
          );
        return c.json({ revoked });
      }
      const authorization = await resolveAccountAuthorization(options, actor.accountId, agentGrantId);
      if (!authorization) return c.json({ error: "not_found" }, 404);
      const alreadyRevoked = authorization.status === "revoked";
      try {
        const attemptId = readRevocationAttempt(
          c.req.raw,
          await readFormOrJson(c.req.raw),
          legacyRevocationAttempt([actor.tenantId, actor.userId, actor.sessionId, actor.accountId, agentGrantId]),
        );
        const binding = sessionRevocationBinding(actor, agentGrantId, attemptId);
        const context: EventStoreContext = {
          tenantId: actor.tenantId as EventStoreContext["tenantId"],
          audit: {
            performedByUserId: actor.userId as EventStoreContext["audit"]["performedByUserId"],
            forAccountId: actor.accountId as AccountId,
          },
        };
        const initial = await options.agentGrantRevocations!.admit(binding, context);
        if (!initial) return c.json({ error: "not_found" }, 404);
        const state = await resumeAgentGrantRevocation(
          {
            advance: options.agentGrantRevocations!.advance,
            cleanup: options.revokeStoredPaymentMethodsForAgentGrant,
            exclude: options.agentWebhookOutbox?.excludeRevokedGrant,
          },
          initial,
          context,
        );
        return c.json({ revoked: true, ...revocationReceipt(state, attemptId, alreadyRevoked) });
      } catch (error) {
        const conflict =
          error instanceof Error && ["revocation_conflict", "revocation_binding_invalid"].includes(error.message);
        return c.json({ state: conflict ? "conflict" : "failed-safe" }, conflict ? 409 : 503);
      }
    });
  });

  app.get("/authorizations/:id/revocation/:attemptId", async (c) => {
    const actor = await resolveInteractiveSessionActor(options, c.req.raw);
    if (!actor) return c.json({ state: "reauth-required" }, 401);
    if (!(await resolveAccountAuthorization(options, actor.accountId, c.req.param("id"))))
      return c.json({ state: "route-denied" }, 404);
    if (!options.agentGrantRevocations) return c.json({ state: "ambiguous" }, 503);
    try {
      const attemptId = c.req.param("attemptId");
      const state = await options.agentGrantRevocations.read(
        sessionRevocationBinding(actor, c.req.param("id"), attemptId),
      );
      if (!state) return c.json({ attempt_id: attemptId, state: "ambiguous" });
      return c.json(revocationReceipt(state, attemptId, false));
    } catch (error) {
      const conflict =
        error instanceof Error && ["revocation_conflict", "revocation_binding_invalid"].includes(error.message);
      return c.json({ state: conflict ? "conflict" : "ambiguous" }, conflict ? 409 : 503);
    }
  });

  // Configure the spending mandate for a linked agent grant. This is the opt-in a person
  // makes (during consent or the connected-agents UI) to move off the conservative default.
  app.put("/authorizations/:id/mandate", async (c) => {
    const actor = await resolveInteractiveSessionActor(options, c.req.raw);
    if (!actor) {
      return c.json({ error: "login_required" }, 401);
    }

    if (!options.agentGrantConsent) {
      return c.json({ error: "unsupported", error_description: "Spending mandates are not configured." }, 404);
    }

    const authorizationId = c.req.param("id");
    const authorizations = await options.linkedPlatformAuthorizations.listForAccount(actor.accountId);
    if (!authorizations.some((authorization) => authorization.authorization_id === authorizationId)) {
      return c.json({ error: "not_found", error_description: "No linked agent grant matches this account." }, 404);
    }

    const body = readObject(await c.req.json().catch(() => null));
    const parsed = parseSpendingMandate(body);
    if (!parsed.ok) {
      return c.json({ error: "invalid_request", error_description: parsed.error }, 400);
    }

    if (!options.agentGrantRevocations) return c.json({ error: "temporarily_unavailable" }, 503);
    const committed = await options.agentGrantRevocations.withActiveGrant(
      actor.accountId,
      authorizationId,
      async () => {
        await options.agentGrantConsent!.setMandate({
          grantId: authorizationId,
          accountId: actor.accountId,
          mandate: parsed.mandate,
        });
        return true;
      },
    );
    if (!committed) return c.json({ error: "grant_revoked" }, 409);
    const mandate = await options.agentGrantConsent.resolveMandate(authorizationId);
    return c.json({ spending_mandate: mandateToJson(mandate) });
  });

  return app;
}

async function resolveInteractiveSessionActor(options: UcpOAuthRoutesOptions, request: Request) {
  const actor = await options.resolveActor(request);
  return isInteractiveSessionActor(actor) ? actor : null;
}

function legacyRevocationAttempt(binding: readonly string[]): string {
  const hex = createHash("sha256").update(JSON.stringify(binding)).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function readRevocationAttempt(
  request: Request,
  body: Readonly<Record<string, unknown>>,
  fallback: string = randomUUID(),
): string {
  const header = request.headers.get("Idempotency-Key");
  const field = body.attempt_id;
  if (field !== undefined && typeof field !== "string") throw new Error("revocation_binding_invalid");
  if (header && field && header.toLowerCase() !== field.toLowerCase()) throw new Error("revocation_conflict");
  const attemptId = header ?? field ?? fallback;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(attemptId))
    throw new Error("revocation_binding_invalid");
  return attemptId.toLowerCase();
}

function sessionRevocationBinding(actor: ResolvedActor, grantId: string, attemptId: string): RevocationBinding {
  return {
    attemptId,
    tenantId: actor.tenantId,
    accountId: actor.accountId,
    grantId,
    userId: actor.userId,
    sessionId: actor.sessionId,
    provenance: "session",
    reason: "account_consent_revoked",
    intent: "revoke",
    contractVersion: 1,
  };
}

function revocationReceipt(state: RevocationState, attemptId: string, alreadyRevoked: boolean) {
  return {
    attempt_id: attemptId,
    operation_id: state.operationId,
    phase: state.phase,
    state:
      state.phase === "completed" ? (alreadyRevoked ? "already-revoked-cleanup-complete" : "succeeded") : "ambiguous",
  };
}

async function resolveAccountAuthorization(options: UcpOAuthRoutesOptions, accountId: string, authorizationId: string) {
  const authorizations = await options.linkedPlatformAuthorizations.listForAccount(accountId);
  return (
    authorizations.find(
      (authorization) => authorization.authorization_id === authorizationId && authorization.account_id === accountId,
    ) ?? null
  );
}

type WebhookClientRow = Readonly<{
  webhook_callback_url: string | null;
  webhook_signing_secret: string | null;
  webhook_signing_secret_created_at: string | Date | null;
}>;

async function resolveWebhookClient(
  db: UcpOAuthAuthServices["db"],
  clientId: string,
): Promise<WebhookClientRow | null> {
  const result = await db.query<WebhookClientRow>(
    `SELECT webhook_callback_url, webhook_signing_secret, webhook_signing_secret_created_at
     FROM identity_ucp_oauth_clients
     WHERE client_id = $1
     LIMIT 1`,
    [clientId],
  );
  return result.rows[0] ?? null;
}

function webhookConfigurationToJson(client: WebhookClientRow, policy: AgentWebhookCallbackPolicy) {
  return client.webhook_callback_url
    ? {
        callback_url: client.webhook_callback_url,
        // False for a stored callback the sender does not deliver to; saving an accepted URL replaces it.
        callback_url_accepted: isAcceptedAgentWebhookCallbackUrl(client.webhook_callback_url, policy),
        signing_secret_preview: client.webhook_signing_secret
          ? previewAgentWebhookSigningSecret(client.webhook_signing_secret)
          : null,
        signing_secret_created_at: client.webhook_signing_secret_created_at,
      }
    : null;
}

function mandateToJson(mandate: AgentSpendingMandate) {
  return {
    max_per_order_cents: mandate.maxPerOrderCents,
    daily_cap_cents: mandate.dailyCapCents,
    monthly_cap_cents: mandate.monthlyCapCents,
    human_present_required: mandate.humanPresentRequired,
    allowed_rails: mandate.allowedRails,
  };
}

type ClientDisplayInfo = Readonly<{ clientName: string | null; clientUri: string | null }>;

async function authorizationToJson(
  options: UcpOAuthRoutesOptions,
  authorization: LinkedPlatformAuthorizationRow,
  clientDisplay: ReadonlyMap<string, ClientDisplayInfo>,
) {
  const consent = options.agentGrantConsent;
  const [mandate, spend] = consent
    ? await Promise.all([
        consent.resolveMandate(authorization.authorization_id),
        consent.getSpendSummary(authorization.authorization_id),
      ])
    : [undefined, undefined];
  const display = clientDisplay.get(authorization.client_id);

  return {
    id: authorization.authorization_id,
    account_id: authorization.account_id,
    platform_profile_url: authorization.platform_profile_url,
    client_id: authorization.client_id,
    client_name: display?.clientName ?? null,
    client_uri: display?.clientUri ?? null,
    scopes: normalizeScopes(authorization.scopes),
    status: authorization.status,
    access_token_expires_at: authorization.access_token_expires_at,
    refresh_token_expires_at: authorization.refresh_token_expires_at,
    granted_at: authorization.granted_at,
    last_refreshed_at: authorization.last_refreshed_at,
    revoked_at: authorization.revoked_at,
    revocation_reason: authorization.revocation_reason,
    updated_at: authorization.updated_at,
    ...(mandate ? { spending_mandate: mandateToJson(mandate) } : {}),
    ...(spend ? { spend: { daily_cents: spend.dailyCents, monthly_cents: spend.monthlyCents } } : {}),
  };
}

// DCR-registered clients carry a display name/site (identity_ucp_oauth_clients); CIMD-only
// clients (bare https:// client_id, never persisted here) fall back to null and the UI shows
// the platform_profile_url instead. Batched by client_id so the list route stays O(1) queries.
async function resolveClientDisplayMap(
  auth: UcpOAuthAuthServices,
  clientIds: readonly string[],
): Promise<ReadonlyMap<string, ClientDisplayInfo>> {
  const uniqueIds = [...new Set(clientIds)];
  if (uniqueIds.length === 0) {
    return new Map();
  }

  const result = await auth.db.query<{ client_id: string; client_name: string | null; client_uri: string | null }>(
    `SELECT client_id, client_name, client_uri FROM identity_ucp_oauth_clients WHERE client_id = ANY($1::text[])`,
    [uniqueIds],
  );
  return new Map(result.rows.map((row) => [row.client_id, { clientName: row.client_name, clientUri: row.client_uri }]));
}

function readPositiveIntOrDefault(value: string | undefined, fallback: number): number {
  const parsed = value ? Number.parseInt(value, 10) : Number.NaN;
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function parseSpendingMandate(
  body: Readonly<Record<string, unknown>> | null,
): { ok: true; mandate: AgentSpendingMandate } | { ok: false; error: string } {
  if (!body) {
    return { ok: false, error: "A spending mandate body is required." };
  }

  const maxPerOrderCents = readCentsOrNull(body.max_per_order_cents);
  const dailyCapCents = readCentsOrNull(body.daily_cap_cents);
  const monthlyCapCents = readCentsOrNull(body.monthly_cap_cents);
  if (maxPerOrderCents === "invalid" || dailyCapCents === "invalid" || monthlyCapCents === "invalid") {
    return { ok: false, error: "Spending caps must be non-negative integer cent amounts or null." };
  }

  const rawRails = body.allowed_rails;
  if (!Array.isArray(rawRails) || rawRails.length === 0 || !rawRails.every(isAgentGrantRail)) {
    return { ok: false, error: "allowed_rails must list one or more supported payment rails." };
  }

  return {
    ok: true,
    mandate: {
      maxPerOrderCents,
      dailyCapCents,
      monthlyCapCents,
      humanPresentRequired: body.human_present_required !== false,
      allowedRails: [...new Set(rawRails)],
    },
  };
}

function readCentsOrNull(value: unknown): number | null | "invalid" {
  if (value === null || value === undefined) {
    return null;
  }
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : "invalid";
}

async function refreshAccessToken(c: Context, options: UcpOAuthRoutesOptions, body: Readonly<Record<string, unknown>>) {
  const refreshToken = readString(body.refresh_token);
  if (!refreshToken) {
    return c.json({ error: "invalid_request", error_description: "refresh_token is required." }, 400);
  }

  const accessToken = options.auth.auth.issueOpaqueToken("ucp_at");
  const newRefreshToken = options.auth.auth.issueOpaqueToken("ucp_rt");
  const now = new Date();
  const tokenLifetimes = options.auth.securityLifetimes ?? DEFAULT_AUTH_SECURITY_LIFETIMES_MS;
  const accessTokenExpiresAt = new Date(now.getTime() + tokenLifetimes.ucpAccessTokenTtlMs).toISOString();
  const refreshTokenExpiresAt = new Date(now.getTime() + tokenLifetimes.ucpRefreshTokenTtlMs).toISOString();
  const authorization = await options.linkedPlatformAuthorizations.rotateRefreshToken({
    refreshTokenHash: options.auth.auth.hashSecret(refreshToken),
    newAccessTokenHash: options.auth.auth.hashSecret(accessToken),
    newRefreshTokenHash: options.auth.auth.hashSecret(newRefreshToken),
    accessTokenExpiresAt,
    refreshTokenExpiresAt,
    refreshedAt: now.toISOString(),
  });

  if (!authorization) {
    return c.json({ error: "invalid_grant", error_description: "Refresh token is invalid or expired." }, 400);
  }

  const scopes = normalizeScopes(authorization.scopes);
  if (scopes.length === 0) {
    return c.json(
      { error: "invalid_grant", error_description: "No supported scopes remain. Reconnect the agent." },
      400,
    );
  }

  return c.json({
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: expiresInSeconds(authorization.access_token_expires_at, now),
    refresh_token: newRefreshToken,
    scope: scopes.join(" "),
  });
}

/** Ends one agent grant by its token once the revocation worker is activated; false when it cannot be admitted. */
async function revokeActivatedGrant(
  options: UcpOAuthRoutesOptions,
  authorization: Readonly<{ authorization_id: string; account_id: string }>,
  tokenHash: string,
  attemptId: string,
): Promise<boolean> {
  const context = createAgentGrantRevocationContext(authorization.account_id as AccountId);
  const binding: RevocationBinding = {
    attemptId,
    tenantId: context.tenantId,
    accountId: authorization.account_id,
    grantId: authorization.authorization_id,
    userId: context.audit.performedByUserId,
    sessionId: tokenHash,
    provenance: "token",
    reason: "token_revocation",
    intent: "revoke",
    contractVersion: 1,
  };
  const state = await options.agentGrantRevocations!.admit(binding, context);
  if (!state) return false;
  await resumeAgentGrantRevocation(
    {
      advance: options.agentGrantRevocations!.advance,
      cleanup: options.revokeStoredPaymentMethodsForAgentGrant,
      exclude: options.agentWebhookOutbox?.excludeRevokedGrant,
    },
    state,
    context,
  );
  return true;
}

async function consumeAuthorizationCode(
  auth: UcpOAuthAuthServices,
  codeHash: string,
  // Every client is public. One that leaves its client_id out is still held to the code's PKCE challenge.
  { clientId, redirectUri }: Readonly<{ clientId?: string; redirectUri?: string }>,
  codeVerifier: string,
) {
  const result = await auth.db.query<AuthorizationCodeRow>(
    `SELECT code_id, client_id, platform_profile_url, redirect_uri, user_id,
            account_id, scopes, state, code_challenge, code_challenge_method, expires_at
     FROM identity_ucp_oauth_authorization_codes
     WHERE code_hash = $1
       AND consumed_at IS NULL
       AND expires_at > now()
       AND ($2::text IS NULL OR redirect_uri = $2)
     LIMIT 1`,
    [codeHash, redirectUri ?? null],
  );
  const row = result.rows[0];
  if (
    !row ||
    (clientId !== undefined && clientId !== row.client_id) ||
    row.code_challenge_method !== "S256" ||
    pkceS256(codeVerifier) !== row.code_challenge
  ) {
    return null;
  }

  const consumed = await auth.db.query<AuthorizationCodeRow>(
    `UPDATE identity_ucp_oauth_authorization_codes
     SET consumed_at = now()
     WHERE code_id = $1
       AND consumed_at IS NULL
     RETURNING code_id, client_id, platform_profile_url, redirect_uri, user_id,
               account_id, scopes, state, code_challenge, code_challenge_method, expires_at, created_at`,
    [row.code_id],
  );
  const consumedRow = consumed.rows[0];
  return consumedRow ? { ...consumedRow, scopes: Array.isArray(consumedRow.scopes) ? consumedRow.scopes : [] } : null;
}

async function readFormOrJson(request: Request) {
  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("application/x-www-form-urlencoded")) {
    const form = await request.formData();
    return Object.fromEntries([...form.entries()].map(([key, value]) => [key, String(value)]));
  }
  const value = await request.json().catch(() => ({}));
  return readObject(value) ?? {};
}

function normalizeScopes(value: unknown): readonly string[] {
  return normalizeAgentOAuthScopes(value);
}

function scopesContainOperatorScope(scopes: readonly string[]) {
  return scopes.some(isAgentOAuthOperatorScope);
}

async function resolveOperatorAuthority(options: UcpOAuthRoutesOptions, actor: ResolvedActor) {
  const operatorAuthority = options.auth?.identity?.operatorAuthority;
  if (!operatorAuthority) return { granted: false } as const;
  try {
    const decision = await operatorAuthority(actor);
    return { granted: decision.kind === "granted" } as const;
  } catch {
    return { granted: false } as const;
  }
}

function expiresInSeconds(expiresAt: string, now: Date) {
  return Math.max(0, Math.floor((Date.parse(expiresAt) - now.getTime()) / 1_000));
}

function parseClientRegistrationMetadata(
  body: Readonly<Record<string, unknown>>,
  source: "dynamic-registration" | "client-id-metadata-document",
): { ok: true; metadata: Omit<OAuthClientMetadata, "clientId"> } | { ok: false; error: string } {
  if (readString(body.client_secret) || readString(body.jwks_uri) || readObject(body.jwks)) {
    return { ok: false, error: "Confidential client credentials are not supported for agent-platform clients." };
  }

  const tokenEndpointAuthMethod = readString(body.token_endpoint_auth_method) ?? "none";
  if (tokenEndpointAuthMethod !== "none") {
    return { ok: false, error: "Only public clients using token_endpoint_auth_method=none are supported." };
  }

  const grantTypes = normalizeStringArray(body.grant_types, ["authorization_code", "refresh_token"]);
  if (!grantTypes.every((grantType) => grantType === "authorization_code" || grantType === "refresh_token")) {
    return { ok: false, error: "Only authorization_code and refresh_token grants are supported." };
  }
  if (!grantTypes.includes("authorization_code")) {
    return { ok: false, error: "authorization_code is required." };
  }

  const responseTypes = normalizeStringArray(body.response_types, ["code"]);
  if (responseTypes.length !== 1 || responseTypes[0] !== "code") {
    return { ok: false, error: "Only response_type code is supported." };
  }

  const redirectUris = normalizeStringArray(body.redirect_uris);
  if (redirectUris.length === 0) {
    return { ok: false, error: "At least one redirect_uri is required." };
  }
  if (redirectUris.length > MAX_REDIRECT_URIS) {
    return { ok: false, error: `No more than ${MAX_REDIRECT_URIS} redirect_uris are supported.` };
  }
  if (redirectUris.some((redirectUri) => redirectUri.length > MAX_CLIENT_METADATA_URL_LENGTH)) {
    return { ok: false, error: "redirect_uris are too long." };
  }
  if (!redirectUris.every(isTrustedHttpUrl)) {
    return { ok: false, error: "redirect_uris must be HTTPS URLs or localhost HTTP URLs." };
  }
  if (redirectUris.some((redirectUri) => new URL(redirectUri).hash)) {
    return { ok: false, error: "redirect_uris must not include fragments." };
  }

  const scopes = normalizeRequestedScopes(body.scope);
  if (!scopes) {
    return { ok: false, error: "scope contains unsupported OAuth scopes." };
  }

  const clientUri = readString(body.client_uri);
  // Stock MCP clients register with neither client_uri nor platform_profile_url, so such a dynamic registration is
  // attributed to the origin of its first sorted redirect_uri. A registration that sends either field, and every
  // Client ID Metadata Document, keeps the explicit-value rules.
  const omitsProfileUrls = body.platform_profile_url === undefined && body.client_uri === undefined;
  const redirectOrigin =
    source === "dynamic-registration" && omitsProfileUrls ? new URL(redirectUris[0]!).origin : undefined;
  const platformProfileUrl = readString(body.platform_profile_url) ?? clientUri ?? redirectOrigin;
  const clientName = readString(body.client_name);
  if (clientName && clientName.length > MAX_CLIENT_NAME_LENGTH) {
    return { ok: false, error: "client_name is too long." };
  }
  if (!platformProfileUrl || !isTrustedHttpUrl(platformProfileUrl)) {
    return { ok: false, error: "A trusted platform_profile_url or client_uri is required." };
  }
  if (
    platformProfileUrl.length > MAX_CLIENT_METADATA_URL_LENGTH ||
    (clientUri?.length ?? 0) > MAX_CLIENT_METADATA_URL_LENGTH
  ) {
    return { ok: false, error: "Client metadata URLs are too long." };
  }
  if (clientUri && !isTrustedHttpUrl(clientUri)) {
    return { ok: false, error: "client_uri must be an HTTPS URL or localhost HTTP URL." };
  }

  return {
    ok: true,
    metadata: {
      clientName: clientName ?? null,
      clientUri: clientUri ?? null,
      platformProfileUrl,
      redirectUris,
      scopes,
      grantTypes,
      responseTypes,
      tokenEndpointAuthMethod: "none",
    },
  };
}

async function resolveOAuthClientMetadata(options: UcpOAuthRoutesOptions, clientId: string) {
  const registered = await readRegisteredOAuthClient(options.auth, clientId);
  if (registered) {
    return registered;
  }
  if (!isClientIdMetadataUrl(clientId, Boolean(options.fetchClientIdMetadata))) {
    return null;
  }
  return readClientIdMetadataDocument(options, clientId);
}

async function readRegisteredOAuthClient(
  auth: UcpOAuthAuthServices,
  clientId: string,
): Promise<OAuthClientMetadata | null> {
  const result = await auth.db.query<OAuthClientRow>(
    `SELECT client_id, client_name, client_uri, platform_profile_url, redirect_uris, scopes,
            grant_types, response_types, token_endpoint_auth_method
     FROM identity_ucp_oauth_clients
     WHERE client_id = $1
     LIMIT 1`,
    [clientId],
  );
  const row = result.rows[0];
  if (!row || row.token_endpoint_auth_method !== "none") {
    return null;
  }
  return {
    clientId: row.client_id,
    clientName: row.client_name,
    clientUri: row.client_uri,
    platformProfileUrl: row.platform_profile_url,
    redirectUris: normalizeStringArray(row.redirect_uris),
    scopes: normalizeStringArray(row.scopes),
    grantTypes: normalizeStringArray(row.grant_types),
    responseTypes: normalizeStringArray(row.response_types),
    tokenEndpointAuthMethod: "none",
  };
}

async function readClientIdMetadataDocument(
  options: UcpOAuthRoutesOptions,
  clientId: string,
): Promise<OAuthClientMetadata | null | "busy"> {
  if (!(await takeCimdPlace())) return "busy";
  let body: ReturnType<typeof readObject>;
  try {
    body = readObject(
      options.fetchClientIdMetadata
        ? await readInjectedClientIdMetadata(options.fetchClientIdMetadata, clientId)
        : await fetchPinnedClientIdMetadata(clientId, options),
    );
  } finally {
    leaveCimdPlace();
  }
  if (!body) {
    return null;
  }
  const parsed = parseClientRegistrationMetadata(body, "client-id-metadata-document");
  if (!parsed.ok) {
    return null;
  }
  const documentClientId = readString(body.client_id);
  if (documentClientId && documentClientId !== clientId) {
    return null;
  }
  return { ...parsed.metadata, clientId };
}

function isClientIdMetadataUrl(value: string, allowInjectedLoopback: boolean) {
  if (Buffer.byteLength(value, "utf8") > MAX_CLIENT_METADATA_URL_LENGTH) return false;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" &&
      !(allowInjectedLoopback && url.protocol === "http:" && isLocalHost(url.hostname))
    ) {
      return false;
    }
    return allowInjectedLoopback || !isLocalHost(url.hostname);
  } catch {
    return false;
  }
}

async function readInjectedClientIdMetadata(fetchMetadata: (url: string) => Promise<unknown>, clientId: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      fetchMetadata(clientId),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), CIMD_FETCH_DEADLINE_MS);
      }),
    ]);
    if (result === null) return null;
    try {
      if (Buffer.byteLength(JSON.stringify(result), "utf8") > CIMD_RESPONSE_MAX_BYTES) return null;
    } catch {
      return null;
    }
    return result;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchPinnedClientIdMetadata(clientId: string, options: UcpOAuthRoutesOptions) {
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || Buffer.byteLength(clientId, "utf8") > MAX_CLIENT_METADATA_URL_LENGTH) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CIMD_FETCH_DEADLINE_MS);
  try {
    // The shared rule: every address the host resolves to must be public, and
    // the request connects to the address that was checked.
    const address = await Promise.race([
      resolveOutboundDestination(url, { lookup: options.lookupClientIdMetadata }),
      resolveNullOnAbort(controller.signal),
    ]);
    if (controller.signal.aborted || !address) return null;
    const request = await Promise.race([
      requestPinnedClientIdMetadata(url, address, controller.signal, options.requestClientIdMetadata ?? httpsRequest),
      resolveNullOnAbort(controller.signal),
    ]);
    if (!request) return null;
    try {
      if (request.statusCode === undefined || request.statusCode < 200 || request.statusCode >= 300) {
        request.response.destroy();
        return null;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request.response) {
        if (controller.signal.aborted) return null;
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += bytes.byteLength;
        if (size > CIMD_RESPONSE_MAX_BYTES) {
          request.response.destroy();
          return null;
        }
        chunks.push(bytes);
      }
      if (controller.signal.aborted) return null;
      try {
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return null;
      }
    } finally {
      request.cleanup();
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function resolveNullOnAbort(signal: AbortSignal) {
  return new Promise<null>((resolve) => {
    if (signal.aborted) {
      resolve(null);
      return;
    }
    signal.addEventListener("abort", () => resolve(null), { once: true });
  });
}

async function requestPinnedClientIdMetadata(
  url: URL,
  address: LookupAddress,
  signal: AbortSignal,
  request: CimdRequest,
) {
  return new Promise<{
    response: IncomingMessage;
    statusCode?: number;
    cleanup: () => void;
  }>((resolve, reject) => {
    let response: IncomingMessage | undefined;
    const client = request(
      url,
      { ...pinnedRequestOptions(url, address), signal, headers: { Accept: "application/json", Host: url.host } },
      (incoming) => {
        response = incoming;
        resolve({
          response: incoming,
          statusCode: incoming.statusCode,
          cleanup: () => signal.removeEventListener("abort", abort),
        });
      },
    );
    const abort = () => {
      client.destroy();
      response?.destroy?.();
    };
    signal.addEventListener("abort", abort, { once: true });
    client.on("error", reject);
    client.end();
  });
}

function normalizeRequestedScopes(value: unknown): readonly string[] | null {
  const raw = typeof value === "string" && value.trim().length > 0 ? value.split(/\s+/) : [];
  if (raw.length === 0) {
    return UCP_OAUTH_DEFAULT_SCOPES;
  }
  const requested = raw.map((entry) => entry.trim()).filter(Boolean);
  return requested.every(isAgentOAuthScope) ? normalizeAgentOAuthScopes(requested) : null;
}

function normalizeStringArray(value: unknown, fallback: readonly string[] = []): readonly string[] {
  if (!Array.isArray(value)) {
    return fallback;
  }
  return [...new Set(value.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim()))]
    .filter(Boolean)
    .sort();
}

function isScopeSubset(requested: readonly string[], allowed: readonly string[]) {
  const allowedSet = new Set(allowed);
  return requested.every((scope) => allowedSet.has(scope));
}

function readObject(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

function readString(value: unknown) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function isTrustedHttpUrl(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:") {
      return true;
    }
    return url.protocol === "http:" && isLocalHost(url.hostname);
  } catch {
    return false;
  }
}

function isLocalHost(hostname: string) {
  const value = hostname.toLowerCase();
  return value === "localhost" || value === "127.0.0.1" || value === "::1" || value.endsWith(".localhost");
}

function isPkceChallenge(value: string) {
  return /^[A-Za-z0-9._~-]{43,128}$/.test(value);
}

function pkceS256(verifier: string) {
  return createHash("sha256").update(verifier).digest("base64url");
}

function requestOrigin(request: Request) {
  return resolvePublicRequestOrigin(request);
}
