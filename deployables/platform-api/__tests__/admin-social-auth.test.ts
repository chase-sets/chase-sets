import { contextManifest as authManifest, module as authModule } from "@chase-sets/auth";
import { createAuthBootstrapContext } from "@chase-sets/auth-context";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { PgTransactionalPool, PostgresEventStore } from "@chase-sets/event-core-postgres";
import { CHASE_SETS_TRUST_FORWARDED_HEADERS_ENV } from "@chase-sets/platform-runtime/http";
import { createId, type AccountId, type UserId } from "@chase-sets/primitives/typed-ids";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildPlatformApiApp } from "../src/app";

const USER = "usr_synthetic_workspace";
const WORKSPACE = "workspace.synthetic.test";
const DESTINATION = "/support/platform-feedback?status=open";
const CALLBACK = "/api/auth/social/google/callback";
const ADMIN_START = "/api/auth/admin/social/google/start";
const PILOT_ADMIN_START = "/api/auth/admin/pilot/social/google/start";
const ADMIN_SESSION = "/api/auth/admin/session";
const SESSION = "/api/auth/session";

const storesByPool = vi.hoisted(() => new WeakMap<PgTransactionalPool, PostgresEventStore>());
vi.mock("@chase-sets/event-core-postgres", async (original) => {
  const actual = await original<typeof import("@chase-sets/event-core-postgres")>();
  return {
    ...actual,
    createPostgresEventStore: (options: Parameters<typeof actual.createPostgresEventStore>[0]) =>
      storesByPool.get(options.pool) ?? actual.createPostgresEventStore(options),
  };
});

const identity = vi.hoisted(() => ({
  readContactProof: vi.fn(),
  resolveSocialLoginSubject: vi.fn(),
  createPersonalIdentity: vi.fn(),
  linkSocialLogin: vi.fn(),
  verifyEmailContactMethod: vi.fn(),
}));
vi.mock("@chase-sets/identity/server", async (original) => ({
  ...(await original<typeof import("@chase-sets/identity/server")>()),
  createIdentityAuthRequestClient: () => identity,
}));

