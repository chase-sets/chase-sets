import { t } from "@chase-sets/localization";
import { Hono } from "hono";
import type { AuthenticatedApiEnv } from "@chase-sets/auth-context";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createInMemoryRateLimiter,
  createPolicyBackedRateLimiter,
  type RateLimitRuleResolver,
} from "@chase-sets/http/rate-limit";
import type { PublicPresenceServices } from "./support/runtime-support/services";
import type { PromoBarMessageTone } from "./features/promo-bar/api/contracts";
import type { PromoBarServices } from "./features/promo-bar/api/runtime";
import { createWaitlistAnalyticsRoutes } from "./features/waitlist/api/analytics";
import type { WaitlistServices } from "./features/waitlist/api/runtime";
import { PublicPresenceDomainError } from "./features/waitlist/domain/common";
import type { AccountId, TenantId, UserId } from "@chase-sets/primitives/typed-ids";
import { createPublicPolicyValuesRoutes } from "./features/help/api/public-policy-values";
import { normalizeReferralLinkProvisioningRequest } from "./features/waitlist/domain/public-referral-code";
import { isUnhandledVariant } from "@chase-sets/primitives/unhandled-variant";

export type PublicPresenceApiEnv = AuthenticatedApiEnv;
export { createWaitlistAnalyticsRoutes } from "./features/waitlist/api/analytics";

const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX = 20;
const WAITLIST_SIGNUP_RATE_LIMIT_SURFACE = "public-presence.waitlist.submit";
const REFERRAL_SUMMARY_RATE_LIMIT_MAX = 60;
const waitlistReferralSummaryRateLimiter = createInMemoryRateLimiter({
  keyPrefix: "public-presence:waitlist-referral-summary",
  max: REFERRAL_SUMMARY_RATE_LIMIT_MAX,
  windowMs: RATE_LIMIT_WINDOW_MS,
});
const waitlistSignupIdPattern = /^wls_[0-9a-z]+$/;
// Welcome-page cohort-quality saves fire once per field change (chips,
// select, store link), so the ceiling matches the read-side referral-summary
// limiter rather than the much tighter signup-submit limiter.
const waitlistCohortQualityRateLimiter = createInMemoryRateLimiter({
  keyPrefix: "public-presence:waitlist-cohort-quality",
  max: REFERRAL_SUMMARY_RATE_LIMIT_MAX,
  windowMs: RATE_LIMIT_WINDOW_MS,
});

// A mail provider presses many readers' unsubscribe buttons from few addresses, and a key cannot be guessed, so
// this only keeps one address from flooding the database.
const waitlistEmailChoiceRateLimiter = createInMemoryRateLimiter({
  keyPrefix: "public-presence:waitlist-email-choice",
  max: 300,
  windowMs: RATE_LIMIT_WINDOW_MS,
});

/** The words of a refusal this context made; any other failure goes on to the host, which answers without its text. */
function refusalMessage(error: unknown): string {
  if (error instanceof PublicPresenceDomainError && !isUnhandledVariant(error)) {
    return error.message;
  }
  throw error;
}

/** A request's JSON object, or null for any other body. */
async function readJsonObject(request: Readonly<{ json: () => Promise<unknown> }>) {
  const body = await request.json().catch(() => null);
  return body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}

function isReferralSummaryRateLimited(request: Request) {
  return waitlistReferralSummaryRateLimiter.check(request).limited;
}

function publicEventStoreContext(): EventStoreContext {
  return {
    tenantId: "tnt_public_presence" as TenantId,
    audit: {
      performedByUserId: "usr_public_presence" as UserId,
      forAccountId: "acc_public_presence" as AccountId,
    },
  };
}

function actorEventStoreContext(actor: NonNullable<PublicPresenceApiEnv["Variables"]["actor"]>): EventStoreContext {
  return {
    tenantId: actor.tenantId as TenantId,
    audit: {
      performedByUserId: actor.userId as UserId,
      forAccountId: actor.accountId as AccountId,
    },
  };
}

