import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { ResolvedActor } from "@chase-sets/auth-context";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import {
  createAdminPromoBarRoutes,
  createAdminWaitlistRoutes,
  createWaitlistAnalyticsRoutes,
  createPublicPromoBarRoutes,
  createPublicWaitlistRoutes,
  type PublicPresenceApiEnv,
} from "../api";
import { createPromoBarRuntime, type PromoBarServices } from "../features/promo-bar/api/runtime";
import type { PromoBarMessage } from "../features/promo-bar/api/contracts";
import type { WaitlistServices } from "../features/waitlist/api/runtime";
import { PublicPresenceDomainError } from "../features/waitlist/domain/common";

function createServices(overrides: Partial<WaitlistServices> = {}) {
  const services = {
    commandHandler: vi.fn() as never,
    submitWaitlistSignup: vi.fn(async () => ({ signupId: "wls_test", version: 1, answersKey: "key_test" })),
    provideWaitlistCohortQuality: vi.fn(async () => ({ signupId: "wls_test", version: 2 })),
    provisionReferralLink: vi.fn(async () => ({
      schemaVersion: "referral-link-provisioning/v1" as const,
      payload: {
        provisioningId: "wlp_AAAAAAAAAAAAAAAAAAAAAA",
        publicReferralCode: "wlr_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        tuple: { utm_source: "creator" as const, utm_medium: "video", utm_campaign: "launch" },
        referralLink:
          "https://chasesets.com/?ref=wlr_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&utm_source=creator&utm_medium=video&utm_campaign=launch",
        issuedAt: "2026-08-02T00:00:00.000Z",
      },
      receiptSha256: "0".repeat(64),
    })),
    listWaitlistSignups: vi.fn(async () => ({ items: [], total: 0 })),
    getWaitlistMetrics: vi.fn(async () => ({
      total_count: 0,
      buy_count: 0,
      sell_count: 0,
      both_count: 0,
      wave_fill: [
        { waveNumber: 1 as const, admittedCount: 0, capacity: 100 },
        { waveNumber: 2 as const, admittedCount: 0, capacity: 250 },
        { waveNumber: 3 as const, admittedCount: 0, capacity: 500 },
      ],
    })),
    getWaitlistReferralSummary: vi.fn(async () => ({
      referralCount: 0,
      referralGoal: 3,
      queuePosition: null,
      totalSignups: 0,
      positionsAdvanced: 0,
    })),
    getWaitlistCounter: vi.fn(async () => ({ displayCount: null })),
    getCampaignQualityMetrics: vi.fn(async () => ({
      totalSignups: 0,
      sellerSignupCount: 0,
      qualifiedSellerCount: 0,
      storeLinkCount: 0,
      storeLinkPercent: 0,
      inventorySizeDistribution: {
        under_100: 0,
        "100_to_500": 0,
        "500_to_2000": 0,
        "2000_plus": 0,
      },
      qualifiedSellersByGame: {
        pokemon: 0,
        "magic-the-gathering": 0,
        "yu-gi-oh": 0,
        "disney-lorcana": 0,
        "one-piece-card-game": 0,
      },
    })),
    getCampaignChannelAttribution: vi.fn(async () => []),
    getWaveOneAdmissionBarStatus: vi.fn(async () => ({
      goals: { minTotalSignups: 777, minQualifiedSellers: 77, minQualifiedSellersPerGame: 7 },
      totalSignups: 0,
      qualifiedSellerCount: 0,
      totalSignupsMet: false,
      qualifiedSellersMet: false,
      gameCoverage: [],
      allGamesCovered: false,
      admitted: false,
    })),
    admitWave: vi.fn(async () => ({
      waveNumber: 1 as const,
      configuredInviteCount: 100,
      admittedCount: 100,
      rolloutExposurePercent: 10,
      policyDocumentId: "pol_wave",
    })),
    setWaitlistEmails: vi.fn(async () => true),
    projectors: [],
  } satisfies WaitlistServices;

  return { ...services, ...overrides } satisfies WaitlistServices;
}

function actorWithPermissions(permissions: readonly string[] = []): ResolvedActor {
  return {
    sessionId: "ses_test",
    tenantId: "tnt_test",
    userId: "usr_test",
    accountId: "acc_test",
    membershipId: "mem_test",
    roleKey: "owner",
    permissions,
  };
}

