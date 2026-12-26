import { timingSafeEqual } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  AGENT_OAUTH_COMMERCE_SCOPES,
  AGENT_OAUTH_KNOWN_SCOPE_FAMILIES,
  CHANNEL_CONNECTOR_SCOPE_FAMILY,
  agentOAuthScopesForPermissions,
  isAgentOAuthOperatorScope,
  isAgentOAuthScope,
  isChannelConnectorScope,
  normalizeAgentOAuthScopes,
  resolveAgentOAuthScopedPermissions,
} from "@chase-sets/auth-context";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  compareConnectorSecret,
  connectorRecord,
  connectorSecretDigest,
  connectorString,
  createConnectorOAuthService,
} from "./connector-oauth";
import { UCP_OAUTH_SCOPE_FAMILIES, UCP_OAUTH_SUPPORTED_SCOPES, resolveUcpScopedPermissions } from "./oauth";
import { resolveAuthSecurityLifetimesMs } from "../../features/sessions/domain/auth-flow";
import { MCP_OAUTH_DEFAULT_SCOPES_SUPPORTED } from "@chase-sets/platform-runtime/mcp";
import { flattenMcpTools, mcpServiceCatalog } from "@chase-sets/platform-runtime/mcp-contracts";
import * as authServer from "@chase-sets/auth/server";

vi.mock("node:crypto", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:crypto")>();
  return { ...original, timingSafeEqual: vi.fn(original.timingSafeEqual) };
});

describe("connector-scope-family-isolation", () => {
  it.each(CHANNEL_CONNECTOR_SCOPE_FAMILY.scopes)(
    "%s has no agent permission, family or grant advertisement",
    (scope) => {
      expect(isChannelConnectorScope(scope)).toBe(true);
      expect(isAgentOAuthScope(scope)).toBe(false);
      expect(isAgentOAuthOperatorScope(scope)).toBe(false);
      expect(normalizeAgentOAuthScopes([scope])).toEqual([]);
      expect(AGENT_OAUTH_COMMERCE_SCOPES).not.toContain(scope);
      expect(UCP_OAUTH_SUPPORTED_SCOPES).not.toContain(scope);
      expect(authServer.UCP_OAUTH_SUPPORTED_SCOPES).not.toContain(scope);
      expect(MCP_OAUTH_DEFAULT_SCOPES_SUPPORTED).not.toContain(scope);
      expect(JSON.stringify(flattenMcpTools(mcpServiceCatalog))).not.toContain(scope);
      const permissions = [
        ...new Set(
          AGENT_OAUTH_KNOWN_SCOPE_FAMILIES.flatMap((family) =>
            family.scopes.flatMap((definition) => [...definition.permissions]),
          ),
        ),
      ];
      expect(resolveAgentOAuthScopedPermissions([scope], [...permissions, "channels.manage"])).toEqual([]);
      expect(resolveUcpScopedPermissions([scope], permissions)).toEqual([]);
      expect(authServer.resolveUcpScopedPermissions([scope], permissions)).toEqual([]);
      expect(agentOAuthScopesForPermissions(permissions)).not.toContain(scope);
      expect(JSON.stringify(UCP_OAUTH_SCOPE_FAMILIES)).not.toContain(scope);
    },
  );
  it("uses the existing validated default and override lifetime machinery", () => {
    expect(resolveAuthSecurityLifetimesMs().ucpAccessTokenTtlMs).toBe(3_600_000);
    expect(resolveAuthSecurityLifetimesMs({ ucpAccessTokenTtlMs: 600_000 }).ucpAccessTokenTtlMs).toBe(600_000);
    for (const value of [0, -1, NaN, Infinity, 999_999_999])
      expect(() => resolveAuthSecurityLifetimesMs({ ucpAccessTokenTtlMs: value })).toThrow();
  });
});
describe("connector-secret-comparison", () => {
  it("compares fixed-size digests and rejects changed, missing and malformed secrets", () => {
    vi.mocked(timingSafeEqual).mockClear();
    const secret = "credential-sentinel-secret";
    const digest = connectorSecretDigest(secret);
    expect(compareConnectorSecret(secret, digest)).toBe(true);
    expect(compareConnectorSecret(secret + "x", digest)).toBe(false);
    expect(compareConnectorSecret("", digest)).toBe(false);
    expect(compareConnectorSecret(secret, "invalid")).toBe(false);
    expect(digest).not.toContain(secret);
    expect(timingSafeEqual).toHaveBeenCalledTimes(4);
    for (const [actual, expected] of vi.mocked(timingSafeEqual).mock.calls) {
      expect(actual.byteLength).toBe(32);
      expect(expected.byteLength).toBe(32);
    }
  });
  it("refuses unknown object members and unbounded/wrong-type credential inputs", () => {
    for (const value of [null, [], "x", { code: "x", unknown: { secret: "sentinel" } }])
      expect(() => connectorRecord(value, ["code"])).toThrow();
    for (const value of [null, {}, 5, "", "x".repeat(513), "x\ny"]) expect(() => connectorString(value)).toThrow();
  });
});