function requireActor(
  c: {
    get(key: "actor"): PublicPresenceApiEnv["Variables"]["actor"];
  },
  permission: "public-presence.view" | "public-presence.manage",
) {
  const actor = c.get("actor");
  if (!actor) {
    return {
      actor: null,
      response: new Response(
        JSON.stringify({
          error: { code: "authentication_required", message: t("publicPresence.api.authentication.required") },
        }),
        {
          status: 401,
          headers: { "Content-Type": "application/json" },
        },
      ),
    };
  }

  if (!actor.permissions.includes(permission)) {
    return {
      actor: null,
      response: new Response(
        JSON.stringify({ error: { code: "authorization_forbidden", message: t("publicPresence.api.forbidden") } }),
        {
          status: 403,
          headers: { "Content-Type": "application/json" },
        },
      ),
    };
  }

  return { actor, response: null };
}

/** What JavaScript makes of a JSON value, or a refusal of one it cannot convert, such as `{ "toString": 1 }`. */
function converted<Value>(convert: () => Value, refusal: string): Value {
  try {
    return convert();
  } catch {
    throw new PublicPresenceDomainError(refusal);
  }
}

function readPromoBarMessageBody(body: Record<string, unknown>) {
  return {
    title: converted(() => String(body.title ?? ""), "Promo bar title is required."),
    description: typeof body.description === "string" ? body.description : null,
    href: typeof body.href === "string" ? body.href : null,
    linkLabel: typeof body.linkLabel === "string" ? body.linkLabel : null,
    tone: typeof body.tone === "string" ? (body.tone as PromoBarMessageTone) : undefined,
    isActive: typeof body.isActive === "boolean" ? body.isActive : true,
    displayOrder: converted(
      () => Number(body.displayOrder ?? 100),
      "Promo bar display order must be a number from -2,147,483,648 to 2,147,483,647.",
    ),
    startsAt: typeof body.startsAt === "string" ? body.startsAt : null,
    endsAt: typeof body.endsAt === "string" ? body.endsAt : null,
  };
}

function csvCell(value: unknown) {
  const text = Array.isArray(value) ? value.join("; ") : String(value ?? "");
  return `"${text.replace(/"/g, '""')}"`;
}