function createPromoBarServices(overrides: Partial<PromoBarServices> = {}) {
  const message = {
    id: "pbm_test",
    title: "Earn 5% toward shipping.",
    description: null,
    href: "/order-protection",
    link_label: "Learn more",
    tone: "success",
    is_active: true,
    display_order: 10,
    starts_at: null,
    ends_at: null,
    created_at: new Date(0).toISOString(),
    updated_at: new Date(0).toISOString(),
  } satisfies PromoBarMessage;
  const services = {
    listActivePromoBarMessages: vi.fn(async () => []),
    listPromoBarMessages: vi.fn(async () => []),
    createPromoBarMessage: vi.fn(async () => message),
    updatePromoBarMessage: vi.fn(async () => null),
    setPromoBarMessageActive: vi.fn(async () => null),
    deletePromoBarMessage: vi.fn(async () => false),
  } satisfies PromoBarServices;

  return { ...services, ...overrides } satisfies PromoBarServices;
}

function publicAppFor(services: WaitlistServices) {
  const app = new Hono<PublicPresenceApiEnv>();
  app.route("/", createPublicWaitlistRoutes(services));
  return app;
}

function adminAppFor(
  services: WaitlistServices,
  actor: ResolvedActor | null = actorWithPermissions(["public-presence.view"]),
) {
  const app = new Hono<PublicPresenceApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    await next();
  });
  app.route("/", createAdminWaitlistRoutes(services));
  return app;
}

function publicPromoBarAppFor(services: PromoBarServices) {
  const app = new Hono<PublicPresenceApiEnv>();
  app.route("/", createPublicPromoBarRoutes(services));
  return app;
}

function publicAnalyticsAppFor(record = vi.fn()) {
  const app = new Hono<PublicPresenceApiEnv>();
  app.route("/", createWaitlistAnalyticsRoutes({ record }));
  return { app, record };
}

function adminPromoBarAppFor(
  services: PromoBarServices,
  actor: ResolvedActor | null = actorWithPermissions(["public-presence.view"]),
) {
  const app = new Hono<PublicPresenceApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    await next();
  });
  app.route("/", createAdminPromoBarRoutes(services));
  return app;
}

const validSignup = {
  email: "todd@example.com",
  role: "both",
  interests: ["low-sales-fees"],
  marketingConsent: true,
  source: {
    pagePath: "/",
    referrer: null,
    utmSource: "discord",
    utmMedium: null,
    utmCampaign: null,
    utmContent: null,
    utmTerm: null,
  },
};