beforeEach(() => {
  identity.readContactProof.mockResolvedValue({ proven: true, contactMethods: [] });
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

type Membership = { accountId: string; roleKey: string; status?: string };
type Continuation = { expires_at: string; consumed_at: string | null };

function fixture(initial: Membership[], hostedDomain = WORKSPACE) {
  vi.stubEnv("OBSERVABILITY_ENABLED", "false");
  const memberships = [...initial];
  const tokens = new Map<string, { session_id: string; token_hash: string; expires_at: string }>();
  const states = new Map<
    string,
    Continuation & { provider_name: string; journey: string; return_to: string; admin_destination: unknown }
  >();
  const selections = new Map<
    string,
    Continuation & { user_id: string; authentication_method: string; admin_destination: unknown }
  >();
  const { eventStore, allEvents } = createInMemoryEventStore();
  let userStatus = "active";
  let serial = 0;
  const db = {
    query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
      const [a, b, c, d, e] = values as string[];
      const destination = values[5];
      const consume = (row: Continuation) => (row.consumed_at = new Date().toISOString());
      if (sql.includes("SELECT store_id, incarnation FROM event_configuration_store_identity")) {
        return { rows: [{ store_id: "auth", incarnation: "synthetic-auth-store" }] };
      }
      if (sql === "SELECT clock_timestamp()::text AS now") return { rows: [{ now: new Date().toISOString() }] };
      // The fixture holds no configuration consumers. Event rows live in the in-memory port.
      if (
        ["BEGIN ISOLATION LEVEL READ COMMITTED", "COMMIT", "ROLLBACK", "SAVEPOINT auth_session_work"].includes(sql) ||
        sql.startsWith("INSERT INTO event_configuration_store_identity") ||
        sql.startsWith("SELECT pg_advisory_xact_lock(hashtextextended('configuration_epoch:'") ||
        // One request at a time here, so the User's credential lock is free.
        sql.startsWith("SELECT pg_advisory_xact_lock(hashtextextended($1") ||
        sql.startsWith("SELECT stream_id FROM event_store_streams WHERE stream_id")
      ) {
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO identity_social_login_states")) {
        states.set(a, {
          provider_name: b,
          journey: c,
          return_to: d,
          expires_at: e,
          consumed_at: null,
          admin_destination: destination,
        });
      } else if (sql.includes("UPDATE identity_social_login_states")) {
        const row = states.get(a);
        if (row && row.provider_name === b && !row.consumed_at && Date.parse(row.expires_at) > Date.now()) {
          consume(row);
          return { rows: [row] };
        }
      } else if (sql.includes("INSERT INTO identity_account_selection_tokens")) {
        selections.set(d, {
          user_id: b,
          authentication_method: c,
          expires_at: e,
          consumed_at: null,
          admin_destination: destination,
        });
      } else if (sql.includes("identity_account_selection_tokens")) {
        const row = selections.get(a);
        if (row && !row.consumed_at && Date.parse(row.expires_at) > Date.now()) {
          if (sql.startsWith("UPDATE")) consume(row);
          return { rows: [row] };
        }
      } else if (sql.includes("INSERT INTO identity_session_tokens")) {
        tokens.set(b, { session_id: a, token_hash: b, expires_at: c });
      } else if (sql.includes("FROM identity_session_tokens")) {
        const row = tokens.get(a);
        return { rows: row ? [row] : [] };
      } else if (sql.includes("FROM auth_identity_user_memberships")) {
        return {
          rows: memberships
            .filter((m) => (!m.status || m.status === "active") && (!b || m.accountId === b))
            .map((m) => ({
              membership_id: `mem_${m.accountId}`,
              account_id: m.accountId,
              account_name: m.accountId,
              role_key: m.roleKey,
              status: m.status ?? "active",
              // Presentation grants are not authority for an admin destination.
              role_permissions: ["platform-feedback.view"],
            })),
        };
      } else if (sql.includes("FROM auth_identity_users") && sql.includes("status <> 'active'")) {
        return { rows: userStatus === "active" ? [] : [{}] };
      } else if (sql.includes("FROM auth_identity_user_emails") || sql.includes("FROM auth_identity_users")) {
        return { rows: [{ user_id: USER, status: userStatus }] };
      } else if (
        sql.includes("FROM auth_identity_memberships") ||
        sql.includes("FROM auth_identity_account_capabilities") ||
        sql.includes("FROM auth_first_contact_proofs")
      ) {
        return { rows: [] };
      } else if (!sql.includes("FROM identity_sessions")) {
        throw new Error(`Unexpected Auth fixture query: ${sql}`);
      }
      return { rows: [] };
    }),
  };
  const providers = (["google", "facebook"] as const).map((providerName) => ({
    providerName,
    createAuthorizationUrl: vi.fn(({ state }: { state: string }) => `https://oauth.synthetic.test/?state=${state}`),
    exchangeCallback: vi.fn(async () => ({
      providerName,
      providerSubject: `${providerName}-synthetic`,
      email: "operator@synthetic.test",
      emailVerified: true,
      hostedDomain,
      displayName: null,
    })),
  }));
  identity.resolveSocialLoginSubject.mockResolvedValue({ status: "unclaimed" });
  const pool = {
    query: db.query,
    connect: async () => ({ query: db.query, release() {} }),
  } as unknown as PgTransactionalPool;
  storesByPool.set(pool, {
    ...eventStore,
    appendToStreamInTransaction: (_db, input) => eventStore.appendToStream(input),
    appendToStreamsInTransaction: (_db, inputs) => eventStore.appendToStreams!(inputs),
    readStreamInTransaction: (_db, input) => eventStore.readStream(input),
  });
  const services = authModule.createServices!(pool, {
    socialLoginProviders: providers,
    adminGoogleWorkspaceSso: { allowedHostedDomains: [WORKSPACE] },
  });
  const auth = {
    ...services,
    auth: {
      ...services.auth,
      issueOpaqueToken: (prefix: string) => `${prefix}_synthetic_${++serial}`,
      hashSecret: (value: string) => `hashed:${value}`,
    },
  };
  const app = buildPlatformApiApp(
    {
      mountedContexts: [
        {
          contextName: "auth",
          mountRole: "active",
          module: authModule,
          services: auth,
          pool: auth.pool,
          projectionHandlerSets: [],
        },
      ],
      mountedModules: [{ module: authModule, services: auth }],
      services: { auth, identity: {} },
      projectionGroups: authManifest.projectionGroups.map(({ projectionName, ownedTables }) => ({
        targetContextName: "auth",
        projectionName,
        ownedTables,
        subscriptionRunners: [],
      })),
      subscriptionRunners: [],
    } as never,
    { internalAuthSecret: "synthetic-internal-auth" },
  );

  return {
    app,
    auth,
    providers,
    states,
    selections,
    memberships,
    tokens,
    allEvents,
    suspendUser: () => {
      userStatus = "suspended";
    },
  };
}