export function createPublicWaitlistRoutes(services: WaitlistServices, resolveRateLimitRule?: RateLimitRuleResolver) {
  const app = new Hono<PublicPresenceApiEnv>();
  const waitlistSignupRateLimiter = createPolicyBackedRateLimiter(
    WAITLIST_SIGNUP_RATE_LIMIT_SURFACE,
    { max: RATE_LIMIT_MAX, windowMs: RATE_LIMIT_WINDOW_MS },
    resolveRateLimitRule ?? (async (_surface, defaults) => defaults),
    { keyPrefix: "public-presence:waitlist" },
  );

  app.post("/waitlist", async (c) => {
    const rateLimit = await waitlistSignupRateLimiter.check(c.req.raw);
    if (rateLimit.limited) {
      return c.json({ error: { code: "rate_limited", message: t("publicPresence.api.rate.limited") } }, 429);
    }

    const body = await readJsonObject(c.req);
    if (!body) {
      return c.json({ error: { code: "validation_failed", message: t("publicPresence.api.request.failed") } }, 400);
    }
    const source = (body.source ?? {}) as Record<string, unknown>;
    if (typeof body.website === "string" && body.website.trim().length > 0) {
      return c.json({ error: { code: "spam_rejected", message: t("publicPresence.api.request.failed") } }, 400);
    }

    try {
      const result = await services.submitWaitlistSignup(
        {
          email: String(body.email ?? ""),
          role: String(body.role ?? ""),
          interests: Array.isArray(body.interests) ? body.interests.map(String) : [],
          marketingConsent: Boolean(body.marketingConsent),
          referredBySignupId: typeof body.referredBySignupId === "string" ? body.referredBySignupId : null,
          games: Array.isArray(body.games) ? body.games.map(String) : [],
          hasStoreLink: Boolean(body.hasStoreLink),
          storeUrl: typeof body.storeUrl === "string" ? body.storeUrl : null,
          inventorySize: typeof body.inventorySize === "string" ? body.inventorySize : null,
          source: {
            pagePath: String(source.pagePath ?? "/"),
            referrer: typeof source.referrer === "string" ? source.referrer : null,
            utmSource: typeof source.utmSource === "string" ? source.utmSource : null,
            utmMedium: typeof source.utmMedium === "string" ? source.utmMedium : null,
            utmCampaign: typeof source.utmCampaign === "string" ? source.utmCampaign : null,
            utmContent: typeof source.utmContent === "string" ? source.utmContent : null,
            utmTerm: typeof source.utmTerm === "string" ? source.utmTerm : null,
          },
        },
        publicEventStoreContext(),
      );

      return result.answersKey === null
        ? c.json({ id: result.signupId, version: result.version, status: "already-joined" })
        : c.json(
            { id: result.signupId, version: result.version, status: "joined", answersKey: result.answersKey },
            201,
          );
    } catch (error) {
      return c.json({ error: { code: "validation_failed", message: refusalMessage(error) } }, 400);
    }
  });

  app.post("/waitlist/:signupId/cohort-quality", async (c) => {
    if (waitlistCohortQualityRateLimiter.check(c.req.raw).limited) {
      return c.json({ error: { code: "rate_limited", message: t("publicPresence.api.rate.limited") } }, 429);
    }

    const signupId = c.req.param("signupId");
    if (!waitlistSignupIdPattern.test(signupId)) {
      return c.json({ error: { code: "validation_failed", message: t("publicPresence.api.request.failed") } }, 400);
    }

    const body = await readJsonObject(c.req);
    if (!body) {
      return c.json({ error: { code: "validation_failed", message: t("publicPresence.api.request.failed") } }, 400);
    }
    // Individual saves: only fields present on the request body update the
    // signup's cohort-quality record; everything else keeps its value.
    const fields: {
      games?: readonly string[];
      inventorySize?: string | null;
      hasStoreLink?: boolean;
      storeUrl?: string | null;
    } = {};
    if (Array.isArray(body.games)) {
      fields.games = body.games.map(String);
    }
    if ("inventorySize" in body) {
      fields.inventorySize = typeof body.inventorySize === "string" ? body.inventorySize : null;
    }
    if ("hasStoreLink" in body) {
      fields.hasStoreLink = Boolean(body.hasStoreLink);
    }
    if ("storeUrl" in body) {
      fields.storeUrl = typeof body.storeUrl === "string" ? body.storeUrl : null;
    }

    try {
      const result = await services.provideWaitlistCohortQuality(
        { signupId, answersKey: typeof body.answersKey === "string" ? body.answersKey : null, ...fields },
        publicEventStoreContext(),
      );
      return c.json({ id: result.signupId, version: result.version, status: "saved" });
    } catch (error) {
      return c.json({ error: { code: "validation_failed", message: refusalMessage(error) } }, 400);
    }
  });

  app.post("/waitlist/emails", async (c) => {
    if (waitlistEmailChoiceRateLimiter.check(c.req.raw).limited) {
      return c.json({ error: { code: "rate_limited", message: t("publicPresence.api.rate.limited") } }, 429);
    }

    const body = await readJsonObject(c.req);
    if (!body || typeof body.key !== "string" || typeof body.wanted !== "boolean") {
      return c.json({ error: { code: "validation_failed", message: t("publicPresence.api.request.failed") } }, 400);
    }

    // A key nobody has and a text that is no key are refused alike.
    const params = { linkKey: body.key, wanted: body.wanted };
    if (!(await services.setWaitlistEmails(params, publicEventStoreContext()))) {
      return c.json(
        { error: { code: "not_found", message: t("publicPresence.api.waitlist.emails.link.not.found") } },
        404,
      );
    }
    return c.json({ status: body.wanted ? "on" : "off" });
  });

  app.get("/waitlist/count", async (c) => {
    return c.json(await services.getWaitlistCounter());
  });

  app.get("/waitlist/:signupId/referral-summary", async (c) => {
    if (isReferralSummaryRateLimited(c.req.raw)) {
      return c.json({ error: { code: "rate_limited", message: t("publicPresence.api.rate.limited") } }, 429);
    }

    const signupId = c.req.param("signupId");
    if (!waitlistSignupIdPattern.test(signupId)) {
      return c.json({ error: { code: "validation_failed", message: t("publicPresence.api.request.failed") } }, 400);
    }

    const summary = await services.getWaitlistReferralSummary(signupId);
    if (!summary) {
      return c.json({ error: { code: "not_found", message: t("publicPresence.api.waitlist.signup.not.found") } }, 404);
    }

    return c.json(summary);
  });

  return app;
}

export function createPublicPromoBarRoutes(services: PromoBarServices) {
  const app = new Hono<PublicPresenceApiEnv>();

  app.get("/promo-bar-messages", async (c) => {
    return c.json({ items: await services.listActivePromoBarMessages() });
  });

  return app;
}

