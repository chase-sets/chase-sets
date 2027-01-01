import {
  createAccountUserTestActor,
  createAnonymousTestActor,
  createInternalSystemTestActor,
  createTestApp,
  createTestEventStoreContext,
  useMockReset,
} from "@chase-sets/bounded-context-runtime/test-support";
import {
  CHASE_SETS_TRUST_FORWARDED_HEADERS_ENV,
  PLATFORM_INTERNAL_AUTH_HEADER,
  resolvePlatformInternalAuthSecret,
  resolveRequestApiBaseUrl,
} from "@chase-sets/platform-runtime/http";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import {
  AFFIRMED_REGISTRATION_CONSENT_SUBMISSION,
  SERVER_MINTED_REGISTRATION_CONSENT_SUBMISSION,
  withRegistrationConsentResolution,
} from "./registration-consent-test-support";
import { createAuthServicesFake } from "../auth-support/test-support";
import type { AuthServices } from "../runtime-support/services";
import { createSocialSignInProjectionFreshnessWaiter } from "../runtime-support/social-sign-in-projection-freshness";
import { registerSocialLoginRoutes } from "./social-login-routes";
import { socialLoginErrorMessage } from "../route-support/social-login-errors";
import type { AuthApiEnv } from "./support";
import type {
  IdentityServices,
  SignedRegistrationConsentResolution,
  SocialLoginSubjectResolution,
} from "@chase-sets/identity/server";
import { buildIdentityApi } from "../../../identity/api";
import { identityConsentPolicyHref } from "../../../identity/features/consents/domain/consent-bundle";
import {
  SOCIAL_LOGIN_OWNERSHIP_CATCH_UP_STREAM,
  socialLoginLinkKey,
} from "../../../identity/features/users/api/social-login-ownership";
import { activeRegistrationConsentFixture } from "../../../identity/tests/consent-activation-authority-fixtures";
import { createInMemoryEventStore } from "../../../identity/tests/in-memory-event-store";
import {
  SAME_SITE_TEST_ORIGIN,
  UNSAFE_AUTH_PATHS,
  VALID_AUTH_PATHS,
} from "../auth-support/same-site-path.test-support";

const { mockCreateIdentityAuthRequestClient, mockIdentityMutations } = vi.hoisted(() => ({
  mockCreateIdentityAuthRequestClient: vi.fn(),
  mockIdentityMutations: {
    createPersonalIdentity: vi.fn(),
    linkSocialLogin: vi.fn(),
    resolveSocialLoginSubject: vi.fn(),
    verifyEmailContactMethod: vi.fn(),
    readContactProof: vi.fn(),
  },
}));

vi.mock("../auth-support/store", async (original) => ({
  ...(await original<typeof import("../auth-support/store")>()),
  ...(await import("../auth-support/test-support")).signInEvidenceFake,
}));

vi.mock("@chase-sets/identity/server", async () => {
  const actual = await vi.importActual<typeof import("@chase-sets/identity/server")>("@chase-sets/identity/server");
  return {
    ...actual,
    createIdentityAuthRequestClient: (...args: readonly unknown[]) =>
      withRegistrationConsentResolution(mockCreateIdentityAuthRequestClient(...args) ?? {}),
  };
});

function buildApp(
  services: AuthServices,
  actor: ReturnType<typeof createAccountUserTestActor> | null = createAnonymousTestActor(),
) {
  return createTestApp<AuthApiEnv>({
    actor,
    context: createTestEventStoreContext(createInternalSystemTestActor(), {
      tenantId: "ten_test",
      trace: {},
    }),
    routes: (app) => {
      registerSocialLoginRoutes(app, services);
      app.onError(errorHandler);
    },
  });
}

it("rejects raw message and token markers", async () => {
  const marker = "Bearer synthetic-social-token-marker";
  const services = createServices({ existingUser: null });
  const app = buildApp(services);
  const response = await app.request(`/social/tampered/callback?error=${encodeURIComponent(marker)}`);
  const url = new URL(response.headers.get("Location")!, "https://marketplace.test");
  expect(url.searchParams.get("socialLoginError")).toBe("unsupported_provider");
  expect(url.toString()).not.toContain(marker);
  expect([...url.searchParams.keys()]).toEqual(["socialLoginError"]);
});

function createServices(
  options: Readonly<{
    profile?: {
      email: string | null;
      emailVerified: boolean;
      hostedDomain?: string | null;
    };
    providerName?: "google" | "facebook";
    providerFails?: boolean;
    existingUser?: { user_id: string; status: string } | null;
    ownership?: SocialLoginSubjectResolution;
    contactMethods?: readonly { type: string; value: string; verifiedAt: string | null }[];
    memberships?: readonly {
      membershipId: string;
      accountId: string;
      roleKey: string;
      status: string;
      rolePermissions: readonly string[];
    }[];
    accounts?: Readonly<Record<string, string>>;
  }>,
) {
  const states = new Map<
    string,
    {
      state_hash: string;
      provider_name: string;
      journey: string;
      return_to: string;
      expires_at: string;
      consumed_at: string | null;
      admin_destination: unknown;
    }
  >();
  const db = {
    query: vi.fn(async (sql: string, params: readonly unknown[] = []) => {
      if (sql.includes("INSERT INTO identity_social_login_states")) {
        states.set(String(params[0]), {
          state_hash: String(params[0]),
          provider_name: String(params[1]),
          journey: String(params[2]),
          return_to: String(params[3]),
          expires_at: String(params[4]),
          consumed_at: null,
          admin_destination: params[5],
        });
        return { rows: [] };
      }
      if (sql.includes("UPDATE identity_social_login_states")) {
        const state = states.get(String(params[0]));
        if (!state || state.provider_name !== params[1] || state.consumed_at) {
          return { rows: [] };
        }
        state.consumed_at = "2026-05-14T00:00:00.000Z";
        return { rows: [state] };
      }
      if (sql.includes("SELECT account_id FROM auth_identity_accounts")) {
        const accounts =
          options.accounts ??
          Object.fromEntries(
            (options.memberships ?? [{ accountId: "acc_existing" }]).map(({ accountId }) => [accountId, "active"]),
          );
        return {
          rows: (params[0] as readonly string[])
            .filter((accountId) => accounts[accountId] === "active")
            .map((account_id) => ({ account_id })),
        };
      }
      return { rows: [] };
    }),
  };

  mockIdentityMutations.resolveSocialLoginSubject.mockResolvedValue(options.ownership ?? { status: "unclaimed" });
  return createAuthServicesFake({
    db,
    session: {
      session_id: "ses_social",
      user_id: "usr_existing",
      account_id: "acc_existing",
      available_account_ids: ["acc_existing"],
      authentication_method: "google",
    },
    identity: {
      normalizeEmail: vi.fn((value: string) => value.trim().toLowerCase()),
      getUserByEmail: vi.fn(async () => options.existingUser ?? null),
      findPendingInvitationByEmail: vi.fn(async () => null),
      getUser: vi.fn(async (userId: string) => ({
        user_id: userId,
        status: "active",
        ...(options.contactMethods ? { contact_methods: options.contactMethods } : {}),
      })),
      listActiveMembershipsForUser: vi.fn(async () =>
        (
          options.memberships ?? [
            {
              membershipId: "mbr_existing",
              accountId: "acc_existing",
              roleKey: "owner",
              status: "active",
              rolePermissions: [],
            },
          ]
        ).filter(({ accountId }) => !options.accounts || options.accounts[accountId] === "active"),
      ),
    },
    socialLoginProviders: [
      {
        providerName: options.providerName ?? "google",
        createAuthorizationUrl: vi.fn(({ state }) => `https://provider.test/auth?state=${encodeURIComponent(state)}`),
        exchangeCallback: vi.fn(async () => {
          if (options.providerFails) {
            throw new Error("provider failed");
          }

          return {
            providerName: options.providerName ?? "google",
            providerSubject: `${options.providerName ?? "google"}-subject`,
            email: options.profile ? options.profile.email : "buyer@example.com",
            emailVerified: options.profile?.emailVerified ?? true,
            hostedDomain: options.profile?.hostedDomain,
            displayName: "Buyer Example",
          };
        }),
      },
    ],
    adminGoogleWorkspaceSso: {
      allowedHostedDomains: ["chasesets.com"],
    },
  });
}