describe("connector-redirect-pin", () => {
  const callback = "https://fixed.chromiumapp.org/ucp/oauth/callback";
  const unavailableAuth = () => {
    throw new Error("Auth must not be read for invalid configuration or redirect");
  };
  it("requires a closed nonempty pin configuration", () => {
    for (const options of [
      undefined,
      null,
      {},
      { connectorRedirectUris: [] },
      { connectorRedirectUris: "uri" },
      { connectorRedirectUris: [callback], unknown: true },
      { connectorRedirectUris: [null] },
      { connectorRedirectUris: ["javascript:sentinel"] },
    ]) {
      expect(() => Reflect.apply(createConnectorOAuthService, undefined, [unavailableAuth, options])).toThrow(
        "invalid-request",
      );
    }
  });
  it.each([
    "https://other.example/callback",
    callback + "/",
    callback + "?extra=1",
    callback + "#fragment",
    callback.replace("https://", "HTTPS://"),
    callback.replace("/ucp/", "/%75cp/"),
    callback.replace(".org/", ".org:443/"),
  ])("rejects byte-different registration and authorization: %s", async (redirect_uri) => {
    const service = createConnectorOAuthService(unavailableAuth, { connectorRedirectUris: [callback] });
    await expect(
      service.register({
        redirect_uri,
        scope: CHANNEL_CONNECTOR_SCOPE_FAMILY.scopes.join(" "),
        token_endpoint_auth_method: "none",
      }),
    ).rejects.toMatchObject({ code: "invalid-request" });
    await expect(
      service.validateAuthorization({
        client_id: "client",
        redirect_uri,
        code_challenge: "x".repeat(43),
        code_challenge_method: "S256",
      }),
    ).rejects.toMatchObject({ code: "invalid-request" });
  });
});