export function createAdminWaitlistRoutes(services: WaitlistServices) {
  const app = new Hono<PublicPresenceApiEnv>();

  app.get("/waitlist", async (c) => {
    const access = requireActor(c, "public-presence.view");
    if (access.response) {
      return access.response;
    }

    const limit = Number(c.req.query("limit") ?? 100);
    const offset = Number(c.req.query("offset") ?? 0);
    const result = await services.listWaitlistSignups({
      limit,
      offset,
      role: c.req.query("role"),
      interest: c.req.query("interest"),
      search: c.req.query("search"),
      sort: c.req.query("sort"),
    });

    return c.json({
      items: result.items,
      total: result.total,
      count: result.items.length,
    });
  });

  app.post("/waitlist/referral-link/provision", async (c) => {
    const noStoreHeaders = { "Cache-Control": "no-store", Pragma: "no-cache" };
    const access = requireActor(c, "public-presence.view");
    if (access.response) {
      for (const [key, value] of Object.entries(noStoreHeaders)) access.response.headers.set(key, value);
      return access.response;
    }
    if (c.req.header("X-Chase-Sets-CSRF") !== "1") {
      return c.json(
        { error: { code: "csrf_required", message: "Same-origin mutation proof is required." } },
        403,
        noStoreHeaders,
      );
    }

    try {
      const request = normalizeReferralLinkProvisioningRequest(await c.req.json());
      const receipt = await services.provisionReferralLink(request, actorEventStoreContext(access.actor!));
      return c.json(receipt, 200, noStoreHeaders);
    } catch {
      // Deliberately substituted: the underlying failure can name the private
      // signup id, its email, or a Public Referral Code, and none of those may
      // reach the response or the log.
      return c.json(
        { error: { code: "referral_link_provisioning_failed", message: "Referral link provisioning failed." } },
        400,
        noStoreHeaders,
      );
    }
  });

  app.get("/waitlist/metrics", async (c) => {
    const access = requireActor(c, "public-presence.view");
    if (access.response) {
      return access.response;
    }

    return c.json(await services.getWaitlistMetrics());
  });

  app.get("/waitlist/campaign-analytics", async (c) => {
    const access = requireActor(c, "public-presence.view");
    if (access.response) {
      return access.response;
    }

    const [quality, channelAttribution, admissionBar] = await Promise.all([
      services.getCampaignQualityMetrics(),
      services.getCampaignChannelAttribution(),
      services.getWaveOneAdmissionBarStatus(),
    ]);

    return c.json({ quality, channelAttribution, admissionBar });
  });

  app.post("/waitlist/waves/:waveNumber/admit", async (c) => {
    const access = requireActor(c, "public-presence.manage");
    if (access.response) return access.response;
    const waveNumber = Number(c.req.param("waveNumber"));
    if (![1, 2, 3].includes(waveNumber)) {
      return c.json({ error: { code: "validation_failed", message: "Wave number must be 1, 2, or 3." } }, 400);
    }
    // Wave 1 needs no details, so a request without a body is complete.
    const body = (await c.req.text()).trim() === "" ? {} : await readJsonObject(c.req);
    if (!body) {
      return c.json({ error: { code: "validation_failed", message: t("publicPresence.api.request.failed") } }, 400);
    }
    try {
      const result = await services.admitWave(
        {
          waveNumber: waveNumber as 1 | 2 | 3,
          checkoutFailureRatePercent:
            body.checkoutFailureRatePercent === undefined ? undefined : Number(body.checkoutFailureRatePercent),
          projectionsNearRealTime: body.projectionsNearRealTime === true,
          supportWithinSoloOperatorCapacity: body.supportWithinSoloOperatorCapacity === true,
        },
        actorEventStoreContext(access.actor!),
      );
      return c.json(result, 201);
    } catch (error) {
      return c.json({ error: { code: "wave_admission_blocked", message: refusalMessage(error) } }, 409);
    }
  });

  app.get("/waitlist/export", async (c) => {
    const access = requireActor(c, "public-presence.view");
    if (access.response) {
      return access.response;
    }

    const result = await services.listWaitlistSignups({
      limit: 500,
      offset: 0,
      role: c.req.query("role"),
      interest: c.req.query("interest"),
      search: c.req.query("search"),
      sort: c.req.query("sort"),
    });
    const rows = [
      [
        "email",
        "role",
        "interests",
        "page_path",
        "referrer",
        "utm_source",
        "utm_medium",
        "utm_campaign",
        "referred_by_signup_id",
        "referral_count",
        "games",
        "has_store_link",
        "store_url",
        "inventory_size",
        "submitted_at",
        "updated_at",
      ],
      ...result.items.map((item) => [
        item.email,
        item.role,
        item.interests,
        item.page_path,
        item.referrer,
        item.utm_source,
        item.utm_medium,
        item.utm_campaign,
        item.referred_by_signup_id,
        item.referral_count,
        item.games,
        item.has_store_link,
        item.store_url,
        item.inventory_size,
        item.submitted_at,
        item.updated_at,
      ]),
    ];
    const body = rows.map((row) => row.map(csvCell).join(",")).join("\n");

    return new Response(body, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="chase-sets-waitlist.csv"',
      },
    });
  });

  return app;
}