useMockReset(
  mockCreateIdentityAuthRequestClient,
  mockIdentityMutations.createPersonalIdentity,
  mockIdentityMutations.linkSocialLogin,
  mockIdentityMutations.resolveSocialLoginSubject,
  mockIdentityMutations.verifyEmailContactMethod,
  mockIdentityMutations.readContactProof,
);

beforeEach(() => {
  mockIdentityMutations.readContactProof.mockResolvedValue({ proven: true, contactMethods: [] });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("social login routes", () => {
  it("keeps the incumbent Google Workspace start through the API-first release", async () => {
    const services = createServices({});
    const response = await buildApp(services).request("/social/google/start?journey=admin&returnTo=/catalog");

    expect(response.status).toBe(302);
    expect(services.socialLoginProviders[0]!.createAuthorizationUrl).toHaveBeenCalledWith(
      expect.objectContaining({ hostedDomain: "chasesets.com" }),
    );
  });
  it.each([...UNSAFE_AUTH_PATHS, ...VALID_AUTH_PATHS])(
    "Auth same-site path caller matrix: Social Login %j",
    async (path) => {
      const services = createServices({ existingUser: { user_id: "usr_existing", status: "active" } });
      mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
      const app = buildApp(services);
      const start = await app.request(
        `${SAME_SITE_TEST_ORIGIN}/social/google/start?returnTo=${encodeURIComponent(path)}`,
      );
      expect(start.status).toBe(302);
      const response = await app.request(
        `${SAME_SITE_TEST_ORIGIN}/social/google/callback?state=social_token&code=synthetic-code`,
      );
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe(VALID_AUTH_PATHS.includes(path) ? path : "/account");
      expect(new URL(response.headers.get("Location")!, SAME_SITE_TEST_ORIGIN).origin).toBe(SAME_SITE_TEST_ORIGIN);
    },
  );

  const consentRejections = [
    {
      code: "registration_consent_not_server_minted",
      reason: "absent",
      message: "A server-minted registration consent resolution is required.",
    },
    {
      code: "registration_consent_expired",
      reason: "superseded",
      message: "The registration consent resolution no longer matches the current required bundle.",
    },
    {
      code: "registration_consent_affirmation_required",
      reason: "affirmation-required",
      message: "Registration consent must be affirmed before identity creation.",
    },
  ] as const;
  const conflicts = [
    { code: "registration_operation_consent_disagreement", message: "Consent disagreement." },
    { code: "registration_operation_participant_disagreement", message: "Participant disagreement." },
    { code: "conflict", message: "Conflict." },
    { code: "display_name_already_taken", message: "Display name is already taken." },
  ] as const;

  function identityError(status: number, body: unknown) {
    return Object.assign(new Error("synthetic Identity failure"), { status, body });
  }

  async function callbackWithIdentityError(
    journey: "registration" | "sign-in",
    status: number,
    body: unknown,
    cookie?: string,
  ) {
    const services = createServices({ existingUser: null });
    mockIdentityMutations.createPersonalIdentity.mockRejectedValue(identityError(status, body));
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);
    await app.request(`/social/google/start?journey=${journey}&returnTo=/account`);
    return app.request("/social/google/callback?state=social_token&code=provider-code", {
      headers: cookie ? { cookie } : {},
    });
  }

  it.each([
    ["google", AFFIRMED_REGISTRATION_CONSENT_SUBMISSION],
    ["facebook", SERVER_MINTED_REGISTRATION_CONSENT_SUBMISSION],
    ["magic-link", SERVER_MINTED_REGISTRATION_CONSENT_SUBMISSION],
  ])("uses a kept answer only for the provider it was given for (%s)", async (way, submission) => {
    const kept = encodeURIComponent(
      JSON.stringify({ for: way, attempt: "social_token", submission: AFFIRMED_REGISTRATION_CONSENT_SUBMISSION }),
    );
    const response = await callbackWithIdentityError(
      "registration",
      400,
      { error: consentRejections[1] },
      `chase_sets_registration_consent=${kept}`,
    );
    expect(mockIdentityMutations.createPersonalIdentity).toHaveBeenCalledWith(
      expect.objectContaining({ registrationConsent: submission }),
    );
    expect(response.headers.get("Location")).toBe(
      "/register?socialLoginError=registration_consent_unavailable&returnTo=%2Faccount",
    );
    expect(response.headers.getSetCookie()).toEqual([
      expect.stringMatching(/^chase_sets_registration_consent=;.*Max-Age=0/),
    ]);
  });

  it.each(["google", "facebook"] as const)(
    "never uses an earlier %s agreement on a shared browser",
    async (providerName) => {
      const app = buildApp(createServices({ existingUser: null, providerName }));
      mockIdentityMutations.createPersonalIdentity.mockRejectedValue(
        identityError(400, { error: consentRejections[1] }),
      );
      mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
      const prior = encodeURIComponent(
        JSON.stringify({
          for: providerName,
          attempt: "someone_else",
          submission: AFFIRMED_REGISTRATION_CONSENT_SUBMISSION,
        }),
      );
      const headers = { cookie: `chase_sets_registration_consent=${prior}` };
      const start = await app.request(`/social/${providerName}/start?journey=registration`, { headers });
      await app.request(`/social/${providerName}/callback?state=social_token&code=provider-code`, { headers });
      expect(mockIdentityMutations.createPersonalIdentity).toHaveBeenCalledWith(
        expect.objectContaining({ registrationConsent: SERVER_MINTED_REGISTRATION_CONSENT_SUBMISSION }),
      );
      expect(start.headers.getSetCookie()).toEqual([
        expect.stringMatching(/^chase_sets_registration_consent=;.*Max-Age=0/),
      ]);
    },
  );

  it.each(["registration", "sign-in"] as const)(
    "goes to the registration page, which shows the terms, for every recognized rejection of a %s",
    async (journey) => {
      for (const rejection of consentRejections) {
        const response = await callbackWithIdentityError(journey, 400, { error: rejection });
        expect(response.status).toBe(302);
        expect(await response.text()).toBe("");
        expect(response.headers.get("X-Remix-Reload-Document")).toBe("true");
        const location = new URL(response.headers.get("Location")!, "https://marketplace.test");
        expect(response.headers.get("Location")).toBe(
          "/register?socialLoginError=registration_consent_unavailable&returnTo=%2Faccount",
        );
        expect(location.searchParams.get("socialLoginError")).toBe("registration_consent_unavailable");
        expect(socialLoginErrorMessage(location.searchParams.get("socialLoginError"))).toBe(
          "Account creation is unavailable right now. Try again in a moment.",
        );
      }
    },
  );

  it.each(["registration", "sign-in"] as const)(
    "uses the %s display-name fallback for every listed conflict",
    async (journey) => {
      for (const conflict of conflicts) {
        const response = await callbackWithIdentityError(journey, 409, { error: conflict });
        expect(response.status).toBe(302);
        expect(await response.text()).toBe("");
        expect(response.headers.get("X-Remix-Reload-Document")).toBe("true");
        const location = new URL(response.headers.get("Location")!, "https://marketplace.test");
        expect(response.headers.get("Location")).toBe(
          `${journey === "registration" ? "/register" : "/sign-in"}?socialLoginError=identity_conflict`,
        );
        expect(location.pathname).toBe(journey === "registration" ? "/register" : "/sign-in");
        expect(location.searchParams.get("socialLoginError")).toBe("identity_conflict");
        expect(socialLoginErrorMessage(location.searchParams.get("socialLoginError"))).toBe(
          "Display name is already taken.",
        );
      }
    },
  );

  it("starts a provider redirect with a single-use state token", async () => {
    const services = createServices({ existingUser: null });
    const app = buildApp(services);

    const response = await app.request("/social/google/start?journey=registration&returnTo=/account/orders");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("https://provider.test/auth?state=social_token");
    expect(services.db.query).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO identity_social_login_states"),
      expect.arrayContaining(["hashed:social_token", "google", "registration", "/account/orders"]),
    );
  });

  it("requires an authenticated user before starting an account-link journey", async () => {
    const services = createServices({ existingUser: null, providerName: "facebook" });
    const app = buildApp(services);

    const response = await app.request("/social/facebook/start?journey=link&returnTo=/account");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toContain("/sign-in?socialLoginError=");
    expect(services.socialLoginProviders[0]!.createAuthorizationUrl).not.toHaveBeenCalled();
  });

  it("uses the forwarded HTTPS origin for provider callback redirects", async () => {
    vi.stubEnv(CHASE_SETS_TRUST_FORWARDED_HEADERS_ENV, "true");
    const services = createServices({ existingUser: null });
    const app = buildApp(services);

    const response = await app.request("http://internal-app/social/google/start?returnTo=/account", {
      headers: {
        "x-forwarded-host": "admin.staging.chasesets.com",
        "x-forwarded-proto": "https",
      },
    });

    expect(response.status).toBe(302);
    expect(services.socialLoginProviders[0]!.createAuthorizationUrl).toHaveBeenCalledWith(
      expect.objectContaining({
        redirectUri: "https://admin.staging.chasesets.com/api/auth/social/google/callback",
      }),
    );
  });

  it("keeps local development callback redirects on HTTP", async () => {
    const services = createServices({ existingUser: null });
    const app = buildApp(services);

    await app.request("http://localhost:3000/social/google/start?returnTo=/account");

    expect(services.socialLoginProviders[0]!.createAuthorizationUrl).toHaveBeenCalledWith(
      expect.objectContaining({
        redirectUri: "http://localhost:3000/api/auth/social/google/callback",
      }),
    );
  });

  it.each([
    ["behind the ingress", "http://platform-api:3000", { host: "chasesets.com", "x-forwarded-proto": "https" }, true],
    ["in local development", "http://localhost:3000", {}, false],
  ] as const)("marks its cookies for the public address %s", async (_where, origin, headers, secure) => {
    vi.stubEnv("CHASE_SETS_TRUST_FORWARDED_HEADERS", "true");
    const services = createServices({ existingUser: { user_id: "usr_existing", status: "active" } });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);

    await app.request(`${origin}/social/google/start?returnTo=/account`, { headers });
    const response = await app.request(`${origin}/social/google/callback?state=social_token&code=provider-code`, {
      headers,
    });

    const cookies = response.headers.getSetCookie();
    expect(cookies.map((cookie) => cookie.split("=")[0])).toEqual([
      "chase_sets_account_selection",
      "chase_sets_session",
    ]);
    expect(cookies.map((cookie) => cookie.includes("; Secure"))).toEqual([secure, secure]);
  });

  it("links an existing verified-email user and starts a session", async () => {
    const services = createServices({
      existingUser: { user_id: "usr_existing", status: "active" },
    });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);

    await app.request("/social/google/start?returnTo=/account");
    const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/account");
    expect(response.headers.get("X-Remix-Reload-Document")).toBe("true");
    expect(response.headers.getSetCookie().join(";")).toContain("chase_sets_session=session_token");
    expect(mockIdentityMutations.linkSocialLogin).toHaveBeenCalledWith({
      userId: "usr_existing",
      providerName: "google",
      providerSubject: "google-subject",
      email: "buyer@example.com",
      linkedAt: "2026-12-01T00:00:00.000Z",
    });
    expect(mockIdentityMutations.createPersonalIdentity).not.toHaveBeenCalled();
  });

  it("uses the forwarded HTTPS origin when exchanging provider callbacks", async () => {
    vi.stubEnv(CHASE_SETS_TRUST_FORWARDED_HEADERS_ENV, "true");
    const services = createServices({
      existingUser: { user_id: "usr_existing", status: "active" },
    });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);

    await app.request("http://internal-app/social/google/start?returnTo=/account", {
      headers: {
        "x-forwarded-host": "admin.staging.chasesets.com",
        "x-forwarded-proto": "https",
      },
    });
    const response = await app.request(
      "http://internal-app/social/google/callback?state=social_token&code=provider-code",
      {
        headers: {
          "x-forwarded-host": "admin.staging.chasesets.com",
          "x-forwarded-proto": "https",
        },
      },
    );

    expect(response.status).toBe(302);
    expect(services.socialLoginProviders[0]!.exchangeCallback).toHaveBeenCalledWith(
      expect.objectContaining({
        redirectUri: "https://admin.staging.chasesets.com/api/auth/social/google/callback",
      }),
    );
  });

  it("returns to fallback when provider email is missing or unverified", async () => {
    const services = createServices({
      existingUser: null,
      profile: {
        email: null,
        emailVerified: false,
      },
    });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);

    await app.request("/social/google/start");
    const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

    expect(response.status).toBe(302);
    const fallback = new URL(response.headers.get("Location")!, "https://market.test");
    expect(fallback.pathname).toBe("/sign-in");
    expect(fallback.searchParams.get("socialLoginError")).toBeTruthy();
    expect(fallback.searchParams.get("returnTo")).toBeNull();
    expect(mockIdentityMutations.linkSocialLogin).not.toHaveBeenCalled();
    expect(mockIdentityMutations.createPersonalIdentity).not.toHaveBeenCalled();
  });

  it("does not resolve or link an existing user by an unverified provider email", async () => {
    const services = createServices({
      existingUser: { user_id: "usr_existing", status: "active" },
      providerName: "facebook",
      profile: {
        email: "buyer@example.com",
        emailVerified: false,
      },
    });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);

    await app.request("/social/facebook/start");
    const response = await app.request("/social/facebook/callback?state=social_token&code=provider-code");

    expect(response.status).toBe(302);
    const fallback = new URL(response.headers.get("Location")!, "https://market.test");
    expect(fallback.pathname).toBe("/sign-in");
    expect(fallback.searchParams.get("socialLoginError")).toBeTruthy();
    expect(fallback.searchParams.get("returnTo")).toBe(
      "/api/auth/social/facebook/start?journey=link&returnTo=%2Faccount",
    );
    expect(services.identity.getUserByEmail).not.toHaveBeenCalled();
    expect(mockIdentityMutations.linkSocialLogin).not.toHaveBeenCalled();
    expect(mockIdentityMutations.verifyEmailContactMethod).not.toHaveBeenCalled();
    expect(services.sessions.commandHandler).not.toHaveBeenCalled();
  });

  it("authenticates an existing provider-subject link without relinking an unverified email", async () => {
    const services = createServices({
      existingUser: null,
      providerName: "facebook",
      ownership: { status: "owned", userId: "usr_existing" },
      profile: {
        email: "buyer@example.com",
        emailVerified: false,
      },
    });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);

    await app.request("/social/facebook/start?returnTo=/account");
    const response = await app.request("/social/facebook/callback?state=social_token&code=provider-code");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/account");
    expect(response.headers.getSetCookie().join(";")).toContain("chase_sets_session=session_token");
    expect(services.identity.getUserByEmail).not.toHaveBeenCalled();
    expect(mockIdentityMutations.linkSocialLogin).not.toHaveBeenCalled();
    expect(mockIdentityMutations.verifyEmailContactMethod).not.toHaveBeenCalled();
  });

  it.each([
    ["the provider says it is verified", { emailVerified: true, verifiedAt: null }, true],
    ["the provider does not say so", { emailVerified: false, verifiedAt: null }, false],
    ["it is proven already", { emailVerified: true, verifiedAt: "2026-05-14T00:00:00.000Z" }, false],
  ])("marks a linked person's email as proven at sign-in: %s", async (_, state, marks) => {
    const services = createServices({
      ownership: { status: "owned", userId: "usr_linked" },
      profile: { email: "Buyer@Example.com", emailVerified: state.emailVerified },
      contactMethods: [{ type: "email", value: "buyer@example.com", verifiedAt: state.verifiedAt }],
    });
    mockIdentityMutations.verifyEmailContactMethod.mockResolvedValue({ userId: "usr_linked", snapshots: [] });
    mockIdentityMutations.readContactProof.mockResolvedValue({ proven: true, contactMethods: [] });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);

    await app.request("/social/google/start?returnTo=/account");
    const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

    expect(response.headers.get("Location")).toBe("/account");
    expect(mockIdentityMutations.linkSocialLogin).not.toHaveBeenCalled();
    expect(mockIdentityMutations.verifyEmailContactMethod.mock.calls).toEqual(
      marks ? [[{ userId: "usr_linked", email: "buyer@example.com" }]] : [],
    );
  });

  it("leaves a linked person's other addresses alone when the provider's email is not one of theirs", async () => {
    const services = createServices({
      ownership: { status: "owned", userId: "usr_linked" },
      profile: { email: "other@example.com", emailVerified: true },
      contactMethods: [{ type: "email", value: "buyer@example.com", verifiedAt: null }],
    });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);

    await app.request("/social/google/start?returnTo=/account");
    const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

    expect(response.headers.get("Location")).toBe("/account");
    expect(mockIdentityMutations.verifyEmailContactMethod).not.toHaveBeenCalled();
  });

  it("links an unverified provider subject only to the authenticated user", async () => {
    const services = createServices({
      existingUser: null,
      providerName: "facebook",
      profile: {
        email: "buyer@example.com",
        emailVerified: false,
      },
    });
    const actor = createAccountUserTestActor({ userId: "usr_authenticated" });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services, actor);

    await app.request("/social/facebook/start?journey=link&returnTo=/account");
    const response = await app.request("/social/facebook/callback?state=social_token&code=provider-code");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/account");
    expect(services.identity.getUserByEmail).not.toHaveBeenCalled();
    expect(mockIdentityMutations.linkSocialLogin).toHaveBeenCalledWith({
      userId: "usr_authenticated",
      providerName: "facebook",
      providerSubject: "facebook-subject",
      email: "buyer@example.com",
      linkedAt: "2026-12-01T00:00:00.000Z",
    });
    expect(mockIdentityMutations.verifyEmailContactMethod).not.toHaveBeenCalled();
  });

  it("does not move an existing provider-subject link to another authenticated user", async () => {
    const services = createServices({
      existingUser: null,
      providerName: "facebook",
      ownership: { status: "owned", userId: "usr_link_owner" },
      profile: {
        email: "buyer@example.com",
        emailVerified: false,
      },
    });
    const actor = createAccountUserTestActor({ userId: "usr_authenticated" });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services, actor);

    await app.request("/social/facebook/start?journey=link&returnTo=/account");
    const response = await app.request("/social/facebook/callback?state=social_token&code=provider-code");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toContain("/sign-in?socialLoginError=");
    expect(mockIdentityMutations.linkSocialLogin).not.toHaveBeenCalled();
    expect(services.sessions.commandHandler).not.toHaveBeenCalled();
  });

  it.each(["sign-in", "registration"] as const)(
    "signs a claimed subject into its owner on %s from Identity Resolve alone, with no Auth link projection",
    async (journey) => {
      const services = createServices({
        existingUser: { user_id: "usr_email_candidate", status: "active" },
        ownership: { status: "owned", userId: "usr_claim_owner" },
      });
      mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
      const app = buildApp(services);

      await app.request(`/social/google/start?journey=${journey}&returnTo=/account`);
      const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe("/account");
      expect(mockIdentityMutations.resolveSocialLoginSubject).toHaveBeenCalledWith({
        providerName: "google",
        providerSubject: "google-subject",
      });
      expect(services.identity.getUser).toHaveBeenCalledWith("usr_claim_owner");
      expect(services.identity.getUserByEmail).not.toHaveBeenCalled();
      expect(services.sessions.commandHandler).toHaveBeenCalledWith(
        expect.objectContaining({ command: expect.objectContaining({ userId: "usr_claim_owner" }) }),
      );
      expect(mockIdentityMutations.linkSocialLogin).not.toHaveBeenCalled();
      expect(mockIdentityMutations.createPersonalIdentity).not.toHaveBeenCalled();
      expect(vi.mocked(services.db.query).mock.calls.map(([sql]) => String(sql))).not.toEqual(
        expect.arrayContaining([expect.stringContaining("social_login_links")]),
      );
    },
  );

  it("refuses another owner's claimed subject on the link journey with provider_already_linked", async () => {
    const services = createServices({ existingUser: null, ownership: { status: "owned", userId: "usr_claim_owner" } });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services, createAccountUserTestActor({ userId: "usr_authenticated" }));

    await app.request("/social/google/start?journey=link&returnTo=/account");
    const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

    expect(response.headers.get("Location")).toBe("/sign-in?socialLoginError=provider_already_linked");
    expect(mockIdentityMutations.linkSocialLogin).not.toHaveBeenCalled();
    expect(services.sessions.commandHandler).not.toHaveBeenCalled();
  });

  it.each([
    ["sign-in", "/sign-in", null],
    ["registration", "/register", null],
    ["link", "/sign-in", "usr_authenticated"],
    ["admin", "/access/sign-in", null],
  ] as const)(
    "refuses a repair-required subject on %s without creating, linking or signing in",
    async (journey, fallback, actorUserId) => {
      const services = createServices({
        existingUser: { user_id: "usr_email_candidate", status: "active" },
        ownership: { status: "repair-required" },
        profile: { email: "buyer@chasesets.com", emailVerified: true, hostedDomain: "chasesets.com" },
      });
      mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
      const app = buildApp(services, actorUserId ? createAccountUserTestActor({ userId: actorUserId }) : null);

      await app.request(
        journey === "admin"
          ? "/admin/social/google/start"
          : `/social/google/start?journey=${journey}&returnTo=/account`,
      );
      const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

      expect(response.headers.get("Location")).toBe(`${fallback}?socialLoginError=provider_link_repair_required`);
      expect(socialLoginErrorMessage("provider_link_repair_required")).toBe(
        "This social login needs review before it can be used. Use another sign-in method or contact support.",
      );
      expect(services.identity.getUserByEmail).not.toHaveBeenCalled();
      expect(mockIdentityMutations.createPersonalIdentity).not.toHaveBeenCalled();
      expect(mockIdentityMutations.linkSocialLogin).not.toHaveBeenCalled();
      expect(services.sessions.commandHandler).not.toHaveBeenCalled();
    },
  );

  it("maps Identity's link-time repair-required refusal to provider_link_repair_required", async () => {
    const services = createServices({ existingUser: { user_id: "usr_existing", status: "active" } });
    mockIdentityMutations.linkSocialLogin.mockRejectedValue(
      Object.assign(new Error("synthetic refusal"), {
        status: 409,
        body: { error: { code: "social_login_repair_required" } },
      }),
    );
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);

    await app.request("/social/google/start");
    const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

    expect(response.headers.get("Location")).toBe("/sign-in?socialLoginError=provider_link_repair_required");
    expect(services.sessions.commandHandler).not.toHaveBeenCalled();
  });

  it("fails closed when Identity Resolve is unavailable", async () => {
    const services = createServices({ existingUser: { user_id: "usr_existing", status: "active" } });
    mockIdentityMutations.resolveSocialLoginSubject.mockRejectedValue(
      Object.assign(new Error("synthetic outage"), { status: 503 }),
    );
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);

    await app.request("/social/google/start");
    const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

    expect(response.headers.get("Location")).toBe("/sign-in?socialLoginError=provider_failed");
    expect(services.identity.getUserByEmail).not.toHaveBeenCalled();
    expect(mockIdentityMutations.linkSocialLogin).not.toHaveBeenCalled();
    expect(services.sessions.commandHandler).not.toHaveBeenCalled();
  });

  it("creates a personal identity for a verified provider profile without an existing user", async () => {
    const services = createServices({
      existingUser: null,
      memberships: [
        {
          membershipId: "mbr_new",
          accountId: "acc_new",
          roleKey: "owner",
          status: "active",
          rolePermissions: [],
        },
      ],
    });
    mockIdentityMutations.createPersonalIdentity.mockResolvedValue({
      userId: "usr_new",
      accountId: "acc_new",
    });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);

    await app.request("/social/google/start?journey=registration&returnTo=/account");
    const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/account");
    // The exact server-minted resolution reaches the constructor.
    expect(mockIdentityMutations.createPersonalIdentity).toHaveBeenCalledWith({
      email: "buyer@example.com",
      displayName: "Buyer Example",
      givenName: undefined,
      familyName: undefined,
      registrationConsent: SERVER_MINTED_REGISTRATION_CONSENT_SUBMISSION,
    });
    expect(mockIdentityMutations.linkSocialLogin).toHaveBeenCalledWith({
      userId: "usr_new",
      providerName: "google",
      providerSubject: "google-subject",
      email: "buyer@example.com",
      linkedAt: "2026-12-01T00:00:00.000Z",
    });
  });

  it("continues through account selection when the social login user has multiple accounts", async () => {
    const services = createServices({
      existingUser: { user_id: "usr_existing", status: "active" },
      memberships: [
        {
          membershipId: "mbr_primary",
          accountId: "acc_primary",
          roleKey: "owner",
          status: "active",
          rolePermissions: [],
        },
        {
          membershipId: "mbr_secondary",
          accountId: "acc_secondary",
          roleKey: "buyer",
          status: "active",
          rolePermissions: [],
        },
      ],
    });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);

    await app.request("/social/google/start?returnTo=/account/orders");
    const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/account/select?returnTo=%2Faccount%2Forders");
    expect(response.headers.get("X-Remix-Reload-Document")).toBe("true");
    expect(response.headers.getSetCookie().join(";")).toContain("chase_sets_account_selection=acct_token");
  });

  it("returns to the registration fallback when provider exchange fails during registration", async () => {
    const services = createServices({
      existingUser: null,
      providerFails: true,
    });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);

    await app.request("/social/google/start?journey=registration");
    const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toContain("/register?socialLoginError=");
    expect(mockIdentityMutations.linkSocialLogin).not.toHaveBeenCalled();
    expect(mockIdentityMutations.createPersonalIdentity).not.toHaveBeenCalled();
  });

  it("returns to fallback when Identity rejects a duplicate provider link", async () => {
    const services = createServices({
      existingUser: { user_id: "usr_existing", status: "active" },
    });
    mockIdentityMutations.linkSocialLogin.mockRejectedValue(
      Object.assign(new Error("already linked"), { status: 409 }),
    );
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);

    await app.request("/social/google/start");
    const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toContain("/sign-in?socialLoginError=");
    expect(services.sessions.commandHandler).not.toHaveBeenCalled();
  });

  it("starts Admin Web Google Workspace SSO from the page link with a hosted-domain hint", async () => {
    const services = createServices({
      existingUser: { user_id: "usr_existing", status: "active" },
    });
    const app = new Hono<AuthApiEnv>().route("/api/auth", buildApp(services));

    const response = await app.request("/api/auth/admin/social/google/start?returnTo=%2Faccess%2Faccounts");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("https://provider.test/auth?state=social_token");
    expect(services.socialLoginProviders[0]!.createAuthorizationUrl).toHaveBeenCalledWith(
      expect.objectContaining({
        hostedDomain: "chasesets.com",
      }),
    );
    expect(services.db.query).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO identity_social_login_states"),
      expect.arrayContaining([
        "hashed:social_token",
        "google",
        "admin",
        "/access/accounts",
        { surface: "web", policy: "root", returnTo: "/access/accounts" },
      ]),
    );
  });

  it("falls back to the admin success path when admin SSO returnTo is unsafe", async () => {
    const services = createServices({
      existingUser: { user_id: "usr_existing", status: "active" },
    });
    const app = buildApp(services);

    const response = await app.request("/admin/social/google/start?returnTo=//evil.example/access");

    expect(response.status).toBe(302);
    expect(services.db.query).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO identity_social_login_states"),
      expect.arrayContaining(["hashed:social_token", "google", "admin", "/"]),
    );
  });

  it("rejects admin Google Workspace SSO when the hosted domain is not allowed", async () => {
    const services = createServices({
      existingUser: { user_id: "usr_existing", status: "active" },
      profile: {
        email: "operator@example.com",
        emailVerified: true,
        hostedDomain: "example.com",
      },
    });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);

    await app.request("/admin/social/google/start?returnTo=/access/accounts");
    const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toContain("/access/sign-in?socialLoginError=");
    expect(mockIdentityMutations.linkSocialLogin).not.toHaveBeenCalled();
    expect(services.sessions.commandHandler).not.toHaveBeenCalled();
  });

  it("does not create a personal identity during admin Google Workspace SSO", async () => {
    const services = createServices({
      existingUser: null,
      profile: {
        email: "operator@chasesets.com",
        emailVerified: true,
        hostedDomain: "chasesets.com",
      },
    });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);

    await app.request("/admin/social/google/start?returnTo=/access/accounts");
    const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toContain("/access/sign-in?socialLoginError=");
    expect(mockIdentityMutations.createPersonalIdentity).not.toHaveBeenCalled();
    expect(services.sessions.commandHandler).not.toHaveBeenCalled();
  });

  it.each(["suspended", "closed", "missing"])("denies admin social login for a %s Account", async (status) => {
    const services = createServices({
      existingUser: { user_id: "usr_existing", status: "active" },
      profile: { email: "operator@chasesets.com", emailVerified: true, hostedDomain: "chasesets.com" },
      memberships: [
        {
          membershipId: "mbr_admin",
          accountId: "acc_admin",
          roleKey: "platform-admin",
          status: "active",
          rolePermissions: ["accounts.view", "security.manage"],
        },
      ],
      accounts: status === "missing" ? {} : { acc_admin: status },
    });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);
    await app.request("/admin/social/google/start?returnTo=/access/accounts");
    const response = await app.request("/social/google/callback?state=social_token&code=provider-code");
    expect(services.sessions.commandHandler).not.toHaveBeenCalled();
    expect(response.headers.getSetCookie().join(";")).not.toContain("chase_sets_session=");
  });

  it.each(["/", "/access/accounts"])("chooses the platform admin for the admin root or fallback (%s)", async (path) => {
    const services = createServices({
      existingUser: { user_id: "usr_existing", status: "active" },
      profile: {
        email: "operator@chasesets.com",
        emailVerified: true,
        hostedDomain: "chasesets.com",
      },
      memberships: [
        {
          membershipId: "mbr_admin",
          accountId: "acc_admin",
          roleKey: "platform-admin",
          status: "active",
          rolePermissions: ["accounts.view", "security.manage"],
        },
        {
          membershipId: "mbr_viewer",
          accountId: "acc_viewer",
          roleKey: "viewer",
          status: "active",
          rolePermissions: ["accounts.view"],
        },
      ],
    });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);

    await app.request(`/admin/social/google/start?returnTo=${encodeURIComponent(path)}`);
    const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(path);
    expect(response.headers.getSetCookie().join(";")).toContain("chase_sets_session=session_token");
    expect(services.sessions.commandHandler).toHaveBeenCalledOnce();
  });

  it("filters admin SSO memberships by the requested Support route permission", async () => {
    const services = createServices({
      existingUser: { user_id: "usr_existing", status: "active" },
      profile: {
        email: "operator@chasesets.com",
        emailVerified: true,
        hostedDomain: "chasesets.com",
      },
      memberships: [
        {
          membershipId: "mbr_support_feedback",
          accountId: "acc_support_feedback",
          roleKey: "platform-admin",
          status: "active",
          rolePermissions: [],
        },
      ],
    });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);

    await app.request("/admin/social/google/start?returnTo=/support/platform-feedback");
    const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/support/platform-feedback");
    expect(response.headers.getSetCookie().join(";")).toContain("chase_sets_session=session_token");
    expect(services.sessions.commandHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        command: expect.objectContaining({
          accountId: "acc_support_feedback",
          availableAccountIds: ["acc_support_feedback"],
        }),
      }),
    );
  });

  it("filters admin SSO memberships by the requested Growth route permission", async () => {
    const services = createServices({
      existingUser: { user_id: "usr_existing", status: "active" },
      profile: {
        email: "operator@chasesets.com",
        emailVerified: true,
        hostedDomain: "chasesets.com",
      },
      memberships: [
        {
          membershipId: "mbr_public_presence",
          accountId: "acc_public_presence",
          roleKey: "platform-admin",
          status: "active",
          rolePermissions: [],
        },
      ],
    });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);

    await app.request("/admin/social/google/start?returnTo=/growth/waitlist");
    const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/growth/waitlist");
    expect(response.headers.get("X-Remix-Reload-Document")).toBe("true");
    expect(response.headers.getSetCookie().join(";")).toContain("chase_sets_session=session_token");
  });

  it("filters admin SSO memberships by the requested Commerce route permission", async () => {
    const services = createServices({
      existingUser: { user_id: "usr_existing", status: "active" },
      profile: {
        email: "operator@chasesets.com",
        emailVerified: true,
        hostedDomain: "chasesets.com",
      },
      memberships: [
        {
          membershipId: "mbr_commercial_terms",
          accountId: "acc_commercial_terms",
          roleKey: "platform-admin",
          status: "active",
          rolePermissions: [],
        },
      ],
    });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);

    await app.request("/admin/social/google/start?returnTo=/commerce/terms/schedules");
    const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/commerce/terms/schedules");
    expect(response.headers.getSetCookie().join(";")).toContain("chase_sets_session=session_token");
  });

  it("allows admin SSO section roots for actors with any visible route permission", async () => {
    const services = createServices({
      existingUser: { user_id: "usr_existing", status: "active" },
      profile: {
        email: "operator@chasesets.com",
        emailVerified: true,
        hostedDomain: "chasesets.com",
      },
      memberships: [
        {
          membershipId: "mbr_postage",
          accountId: "acc_postage",
          roleKey: "platform-admin",
          status: "active",
          rolePermissions: [],
        },
      ],
    });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);

    await app.request("/admin/social/google/start?returnTo=/commerce");
    const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/commerce");
    expect(response.headers.getSetCookie().join(";")).toContain("chase_sets_session=session_token");
  });

  it("filters admin SSO Platform entry by projection operations permission", async () => {
    const services = createServices({
      existingUser: { user_id: "usr_existing", status: "active" },
      profile: {
        email: "operator@chasesets.com",
        emailVerified: true,
        hostedDomain: "chasesets.com",
      },
      memberships: [
        {
          membershipId: "mbr_projection_ops",
          accountId: "acc_projection_ops",
          roleKey: "platform-admin",
          status: "active",
          rolePermissions: [],
        },
      ],
    });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);

    await app.request("/admin/social/google/start?returnTo=/platform/projections");
    const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/platform/projections");
    expect(response.headers.getSetCookie().join(";")).toContain("chase_sets_session=session_token");
    expect(services.sessions.commandHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        command: expect.objectContaining({
          accountId: "acc_projection_ops",
          availableAccountIds: ["acc_projection_ops"],
        }),
      }),
    );
  });

  it("rejects admin SSO Platform entry for owners whose snapshot still grants projection operations", async () => {
    const services = createServices({
      existingUser: { user_id: "usr_existing", status: "active" },
      profile: {
        email: "operator@chasesets.com",
        emailVerified: true,
        hostedDomain: "chasesets.com",
      },
      memberships: [
        {
          membershipId: "mbr_security",
          accountId: "acc_security",
          roleKey: "owner",
          status: "active",
          rolePermissions: ["security.manage", "projection-operations.view"],
        },
      ],
    });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);

    await app.request("/admin/social/google/start?returnTo=/platform");
    const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toContain("/access/sign-in?socialLoginError=");
    expect(services.sessions.commandHandler).not.toHaveBeenCalled();
  });

  it.each(["/catalog", "/catalog/items"])(
    "rejects admin SSO to %s for an owner with stale catalog grants",
    async (path) => {
      const services = createServices({
        existingUser: { user_id: "usr_existing", status: "active" },
        profile: {
          email: "operator@chasesets.com",
          emailVerified: true,
          hostedDomain: "chasesets.com",
        },
        memberships: [
          {
            membershipId: "mbr_catalog",
            accountId: "acc_catalog",
            roleKey: "owner",
            status: "active",
            rolePermissions: ["accounts.view", "catalog.manage", "catalog.view"],
          },
        ],
      });
      mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
      const app = buildApp(services);

      await app.request(`/admin/social/google/start?returnTo=${path}`);
      const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toContain("/access/sign-in?socialLoginError=");
      expect(response.headers.getSetCookie().join(";")).not.toContain("chase_sets_session=");
      expect(services.sessions.commandHandler).not.toHaveBeenCalled();
    },
  );

  it.each(["/", "/access/accounts", "/support/platform-feedback"])(
    "rejects admin SSO based only on accounts.view for %s",
    async (path) => {
      const services = createServices({
        existingUser: { user_id: "usr_existing", status: "active" },
        profile: {
          email: "operator@chasesets.com",
          emailVerified: true,
          hostedDomain: "chasesets.com",
        },
        memberships: [
          {
            membershipId: "mbr_accounts",
            accountId: "acc_accounts",
            roleKey: "viewer",
            status: "active",
            rolePermissions: ["accounts.view"],
          },
        ],
      });
      mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
      const app = buildApp(services);

      await app.request(`/admin/social/google/start?returnTo=${encodeURIComponent(path)}`);
      const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toContain("/access/sign-in?socialLoginError=");
      expect(services.sessions.commandHandler).not.toHaveBeenCalled();
    },
  );

  it("rejects a second callback that replays an already-consumed social login state", async () => {
    const services = createServices({
      existingUser: { user_id: "usr_existing", status: "active" },
    });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    const app = buildApp(services);

    await app.request("/social/google/start?returnTo=/account");
    const first = await app.request("/social/google/callback?state=social_token&code=provider-code");
    const replay = await app.request("/social/google/callback?state=social_token&code=provider-code");

    expect(first.status).toBe(302);
    expect(first.headers.get("Location")).toBe("/account");
    expect(replay.status).toBe(302);
    expect(replay.headers.get("Location")).toContain("/sign-in?socialLoginError=");
    expect(services.sessions.commandHandler).toHaveBeenCalledTimes(1);
  });
});