type Fixture = ReturnType<typeof fixture>;
const admin = (accountId: string) => ({ accountId, roleKey: "platform-admin" });
const seller = (accountId: string) => ({ accountId, roleKey: "owner" });

function cookieValue(response: Response, name: string) {
  return response.headers
    .getSetCookie()
    .map((header) => header.split(";")[0]!)
    .find((pair) => pair.startsWith(`${name}=`) && pair.length > name.length + 1)
    ?.slice(name.length + 1);
}

function requestSession(f: Fixture, path: string, token?: string) {
  return f.app.request(path, { headers: token ? { cookie: `chase_sets_session=${token}` } : {} });
}

function selection(
  f: Fixture,
  operation: "resolve" | "complete",
  selectionToken: string | undefined,
  accountId?: string,
) {
  expect(selectionToken).toBeDefined();
  return f.app.request(`/api/auth/account-selection/${operation}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      selectionToken,
      accountId,
      returnTo: "/access",
      roleKey: "platform-admin",
      accountScope: "all",
    }),
  });
}

async function social(
  f: Fixture,
  start = ADMIN_START,
  returnTo = DESTINATION,
  origin = "https://admin.synthetic.test",
  headers?: HeadersInit,
) {
  const url = new URL(start, origin);
  url.searchParams.set("returnTo", returnTo);
  const response = await f.app.request(url, { headers });
  expect(response.status).toBe(302);
  const state = new URL(response.headers.get("Location")!).searchParams.get("state");
  const callback = new URL(start.includes("facebook") ? CALLBACK.replace("google", "facebook") : CALLBACK, origin);
  callback.searchParams.set("state", state!);
  callback.searchParams.set("code", "synthetic-code");
  callback.searchParams.set("returnTo", "/access");
  callback.searchParams.set("journey", "link");
  return f.app.request(callback, { headers });
}

function expectNoStart(f: Fixture) {
  expect(f.allEvents).toEqual([]);
  expect(f.tokens.size).toBe(0);
}

describe("mounted admin social authentication", () => {
  it.each(["admin.staging.chasesets.com", "admin-corten.staging.chasesets.com"])(
    "preserves the configured ingress callback on %s and uses the bound direct destination",
    async (host) => {
      vi.stubEnv(CHASE_SETS_TRUST_FORWARDED_HEADERS_ENV, "true");
      const f = fixture([admin("acc_direct"), seller("acc_seller")]);
      const response = await social(
        f,
        `${ADMIN_START}?journey=registration`,
        DESTINATION,
        "http://platform-api.internal",
        {
          "x-forwarded-host": host,
          "x-forwarded-proto": "https",
        },
      );

      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe(DESTINATION);
      expect(f.providers[0]!.createAuthorizationUrl).toHaveBeenCalledWith(
        expect.objectContaining({
          hostedDomain: WORKSPACE,
          redirectUri: `https://${host}${CALLBACK}`,
        }),
      );
      expect(f.providers[0]!.exchangeCallback).toHaveBeenCalledWith({
        code: "synthetic-code",
        redirectUri: `https://${host}${CALLBACK}`,
      });
      expect(f.allEvents).toEqual([
        expect.objectContaining({
          eventType: "auth.session.started",
          payload: expect.objectContaining({ adminWorkspaceSso: true }),
        }),
      ]);
      const token = cookieValue(response, "chase_sets_session");
      const session = await requestSession(f, ADMIN_SESSION, token);
      expect(session.status).toBe(200);
      expect(session.headers.get("Cache-Control")).toBe("no-store");
      const body = await session.json();
      expect(body).toMatchObject({ actor: { userId: USER, accountId: "acc_direct" } });
      expect(body.actor).not.toHaveProperty("adminWorkspaceSso");
      await expect((await requestSession(f, SESSION, token)).json()).resolves.toEqual(body);
      f.memberships[0]!.status = "suspended";
      expect((await requestSession(f, ADMIN_SESSION, token)).status).toBe(401);
    },
  );

  it("offers only eligible memberships and completes to the same destination as direct sign-in", async () => {
    const f = fixture([admin("acc_first"), seller("acc_seller"), admin("acc_selected")]);
    const response = await social(f);
    expect(response.headers.get("Location")).toBe(`/access/account-select?returnTo=${encodeURIComponent(DESTINATION)}`);
    expect(cookieValue(response, "chase_sets_session")).toBeUndefined();
    expectNoStart(f);
    const selectionToken = cookieValue(response, "chase_sets_account_selection");
    const choices = await selection(f, "resolve", selectionToken);
    expect(choices.status).toBe(200);
    expect((await choices.json()).memberships.map((m: { accountId: string }) => m.accountId)).toEqual([
      "acc_first",
      "acc_selected",
    ]);
    const completion = await selection(f, "complete", selectionToken, "acc_selected");
    expect(completion.status).toBe(200);
    const body = await completion.json();
    expect(body).toMatchObject({
      type: "session-started",
      returnTo: DESTINATION,
      session: { account_id: "acc_selected", available_account_ids: ["acc_first", "acc_selected"] },
    });
    expect(body.session).not.toHaveProperty("adminWorkspaceSso");
    expect((await requestSession(f, ADMIN_SESSION, body.sessionToken)).status).toBe(200);
    expect((await selection(f, "complete", selectionToken, "acc_first")).status).toBe(401);
  });

  it.each([
    "/catalog/integrations/evidence/obs_synthetic?unitKey=pokemon",
    "/catalog/integrations/import-preview?unitKey=pokemon",
    "/catalog/scopes/attention/review?item=scope_synthetic&direction=next",
    "/catalog/blueprints/bp_synthetic/field-rules",
    "/catalog/blueprints/bp_synthetic/dimension-rules",
    "/catalog/blueprints/bp_synthetic/product-resolution-rules",
    "/catalog/catalog-items/itm_synthetic/publish",
    "/catalog/catalog-items/itm_synthetic/fields",
    "/catalog/catalog-items/itm_synthetic/contents",
    "/catalog/dimensions/dim_synthetic/options/opt_synthetic",
    "/catalog/reference-records/rec_synthetic/edit",
    "/support/customer-feedback/attention?caseId=fbcase_synthetic",
  ])("binds the pilot destination %s before either kind of session issuance", async (path) => {
    const direct = fixture([admin("acc_first")]);
    const directResponse = await social(direct, PILOT_ADMIN_START, path);
    expect(directResponse.headers.get("Location")).toBe(path);
    expect(directResponse.headers.get("X-Auth-Admin-Pilot-Workspace")).toBe("1");
    expect(directResponse.headers.get("Cache-Control")).toBe("no-store");
    expect(cookieValue(directResponse, "chase_sets_session")).toBeDefined();

    const selected = fixture([admin("acc_first"), admin("acc_second")]);
    const selectResponse = await social(selected, PILOT_ADMIN_START, path);
    expect(selectResponse.headers.get("Location")).toBe(`/access/account-select?returnTo=${encodeURIComponent(path)}`);
    expect(selectResponse.headers.get("X-Auth-Admin-Pilot-Workspace")).toBe("1");
    expectNoStart(selected);
    const token = cookieValue(selectResponse, "chase_sets_account_selection");
    const completed = await selection(selected, "complete", token, "acc_second");
    expect(completed.status).toBe(200);
    expect(await completed.json()).toMatchObject({ returnTo: path, session: { account_id: "acc_second" } });
  });

  it.each([
    [ADMIN_START, "/access/sign-in", null],
    [PILOT_ADMIN_START, "/access/sign-in", "1"],
    ["/api/auth/social/google/start?journey=admin", "/sign-in", null],
    ["/api/auth/social/google/start", "/sign-in", null],
  ])("returns cancellation from %s to its own sign-in page", async (start, signIn, marker) => {
    const f = fixture([admin("acc_admin")]);
    const authorize = await f.app.request(start);
    expect(authorize.status).toBe(302);
    const state = new URL(authorize.headers.get("Location")!).searchParams.get("state");
    expect(state).toBeTruthy();
    const callback = `${CALLBACK}?error=access_denied&state=${encodeURIComponent(state!)}`;
    const response = await f.app.request(callback);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`${signIn}?socialLoginError=invalid_state`);
    expect(response.headers.get("X-Auth-Admin-Pilot-Workspace")).toBe(marker);
    expect(response.headers.getSetCookie()).toEqual([]);
    const replay = await f.app.request(callback);
    expect(replay.headers.get("Location")).toBe("/sign-in?socialLoginError=invalid_state");
    expect(replay.headers.get("X-Auth-Admin-Pilot-Workspace")).toBeNull();
    expect(replay.headers.getSetCookie()).toEqual([]);
    expect(f.providers[0]!.exchangeCallback).not.toHaveBeenCalled();
    expectNoStart(f);
  });

  it("marks a consumed pilot refusal without issuing any cookies or redirecting to the requested path", async () => {
    const f = fixture([admin("acc_admin")], "unapproved.synthetic.test");
    const response = await social(f, PILOT_ADMIN_START, "/catalog/integrations/import-preview");
    expect(response.headers.get("Location")).toBe("/access/sign-in?socialLoginError=workspace_domain_required");
    expect(response.headers.get("X-Auth-Admin-Pilot-Workspace")).toBe("1");
    expect(response.headers.getSetCookie()).toEqual([]);
    expectNoStart(f);
  });

  it("does not mark the web admin journey or an invalid state, even on a pilot host", async () => {
    const f = fixture([admin("acc_admin")]);
    const forged = { "X-Auth-Admin-Pilot-Workspace": "1" };
    const web = await social(f, ADMIN_START, DESTINATION, "https://admin-corten.synthetic.test", forged);
    expect(web.headers.get("Location")).toBe(DESTINATION);
    expect(web.headers.get("X-Auth-Admin-Pilot-Workspace")).toBeNull();
    const invalid = await f.app.request(`${CALLBACK}?state=not-issued&code=synthetic-code`, { headers: forged });
    expect(invalid.headers.get("Location")).toBe("/sign-in?socialLoginError=invalid_state");
    expect(invalid.headers.get("X-Auth-Admin-Pilot-Workspace")).toBeNull();
    expect(invalid.headers.getSetCookie()).toEqual([]);
  });

  it.each([
    [PILOT_ADMIN_START, "/catalog/integrations/observation-evidence/obs_synthetic"],
    [`${ADMIN_START}?surface=pilot`, "/catalog/integrations/evidence/obs_synthetic"],
    [ADMIN_START, "/catalog/scopes/attention/review?item=scope_synthetic"],
    [PILOT_ADMIN_START, "/unknown"],
    [PILOT_ADMIN_START, "//untrusted.synthetic.test/catalog"],
    [PILOT_ADMIN_START, "/catalog/fields/live"],
    [PILOT_ADMIN_START, "/catalog/dimensions/dim_synthetic/options/order"],
    [PILOT_ADMIN_START, "/catalog/dimensions/dim_synthetic/options/%6Frder"],
    [PILOT_ADMIN_START, "/support/platform-feedback/export?format=csv"],
    [PILOT_ADMIN_START, "/catalog#fragment"],
    [PILOT_ADMIN_START, "/support/customer-feedback/attention?caseId=%ZZ"],
    [PILOT_ADMIN_START, "/support/customer-feedback/attention?caseId=%0a"],
    [PILOT_ADMIN_START, "/catalog/fields/field%2Fsynthetic"],
    [PILOT_ADMIN_START, "/catalog/fields/%2e%2e"],
  ])("uses the guarded root before issuing for a foreign or unsafe destination (%s, %s)", async (start, path) => {
    const direct = fixture([admin("acc_first")]);
    const directResponse = await social(direct, start, path);
    expect(directResponse.headers.get("Location")).toBe("/");
    expect(cookieValue(directResponse, "chase_sets_session")).toBeDefined();

    const allowed = fixture([admin("acc_first"), admin("acc_second")]);
    const response = await social(allowed, start, path);
    expect(response.headers.get("Location")).toBe("/access/account-select?returnTo=%2F");
    const token = cookieValue(response, "chase_sets_account_selection");
    const completed = await selection(allowed, "complete", token, "acc_second");
    expect(completed.status).toBe(200);
    expect(await completed.json()).toMatchObject({ returnTo: "/" });

    const denied = fixture([seller("acc_seller")]);
    const refused = await social(denied, start, path);
    expect(refused.headers.get("Location")).toBe("/access/sign-in?socialLoginError=admin_permission_required");
    expect(cookieValue(refused, "chase_sets_session")).toBeUndefined();
    expect(cookieValue(refused, "chase_sets_account_selection")).toBeUndefined();
    expectNoStart(denied);
    expect(denied.selections.size).toBe(0);
  });

  it.each(["ineligible", "deactivated", "demoted", "suspended user", "missing account"])(
    "issues nothing when completing selection with %s authority",
    async (scenario) => {
      const f = fixture([admin("acc_first"), admin("acc_selected"), seller("acc_seller")]);
      const response = await social(f);
      const token = cookieValue(response, "chase_sets_account_selection");
      expect((await selection(f, "resolve", token)).status).toBe(200);
      if (scenario === "deactivated") f.memberships[1]!.status = "suspended";
      if (scenario === "demoted") f.memberships[1]!.roleKey = "owner";
      if (scenario === "suspended user") f.suspendUser();
      const accountId =
        scenario === "missing account" ? undefined : scenario === "ineligible" ? "acc_seller" : "acc_selected";
      const denied = await selection(f, "complete", token, accountId);
      expect(denied.status).toBe(403);
      expect(await denied.json()).not.toHaveProperty("sessionToken");
      expectNoStart(f);
    },
  );

  it.each([DESTINATION, "/support/reference-lookup", "/support/requests/not/a/route", "/unknown", "/"])(
    "does not link or issue to a seller for the guarded destination %s",
    async (returnTo) => {
      const f = fixture([seller("acc_seller"), seller("acc_second_seller")]);
      const response = await social(f, ADMIN_START, returnTo);
      expect(response.headers.get("Location")).toBe("/access/sign-in?socialLoginError=admin_permission_required");
      expect(identity.linkSocialLogin).not.toHaveBeenCalled();
      expect(f.selections.size).toBe(0);
      expectNoStart(f);
    },
  );

  it.each(["/support/reference-lookup", "/support/requests"])("keeps %s platform-only", async (path) => {
    const f = fixture([seller("acc_seller"), admin("acc_platform")]);
    const response = await social(f, ADMIN_START, path);
    expect(response.headers.get("Location")).toBe(path);
    expect(cookieValue(response, "chase_sets_account_selection")).toBeUndefined();
    expect(
      (await (await requestSession(f, ADMIN_SESSION, cookieValue(response, "chase_sets_session"))).json()).actor,
    ).toMatchObject({ accountId: "acc_platform" });

    const scoped = fixture([seller("acc_seller")]);
    expect((await social(scoped, ADMIN_START, path)).headers.get("Location")).toBe(
      "/access/sign-in?socialLoginError=admin_permission_required",
    );
    expectNoStart(scoped);
  });

  it("allows a scoped seller on the existing membership route and lands unrecognized paths on guarded root", async () => {
    const scoped = fixture([seller("acc_seller")]);
    const path = "/access/memberships/mem_synthetic";
    expect((await social(scoped, ADMIN_START, path)).headers.get("Location")).toBe(path);
    const root = fixture([admin("acc_admin"), seller("acc_seller")]);
    expect((await social(root, ADMIN_START, "/catalog/unknown/child")).headers.get("Location")).toBe("/");
  });

  it("rejects a non-Workspace profile before linking, even with an eligible membership", async () => {
    const f = fixture([admin("acc_admin")], "unapproved.synthetic.test");
    expect((await social(f)).headers.get("Location")).toBe(
      "/access/sign-in?socialLoginError=workspace_domain_required",
    );
    expect(identity.linkSocialLogin).not.toHaveBeenCalled();
    expectNoStart(f);
  });

  it.each([USER, "usr_other_synthetic"])(
    "requires the Workspace email and linked subject to agree (%s)",
    async (userId) => {
      const f = fixture([admin("acc_admin")]);
      identity.resolveSocialLoginSubject.mockResolvedValueOnce({ status: "owned", userId });
      const response = await social(f);
      expect(identity.linkSocialLogin).not.toHaveBeenCalled();
      if (userId === USER) {
        expect(response.headers.get("Location")).toBe(DESTINATION);
        expect((await requestSession(f, ADMIN_SESSION, cookieValue(response, "chase_sets_session"))).status).toBe(200);
      } else {
        expect(response.headers.get("Location")).toBe("/access/sign-in?socialLoginError=provider_already_linked");
        expectNoStart(f);
      }
    },
  );

  it("rechecks direct issuance after the eligibility check that allows linking", async () => {
    const f = fixture([admin("acc_admin")]);
    identity.linkSocialLogin.mockImplementationOnce(async () => {
      f.memberships[0]!.roleKey = "owner";
    });
    const response = await social(f);
    expect(identity.linkSocialLogin).toHaveBeenCalledOnce();
    expect(response.headers.get("Location")).toBe("/access/sign-in?socialLoginError=admin_permission_required");
    expectNoStart(f);
  });

  it.each(["google", "facebook"])(
    "keeps generic %s and its callback ordinary, even on an admin host",
    async (provider) => {
      const f = fixture([admin("acc_admin")]);
      const response = await social(
        f,
        `/api/auth/social/${provider}/start?surface=pilot`,
        "/account/orders",
        undefined,
        {
          "X-Auth-Admin-Pilot-Workspace": "1",
        },
      );
      expect(response.headers.get("Location")).toBe("/account/orders");
      expect(response.headers.get("X-Auth-Admin-Pilot-Workspace")).toBeNull();
      expect(f.providers.find((p) => p.providerName === provider)!.createAuthorizationUrl).toHaveBeenCalledWith(
        expect.objectContaining({ hostedDomain: undefined }),
      );
      const token = cookieValue(response, "chase_sets_session");
      expect((await requestSession(f, SESSION, token)).status).toBe(200);
      expect((await requestSession(f, ADMIN_SESSION, token)).status).toBe(401);
      expect(f.allEvents[0]?.payload).not.toHaveProperty("adminWorkspaceSso");
    },
  );

  it("keeps Marketplace selection unfiltered and leaves its browser return path contract unchanged", async () => {
    const f = fixture([admin("acc_admin"), seller("acc_seller")]);
    const response = await social(f, "/api/auth/social/google/start", "/account/orders");
    expect(response.headers.get("Location")).toBe("/account/select?returnTo=%2Faccount%2Forders");
    const token = cookieValue(response, "chase_sets_account_selection");
    const choices = await selection(f, "resolve", token);
    expect((await choices.json()).memberships.map((m: { accountId: string }) => m.accountId)).toEqual([
      "acc_admin",
      "acc_seller",
    ]);
    const completion = await selection(f, "complete", token, "acc_seller");
    expect(completion.status).toBe(200);
    const body = await completion.json();
    expect(body).not.toHaveProperty("returnTo");
    expect((await requestSession(f, SESSION, body.sessionToken)).status).toBe(200);
    expect((await requestSession(f, ADMIN_SESSION, body.sessionToken)).status).toBe(401);
  });

  it("supports the deployed admin clients' direct Google flow without granting fixed-route proof", async () => {
    const f = fixture([admin("acc_admin")]);
    const path = "/support/platform-feedback?filter=synthetic";
    const start = "/api/auth/social/google/start?journey=admin&surface=pilot";
    const response = await social(f, start, path);
    expect(response.headers.get("Location")).toBe(path);
    expect(response.headers.get("X-Auth-Admin-Pilot-Workspace")).toBeNull();
    expect(f.providers[0]!.createAuthorizationUrl).toHaveBeenCalledWith(
      expect.objectContaining({ hostedDomain: WORKSPACE, redirectUri: `https://admin.synthetic.test${CALLBACK}` }),
    );
    const token = cookieValue(response, "chase_sets_session");
    expect((await requestSession(f, SESSION, token)).status).toBe(200);
    expect((await requestSession(f, ADMIN_SESSION, token)).status).toBe(401);
    expect(f.allEvents[0]?.payload).not.toHaveProperty("adminWorkspaceSso");
  });

  it("keeps the deployed admin clients' account-selection URL and rechecks the legacy route permission", async () => {
    const start = "/api/auth/social/google/start?journey=admin";
    const path = "/support/platform-feedback?filter=synthetic";
    const f = fixture([admin("acc_first"), seller("acc_seller"), admin("acc_second")]);
    const response = await social(f, start, path);
    expect(response.headers.get("Location")).toBe(`/access/account-select?returnTo=${encodeURIComponent(path)}`);
    expect(response.headers.get("X-Auth-Admin-Pilot-Workspace")).toBeNull();
    const token = cookieValue(response, "chase_sets_account_selection");
    const choices = await selection(f, "resolve", token);
    expect((await choices.json()).memberships.map((m: { accountId: string }) => m.accountId)).toEqual([
      "acc_first",
      "acc_second",
    ]);
    expectNoStart(f);
    const responseBody = await (await selection(f, "complete", token, "acc_second")).json();
    expect(responseBody).toMatchObject({ returnTo: path, session: { account_id: "acc_second" } });
    expect((await requestSession(f, SESSION, responseBody.sessionToken)).status).toBe(200);
    expect((await requestSession(f, ADMIN_SESSION, responseBody.sessionToken)).status).toBe(401);

    const revoked = fixture([admin("acc_first"), admin("acc_second")]);
    const revokedResponse = await social(revoked, start, path);
    const revokedToken = cookieValue(revokedResponse, "chase_sets_account_selection");
    revoked.memberships[1]!.roleKey = "owner";
    expect((await selection(revoked, "complete", revokedToken, "acc_second")).status).toBe(403);
    expectNoStart(revoked);
  });

  it("settles an already-issued incumbent admin callback without relabeling it as fixed-route proof", async () => {
    const f = fixture([admin("acc_admin")]);
    f.states.set("hashed:old", {
      journey: "admin",
      return_to: "/support/platform-feedback",
      provider_name: "google",
      consumed_at: null,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      admin_destination: null,
    });
    const response = await f.app.request(`${CALLBACK}?state=old&code=synthetic-code`);
    expect(response.headers.get("Location")).toBe("/support/platform-feedback");
    expect(response.headers.get("X-Auth-Admin-Pilot-Workspace")).toBeNull();
    expect(f.providers[0]!.exchangeCallback).toHaveBeenCalledOnce();
    const token = cookieValue(response, "chase_sets_session");
    expect((await requestSession(f, SESSION, token)).status).toBe(200);
    expect((await requestSession(f, ADMIN_SESSION, token)).status).toBe(401);
  });

  it("can finish a selection issued by the previous API without granting fixed-route proof", async () => {
    const f = fixture([admin("acc_first"), admin("acc_second")]);
    f.selections.set("hashed:old-selection", {
      user_id: USER,
      authentication_method: "google",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      consumed_at: null,
      admin_destination: null,
    });
    const before = await selection(f, "resolve", "old-selection");
    expect(before.status).toBe(200);
    expect((await before.json()).memberships).toHaveLength(2);
    const response = await selection(f, "complete", "old-selection", "acc_second");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).not.toHaveProperty("returnTo");
    expect((await requestSession(f, SESSION, body.sessionToken)).status).toBe(200);
    expect((await requestSession(f, ADMIN_SESSION, body.sessionToken)).status).toBe(401);
    expect((await selection(f, "complete", "old-selection", "acc_second")).status).toBe(401);
  });

  it.each([
    { surface: "legacy", policy: "root", returnTo: "/" },
    { policy: "catalog", returnTo: "/catalog/unsupported/catalog/deep/path" },
  ])("does not reinterpret a malformed bound receipt as a legacy callback (%j)", async (destination) => {
    const f = fixture([admin("acc_admin")]);
    f.states.set("hashed:invalid", {
      journey: "admin",
      return_to: "/support/platform-feedback",
      provider_name: "google",
      consumed_at: null,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      admin_destination: destination,
    });
    const response = await f.app.request(`${CALLBACK}?state=invalid&code=synthetic-code`);
    expect(response.headers.get("Location")).toBe("/access/sign-in?socialLoginError=invalid_state");
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(f.providers[0]!.exchangeCallback).not.toHaveBeenCalled();
    expectNoStart(f);
  });

  it("retains the incumbent hosted-domain and Google-only restrictions", async () => {
    const f = fixture([admin("acc_admin")], "unapproved.synthetic.test");
    const refused = await social(f, "/api/auth/social/google/start?journey=admin", "/support/platform-feedback");
    expect(refused.headers.get("Location")).toBe("/access/sign-in?socialLoginError=workspace_domain_required");
    expect(refused.headers.getSetCookie()).toEqual([]);
    expect(refused.headers.get("X-Auth-Admin-Pilot-Workspace")).toBeNull();
    const wrongProvider = await f.app.request("/api/auth/social/facebook/start?journey=admin");
    expect(wrongProvider.status).toBe(404);
    expect(f.providers[1]!.createAuthorizationUrl).not.toHaveBeenCalled();
    expectNoStart(f);
  });

  it.each(["password", "sms-code", "passkey", "magic-link", "google"] as const)(
    "reads existing %s sessions without retroactively adding Workspace proof",
    async (authenticationMethod) => {
      const f = fixture([admin("acc_admin")]);
      const sessionId = createId("ses");
      const accountId = "acc_admin" as AccountId;
      const expiresAt = new Date(Date.now() + 60_000).toISOString();
      await f.auth.sessions.commandHandler({
        streamId: `auth.session-${sessionId}`,
        command: {
          type: "StartSession",
          sessionId,
          userId: USER as UserId,
          accountId,
          availableAccountIds: [accountId],
          authenticationMethod,
          expiresAt,
        },
        context: createAuthBootstrapContext(f.auth),
      });
      const token = "fixture-existing-token";
      const tokenHash = f.auth.auth.hashSecret(token);
      f.tokens.set(tokenHash, { session_id: sessionId, token_hash: tokenHash, expires_at: expiresAt });
      expect((await requestSession(f, SESSION, token)).status).toBe(200);
      expect((await requestSession(f, ADMIN_SESSION, token)).status).toBe(
        authenticationMethod === "google" ? 401 : 200,
      );
    },
  );
});
