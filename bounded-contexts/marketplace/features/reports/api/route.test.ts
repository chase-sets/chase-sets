import { inspect } from "node:util";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import type { MarketplaceApiEnv } from "../../../api";
import { createMarketplaceReportRoutes } from "./route";
import { createMarketplaceReportRuntime } from "./runtime";

// Report details are private reporter evidence for human review. The public
// authored-text safeguard deliberately does not judge them, and they must
// never reach a response body or a log line in any outcome.
const SECRET_DETAILS = "SECRET-MARKER-7281 password=hunter2 javascript:alert(1) \u202Ereversed";

function actor(accountId: string): NonNullable<MarketplaceApiEnv["Variables"]["actor"]> {
  return {
    sessionId: `ses_${accountId}`,
    tenantId: "tnt_test",
    userId: `usr_${accountId}`,
    accountId,
    membershipId: `mbr_${accountId}`,
    roleKey: "owner",
    permissions: [],
  } as NonNullable<MarketplaceApiEnv["Variables"]["actor"]>;
}

async function createFixture({
  policyError,
  reviewLookupError,
}: { policyError?: Error; reviewLookupError?: Error } = {}) {
  const { allEvents, eventStore } = createInMemoryEventStore();
  const context = {
    tenantId: "tnt_test" as never,
    audit: { performedByUserId: "usr_seller" as never, forAccountId: "acc_seller" as never },
  };
  await eventStore.appendToStream({
    streamId: "marketplace.listing-lst_1",
    expectedVersion: "no_stream",
    context,
    events: [{ eventType: "marketplace.listing.created", payload: { listingId: "lst_1", accountId: "acc_seller" } }],
  });
  const db = {
    query: vi.fn(async () => ({
      rows: [
        {
          review_id: "rev_1",
          subject_account_id: "acc_seller",
          status: "active",
          revealed_at: "2026-04-05T00:00:00.000Z",
          held: false,
        },
      ],
    })),
  };
  if (reviewLookupError) db.query.mockRejectedValue(reviewLookupError);
  const resolvePolicy = vi.fn(async () => {
    throw policyError;
  });
  const app = new Hono<MarketplaceApiEnv>();
  app.onError(errorHandler);
  let current: MarketplaceApiEnv["Variables"]["actor"] = actor("acc_reporter");
  app.use("*", async (c, next) => {
    c.set("actor", current);
    if (!current) return next();
    c.set("context", {
      tenantId: "tnt_test" as never,
      audit: { performedByUserId: current.userId as never, forAccountId: current.accountId as never },
    });
    await next();
  });
  app.route(
    "/",
    createMarketplaceReportRoutes(
      createMarketplaceReportRuntime({
        eventStore,
        db: db as never,
        policies: policyError ? { resolvePolicy } : undefined,
      }),
    ),
  );

  function requestReport(target: string, body: string, headers: Record<string, string> = {}) {
    return app.request(`/${target}/report`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    });
  }

  return {
    allEvents,
    resolvePolicy,
    db,
    eventStore,
    requestReport,
    actAs(accountId: string) {
      current = actor(accountId);
    },
    actAsVisitor() {
      current = null;
    },
    actAsGuestCheckout(accountId: string) {
      current = { ...actor(accountId), sessionProvenance: "guest-checkout" };
    },
    /** A listing report naming its own reporter id, from the address the edge forwards. */
    reportFrom(address: string, reporterId: string | null) {
      return requestReport("listings/lst_1", JSON.stringify({ attemptId: crypto.randomUUID(), reason: "other" }), {
        "x-forwarded-for": address,
        ...(reporterId ? { "x-marketplace-anonymous-report-id": reporterId } : {}),
      });
    },
    report(target: string, reason: string, attemptId: string = crypto.randomUUID(), bodyOverrides = {}) {
      return requestReport(
        target,
        JSON.stringify({ attemptId, reason, details: SECRET_DETAILS, sourceRoutePath: `/${target}`, ...bodyOverrides }),
      );
    },
  };
}

function captureConsole() {
  return (["log", "info", "warn", "error", "debug"] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation(() => undefined),
  );
}

afterEach(() => vi.restoreAllMocks());