/** What an Identity write answers with: its own fields and the receipt of what it committed. */
function identityWrite<T extends object>(fields: T, position: string) {
  return {
    ...fields,
    commandReceipt: {
      consistency: "eventual",
      commitPosition: position,
      commitEventIds: [`evt_${position}`],
      commitPositions: [{ sourceContextName: "identity", maxGlobalPosition: position, eventIds: [`evt_${position}`] }],
    },
  };
}

describe("social sign-in waits for Auth to show what it wrote", () => {
  const TIMEOUT_MS = 2_500;
  const NEW_MEMBERSHIP = {
    membershipId: "mbr_new",
    accountId: "acc_new",
    roleKey: "owner",
    status: "active",
    rolePermissions: [],
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    mockCreateIdentityAuthRequestClient.mockReturnValue(mockIdentityMutations);
    mockIdentityMutations.createPersonalIdentity.mockResolvedValue(
      identityWrite({ userId: "usr_new", accountId: "acc_new", membershipId: "mbr_new", snapshots: [] }, "41"),
    );
    mockIdentityMutations.linkSocialLogin.mockResolvedValue(identityWrite({}, "42"));
    mockIdentityMutations.verifyEmailContactMethod.mockResolvedValue(identityWrite({}, "43"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Auth's projections of Identity at a position the test moves; behind it, Auth knows no new person. */
  function withProjectionAt(position: string, options: Parameters<typeof createServices>[0]) {
    const projection = { position };
    const services = createServices(options);
    const readProjectionPosition = vi.fn(async (_projectionName: string) => projection.position);
    const caughtUp = () => BigInt(projection.position) >= 41n;
    const readUser = services.identity.getUser;
    const readMemberships = services.identity.listActiveMembershipsForUser;
    return {
      projection,
      readProjectionPosition,
      services: {
        ...services,
        identity: {
          ...services.identity,
          getUser: vi.fn(async (userId: string) =>
            userId === "usr_new" && !caughtUp() ? null : await readUser(userId),
          ),
          listActiveMembershipsForUser: vi.fn(async (userId: string) =>
            userId === "usr_new" && !caughtUp() ? [] : await readMemberships(userId),
          ),
        },
        awaitSocialSignInProjectionFreshness: createSocialSignInProjectionFreshnessWaiter({
          readProjectionPosition,
          timeoutMs: TIMEOUT_MS,
          pollIntervalMs: 10,
        }),
      } as AuthServices,
    };
  }

  async function startCallback(services: AuthServices) {
    const app = buildApp(services);
    await app.request("/social/google/start?journey=registration&returnTo=/account");
    const callback = { response: null as Response | null };
    const done = Promise.resolve(app.request("/social/google/callback?state=social_token&code=provider-code")).then(
      (response) => {
        callback.response = response;
        return response;
      },
    );
    return { callback, done };
  }

  function expectSignedIn(response: Response) {
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/account");
    expect(response.headers.getSetCookie().join(";")).toContain("chase_sets_session=session_token");
  }

  it("holds a new person's redirect until Auth has reached the last write", async () => {
    const { projection, services } = withProjectionAt("40", { existingUser: null, memberships: [NEW_MEMBERSHIP] });
    const { callback, done } = await startCallback(services);

    await vi.advanceTimersByTimeAsync(100);
    expect(callback.response, "redirected before Auth had the new account").toBeNull();
    // The account and the link are there, the verified email is not.
    projection.position = "42";
    await vi.advanceTimersByTimeAsync(100);
    expect(callback.response, "redirected before Auth had the verified email").toBeNull();

    projection.position = "43";
    await vi.advanceTimersByTimeAsync(10);
    expectSignedIn(await done);
  });

  it("holds an existing person's first social sign-in until Auth has the verified email", async () => {
    const { projection, services } = withProjectionAt("42", {
      existingUser: { user_id: "usr_existing", status: "active" },
    });
    const { callback, done } = await startCallback(services);

    await vi.advanceTimersByTimeAsync(100);
    expect(callback.response, "redirected before Auth had the verified email").toBeNull();

    projection.position = "43";
    await vi.advanceTimersByTimeAsync(10);
    expectSignedIn(await done);
    expect(mockIdentityMutations.createPersonalIdentity).not.toHaveBeenCalled();
  });

  it("signs a new person in after the bound when Auth never catches up", async () => {
    const { services } = withProjectionAt("40", { existingUser: null, memberships: [NEW_MEMBERSHIP] });
    const { callback, done } = await startCallback(services);

    await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
    expect(callback.response, "redirected before the bound").toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(callback.response, "still waiting after the bound").not.toBeNull();
    expectSignedIn(await done);
    expect(services.sessions.commandHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        command: expect.objectContaining({
          userId: "usr_new",
          accountId: "acc_new",
          availableAccountIds: ["acc_new"],
        }),
      }),
    );
  });

  it("signs in without waiting when the checkpoint cannot be read", async () => {
    const { readProjectionPosition, services } = withProjectionAt("40", {
      existingUser: null,
      memberships: [NEW_MEMBERSHIP],
    });
    readProjectionPosition.mockRejectedValue(new Error("checkpoint database unavailable"));
    const { done } = await startCallback(services);

    expectSignedIn(await done);
  });

  it("does not wait when a returning person's sign-in wrote nothing", async () => {
    const { readProjectionPosition, services } = withProjectionAt("0", {
      existingUser: null,
      ownership: { status: "owned", userId: "usr_existing" },
    });
    const { done } = await startCallback(services);

    // No timer is advanced, so any wait would hang here.
    expectSignedIn(await done);
    expect(readProjectionPosition).not.toHaveBeenCalled();
  });
});

/**
 * #10295 AC3 against the real boundary. Identity's own API runs in-process over
 * an in-memory event store holding an activated Terms of Service bundle, and the
 * callback reaches it only through the real `createIdentityAuthRequestClient`
 * over in-process fetch. The activated authority, the signed declaration, the
 * constructor, the claim fold and Auth's rejection mapping are the shipped code.
 * Only the provider exchange and the SQL ports are synthetic: the pool answers
 * Resolve's one lock-free horizon probe from the store itself, and any other
 * pool query or Identity transaction fails the case. PostgreSQL race and
 * transaction semantics stay with the hosted ownership DB suite.
 */
describe("social login routes against real Identity consent and ownership authority", () => {
  const IDENTITY_API_PATH = "/api/identity";
  const INTERNAL_AUTH_PATH = `${IDENTITY_API_PATH}/internal/auth/`;
  // The only Identity requests the callback may make; anything else is refused and never reaches a network.
  const DECLARED_INTERNAL_AUTH_ROUTES = [
    /^GET registration-consent$/,
    /^GET users\/[^/]+\/contact-proof$/,
    /^POST social-login-subjects\/resolve$/,
    /^POST personal-identities$/,
    /^POST users\/[^/]+\/social-login-link$/,
    /^POST users\/[^/]+\/email-verification$/,
  ];
  const ACTIVE_TERMS_V1 = [
    { policyKey: "terms-of-service", version: "v1", href: identityConsentPolicyHref("terms-of-service") },
  ];
  // The synthetic provider profile `createServices` returns.
  const SUBJECT = "google-subject";
  const EMAIL = "buyer@example.com";
  const CLAIM_OWNER = "usr_claim_owner";

  type IdentityExchange = Readonly<{
    route: string;
    internalAuth: boolean;
    requestBody: unknown;
    status: number;
    responseBody: unknown;
  }>;

  async function createActivatedIdentity() {
    const eventStore = createInMemoryEventStore();
    // Policy reads and display-name reservations land here; nothing is ever found.
    const identityDb = { query: vi.fn(async (_sql: string, _params?: readonly unknown[]) => ({ rows: [] })) };
    const services = {
      eventStore,
      mutationPersistence: {
        eventStore,
        transaction: async () => {
          throw new Error("No Identity transaction is expected: no link history lies past the horizon.");
        },
      },
      pool: {
        query: vi.fn(async (sql: string, params: readonly unknown[] = []) => {
          if (!sql.includes("SELECT EXISTS") || params[0] !== SOCIAL_LOGIN_OWNERSHIP_CATCH_UP_STREAM) {
            throw new Error(`Unexpected Identity pool query: ${sql}`);
          }
          const caughtUp = eventStore.streams.get(SOCIAL_LOGIN_OWNERSHIP_CATCH_UP_STREAM) ?? [];
          const horizon = Number(caughtUp[caughtUp.length - 1]?.payload.horizon ?? 0);
          const pending = [...eventStore.streams.values()]
            .flat()
            .some((event) => event.eventType === params[1] && Number(event.globalPosition) > horizon);
          return { rows: [{ pending }] };
        }),
      },
      db: identityDb,
      users: { getUserState: async () => null },
      policies: {},
      projectors: [],
    } as unknown as IdentityServices;
    Object.assign(
      services,
      await activeRegistrationConsentFixture(eventStore, services.db, { "terms-of-service": "v1" }),
    );

    const identityApp = new Hono();
    identityApp.onError(errorHandler);
    identityApp.route("/", buildIdentityApi(services));

    const identityOrigin = new URL(resolveRequestApiBaseUrl(new Request("http://localhost/"), IDENTITY_API_PATH))
      .origin;
    const exchanges: IdentityExchange[] = [];
    const refused: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (...args: Parameters<typeof globalThis.fetch>) => {
        const request = new Request(...args);
        const url = new URL(request.url);
        const route = `${request.method} ${url.pathname.slice(INTERNAL_AUTH_PATH.length)}`;
        if (
          url.origin !== identityOrigin ||
          !url.pathname.startsWith(INTERNAL_AUTH_PATH) ||
          !DECLARED_INTERNAL_AUTH_ROUTES.some((declared) => declared.test(route))
        ) {
          refused.push(`${request.method} ${request.url}`);
          throw new Error(`Undeclared fetch refused: ${request.method} ${request.url}`);
        }
        const requestBody = request.method === "GET" ? undefined : await request.text();
        const response = await identityApp.request(`${url.pathname.slice(IDENTITY_API_PATH.length)}${url.search}`, {
          method: request.method,
          headers: request.headers,
          body: requestBody,
        });
        exchanges.push({
          route,
          internalAuth: request.headers.get(PLATFORM_INTERNAL_AUTH_HEADER) === resolvePlatformInternalAuthSecret(),
          requestBody: requestBody === undefined ? undefined : JSON.parse(requestBody),
          status: response.status,
          responseBody: await response.clone().json(),
        });
        return response;
      }),
    );

    // The hoisted mock layers its stand-in consent read beneath whatever this returns; the real client's own
    // `resolveRegistrationConsent` overrides it, so every Identity call below is the real request client's.
    const actual = await vi.importActual<typeof import("@chase-sets/identity/server")>("@chase-sets/identity/server");
    mockCreateIdentityAuthRequestClient.mockImplementation((request: Request) =>
      actual.createIdentityAuthRequestClient(request),
    );

    const mintResponse = await identityApp.request("/internal/auth/registration-consent");
    return {
      eventStore,
      exchanges,
      refused,
      mintStatus: mintResponse.status,
      minted: (await mintResponse.json()) as SignedRegistrationConsentResolution,
      context: createTestEventStoreContext(createInternalSystemTestActor(), { tenantId: "ten_test", trace: {} }),
      reservationWrites: () =>
        identityDb.query.mock.calls.filter(([sql]) => sql.includes("identity_account_display_name_reservations")),
      // Every stream and event id, so a comparison against a baseline catches any append at all.
      snapshot: () =>
        Object.fromEntries(
          [...eventStore.streams].map(([streamId, events]) => [
            streamId,
            events.map((event) => `${event.eventType}:${event.eventId}`),
          ]),
        ),
    };
  }

  it("issue-10295-ac3-active-owned: activated consent preserves claimed-owner sign-in without identity or claim writes", async () => {
    const identity = await createActivatedIdentity();
    expect(identity.mintStatus).toBe(200);
    expect(identity.minted.requirements, "Identity mints the activated, nonempty Terms requirement").toEqual(
      ACTIVE_TERMS_V1,
    );

    // The owner's existing link fact, its immutable claim, and a catch-up horizon that already covers the link.
    const linkKey = socialLoginLinkKey("google", SUBJECT);
    const [link] = await identity.eventStore.appendToStream({
      streamId: `identity.user-${CLAIM_OWNER}`,
      expectedVersion: "no_stream",
      context: identity.context,
      events: [
        {
          eventType: "identity.user.social-login-linked",
          payload: {
            providerName: "google",
            providerSubject: SUBJECT,
            email: EMAIL,
            linkedAt: "2026-07-01T00:00:00.000Z",
          },
        },
      ],
    });
    await identity.eventStore.appendToStream({
      streamId: `identity.social-login-ownership-${linkKey}`,
      expectedVersion: "no_stream",
      context: identity.context,
      events: [
        {
          eventType: "identity.social-login-ownership.claimed",
          payload: { userId: CLAIM_OWNER, providerName: "google", linkKey },
        },
      ],
    });
    await identity.eventStore.appendToStream({
      streamId: SOCIAL_LOGIN_OWNERSHIP_CATCH_UP_STREAM,
      expectedVersion: "no_stream",
      context: identity.context,
      events: [
        {
          eventType: "identity.social-login-ownership.caught-up",
          payload: { horizon: link!.globalPosition, claimed: 1, repairRequired: 0 },
        },
      ],
    });
    const baseline = identity.snapshot();

    const services = createServices({ existingUser: null });
    const app = buildApp(services);
    await app.request("/social/google/start?returnTo=/account");
    const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/account");
    expect(response.headers.getSetCookie().join(";")).toContain("chase_sets_session=session_token");
    expect(services.sessions.commandHandler).toHaveBeenCalledTimes(1);
    expect(services.sessions.commandHandler).toHaveBeenCalledWith(
      expect.objectContaining({ command: expect.objectContaining({ userId: CLAIM_OWNER }) }),
    );
    // Registration is correctly bypassed: Identity only says whose login it is and that nobody switched it off.
    expect(identity.refused).toEqual([]);
    expect(identity.exchanges).toEqual([
      {
        route: "POST social-login-subjects/resolve",
        internalAuth: true,
        requestBody: { providerName: "google", providerSubject: SUBJECT },
        status: 200,
        responseBody: { status: "owned", userId: CLAIM_OWNER },
      },
      {
        route: `GET users/${CLAIM_OWNER}/contact-proof`,
        internalAuth: true,
        requestBody: undefined,
        status: 200,
        responseBody: { proven: false, provenByPerson: false, contactMethods: [], switchedOffAuthMethods: [] },
      },
    ]);
    expect(services.identity.getUser).toHaveBeenCalledWith(CLAIM_OWNER);
    expect(services.identity.getUserByEmail).not.toHaveBeenCalled();
    expect(vi.mocked(services.db.query).mock.calls.map(([sql]) => String(sql))).not.toEqual(
      expect.arrayContaining([expect.stringContaining("social_login_links")]),
    );
    expect(identity.snapshot(), "no identity, claim, link or auth-method event is appended").toEqual(baseline);
    expect(identity.reservationWrites()).toEqual([]);
  });

  it("issue-10295-ac3-active-unaffirmed: activated consent rejects new social registration before identity link or session writes", async () => {
    const identity = await createActivatedIdentity();
    expect(identity.mintStatus).toBe(200);
    expect(identity.minted.requirements, "Identity mints the activated, nonempty Terms requirement").toEqual(
      ACTIVE_TERMS_V1,
    );
    const baseline = identity.snapshot();
    expect(
      Object.keys(baseline).filter((streamId) => streamId.startsWith("identity.")),
      "the fixture writes only policy authority",
    ).toEqual([]);

    const services = createServices({ existingUser: null });
    const app = buildApp(services);
    await app.request("/social/google/start?journey=registration&returnTo=/account");
    const response = await app.request("/social/google/callback?state=social_token&code=provider-code");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/register?socialLoginError=registration_consent_unavailable&returnTo=%2Faccount",
    );
    expect(services.identity.getUserByEmail).toHaveBeenCalledWith(EMAIL);
    expect(identity.refused).toEqual([]);
    const mintedForCallback = identity.exchanges[1]?.responseBody;
    expect(identity.exchanges).toEqual([
      {
        route: "POST social-login-subjects/resolve",
        internalAuth: true,
        requestBody: { providerName: "google", providerSubject: SUBJECT },
        status: 200,
        responseBody: { status: "unclaimed" },
      },
      {
        route: "GET registration-consent",
        internalAuth: true,
        requestBody: undefined,
        status: 200,
        responseBody: expect.objectContaining({ requirements: ACTIVE_TERMS_V1 }),
      },
      {
        // The caller forwards Identity's own nonempty resolution with its actual `affirmed: false`.
        route: "POST personal-identities",
        internalAuth: true,
        requestBody: expect.objectContaining({
          email: EMAIL,
          registrationConsent: { resolution: mintedForCallback, affirmed: false },
        }),
        status: 400,
        responseBody: { error: expect.objectContaining({ code: "registration_consent_affirmation_required" }) },
      },
    ]);
    // Nothing past the post-activation baseline: no User, Account, Membership, Consent, registration-operation,
    // ownership, link or auth-method event, and no display-name reservation, link, verification or Session.
    expect(identity.snapshot()).toEqual(baseline);
    expect(identity.reservationWrites()).toEqual([]);
    expect(services.sessions.commandHandler).not.toHaveBeenCalled();
    expect(response.headers.getSetCookie().join(";")).not.toContain("chase_sets_session=");
  });
});