describe("public presence API", () => {
  it("allows unauthenticated waitlist signup", async () => {
    const submitWaitlistSignup = vi.fn(async () => ({ signupId: "wls_test", version: 1, answersKey: "key_test" }));
    const response = await publicAppFor(createServices({ submitWaitlistSignup })).request("/waitlist", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "203.0.113.10",
      },
      body: JSON.stringify(validSignup),
    });

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({
      id: "wls_test",
      version: 1,
      status: "joined",
      answersKey: "key_test",
    });
    expect(submitWaitlistSignup).toHaveBeenCalledWith(
      expect.objectContaining({
        email: "todd@example.com",
        role: "both",
        interests: ["low-sales-fees"],
        marketingConsent: true,
      }),
      expect.objectContaining({
        tenantId: "tnt_public_presence",
      }),
    );
  });

  it("says an address is already on the list, without a key", async () => {
    const submitWaitlistSignup = vi.fn(async () => ({ signupId: "wls_test", version: 3, answersKey: null }));
    const response = await publicAppFor(createServices({ submitWaitlistSignup })).request("/waitlist", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "203.0.113.14",
      },
      body: JSON.stringify(validSignup),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ id: "wls_test", version: 3, status: "already-joined" });
  });

  it("rejects honeypot submissions", async () => {
    const app = publicAppFor(createServices());
    const honeypot = await app.request("/waitlist", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "203.0.113.11",
      },
      body: JSON.stringify({ ...validSignup, website: "https://spam.example" }),
    });

    expect(honeypot.status).toBe(400);
  });

  it("accepts a signup without optional marketing consent", async () => {
    const submitWaitlistSignup = vi.fn(async () => ({ signupId: "wls_test", version: 1, answersKey: "key_test" }));
    const app = publicAppFor(createServices({ submitWaitlistSignup }));
    const { marketingConsent: _marketingConsent, ...signupWithoutConsent } = validSignup;
    const response = await app.request("/waitlist", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "203.0.113.12",
      },
      body: JSON.stringify(signupWithoutConsent),
    });

    expect(response.status).toBe(201);
    expect(submitWaitlistSignup).toHaveBeenCalledWith(
      expect.objectContaining({ marketingConsent: false }),
      expect.anything(),
    );
  });

  it("rate limits repeated public submissions", async () => {
    const app = publicAppFor(createServices());
    let response = new Response(null);

    for (let index = 0; index < 21; index += 1) {
      response = await app.request("/waitlist", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": "203.0.113.13",
        },
        body: JSON.stringify({ ...validSignup, email: `rate-${index}@example.com` }),
      });
    }

    expect(response.status).toBe(429);
  });

  it("protects admin list, metrics, and export with public-presence.view", async () => {
    const services = createServices();
    const forbidden = adminAppFor(services, actorWithPermissions()).request("/waitlist");
    await expect(forbidden).resolves.toHaveProperty("status", 403);

    const app = adminAppFor(services);
    const list = await app.request("/waitlist?role=both&interest=low-sales-fees&search=todd");
    const metrics = await app.request("/waitlist/metrics");
    const exportResponse = await app.request("/waitlist/export");

    expect(list.status).toBe(200);
    expect(metrics.status).toBe(200);
    expect(exportResponse.status).toBe(200);
    expect(services.listWaitlistSignups).toHaveBeenCalledWith({
      limit: 100,
      offset: 0,
      role: "both",
      interest: "low-sales-fees",
      search: "todd",
      sort: undefined,
    });
  });

  it("protects the sole referral-link join with session, permission, CSRF, and no-store", async () => {
    const provisionReferralLink = vi.fn(createServices().provisionReferralLink);
    const services = createServices({ provisionReferralLink });
    const body = {
      signupId: "wls_creator",
      tuple: { utm_source: "creator", utm_medium: "video", utm_campaign: "launch" },
    };
    const unauthenticated = await adminAppFor(services, null).request("/waitlist/referral-link/provision", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Chase-Sets-CSRF": "1" },
      body: JSON.stringify(body),
    });
    const forbidden = await adminAppFor(services, actorWithPermissions()).request("/waitlist/referral-link/provision", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Chase-Sets-CSRF": "1" },
      body: JSON.stringify(body),
    });
    const missingCsrf = await adminAppFor(services).request("/waitlist/referral-link/provision", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const allowed = await adminAppFor(services).request("/waitlist/referral-link/provision", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Chase-Sets-CSRF": "1" },
      body: JSON.stringify(body),
    });

    expect(unauthenticated.status).toBe(401);
    expect(forbidden.status).toBe(403);
    expect(missingCsrf.status).toBe(403);
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("Cache-Control")).toBe("no-store");
    expect(JSON.stringify(await allowed.json())).not.toContain("wls_creator");
    expect(provisionReferralLink).toHaveBeenCalledWith(
      body,
      expect.objectContaining({ audit: expect.objectContaining({ performedByUserId: "usr_test" }) }),
    );
  });

  it("rejects nested unknowns and invalid creator tuples before provisioning", async () => {
    const provisionReferralLink = vi.fn(createServices().provisionReferralLink);
    const app = adminAppFor(createServices({ provisionReferralLink }));
    for (const body of [
      {
        signupId: "wls_creator",
        tuple: { utm_source: "creator", utm_medium: "video", utm_campaign: "launch", unknown: true },
      },
      { signupId: "wls_creator", tuple: { utm_source: "other", utm_medium: "video", utm_campaign: "launch" } },
      {
        signupId: "wls_creator",
        tuple: { utm_source: "creator", utm_medium: "x".repeat(121), utm_campaign: "launch" },
      },
      { signupId: "wls_creator", tuple: { utm_source: "creator", utm_medium: "video", utm_campaign: "2026/08/02" } },
    ]) {
      const response = await app.request("/waitlist/referral-link/provision", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Chase-Sets-CSRF": "1" },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
    expect(provisionReferralLink).not.toHaveBeenCalled();
  });

  it("keeps stale provisioning failures private and out of logs", async () => {
    const sensitiveFailure = "wls_stale stale@example.com wlr_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const provisionReferralLink = vi.fn(async () => {
      throw new Error(sensitiveFailure);
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const response = await adminAppFor(createServices({ provisionReferralLink })).request(
        "/waitlist/referral-link/provision",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Chase-Sets-CSRF": "1" },
          body: JSON.stringify({
            signupId: "wls_stale",
            tuple: { utm_source: "creator", utm_medium: "video", utm_campaign: "launch" },
          }),
        },
      );
      const responseText = await response.text();
      expect(response.status).toBe(400);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(responseText).not.toContain("wls_stale");
      expect(responseText).not.toContain("stale@example.com");
      expect(responseText).not.toContain("wlr_");
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("requires public-presence.view for the campaign analytics dashboard and returns its three sections", async () => {
    const services = createServices();
    const forbidden = await adminAppFor(services, actorWithPermissions()).request("/waitlist/campaign-analytics");
    expect(forbidden.status).toBe(403);

    const app = adminAppFor(services);
    const response = await app.request("/waitlist/campaign-analytics");

    expect(response.status).toBe(200);
    expect(services.getCampaignQualityMetrics).toHaveBeenCalledTimes(1);
    expect(services.getCampaignChannelAttribution).toHaveBeenCalledTimes(1);
    expect(services.getWaveOneAdmissionBarStatus).toHaveBeenCalledTimes(1);
    const body = (await response.json()) as { quality: unknown; channelAttribution: unknown; admissionBar: unknown };
    expect(body).toHaveProperty("quality");
    expect(body).toHaveProperty("channelAttribution");
    expect(body).toHaveProperty("admissionBar");
    expect(body.admissionBar).toMatchObject({
      goals: { minTotalSignups: 777, minQualifiedSellers: 77, minQualifiedSellersPerGame: 7 },
      totalSignups: 0,
      qualifiedSellerCount: 0,
      totalSignupsMet: false,
      qualifiedSellersMet: false,
      gameCoverage: [],
      allGamesCovered: false,
      admitted: false,
    });
  });

  it("returns the command-owned wave admission and rollout exposure snapshot", async () => {
    const services = createServices();
    const response = await adminAppFor(services, actorWithPermissions(["public-presence.manage"])).request(
      "/waitlist/waves/2/admit",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          checkoutFailureRatePercent: 1.2,
          projectionsNearRealTime: true,
          supportWithinSoloOperatorCapacity: true,
        }),
      },
    );
    expect(response.status).toBe(201);
    expect(services.admitWave).toHaveBeenCalledWith(
      expect.objectContaining({ waveNumber: 2, checkoutFailureRatePercent: 1.2 }),
      expect.objectContaining({ tenantId: "tnt_test" }),
    );
    await expect(response.json()).resolves.toMatchObject({
      configuredInviteCount: 100,
      rolloutExposurePercent: 10,
      policyDocumentId: "pol_wave",
    });
  });

  it.each(["null", "[]", '"text"', "{"])("refuses a wave admission whose body is not an object: %s", async (body) => {
    const services = createServices();
    const response = await adminAppFor(services, actorWithPermissions(["public-presence.manage"])).request(
      "/waitlist/waves/1/admit",
      { method: "POST", headers: { "Content-Type": "application/json" }, body },
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "validation_failed" } });
    expect(services.admitWave).not.toHaveBeenCalled();
  });

  it("admits wave 1 without a body, as the runbook calls it", async () => {
    const services = createServices();
    const response = await adminAppFor(services, actorWithPermissions(["public-presence.manage"])).request(
      "/waitlist/waves/1/admit",
      { method: "POST" },
    );
    expect(response.status).toBe(201);
    expect(services.admitWave).toHaveBeenCalledOnce();
  });

  it("forwards cohort-quality signup fields to submitWaitlistSignup", async () => {
    const submitWaitlistSignup = vi.fn(async () => ({ signupId: "wls_seller", version: 1, answersKey: "key_test" }));
    const app = publicAppFor(createServices({ submitWaitlistSignup }));
    const response = await app.request("/waitlist", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "203.0.113.30",
      },
      body: JSON.stringify({
        ...validSignup,
        role: "sell",
        games: ["pokemon", "yu-gi-oh"],
        hasStoreLink: true,
        storeUrl: "https://example-store.com",
        inventorySize: "500_to_2000",
      }),
    });

    expect(response.status).toBe(201);
    expect(submitWaitlistSignup).toHaveBeenCalledWith(
      expect.objectContaining({
        games: ["pokemon", "yu-gi-oh"],
        hasStoreLink: true,
        storeUrl: "https://example-store.com",
        inventorySize: "500_to_2000",
      }),
      expect.anything(),
    );
  });

  it("forwards only the fields present on a welcome-page cohort-quality save", async () => {
    const provideWaitlistCohortQuality = vi.fn(async () => ({ signupId: "wls_public", version: 2 }));
    const app = publicAppFor(createServices({ provideWaitlistCohortQuality }));

    const response = await app.request("/waitlist/wls_public/cohort-quality", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "203.0.113.40",
      },
      body: JSON.stringify({ answersKey: "key_test", games: ["pokemon"] }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ id: "wls_public", version: 2, status: "saved" });
    // Individual save: only the games field travels; inventory/store fields
    // must stay absent so the domain leaves them untouched.
    expect(provideWaitlistCohortQuality).toHaveBeenCalledWith(
      { signupId: "wls_public", answersKey: "key_test", games: ["pokemon"] },
      expect.anything(),
    );
  });

  it.each([{}, { answersKey: 7 }])("reads a key that is not text as none: %j", async (key) => {
    const provideWaitlistCohortQuality = vi.fn(async () => ({ signupId: "wls_public", version: 2 }));
    await publicAppFor(createServices({ provideWaitlistCohortQuality })).request(
      "/waitlist/wls_public/cohort-quality",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": "203.0.113.41",
        },
        body: JSON.stringify({ ...key, games: ["pokemon"] }),
      },
    );

    expect(provideWaitlistCohortQuality).toHaveBeenCalledWith(
      { signupId: "wls_public", answersKey: null, games: ["pokemon"] },
      expect.anything(),
    );
  });

  it.each(['"text"', "7", "true", "null", "[]", "{"])("refuses a body that is not an object: %s", async (body) => {
    const services = createServices();
    const app = publicAppFor(services);
    for (const path of ["/waitlist", "/waitlist/wls_public/cohort-quality"]) {
      const response = await app.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.42" },
        body,
      });
      expect(response.status, path).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: { code: "validation_failed" } });
    }
    expect(services.submitWaitlistSignup).not.toHaveBeenCalled();
    expect(services.provideWaitlistCohortQuality).not.toHaveBeenCalled();
  });

  it("answers a failure of its own without the driver's words, and a refusal with its reason", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const driver = async (): Promise<never> => {
      throw new Error("connect ECONNREFUSED 10.0.0.4:5432");
    };
    const refusal = async (): Promise<never> => {
      throw new PublicPresenceDomainError("A reason to show.");
    };
    const post = (app: Hono<PublicPresenceApiEnv>, path: string) => {
      app.onError(errorHandler);
      return app.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.43" },
        body: JSON.stringify(validSignup),
      });
    };
    const answers = (fails: () => Promise<never>) => {
      const services = createServices({
        submitWaitlistSignup: fails,
        provideWaitlistCohortQuality: fails,
        admitWave: fails,
      });
      return Promise.all([
        post(publicAppFor(services), "/waitlist"),
        post(publicAppFor(services), "/waitlist/wls_public/cohort-quality"),
        post(adminAppFor(services, actorWithPermissions(["public-presence.manage"])), "/waitlist/waves/1/admit"),
      ]);
    };

    for (const response of await answers(driver)) {
      expect(response.status).toBe(500);
      await expect(response.text()).resolves.not.toContain("ECONNREFUSED");
    }
    const refused = await answers(refusal);
    expect(refused.map((response) => response.status)).toEqual([400, 400, 409]);
    for (const response of refused) {
      await expect(response.json()).resolves.toMatchObject({ error: { message: "A reason to show." } });
    }
    quiet.mockRestore();
  });

  it("answers an unsubscribe request with the choice, and refuses a key nobody has", async () => {
    const setWaitlistEmails = vi.fn(async ({ linkKey }: { linkKey: string }) => linkKey === "ab".repeat(32));
    const app = publicAppFor(createServices({ setWaitlistEmails }));
    const post = (body: string) =>
      app.request("/waitlist/emails", { method: "POST", headers: { "Content-Type": "application/json" }, body });

    for (const key of ["ab".repeat(32), "nobody's"]) {
      for (const wanted of [false, true]) {
        const response = await post(JSON.stringify({ key, wanted }));
        const known = key !== "nobody's";
        expect(response.status).toBe(known ? 200 : 404);
        expect(await response.json()).toEqual(
          known
            ? { status: wanted ? "on" : "off" }
            : { error: { code: "not_found", message: "This unsubscribe link does not work." } },
        );
        expect(setWaitlistEmails).toHaveBeenLastCalledWith({ linkKey: key, wanted }, expect.anything());
      }
    }
    setWaitlistEmails.mockClear();
    for (const body of ["", "[]", "{}", '{"key":1,"wanted":false}', '{"key":"a","wanted":"no"}']) {
      expect((await post(body)).status).toBe(400);
    }
    expect(setWaitlistEmails).not.toHaveBeenCalled();
  });

  it("rejects a cohort-quality save for a malformed signup id", async () => {
    const provideWaitlistCohortQuality = vi.fn(async () => ({ signupId: "wls_public", version: 2 }));
    const app = publicAppFor(createServices({ provideWaitlistCohortQuality }));

    const response = await app.request("/waitlist/not-a-signup-id/cohort-quality", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "203.0.113.41",
      },
      body: JSON.stringify({ games: ["pokemon"] }),
    });

    expect(response.status).toBe(400);
    expect(provideWaitlistCohortQuality).not.toHaveBeenCalled();
  });

  it("passes an admin sort selection through to the read model", async () => {
    const services = createServices();
    const app = adminAppFor(services);

    const list = await app.request("/waitlist?sort=referrals");
    const exportResponse = await app.request("/waitlist/export?sort=referrals");

    expect(list.status).toBe(200);
    expect(exportResponse.status).toBe(200);
    expect(services.listWaitlistSignups).toHaveBeenCalledWith(expect.objectContaining({ sort: "referrals" }));
  });

  it("attributes a signup submitted with a referral code", async () => {
    const submitWaitlistSignup = vi.fn(async () => ({ signupId: "wls_referred", version: 1, answersKey: "key_test" }));
    const app = publicAppFor(createServices({ submitWaitlistSignup }));
    const response = await app.request("/waitlist", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "203.0.113.20",
      },
      body: JSON.stringify({ ...validSignup, referredBySignupId: "wls_referrer" }),
    });

    expect(response.status).toBe(201);
    expect(submitWaitlistSignup).toHaveBeenCalledWith(
      expect.objectContaining({ referredBySignupId: "wls_referrer" }),
      expect.anything(),
    );
  });

  it("returns a referral summary for a well-formed signup id and rejects malformed ids", async () => {
    const getWaitlistReferralSummary = vi.fn(async () => ({
      referralCount: 2,
      referralGoal: 3,
      queuePosition: 41,
      totalSignups: 120,
      positionsAdvanced: 12,
    }));
    const app = publicAppFor(createServices({ getWaitlistReferralSummary }));

    const valid = await app.request("/waitlist/wls_public/referral-summary");
    expect(valid.status).toBe(200);
    await expect(valid.json()).resolves.toEqual({
      referralCount: 2,
      referralGoal: 3,
      queuePosition: 41,
      totalSignups: 120,
      positionsAdvanced: 12,
    });
    expect(getWaitlistReferralSummary).toHaveBeenCalledWith("wls_public");

    const malformed = await app.request("/waitlist/not-a-signup-id/referral-summary");
    expect(malformed.status).toBe(400);
    expect(getWaitlistReferralSummary).toHaveBeenCalledTimes(1);
  });

  it("answers 404 for a signup id that was never recorded", async () => {
    const app = publicAppFor(createServices({ getWaitlistReferralSummary: vi.fn(async () => null) }));

    const response = await app.request("/waitlist/wls_unknown/referral-summary");

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "not_found" } });
  });

  it("exposes the rounded, threshold-gated waitlist counter publicly", async () => {
    const getWaitlistCounter = vi.fn(async () => ({ displayCount: 125 }));
    const app = publicAppFor(createServices({ getWaitlistCounter }));

    const response = await app.request("/waitlist/count");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ displayCount: 125 });
    expect(getWaitlistCounter).toHaveBeenCalledTimes(1);
  });

  it("returns a null display count below the waitlist counter threshold", async () => {
    const app = publicAppFor(createServices());

    const response = await app.request("/waitlist/count");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ displayCount: null });
  });

  it("exposes active promo bar messages publicly", async () => {
    const services = createPromoBarServices({
      listActivePromoBarMessages: vi.fn(async () => [
        {
          id: "pbm_shipping",
          title: "Earn 5% toward shipping.",
          description: null,
          href: "/order-protection",
          link_label: "Learn more",
          tone: "success",
          is_active: true,
          display_order: 10,
          starts_at: null,
          ends_at: null,
          created_at: new Date(0).toISOString(),
          updated_at: new Date(0).toISOString(),
        } satisfies PromoBarMessage,
      ]),
    });
    const response = await publicPromoBarAppFor(services).request("/promo-bar-messages");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      items: [{ id: "pbm_shipping", title: "Earn 5% toward shipping." }],
    });
  });

  it("captures bounded waitlist analytics events", async () => {
    const { app, record } = publicAnalyticsAppFor();
    const response = await app.request("/analytics/waitlist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        event: "cta_clicked",
        section: "hero",
        target: "waitlist_form",
        role: "sell",
        interest: "low-sales-fees",
        variant: "seller_first_v1",
        page_path: "/?utm_source=launch&utm_campaign=beta",
        utm_source: "launch",
        utm_medium: "social",
        utm_campaign: "founder wave",
      }),
    });

    expect(response.status).toBe(204);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "cta_clicked",
        section: "hero",
        target: "waitlist_form",
        role: "sell",
        page_path: "/?utm_source=launch&utm_campaign=beta",
        utm_campaign: "founder wave",
      }),
    );
  });

  it("records only bounded disclosure labels and variant", async () => {
    const { app, record } = publicAnalyticsAppFor();
    for (const [section, target] of [
      ["fee_comparison", "fee_comparison_source_note"],
      ["founders_offer", "founders_terms"],
      ["compare_tcgplayer", "waitlist_form"],
      ["game_roster", "magic-the-gathering"],
    ]) {
      const response = await app.request("/analytics/waitlist", {
        method: "POST",
        body: JSON.stringify({ event: "disclosure_opened", section, target, variant: "seller_first_v2" }),
      });
      expect(response.status).toBe(204);
      expect(record).toHaveBeenLastCalledWith(
        expect.objectContaining({ event: "disclosure_opened", section, target, variant: "seller_first_v2" }),
      );
    }
    for (const bad of [
      { section: "seller@example.com", target: "product_preview_trust" },
      { section: "product_preview", target: "free text" },
      { section: "product_preview", target: "https://example.test" },
    ]) {
      const response = await app.request("/analytics/waitlist", {
        method: "POST",
        body: JSON.stringify({ event: "disclosure_opened", ...bad }),
      });
      expect(response.status).toBe(400);
    }
    expect(record).toHaveBeenCalledTimes(4);
  });

  it("counts a label the pages do not send as other", async () => {
    const { app, record } = publicAnalyticsAppFor();
    const response = await app.request("/analytics/waitlist", {
      method: "POST",
      body: JSON.stringify({
        event: "cta_clicked",
        section: "launch_timeline",
        target: "sent-by-nobody",
        field: "field-1",
        role: "sell",
        interest: "constructor",
        variant: "seller_first_v9",
        status: "ok",
      }),
    });

    expect(response.status).toBe(204);
    expect(record).toHaveBeenCalledWith({
      event: "cta_clicked",
      section: "other",
      target: "other",
      field: "other",
      role: "sell",
      interest: "other",
      variant: "other",
      status: "other",
      page_path: null,
      utm_source: null,
      utm_medium: null,
      utm_campaign: null,
      checked: null,
    });
  });

  it("limits waitlist analytics events by the visitor's address", async () => {
    const { app, record } = publicAnalyticsAppFor();
    const send = (address: string) =>
      app.request("/analytics/waitlist", {
        method: "POST",
        headers: { "x-forwarded-for": address },
        body: JSON.stringify({ event: "landing_page_view" }),
      });
    for (let sent = 0; sent < 300; sent += 1) {
      expect((await send("203.0.113.9")).status).toBe(204);
    }

    const refused = await send("203.0.113.9");
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: { code: "rate_limited" } });
    expect(record).toHaveBeenCalledTimes(300);
    expect((await send("198.51.100.7")).status).toBe(204);
  });

  it("rejects unsupported waitlist analytics events and non-POST methods", async () => {
    const { app, record } = publicAnalyticsAppFor();
    const invalid = await app.request("/analytics/waitlist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "email_submitted", email: "seller@example.com" }),
    });
    const get = await app.request("/analytics/waitlist");

    expect(invalid.status).toBe(400);
    expect(get.status).toBe(405);
    expect(get.headers.get("Allow")).toBe("POST");
    expect(record).not.toHaveBeenCalled();
  });

  it("rejects arbitrary waitlist analytics label text before recording", async () => {
    const { app, record } = publicAnalyticsAppFor();
    const response = await app.request("/analytics/waitlist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        event: "cta_clicked",
        section: "seller@example.com",
        target: "waitlist form",
        role: "sell",
      }),
    });

    expect(response.status).toBe(400);
    expect(record).not.toHaveBeenCalled();
  });

  it("rejects unbounded waitlist analytics source fields before recording", async () => {
    const { app, record } = publicAnalyticsAppFor();
    const urlResponse = await app.request("/analytics/waitlist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        event: "landing_page_view",
        page_path: "https://evil.example/?email=seller@example.com",
        utm_source: "launch",
      }),
    });
    const emailResponse = await app.request("/analytics/waitlist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        event: "landing_page_view",
        page_path: "/?utm_source=seller@example.com",
        utm_source: "seller@example.com",
      }),
    });

    expect(urlResponse.status).toBe(400);
    expect(emailResponse.status).toBe(400);
    expect(record).not.toHaveBeenCalled();
  });

  it("protects promo bar management with public-presence.view", async () => {
    const services = createPromoBarServices();
    const forbidden = adminPromoBarAppFor(services, actorWithPermissions()).request("/promo-bar-messages");
    await expect(forbidden).resolves.toHaveProperty("status", 403);

    const app = adminPromoBarAppFor(services);
    const list = await app.request("/promo-bar-messages");
    const create = await app.request("/promo-bar-messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "0% fees on beta listings.",
        href: "/sales-fees",
        linkLabel: "Seller fees",
        tone: "success",
        isActive: true,
        displayOrder: 20,
      }),
    });

    expect(list.status).toBe(200);
    expect(create.status).toBe(201);
    expect(services.createPromoBarMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "0% fees on beta listings.",
        href: "/sales-fees",
        linkLabel: "Seller fees",
      }),
    );
  });

  it.each([
    ["POST", "/promo-bar-messages"],
    ["PUT", "/promo-bar-messages/pbm_created"],
  ])("asks for a title when the body of %s %s is not an object", async (method, path) => {
    const query = vi.fn();
    const app = adminPromoBarAppFor(createPromoBarRuntime({ query } as never));

    for (const body of ["null", "[]", "1", '"a"', "{", ""]) {
      const response = await app.request(path, { method, headers: { "Content-Type": "application/json" }, body });

      expect(response.status, body).toBe(400);
      await expect(response.json(), body).resolves.toEqual({
        error: { code: "validation_failed", message: "Promo bar title is required." },
      });
    }
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    ["POST", "/promo-bar-messages"],
    ["PUT", "/promo-bar-messages/pbm_created"],
  ])("answers a database failure on %s %s without the driver's words", async (method, path) => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const query = vi.fn(async () => {
      throw Object.assign(new Error("connect ECONNREFUSED 10.0.0.4:5432"), { code: "ECONNREFUSED" });
    });
    const app = adminPromoBarAppFor(createPromoBarRuntime({ query } as never));
    app.onError(errorHandler);

    const response = await app.request(path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Fee holiday" }),
    });

    expect(query).toHaveBeenCalledOnce();
    expect(response.status).toBe(500);
    await expect(response.text()).resolves.not.toContain("ECONNREFUSED");
    quiet.mockRestore();
  });

  it.each<[body: Record<string, unknown>, message: string]>([
    [{ title: " " }, "Promo bar title is required."],
    [{ title: { toString: 1 } }, "Promo bar title is required."],
    [{ title: "a", startsAt: "soon" }, "Promo bar dates must be valid dates with a time zone."],
    [{ title: "a", startsAt: "0000-01-01T00:00Z" }, "Promo bar dates must be valid dates with a time zone."],
    [{ title: "a", endsAt: "9999-12-31T23:59-05:00" }, "Promo bar dates must be valid dates with a time zone."],
    [
      { title: "a", startsAt: "2026-01-02T00:00Z", endsAt: "2026-01-01T00:00Z" },
      "Promo bar end date must be after the start date.",
    ],
    [{ title: "a", href: "browse" }, "Promo bar links must be internal paths or HTTPS URLs."],
    ...[2 ** 31, "-2147483649", 1e21, { toString: 1 }].map((displayOrder): [Record<string, unknown>, string] => [
      { title: "a", displayOrder },
      "Promo bar display order must be a number from -2,147,483,648 to 2,147,483,647.",
    ]),
    ...[
      { title: "a\0b" },
      { title: "a", description: "\0" },
      { title: "a", href: "/a\0" },
      { title: "a", linkLabel: "a\0" },
    ].map((body): [Record<string, unknown>, string] => [body, "Promo bar texts must not hold a null character."]),
  ])("refuses the promo bar message %j before the database", async (body, message) => {
    const query = vi.fn();
    const app = adminPromoBarAppFor(createPromoBarRuntime({ query } as never));
    app.onError(errorHandler);

    for (const [method, path] of [
      ["POST", "/promo-bar-messages"],
      ["PUT", "/promo-bar-messages/pbm_created"],
    ] as const) {
      const response = await app.request(path, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      expect(response.status, method).toBe(400);
      await expect(response.json(), method).resolves.toEqual({ error: { code: "validation_failed", message } });
    }
    expect(query).not.toHaveBeenCalled();
  });

  it("returns command snapshots for promo bar management writes", async () => {
    const createdMessage = {
      id: "pbm_created",
      title: "0% fees on beta listings.",
      description: null,
      href: "/sales-fees",
      link_label: "Seller fees",
      tone: "success",
      is_active: true,
      display_order: 20,
      starts_at: null,
      ends_at: null,
      created_at: "2026-06-15T00:00:00.000Z",
      updated_at: "2026-06-15T00:00:00.000Z",
    } satisfies PromoBarMessage;
    const updatedMessage = { ...createdMessage, title: "Updated fees", updated_at: "2026-06-15T00:01:00.000Z" };
    const inactiveMessage = { ...updatedMessage, is_active: false, updated_at: "2026-06-15T00:02:00.000Z" };
    const services = createPromoBarServices({
      createPromoBarMessage: vi.fn(async () => createdMessage),
      updatePromoBarMessage: vi.fn(async () => updatedMessage),
      setPromoBarMessageActive: vi.fn(async (_id, isActive) => (isActive ? updatedMessage : inactiveMessage)),
      deletePromoBarMessage: vi.fn(async () => true),
    });
    const app = adminPromoBarAppFor(services);

    const create = await app.request("/promo-bar-messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "0% fees on beta listings." }),
    });
    const update = await app.request("/promo-bar-messages/pbm_created", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Updated fees" }),
    });
    const activate = await app.request("/promo-bar-messages/pbm_created/activate", { method: "POST" });
    const deactivate = await app.request("/promo-bar-messages/pbm_created/deactivate", { method: "POST" });
    const deleted = await app.request("/promo-bar-messages/pbm_created", { method: "DELETE" });

    await expect(create.json()).resolves.toMatchObject({ id: "pbm_created", title: "0% fees on beta listings." });
    await expect(update.json()).resolves.toMatchObject({ id: "pbm_created", title: "Updated fees" });
    await expect(activate.json()).resolves.toMatchObject({ id: "pbm_created", is_active: true });
    await expect(deactivate.json()).resolves.toMatchObject({ id: "pbm_created", is_active: false });
    await expect(deleted.json()).resolves.toEqual({ id: "pbm_created", status: "deleted" });
  });
});