describe("report error responses", () => {
  it("returns a sanitized 500 after a listing policy read rejects", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const policyError = Object.assign(new Error("policy document store is unavailable"), {
      name: "PlatformPolicyDomainError",
    });
    const fixture = await createFixture({ policyError });
    fixture.actAs("acc_policy_failure");

    const response = await fixture.report("listings/lst_1", "other");
    const body = await response.text();

    expect(fixture.resolvePolicy).toHaveBeenCalledOnce();
    expect(fixture.allEvents.filter((event) => event.eventType === "marketplace.report.submitted")).toHaveLength(1);
    expect(response.status).toBe(500);
    expect(JSON.parse(body).error.code).toBe("internal_error");
    expect(body).not.toContain(policyError.message);
  });

  it("returns a sanitized 500 when the review lookup rejects", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const reviewLookupError = new Error("review projection connection is unavailable");
    const fixture = await createFixture({ reviewLookupError });
    fixture.actAs("acc_review_lookup_failure");

    const response = await fixture.report("reviews/rev_1", "other");
    const body = await response.text();

    expect(response.status).toBe(500);
    expect(JSON.parse(body).error.code).toBe("internal_error");
    expect(body).not.toContain(reviewLookupError.message);
  });

  it.each([
    ["listings/lst_1", "Report reason is invalid."],
    ["reviews/rev_1", "Review report reason is invalid."],
  ])("keeps the invalid-reason message for %s", async (target, message) => {
    const fixture = await createFixture();
    fixture.actAs(`acc_invalid_reason_${target.split("/")[0]}`);

    for (const [body, expectedMessage] of [
      ['{"reason":"not-a-reason"}', message],
      ["{}", message],
      ["{", "We couldn't read this request, so nothing was changed. Check it and try again."],
      ["null", "We couldn't read this request, so nothing was changed. Check it and try again."],
      ['{"reason":{"toString":null}}', "Cannot convert object to primitive value"],
    ] as const) {
      const response = await fixture.requestReport(target, body);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: { code: "validation_failed", message: expectedMessage } });
    }
  });

  it.each([
    ["listings/lst_1", "counterfeit-concern"],
    ["reviews/rev_1", "harassment-or-abuse"],
  ])("keeps the attempt conflict and invalid-attempt responses for %s", async (target, reason) => {
    const fixture = await createFixture();
    fixture.actAs(`acc_report_attempt_${target.split("/")[0]}`);
    const attemptId = crypto.randomUUID();

    expect((await fixture.report(target, reason, attemptId)).status).toBe(201);
    const conflict = await fixture.report(target, "other", attemptId);
    const invalid = await fixture.report(target, reason, "");

    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({
      error: {
        code: "attempt_conflict",
        message: "Marketplace attempt identity was already used for a different command.",
      },
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({
      error: { code: "invalid_attempt", message: "A valid Marketplace attempt identity is required." },
    });
  });

  it.each(["listings/lst_1", "reviews/rev_1"])(
    "keeps the incomplete-attempt-history response for %s",
    async (target) => {
      const fixture = await createFixture();
      fixture.actAs("acc_incomplete_report_history");
      vi.spyOn(fixture.eventStore, "readStream").mockRejectedValueOnce(new Error("stream unavailable"));

      const response = await fixture.report(target, "other");

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: { code: "history_incomplete", message: "Marketplace recovery history is incomplete." },
      });
    },
  );

  it.each([
    ["listings/lst_1", { details: "x".repeat(1001) }, "Report details must be 1000 characters or fewer."],
    ["listings/lst_1", { details: "😀".repeat(501) }, "Report details must be 1000 characters or fewer."],
    ["reviews/rev_1", { details: "😀".repeat(501) }, "Report details must be 1000 characters or fewer."],
    ["reviews/rev_1", { sourceRoutePath: " " }, "Source route path is required."],
  ] as const)("keeps the domain validation message for %s", async (target, body, message) => {
    const fixture = await createFixture();
    fixture.actAs("acc_report_domain_validation");

    const response = await fixture.report(target, "other", undefined, body);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { code: "validation_failed", message } });
  });

  it.each(["listings", "reviews"])("keeps the invalid target identity response for %s", async (target) => {
    const fixture = await createFixture();
    fixture.actAs("acc_invalid_report_target");

    const response = await fixture.report(`${target}/invalid%20id`, "other");

    expect(response.status).toBe(400);
    const word = target.slice(0, -1);
    expect(await response.json()).toEqual({
      error: { code: "validation_failed", message: `That ${word} ID isn't valid. Open the ${word} and try again.` },
    });
  });

  it("keeps the missing listing and review messages", async () => {
    const fixture = await createFixture();
    fixture.actAs("acc_missing_report_targets");
    fixture.db.query.mockResolvedValue({ rows: [] });

    const listing = await fixture.report("listings/lst_missing", "other");
    const review = await fixture.report("reviews/rev_missing", "other");

    expect(listing.status).toBe(400);
    expect(await listing.json()).toEqual({ error: { code: "validation_failed", message: "Listing not found." } });
    expect(review.status).toBe(400);
    expect(await review.json()).toEqual({ error: { code: "validation_failed", message: "Review not found." } });
  });
});