describe("mounted connector OAuth", () => {
  const callback = "https://synthetic.example/connector/callback";
  const registration = {
    redirect_uri: callback,
    scope: CHANNEL_CONNECTOR_SCOPE_FAMILY.scopes.join(" "),
    token_endpoint_auth_method: "none",
  };

  it("reads only the late connector capabilities, refuses malformed mounts and preserves receivers", async () => {
    const query = vi.fn<PgQueryable["query"]>().mockResolvedValue({ rows: [] });
    const getMembership = vi.fn(async (_userId: string, _accountId: string) => null);
    const unavailable = vi.fn((): never => {
      throw new Error("Unexpected synthetic capability call.");
    });
    const port = {
      db: { query },
      pool: { connect: unavailable },
      auth: { issueOpaqueToken: unavailable, hashSecret: unavailable },
      identity: {
        bootstrapTenantId: "tenant_synthetic",
        getActiveMembershipForUserAccount: getMembership,
        getUser: unavailable,
      },
      sessions: { readAuthenticatedSession: unavailable, getSession: unavailable },
      securityLifetimes: {
        ucpAccessTokenTtlMs: 600_000,
        ucpRefreshTokenTtlMs: 86_400_000,
        ucpAuthorizationCodeTtlMs: 60_000,
      },
    };
    let mounted: unknown;
    const getAuth = vi.fn(() => mounted);
    const service = authServer.createMountedConnectorOAuthService(getAuth, { connectorRedirectUris: [callback] });
    for (const input of [
      { ...registration, redirect_uri: callback + "?unlisted=1" },
      { ...registration, scope: "ucp:checkout" },
      { ...registration, token_endpoint_auth_method: "client_secret_basic" },
      { ...registration, extra: true },
    ]) {
      await expect(service.register(input)).rejects.toMatchObject({ code: "invalid-request" });
    }
    expect(getAuth).not.toHaveBeenCalled();

    for (const invalidMount of [
      undefined,
      null,
      { db: port.db },
      { ...port, db: { query: "invalid" } },
      { ...port, pool: {} },
      { ...port, auth: { issueOpaqueToken: unavailable } },
      { ...port, identity: { ...port.identity, listGrantedAccountCapabilities: "invalid" } },
      { ...port, sessions: { readAuthenticatedSession: unavailable } },
      { ...port, securityLifetimes: { ...port.securityLifetimes, ucpAccessTokenTtlMs: Infinity } },
    ]) {
      mounted = invalidMount;
      await expect(service.register(registration)).rejects.toThrow("Connector authentication is unavailable.");
    }
    expect(query).not.toHaveBeenCalled();

    mounted = port;
    const registered = await service.register(registration);
    expect(registered).toEqual({ ...registration, client_id: expect.stringMatching(/^cc_client_/) });
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("INSERT INTO auth_connector_clients"), [
      registered.client_id,
      callback,
      expect.any(String),
    ]);
    expect(query.mock.contexts[0]).toBe(port.db);
    await expect(service.hasMembership("user_synthetic", "account_synthetic")).resolves.toBe(false);
    expect(getMembership).toHaveBeenCalledExactlyOnceWith("user_synthetic", "account_synthetic");
    expect(getMembership.mock.contexts[0]).toBe(port.identity);
    expect(unavailable).not.toHaveBeenCalled();
  });
});

describe("mounted connector pairing revocation", () => {
  const binding = { connectionId: "chn_a", accountId: "acc_a", pairingId: "pair_a", userId: "usr_a" };

  it("ends one pairing's grant with nothing but Auth's database, and offers nothing else", async () => {
    const query = vi.fn<PgQueryable["query"]>().mockResolvedValue({ rows: [] });
    const revocation = authServer.createMountedConnectorPairingRevocation(() => ({ db: { query } }));
    expect(Object.keys(revocation)).toEqual(["revokePairing"]);
    await revocation.revokePairing(binding);
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("UPDATE auth_connector_grants"), [
      "chn_a",
      "acc_a",
      "pair_a",
      "usr_a",
      expect.any(String),
    ]);
  });

  it("refuses a missing mount and a binding that names less than one pairing", async () => {
    for (const mounted of [undefined, null, {}, { db: { query: "invalid" } }])
      await expect(
        authServer.createMountedConnectorPairingRevocation(() => mounted).revokePairing(binding),
      ).rejects.toThrow("Connector authentication is unavailable.");
    const query = vi.fn<PgQueryable["query"]>();
    await expect(
      authServer
        .createMountedConnectorPairingRevocation(() => ({ db: { query } }))
        .revokePairing({ ...binding, pairingId: "" }),
    ).rejects.toMatchObject({ code: "invalid-request" });
    expect(query).not.toHaveBeenCalled();
  });
});