export function createAdminPromoBarRoutes(services: PromoBarServices) {
  const app = new Hono<PublicPresenceApiEnv>();

  app.get("/promo-bar-messages", async (c) => {
    const access = requireActor(c, "public-presence.view");
    if (access.response) {
      return access.response;
    }

    return c.json({ items: await services.listPromoBarMessages() });
  });

  app.post("/promo-bar-messages", async (c) => {
    const access = requireActor(c, "public-presence.view");
    if (access.response) {
      return access.response;
    }

    const body = (await readJsonObject(c.req)) ?? {};
    try {
      const message = await services.createPromoBarMessage(readPromoBarMessageBody(body));
      return c.json(message, 201);
    } catch (error) {
      return c.json({ error: { code: "validation_failed", message: refusalMessage(error) } }, 400);
    }
  });

  app.put("/promo-bar-messages/:messageId", async (c) => {
    const access = requireActor(c, "public-presence.view");
    if (access.response) {
      return access.response;
    }

    const body = (await readJsonObject(c.req)) ?? {};
    try {
      const message = await services.updatePromoBarMessage(c.req.param("messageId"), readPromoBarMessageBody(body));
      if (!message) {
        return c.json({ error: { code: "not_found", message: t("publicPresence.api.promoBar.notFound") } }, 404);
      }
      return c.json(message);
    } catch (error) {
      return c.json({ error: { code: "validation_failed", message: refusalMessage(error) } }, 400);
    }
  });

  app.post("/promo-bar-messages/:messageId/activate", async (c) => {
    const access = requireActor(c, "public-presence.view");
    if (access.response) {
      return access.response;
    }

    const message = await services.setPromoBarMessageActive(c.req.param("messageId"), true);
    if (!message) {
      return c.json({ error: { code: "not_found", message: t("publicPresence.api.promoBar.notFound") } }, 404);
    }
    return c.json(message);
  });

  app.post("/promo-bar-messages/:messageId/deactivate", async (c) => {
    const access = requireActor(c, "public-presence.view");
    if (access.response) {
      return access.response;
    }

    const message = await services.setPromoBarMessageActive(c.req.param("messageId"), false);
    if (!message) {
      return c.json({ error: { code: "not_found", message: t("publicPresence.api.promoBar.notFound") } }, 404);
    }
    return c.json(message);
  });

  app.delete("/promo-bar-messages/:messageId", async (c) => {
    const access = requireActor(c, "public-presence.view");
    if (access.response) {
      return access.response;
    }

    const messageId = c.req.param("messageId");
    const deleted = await services.deletePromoBarMessage(messageId);
    if (!deleted) {
      return c.json({ error: { code: "not_found", message: t("publicPresence.api.promoBar.notFound") } }, 404);
    }
    return c.json({ id: messageId, status: "deleted" });
  });

  return app;
}

export function buildPublicPresencePublicApi(services: PublicPresenceServices) {
  const app = new Hono<PublicPresenceApiEnv>();
  app.route("/", createWaitlistAnalyticsRoutes(services.waitlistAnalyticsRecorder));
  app.route("/", createPublicWaitlistRoutes(services.waitlist, services.rateLimitPolicyResolver));
  app.route("/", createPublicPromoBarRoutes(services.promoBar));
  app.route("/", createPublicPolicyValuesRoutes(services.publicPolicyValues));
  return app;
}

export function buildPublicPresenceAdminApi(services: PublicPresenceServices) {
  const app = new Hono<PublicPresenceApiEnv>();
  app.route("/", createAdminWaitlistRoutes(services.waitlist));
  app.route("/", createAdminPromoBarRoutes(services.promoBar));
  return app;
}