describe("reports from visitors", () => {
  const submitted = (fixture: Awaited<ReturnType<typeof createFixture>>) =>
    fixture.allEvents.filter((event) => event.eventType === "marketplace.report.submitted");

  it("limits visitors by the address they report from, not by the reporter id they send", async () => {
    const fixture = await createFixture();
    fixture.actAsVisitor();

    const statuses = [];
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      statuses.push((await fixture.reportFrom("198.51.100.31", `anon_new_name_${attempt}`)).status);
    }

    expect(statuses).toEqual([201, 201, 201, 201, 201, 429]);
    expect(submitted(fixture)).toHaveLength(5);
    // Somebody else, from another address, can still report.
    expect((await fixture.reportFrom("198.51.100.32", "anon_someone_else")).status).toBe(201);
  });

  it("takes a guest checkout's report as a visitor's, limited by address and never counted", async () => {
    const fixture = await createFixture();

    const statuses = [];
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      fixture.actAsGuestCheckout(`acc_guest_${attempt}`);
      const response = await fixture.reportFrom("198.51.100.33", null);
      statuses.push(response.status);
      if (response.status === 201) expect(await response.json()).toMatchObject({ reportCount: 0, autoUnlisted: false });
    }

    expect(statuses).toEqual([201, 201, 201, 201, 201, 429]);
    for (const { payload } of submitted(fixture)) {
      expect(payload).toMatchObject({ reporterKind: "visitor", reporterAccountId: null, reporterUserId: null });
    }
  });

  it("still asks a visitor without a reporter id for one", async () => {
    const fixture = await createFixture();
    fixture.actAsVisitor();
    const response = await fixture.reportFrom("198.51.100.34", null);
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe("reporter_required");
  });
});

describe("issue-5258-marketplace-ac5 report details stay private and unjudged", () => {
  it.each([
    ["listings/lst_1", "counterfeit-concern", "acc_listing_reporter"],
    ["reviews/rev_1", "harassment-or-abuse", "acc_review_reporter"],
  ] as const)(
    "keeps %s report details out of every response and log across accepted, duplicate and invalid outcomes",
    async (target, reason, reporter) => {
      const consoleCalls = captureConsole();
      const fixture = await createFixture();
      fixture.actAs(reporter);

      const accepted = await fixture.report(target, reason);
      const duplicate = await fixture.report(target, reason);
      const invalid = await fixture.report(target, "not-a-reason");
      const bodies = await Promise.all([accepted, duplicate, invalid].map((response) => response.text()));

      expect([accepted.status, duplicate.status, invalid.status]).toEqual([201, 409, 400]);
      expect(JSON.parse(bodies[1]!).error).toEqual({
        code: "report_already_submitted",
        message: "This reporter has already reported this content.",
      });
      expect(bodies.join("\n")).not.toContain("SECRET-MARKER-7281");
      expect(
        inspect(
          consoleCalls.map((spy) => spy.mock.calls),
          { depth: null },
        ),
      ).not.toContain("SECRET-MARKER-7281");
      const reports = fixture.allEvents.filter((event) => event.eventType === "marketplace.report.submitted");
      expect(reports).toHaveLength(1);
      expect(reports[0]?.payload).toMatchObject({ details: SECRET_DETAILS, sourceRoutePath: `/${target}` });
    },
  );

  it("keeps report details out of the rate-limited response", async () => {
    const consoleCalls = captureConsole();
    const fixture = await createFixture();
    fixture.actAs("acc_rate_limited_reporter");

    const responses = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      responses.push(await fixture.report("listings/lst_1", "counterfeit-concern"));
    }
    const limited = responses.at(-1)!;
    const body = await limited.text();

    expect(limited.status).toBe(429);
    expect(JSON.parse(body).error.code).toBe("rate_limited");
    expect(body).not.toContain("SECRET-MARKER-7281");
    expect(
      inspect(
        consoleCalls.map((spy) => spy.mock.calls),
        { depth: null },
      ),
    ).not.toContain("SECRET-MARKER-7281");
  });
});
