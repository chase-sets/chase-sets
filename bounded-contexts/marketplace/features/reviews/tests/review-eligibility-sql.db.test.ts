import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import type { TransportEvent } from "@chase-sets/event-core/transport";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { EnqueueNotificationInput, NotificationOutbox } from "@chase-sets/outbound-messaging";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as marketplaceModule } from "../../../index";
import { syncReviewEligibilityForOrder } from "../integrations/source/eligibility-sync";
import {
  buildReviewOrderSourceProjectionHandlers,
  buildReviewShipmentSourceProjectionHandlers,
  buildReviewSupportSourceProjectionHandlers,
} from "../integrations/source/source-projection";
import { buildReviewNotificationProjectionHandlers } from "../integrations/notifications/notification-projector";
import { buildReviewProjectionHandlers } from "../read-model/projection";
import { buildReviewHoldProjectionHandlers } from "../read-model/hold-projection";
import { buildReviewScoringProjectionHandlers } from "../read-model/scoring-projection";
import { Hono } from "hono";
import type { ReputationApiEnv } from "../api/http";
import { createMarketplaceReviewMcpHandlers } from "../api/mcp";
import { createAccountReviewRoutes, createPublicReputationRoutes } from "../api/route";
import { createReviewRuntime, type ReviewServices } from "../api/runtime";
import {
  findPendingCounterpartReview,
  getAccountReview,
  getOrderReviewOpportunity,
  getReviewEligibility,
  listPendingCounterpartPairs,
  listPendingReviewsPastWindow,
  listPublicAccountReviews,
  listReceivedReviews,
  listWrittenReviews,
} from "../read-model/queries";

class FakeNotificationOutbox implements NotificationOutbox {
  public readonly enqueued: EnqueueNotificationInput[] = [];

  async enqueueNotification(input: EnqueueNotificationInput): Promise<void> {
    this.enqueued.push(input);
  }
}

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["marketplace"] as const;

let sequence = 0;

function event(type: string, data: Record<string, unknown>): TransportEvent {
  sequence += 1;
  return buildTransportEvent(type, data, {
    id: `evt_${sequence}`,
    streamId: `stream_${sequence}`,
    globalPosition: String(sequence),
    tenantId: "tnt_test",
    audit: { performedByUserId: "usr_test", forAccountId: "acc_buyer" },
    timing: { occurredAt: "2026-04-02T00:00:00.000Z", recordedAt: "2026-04-02T00:00:00.000Z" },
  });
}

describeDb("marketplace review eligibility SQL persistence boundary", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(
      databaseBaseUrl!,
      contextNames,
      "marketplace_review_eligibility",
    );
    await ensureMultiContextTestDatabases(databaseBaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.marketplace.query(marketplaceModule.schemaSql);
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  function buildHandlers(pool: PgTransactionalPool) {
    return {
      order: buildReviewOrderSourceProjectionHandlers(pool),
      shipment: buildReviewShipmentSourceProjectionHandlers(pool, {
        onDeliveredShipment: async ({ shipmentId, deliveredAt }) => {
          const shipment = await pool.query<{ order_id: string }>(
            `SELECT order_id
             FROM marketplace_review_shipment_sources
             WHERE shipment_id = $1
               AND status = 'delivered'`,
            [shipmentId],
          );
          const orderId = shipment.rows[0]?.order_id;
          if (orderId) {
            await syncReviewEligibilityForOrder(pool, orderId, deliveredAt);
          }
        },
      }),
      support: buildReviewSupportSourceProjectionHandlers(pool),
      review: buildReviewProjectionHandlers(pool),
    };
  }

  it("converges terminal-before-open facts and a later reopen by lifecycle time", async () => {
    const pool = pools.marketplace;
    const handlers = buildHandlers(pool);

    await handlers.support["support.support-request.resolved"]!(
      event("support.support-request.resolved", {
        supportRequestId: "sup_reordered",
        orderId: "ord_reordered",
        resolution: {
          resolutionType: "no-remedy",
          responsibility: "undetermined",
          resolvedAt: "2026-04-05T00:00:00.000Z",
        },
      }),
    );
    await handlers.support["support.support-request.opened"]!(
      event("support.support-request.opened", {
        supportRequestId: "sup_reordered",
        orderId: "ord_reordered",
        openedAt: "2026-04-02T00:00:00.000Z",
      }),
    );

    const terminal = await pool.query<{
      status: string;
      opened_at: string;
      resolved_at: string;
    }>(
      `SELECT status,
              opened_at::text AS opened_at,
              resolved_at::text AS resolved_at
       FROM marketplace_review_support_request_sources
       WHERE support_request_id = 'sup_reordered'`,
    );
    expect(terminal.rows[0]).toEqual({
      status: "resolved",
      opened_at: "2026-04-02 00:00:00+00",
      resolved_at: "2026-04-05 00:00:00+00",
    });

    await handlers.support["support.support-request.opened"]!(
      event("support.support-request.opened", {
        supportRequestId: "sup_reordered",
        orderId: "ord_reordered",
        openedAt: "2026-04-08T00:00:00.000Z",
      }),
    );
    await handlers.support["support.support-request.resolved"]!(
      event("support.support-request.resolved", {
        supportRequestId: "sup_reordered",
        orderId: "ord_reordered",
        resolution: {
          resolutionType: "no-remedy",
          responsibility: "undetermined",
          resolvedAt: "2026-04-05T00:00:00.000Z",
        },
      }),
    );

    const reopened = await pool.query<{
      status: string;
      opened_at: string;
      resolved_at: string | null;
    }>(
      `SELECT status,
              opened_at::text AS opened_at,
              resolved_at::text AS resolved_at
       FROM marketplace_review_support_request_sources
       WHERE support_request_id = 'sup_reordered'`,
    );
    expect(reopened.rows[0]).toEqual({
      status: "open",
      opened_at: "2026-04-08 00:00:00+00",
      resolved_at: null,
    });
  });

  it("restores both submission directions after a carrier-responsible full refund", async () => {
    const pool = pools.marketplace;
    const handlers = buildHandlers(pool);

    await handlers.order["ordering.order.created"]!(
      event("ordering.order.created", { orderId: "ord_1", buyerAccountId: "acc_buyer", sellerAccountId: "acc_seller" }),
    );
    await handlers.shipment["fulfillment.shipment.created"]!(
      event("fulfillment.shipment.created", {
        shipmentId: "shp_1",
        orderId: "ord_1",
        createdAt: "2026-04-02T00:00:00.000Z",
      }),
    );
    await handlers.shipment["fulfillment.shipment.delivered"]!(
      event("fulfillment.shipment.delivered", { shipmentId: "shp_1", deliveredAt: "2026-04-03T00:00:00.000Z" }),
    );

    const delivered = await pool.query(`SELECT author_role FROM marketplace_review_eligibility_pages`);
    expect(delivered.rowCount).toBe(2);

    await handlers.support["support.support-request.opened"]!(
      event("support.support-request.opened", {
        supportRequestId: "sup_1",
        orderId: "ord_1",
        openedAt: "2026-04-04T00:00:00.000Z",
      }),
    );
    const suspended = await pool.query<{ submission_state: string; paused_remaining_ms: string }>(
      `SELECT submission_state, paused_remaining_ms::text AS paused_remaining_ms
       FROM marketplace_review_eligibility_pages`,
    );
    expect(suspended.rows).toHaveLength(2);
    expect(suspended.rows.every((row) => row.submission_state === "held")).toBe(true);

    await handlers.support["support.support-request.resolved"]!(
      event("support.support-request.resolved", {
        supportRequestId: "sup_1",
        orderId: "ord_1",
        resolution: {
          resolutionType: "full-refund",
          responsibility: "carrier",
          resolvedAt: "2026-04-06T00:00:00.000Z",
        },
      }),
    );

    const eligibility = await getReviewEligibility(pool, {
      orderId: "ord_1",
      authorAccountId: "acc_buyer",
      subjectAccountId: "acc_seller",
    });
    expect(eligibility).toMatchObject({
      author_role: "buyer",
      submission_state: "allowed",
      effective_deadline_at: "2026-06-04 00:00:00+00",
    });

    const sellerDirection = await getReviewEligibility(pool, {
      orderId: "ord_1",
      authorAccountId: "acc_seller",
      subjectAccountId: "acc_buyer",
    });
    expect(sellerDirection).toMatchObject({ author_role: "seller" });
  });

  it("restores the buyer without a delivery for a seller-caused cancellation", async () => {
    const pool = pools.marketplace;
    const handlers = buildHandlers(pool);

    await handlers.order["ordering.order.created"]!(
      event("ordering.order.created", { orderId: "ord_2", buyerAccountId: "acc_buyer", sellerAccountId: "acc_seller" }),
    );
    await handlers.support["support.support-request.opened"]!(
      event("support.support-request.opened", {
        supportRequestId: "sup_2",
        orderId: "ord_2",
        openedAt: "2026-04-02T12:00:00.000Z",
      }),
    );
    await handlers.support["support.support-request.resolved"]!(
      event("support.support-request.resolved", {
        supportRequestId: "sup_2",
        orderId: "ord_2",
        resolution: {
          resolutionType: "cancel-order",
          responsibility: "seller",
          resolvedAt: "2026-04-04T00:00:00.000Z",
        },
      }),
    );
    await handlers.order["ordering.order.cancelled"]!(
      event("ordering.order.cancelled", { orderId: "ord_2", cancelledAt: "2026-04-05T00:00:00.000Z" }),
    );

    const rows = await pool.query<{ author_role: string }>(
      `SELECT author_role
       FROM marketplace_review_eligibility_pages
       WHERE order_id = 'ord_2'`,
    );
    expect(rows.rows).toEqual([{ author_role: "buyer" }]);
  });

  it("persists submitted reviews and surfaces them through the list queries", async () => {
    const pool = pools.marketplace;
    const handlers = buildHandlers(pool);

    await handlers.review["marketplace.review.submitted"]!(
      event("marketplace.review.submitted", {
        reviewId: "rev_1",
        orderId: "ord_1",
        authorAccountId: "acc_buyer",
        subjectAccountId: "acc_seller",
        authorRole: "buyer",
        rating: 1,
        feedback: "Refunded after the card arrived misdescribed.",
        submittedAt: "2026-04-07T00:00:00.000Z",
        reviewWindowExpiresAt: "2026-06-06T00:00:00.000Z",
      }),
    );

    const written = await listWrittenReviews(pool, { authorAccountId: "acc_buyer" });
    expect(written.items).toHaveLength(1);
    expect(written.items[0]).toMatchObject({
      review_id: "rev_1",
    });

    // Double-blind reveal (m108 #4267): no counterpart, so the review
    // reveals on window expiry.
    await handlers.review["marketplace.review.revealed"]!(
      event("marketplace.review.revealed", {
        reviewId: "rev_1",
        revealedAt: "2026-04-08T00:00:00.000Z",
        reason: "window-expired",
      }),
    );

    // Scoring-disposition persistence and summary rebuilding belong to
    // #5216. This pre-disposition review event remains included for replay
    // compatibility until that migration lands.
    const summary = await pool.query<{ review_count_as_seller: number; rating_1_count_as_seller: number }>(
      `SELECT review_count_as_seller, rating_1_count_as_seller
       FROM marketplace_review_summary_pages
       WHERE account_id = 'acc_seller'`,
    );
    expect(summary.rows[0]).toEqual({ review_count_as_seller: 1, rating_1_count_as_seller: 1 });
  });
});

describeDb("marketplace review double-blind reveal SQL persistence boundary (m108 #4267)", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(
      databaseBaseUrl!,
      contextNames,
      "marketplace_review_reveal",
    );
    await ensureMultiContextTestDatabases(databaseBaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.marketplace.query(marketplaceModule.schemaSql);
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  function submittedEvent(params: {
    reviewId: string;
    orderId: string;
    authorAccountId: string;
    subjectAccountId: string;
    authorRole: string;
    rating: number;
    feedback: string | null;
    submittedAt: string;
    reviewWindowExpiresAt: string;
  }) {
    return event("marketplace.review.submitted", {
      reviewId: params.reviewId,
      orderId: params.orderId,
      authorAccountId: params.authorAccountId,
      subjectAccountId: params.subjectAccountId,
      authorRole: params.authorRole,
      rating: params.rating,
      feedback: params.feedback,
      submittedAt: params.submittedAt,
      reviewWindowExpiresAt: params.reviewWindowExpiresAt,
    });
  }

  function revealedEvent(reviewId: string, revealedAt: string, reason: string) {
    return event("marketplace.review.revealed", { reviewId, revealedAt, reason });
  }

  it("hides a review from public lists and the summary until it is revealed", async () => {
    const pool = pools.marketplace;
    const handlers = buildReviewProjectionHandlers(pool);

    await handlers["marketplace.review.submitted"]!(
      submittedEvent({
        reviewId: "rev_hidden",
        orderId: "ord_1",
        authorAccountId: "acc_buyer",
        subjectAccountId: "acc_seller",
        authorRole: "buyer",
        rating: 1,
        feedback: "Trying to extort a refund.",
        submittedAt: "2026-04-02T00:00:00.000Z",
        reviewWindowExpiresAt: "2026-06-01T00:00:00.000Z",
      }),
    );

    const publicBeforeReveal = await listPublicAccountReviews(pool, { accountId: "acc_seller" });
    expect(publicBeforeReveal.items).toHaveLength(0);

    const summaryBeforeReveal = await pool.query<{ review_count_as_seller: number }>(
      `SELECT review_count_as_seller FROM marketplace_review_summary_pages WHERE account_id = 'acc_seller'`,
    );
    expect(summaryBeforeReveal.rows[0]?.review_count_as_seller ?? 0).toBe(0);

    await handlers["marketplace.review.revealed"]!(
      revealedEvent("rev_hidden", "2026-04-05T00:00:00.000Z", "counterpart-submitted"),
    );

    const publicAfterReveal = await listPublicAccountReviews(pool, { accountId: "acc_seller" });
    expect(publicAfterReveal.items).toHaveLength(1);
    expect(publicAfterReveal.items[0]).toMatchObject({ review_id: "rev_hidden", rating: 1 });

    const summaryAfterReveal = await pool.query<{ review_count_as_seller: number; rating_1_count_as_seller: number }>(
      `SELECT review_count_as_seller, rating_1_count_as_seller FROM marketplace_review_summary_pages WHERE account_id = 'acc_seller'`,
    );
    expect(summaryAfterReveal.rows[0]).toEqual({ review_count_as_seller: 1, rating_1_count_as_seller: 1 });
  });

  it("retracts and restores a revealed review contribution exactly once across duplicate hold transitions", async () => {
    const pool = pools.marketplace;
    const reviewHandlers = buildReviewProjectionHandlers(pool);
    const holdHandlers = buildReviewHoldProjectionHandlers(pool);
    const submitted = submittedEvent({
      reviewId: "rev_held",
      orderId: "ord_held",
      authorAccountId: "acc_buyer",
      subjectAccountId: "acc_seller",
      authorRole: "buyer",
      rating: 1,
      feedback: "Stored while the issue is resolved.",
      submittedAt: "2026-04-02T00:00:00.000Z",
      reviewWindowExpiresAt: "2026-06-01T00:00:00.000Z",
    });
    const revealed = revealedEvent("rev_held", "2026-04-03T00:00:00.000Z", "counterpart-submitted");
    const placed = event("marketplace.review-hold.placed", {
      orderId: "ord_held",
      supportRequestId: "sup_held",
      requestStatus: "open",
      requestDirections: ["buyer-to-seller", "seller-to-buyer"],
      lifecycleAt: "2026-04-04T00:00:00.000Z",
      activeSupportRequestIds: ["sup_held"],
      heldDirections: ["buyer-to-seller", "seller-to-buyer"],
      holdStartedAt: "2026-04-04T00:00:00.000Z",
    });
    const released = event("marketplace.review-hold.released", {
      orderId: "ord_held",
      supportRequestId: "sup_held",
      requestStatus: "resolved",
      requestDirections: ["buyer-to-seller", "seller-to-buyer"],
      lifecycleAt: "2026-04-10T00:00:00.000Z",
      activeSupportRequestIds: [],
      heldDirections: [],
      holdStartedAt: null,
    });

    await reviewHandlers["marketplace.review.submitted"]!(submitted);
    await reviewHandlers["marketplace.review.revealed"]!(revealed);
    expect((await listPublicAccountReviews(pool, { accountId: "acc_seller" })).items).toHaveLength(1);

    await holdHandlers["marketplace.review-hold.placed"]!(placed);
    await holdHandlers["marketplace.review-hold.placed"]!(placed);
    expect((await listPublicAccountReviews(pool, { accountId: "acc_seller" })).items).toHaveLength(0);
    expect(await getAccountReview(pool, "rev_held", "acc_seller")).toMatchObject({
      held: true,
      rating: null,
      feedback: null,
    });
    expect(await getAccountReview(pool, "rev_held", "acc_buyer")).toMatchObject({
      held: true,
      rating: 1,
      feedback: "Stored while the issue is resolved.",
    });

    await holdHandlers["marketplace.review-hold.released"]!(released);
    await holdHandlers["marketplace.review-hold.released"]!(released);
    expect((await listPublicAccountReviews(pool, { accountId: "acc_seller" })).items).toHaveLength(1);
    const summary = await pool.query<{ review_count_as_seller: number; rating_1_count_as_seller: number }>(
      `SELECT review_count_as_seller, rating_1_count_as_seller
       FROM marketplace_review_summary_pages
       WHERE account_id = 'acc_seller'`,
    );
    expect(summary.rows[0]).toEqual({ review_count_as_seller: 1, rating_1_count_as_seller: 1 });

    await pool.query(
      `TRUNCATE marketplace_review_pages, marketplace_review_summary_pages, marketplace_review_hold_pages`,
    );
    await reviewHandlers["marketplace.review.submitted"]!(submitted);
    await reviewHandlers["marketplace.review.revealed"]!(revealed);
    await holdHandlers["marketplace.review-hold.placed"]!(placed);
    await holdHandlers["marketplace.review-hold.released"]!(released);
    expect((await listPublicAccountReviews(pool, { accountId: "acc_seller" })).items).toHaveLength(1);
  });

  it("ignores a stale review-hold event before it can overwrite the current contribution state", async () => {
    const pool = pools.marketplace;
    const reviewHandlers = buildReviewProjectionHandlers(pool);
    const holdHandlers = buildReviewHoldProjectionHandlers(pool);
    const submitted = submittedEvent({
      reviewId: "rev_stale_hold",
      orderId: "ord_stale_hold",
      authorAccountId: "acc_buyer",
      subjectAccountId: "acc_seller",
      authorRole: "buyer",
      rating: 5,
      feedback: "The newer release must win.",
      submittedAt: "2026-04-02T00:00:00.000Z",
      reviewWindowExpiresAt: "2026-06-01T00:00:00.000Z",
    });
    await reviewHandlers["marketplace.review.submitted"]!(submitted);
    await reviewHandlers["marketplace.review.revealed"]!(
      revealedEvent("rev_stale_hold", "2026-04-03T00:00:00.000Z", "counterpart-submitted"),
    );

    const released = {
      ...event("marketplace.review-hold.released", {
        orderId: "ord_stale_hold",
        supportRequestId: "sup_stale_hold",
        requestStatus: "resolved",
        requestDirections: ["buyer-to-seller"],
        lifecycleAt: "2026-04-05T00:00:00.000Z",
        activeSupportRequestIds: [],
        heldDirections: [],
        holdStartedAt: null,
      }),
      globalPosition: "3",
      streamVersion: 3,
    } as never;
    const stalePlaced = {
      ...event("marketplace.review-hold.placed", {
        orderId: "ord_stale_hold",
        supportRequestId: "sup_stale_hold",
        requestStatus: "open",
        requestDirections: ["buyer-to-seller"],
        lifecycleAt: "2026-04-04T00:00:00.000Z",
        activeSupportRequestIds: ["sup_stale_hold"],
        heldDirections: ["buyer-to-seller"],
        holdStartedAt: "2026-04-04T00:00:00.000Z",
      }),
      globalPosition: "2",
      streamVersion: 2,
    } as never;

    await holdHandlers["marketplace.review-hold.released"]!(released);
    await holdHandlers["marketplace.review-hold.placed"]!(stalePlaced);

    expect(await getAccountReview(pool, "rev_stale_hold", "acc_seller")).toMatchObject({ held: false, rating: 5 });
    expect(
      (
        await pool.query<{ last_stream_version: string }>(
          `SELECT last_stream_version FROM marketplace_review_hold_pages WHERE order_id = 'ord_stale_hold'`,
        )
      ).rows,
    ).toEqual([{ last_stream_version: "3" }]);
  });

  it("redacts rating and feedback for the subject before reveal, but never for the author", async () => {
    const pool = pools.marketplace;
    const handlers = buildReviewProjectionHandlers(pool);

    await handlers["marketplace.review.submitted"]!(
      submittedEvent({
        reviewId: "rev_pending",
        orderId: "ord_1",
        authorAccountId: "acc_buyer",
        subjectAccountId: "acc_seller",
        authorRole: "buyer",
        rating: 2,
        feedback: "Confidential until reveal.",
        submittedAt: "2026-04-02T00:00:00.000Z",
        reviewWindowExpiresAt: "2026-06-01T00:00:00.000Z",
      }),
    );

    const asAuthor = await getAccountReview(pool, "rev_pending", "acc_buyer");
    expect(asAuthor).toMatchObject({ rating: 2, feedback: "Confidential until reveal." });

    const asSubject = await getAccountReview(pool, "rev_pending", "acc_seller");
    expect(asSubject).toMatchObject({ rating: null, feedback: null, revealed_at: null });

    const received = await listReceivedReviews(pool, { subjectAccountId: "acc_seller" });
    expect(received.items).toHaveLength(1);
    expect(received.items[0]).toMatchObject({ rating: null, feedback: null });

    await handlers["marketplace.review.revealed"]!(
      revealedEvent("rev_pending", "2026-04-05T00:00:00.000Z", "counterpart-submitted"),
    );

    const asSubjectAfterReveal = await getAccountReview(pool, "rev_pending", "acc_seller");
    expect(asSubjectAfterReveal).toMatchObject({ rating: 2, feedback: "Confidential until reveal." });

    const receivedAfterReveal = await listReceivedReviews(pool, { subjectAccountId: "acc_seller" });
    expect(receivedAfterReveal.items[0]).toMatchObject({ rating: 2, feedback: "Confidential until reveal." });
  });

  // What each reader of a review is sent, name by name: a column added to the table reaches nobody until it is added here.
  const publicFields = [
    "author_account_id",
    "author_display_name",
    "author_role",
    "feedback",
    "feedback_redacted_at",
    "rating",
    "reply_feedback",
    "reply_status",
    "reply_submitted_at",
    "revealed_at",
    "review_id",
    "scoring_disposition",
    "status",
    "subject_account_id",
    "subject_display_name",
    "submitted_at",
    "updated_at",
  ];
  const partyFields = [
    ...publicFields,
    "held",
    "order_id",
    "reply_id",
    "withdrawn_at",
    "withdrawn_by_actor_type",
  ].sort();

  function readerOf(pool: PgTransactionalPool, accountId: string | null, permissions = ["reputation.view"]) {
    const services = {
      listPublicAccountReviews: (params) => listPublicAccountReviews(pool, params),
      listWrittenReviews: (params) => listWrittenReviews(pool, params),
      listReceivedReviews: (params) => listReceivedReviews(pool, params),
      getAccountReview: (reviewId, account) => getAccountReview(pool, reviewId, account),
    } satisfies Partial<ReviewServices> as unknown as ReviewServices;
    const actor = accountId
      ? {
          sessionId: "ses_test",
          tenantId: "tnt_test",
          userId: "usr_test",
          accountId,
          membershipId: "mem_test",
          roleKey: "owner",
          permissions,
        }
      : null;
    const app = new Hono<ReputationApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", actor);
      await next();
    });
    app.route("/accounts", createPublicReputationRoutes(services));
    app.route("/reviews", createAccountReviewRoutes(services));
    const get = async (path: string) => {
      const response = await app.request(path);
      expect(response.status).toBe(200);
      if (path.startsWith("/accounts/")) expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      return (await response.json()) as Record<string, unknown> & { items: Record<string, unknown>[] };
    };
    const tool = async (side: string, subjectAccountId?: string) =>
      (await createMarketplaceReviewMcpHandlers(services).toolHandlers["marketplace.list-reviews"]!({
        actor,
        arguments: { accountId, side, ...(subjectAccountId ? { subjectAccountId } : {}) },
      } as never)) as { items: Record<string, unknown>[] };
    return { get, tool };
  }

  async function moderatedReview(pool: PgTransactionalPool) {
    const handlers = buildReviewProjectionHandlers(pool);
    await handlers["marketplace.review.submitted"]!(
      submittedEvent({
        reviewId: "rev_moderated",
        orderId: "ord_moderated",
        authorAccountId: "acc_buyer",
        subjectAccountId: "acc_seller",
        authorRole: "buyer",
        rating: 4,
        feedback: "Text an operator removed.",
        submittedAt: "2026-04-02T00:00:00.000Z",
        reviewWindowExpiresAt: "2026-06-01T00:00:00.000Z",
      }),
    );
    await handlers["marketplace.review.revealed"]!(
      revealedEvent("rev_moderated", "2026-04-05T00:00:00.000Z", "counterpart-submitted"),
    );
    await handlers["marketplace.review.feedback-redacted"]!(
      event("marketplace.review.feedback-redacted", {
        reviewId: "rev_moderated",
        redactedAt: "2026-04-06T00:00:00.000Z",
        operatorUserId: "usr_operator",
        reason: "Operator note.",
      }),
    );
    await handlers["marketplace.review.reply-submitted"]!(
      event("marketplace.review.reply-submitted", {
        reviewId: "rev_moderated",
        replyId: "rpl_1",
        feedback: "The reply's words.",
        submittedAt: "2026-04-07T00:00:00.000Z",
      }),
    );
    return handlers;
  }

  it("sends a public reader exactly the public fields, and the order only to the reviewed account", async () => {
    const pool = pools.marketplace;
    await moderatedReview(pool);

    for (const [reader, permissions] of [
      [null, []],
      ["acc_other", ["reputation.view"]],
      ["acc_buyer", ["reputation.view"]],
      ["acc_seller", []],
    ] as const) {
      const { items } = await readerOf(pool, reader, [...permissions]).get("/accounts/acc_seller/reviews");
      expect(items).toHaveLength(1);
      expect(Object.keys(items[0]!).sort()).toEqual(publicFields);
      expect(items[0]).toMatchObject({ review_id: "rev_moderated", rating: 4, reply_feedback: "The reply's words." });
    }
    const asked = await readerOf(pool, "acc_other").tool("public", "acc_seller");
    expect(Object.keys(asked.items[0]!).sort()).toEqual(publicFields);

    const own = await readerOf(pool, "acc_seller").get("/accounts/acc_seller/reviews");
    expect(Object.keys(own.items[0]!).sort()).toEqual([...publicFields, "order_id"].sort());
    expect(own.items[0]).toMatchObject({ order_id: "ord_moderated" });
  });

  it("sends the author and the reviewed account exactly the fields of their review pages", async () => {
    const pool = pools.marketplace;
    await moderatedReview(pool);
    const author = readerOf(pool, "acc_buyer");
    const subject = readerOf(pool, "acc_seller");

    const reviews = [
      (await author.get("/reviews/written")).items[0]!,
      (await author.tool("written")).items[0]!,
      await author.get("/reviews/rev_moderated"),
      (await subject.get("/reviews/received")).items[0]!,
      (await subject.tool("received")).items[0]!,
      await subject.get("/reviews/rev_moderated"),
    ];
    for (const review of reviews) {
      expect(Object.keys(review).sort()).toEqual(partyFields);
      expect(review).toMatchObject({
        order_id: "ord_moderated",
        reply_id: "rpl_1",
        reply_feedback: "The reply's words.",
      });
    }
  });

  it("sends a reply's words only while the reply is active", async () => {
    const pool = pools.marketplace;
    const handlers = await moderatedReview(pool);
    await handlers["marketplace.review.reply-withdrawn"]!(
      event("marketplace.review.reply-withdrawn", {
        reviewId: "rev_moderated",
        withdrawnAt: "2026-04-08T00:00:00.000Z",
      }),
    );
    const author = readerOf(pool, "acc_buyer");
    const subject = readerOf(pool, "acc_seller");

    for (const review of [
      (await readerOf(pool, null).get("/accounts/acc_seller/reviews")).items[0]!,
      (await author.get("/reviews/written")).items[0]!,
      await author.get("/reviews/rev_moderated"),
      (await subject.get("/reviews/received")).items[0]!,
      await subject.get("/reviews/rev_moderated"),
    ]) {
      expect(review).toMatchObject({ reply_status: "withdrawn", reply_feedback: null });
    }
    // The reply keeps its ID, so the reviewed account's page knows it can't reply again.
    expect(await subject.get("/reviews/rev_moderated")).toMatchObject({ reply_id: "rpl_1" });
  });

  it("finds a pending counterpart review and pending counterpart pairs", async () => {
    const pool = pools.marketplace;
    const handlers = buildReviewProjectionHandlers(pool);

    await handlers["marketplace.review.submitted"]!(
      submittedEvent({
        reviewId: "rev_a",
        orderId: "ord_1",
        authorAccountId: "acc_buyer",
        subjectAccountId: "acc_seller",
        authorRole: "buyer",
        rating: 5,
        feedback: null,
        submittedAt: "2026-04-02T00:00:00.000Z",
        reviewWindowExpiresAt: "2026-06-01T00:00:00.000Z",
      }),
    );

    const noCounterpartYet = await findPendingCounterpartReview(pool, {
      orderId: "ord_1",
      counterpartAuthorAccountId: "acc_seller",
      counterpartSubjectAccountId: "acc_buyer",
    });
    expect(noCounterpartYet).toBeNull();
    expect(await listPendingCounterpartPairs(pool, {})).toEqual([]);

    await handlers["marketplace.review.submitted"]!(
      submittedEvent({
        reviewId: "rev_b",
        orderId: "ord_1",
        authorAccountId: "acc_seller",
        subjectAccountId: "acc_buyer",
        authorRole: "seller",
        rating: 4,
        feedback: null,
        submittedAt: "2026-04-03T00:00:00.000Z",
        reviewWindowExpiresAt: "2026-06-02T00:00:00.000Z",
      }),
    );

    const counterpart = await findPendingCounterpartReview(pool, {
      orderId: "ord_1",
      counterpartAuthorAccountId: "acc_seller",
      counterpartSubjectAccountId: "acc_buyer",
    });
    expect(counterpart).toEqual({ review_id: "rev_b" });

    const pairs = await listPendingCounterpartPairs(pool, {});
    expect(pairs).toEqual([{ order_id: "ord_1", review_id: "rev_a", counterpart_review_id: "rev_b" }]);

    // Once revealed, neither the counterpart lookup nor the pairs query sees it anymore.
    await handlers["marketplace.review.revealed"]!(
      revealedEvent("rev_a", "2026-04-04T00:00:00.000Z", "counterpart-submitted"),
    );
    await handlers["marketplace.review.revealed"]!(
      revealedEvent("rev_b", "2026-04-04T00:00:00.000Z", "counterpart-submitted"),
    );
    expect(await listPendingCounterpartPairs(pool, {})).toEqual([]);
  });

  it("lists hidden reviews past their window for the expiry sweep", async () => {
    const pool = pools.marketplace;
    const handlers = buildReviewProjectionHandlers(pool);

    await handlers["marketplace.review.submitted"]!(
      submittedEvent({
        reviewId: "rev_expired",
        orderId: "ord_1",
        authorAccountId: "acc_buyer",
        subjectAccountId: "acc_seller",
        authorRole: "buyer",
        rating: 3,
        feedback: null,
        submittedAt: "2026-04-02T00:00:00.000Z",
        reviewWindowExpiresAt: "2026-06-01T00:00:00.000Z",
      }),
    );
    await handlers["marketplace.review.submitted"]!(
      submittedEvent({
        reviewId: "rev_not_yet",
        orderId: "ord_2",
        authorAccountId: "acc_buyer_2",
        subjectAccountId: "acc_seller_2",
        authorRole: "buyer",
        rating: 5,
        feedback: null,
        submittedAt: "2026-04-02T00:00:00.000Z",
        reviewWindowExpiresAt: "2026-08-01T00:00:00.000Z",
      }),
    );

    const candidates = await listPendingReviewsPastWindow(pool, { now: "2026-06-15T00:00:00.000Z" });
    expect(candidates).toEqual([{ review_id: "rev_expired", order_id: "ord_1", author_role: "buyer" }]);
  });

  it("marks a review opportunity as window-expired once eligible_at + the review window has elapsed", async () => {
    const pool = pools.marketplace;
    const handlers = {
      order: buildReviewOrderSourceProjectionHandlers(pool),
    };

    await handlers.order["ordering.order.created"]!(
      event("ordering.order.created", { orderId: "ord_1", buyerAccountId: "acc_buyer", sellerAccountId: "acc_seller" }),
    );
    // A far-past eligible_at so eligible_at + REVIEW_WINDOW_DAYS is already behind `now()`.
    await pool.query(
      `INSERT INTO marketplace_review_eligibility_pages (
         order_id, author_account_id, subject_account_id, author_role, eligible_at,
         effective_deadline_at, submission_state, reminder_armed_at, updated_at
       ) VALUES (
         'ord_1', 'acc_buyer', 'acc_seller', 'buyer', '2000-01-01T00:00:00.000Z',
         '2000-03-01T00:00:00.000Z', 'expired', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z'
       )`,
    );

    const opportunity = await getOrderReviewOpportunity(pool, { orderId: "ord_1", authorAccountId: "acc_buyer" });
    expect(opportunity?.window_expired).toBe(true);
    expect(opportunity?.active_review_id).toBeNull();
  });

  it.each(["buyer", "seller"])(
    "selects the %s active reveal timestamp as text, never a withdrawn review",
    async (role) => {
      const pool = pools.marketplace;
      const authorAccountId = `acc_${role}`;
      const subjectAccountId = role === "buyer" ? "acc_seller" : "acc_buyer";
      const orderHandlers = buildReviewOrderSourceProjectionHandlers(pool);
      const reviewHandlers = buildReviewProjectionHandlers(pool);
      await orderHandlers["ordering.order.created"]!(
        event("ordering.order.created", {
          orderId: "ord_1",
          buyerAccountId: "acc_buyer",
          sellerAccountId: "acc_seller",
        }),
      );
      await pool.query(
        `INSERT INTO marketplace_review_eligibility_pages (
         order_id, author_account_id, subject_account_id, author_role, eligible_at,
         effective_deadline_at, submission_state, reminder_armed_at, updated_at
       ) VALUES ('ord_1', $1, $2, $3, '2026-04-02', '2026-06-01', 'allowed', '2026-04-02', '2026-04-02')`,
        [authorAccountId, subjectAccountId, role],
      );
      const read = () => getOrderReviewOpportunity(pool, { orderId: "ord_1", authorAccountId });
      expect(await read()).toMatchObject({ active_review_id: null, active_review_revealed_at: null });
      await reviewHandlers["marketplace.review.submitted"]!(
        submittedEvent({
          reviewId: "rev_1",
          orderId: "ord_1",
          authorAccountId,
          subjectAccountId,
          authorRole: role,
          rating: 5,
          feedback: "Private until revealed",
          submittedAt: "2026-04-02T00:00:00.000Z",
          reviewWindowExpiresAt: "2026-06-01T00:00:00.000Z",
        }),
      );
      expect(await read()).toMatchObject({ active_review_id: "rev_1", active_review_revealed_at: null });
      await reviewHandlers["marketplace.review.revealed"]!(
        revealedEvent("rev_1", "2026-04-05T00:00:00.000Z", "counterpart-submitted"),
      );
      const revealed = await read();
      expect(revealed?.active_review_id).toBe("rev_1");
      expect(typeof revealed?.active_review_revealed_at).toBe("string");
      expect(new Date(revealed!.active_review_revealed_at!).toISOString()).toBe("2026-04-05T00:00:00.000Z");
      await pool.query("UPDATE marketplace_review_pages SET status = 'withdrawn' WHERE review_id = 'rev_1'");
      expect(await read()).toMatchObject({
        active_review_id: null,
        active_review_revealed_at: null,
        window_expired: false,
      });
    },
  );
});

describeDb("marketplace post-delivery review nudges SQL persistence boundary (m108 #4270)", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(
      databaseBaseUrl!,
      contextNames,
      "marketplace_review_nudges",
    );
    await ensureMultiContextTestDatabases(databaseBaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.marketplace.query(marketplaceModule.schemaSql);
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  function buildRuntime(pool: PgTransactionalPool, outbox: NotificationOutbox) {
    const eventStore = createPostgresEventStore({ pool });
    const checkpointStore = createPostgresProjectionStore({ db: pool });
    return createReviewRuntime({ eventStore, checkpointStore, db: pool, notificationOutbox: outbox });
  }

  function buildHandlers(pool: PgTransactionalPool, outbox: NotificationOutbox) {
    const notify = { outbox };
    return {
      order: buildReviewOrderSourceProjectionHandlers(pool, notify),
      shipment: buildReviewShipmentSourceProjectionHandlers(pool, {
        onDeliveredShipment: async ({ shipmentId, deliveredAt }) => {
          const shipment = await pool.query<{ order_id: string }>(
            `SELECT order_id FROM marketplace_review_shipment_sources WHERE shipment_id = $1 AND status = 'delivered'`,
            [shipmentId],
          );
          const orderId = shipment.rows[0]?.order_id;
          if (orderId) {
            await syncReviewEligibilityForOrder(pool, orderId, deliveredAt, notify);
          }
        },
      }),
      support: buildReviewSupportSourceProjectionHandlers(pool, notify),
    };
  }

  async function deliverOrder(pool: PgTransactionalPool, outbox: NotificationOutbox, orderId: string) {
    const handlers = buildHandlers(pool, outbox);
    await handlers.order["ordering.order.created"]!(
      event("ordering.order.created", {
        orderId,
        buyerAccountId: "acc_buyer",
        sellerAccountId: "acc_seller",
        shippingDestinationSnapshot: { email: "buyer@example.com" },
      }),
    );
    await handlers.shipment["fulfillment.shipment.created"]!(
      event("fulfillment.shipment.created", {
        shipmentId: `shp_${orderId}`,
        orderId,
        createdAt: "2026-04-02T00:00:00.000Z",
      }),
    );
    await handlers.shipment["fulfillment.shipment.delivered"]!(
      event("fulfillment.shipment.delivered", {
        shipmentId: `shp_${orderId}`,
        deliveredAt: "2026-04-03T00:00:00.000Z",
      }),
    );
    return handlers;
  }

  it("enqueues a review-opportunity notification for both directions on delivery, buyer with email + web, seller web-only", async () => {
    const pool = pools.marketplace;
    const outbox = new FakeNotificationOutbox();
    await deliverOrder(pool, outbox, "ord_1");

    const opportunities = outbox.enqueued.filter(
      (entry) => entry.message.messageType === "marketplace.review.opportunity",
    );
    expect(opportunities).toHaveLength(2);

    const buyerNotification = opportunities.find((entry) => entry.message.actor.accountId === "acc_buyer");
    expect(buyerNotification?.message.channels.map((channel) => channel.channel)).toEqual(["email", "web"]);

    const sellerNotification = opportunities.find((entry) => entry.message.actor.accountId === "acc_seller");
    expect(sellerNotification?.message.channels.map((channel) => channel.channel)).toEqual(["web"]);
  });

  it("does not enqueue a second opportunity notification when eligibility is merely refreshed, not newly granted", async () => {
    const pool = pools.marketplace;
    const outbox = new FakeNotificationOutbox();
    await deliverOrder(pool, outbox, "ord_1");
    const afterDelivery = outbox.enqueued.length;
    expect(afterDelivery).toBe(2);

    // Re-running the same sync (e.g. a projection replay of the same
    // historical event) must not fire a second opportunity notification.
    await syncReviewEligibilityForOrder(pool, "ord_1", "2026-04-03T00:00:00.000Z", { outbox });
    expect(outbox.enqueued).toHaveLength(afterDelivery);
  });

  it("resumes the existing opportunity and re-arms one reminder after a hold cycle", async () => {
    const pool = pools.marketplace;
    const outbox = new FakeNotificationOutbox();
    const handlers = await deliverOrder(pool, outbox, "ord_1");
    const initialOpportunity = outbox.enqueued.find(
      (entry) =>
        entry.message.messageType === "marketplace.review.opportunity" && entry.message.actor.accountId === "acc_buyer",
    );
    expect(initialOpportunity).toBeDefined();

    await handlers.support["support.support-request.opened"]!(
      event("support.support-request.opened", {
        supportRequestId: "sup_1",
        orderId: "ord_1",
        openedAt: "2026-04-04T00:00:00.000Z",
      }),
    );
    const suspended = await pool.query<{ submission_state: string }>(
      `SELECT submission_state FROM marketplace_review_eligibility_pages`,
    );
    expect(suspended.rows.every((row) => row.submission_state === "held")).toBe(true);

    await handlers.support["support.support-request.resolved"]!(
      event("support.support-request.resolved", {
        supportRequestId: "sup_1",
        orderId: "ord_1",
        flowType: "product-not-as-described",
        resolution: { resolutionType: "support-reviewed", resolvedAt: "2026-04-06T00:00:00.000Z" },
      }),
    );

    const opportunitiesForBuyer = outbox.enqueued.filter(
      (entry) =>
        entry.message.messageType === "marketplace.review.opportunity" && entry.message.actor.accountId === "acc_buyer",
    );
    expect(opportunitiesForBuyer).toHaveLength(1);

    const resumed = await pool.query<{ submission_state: string; reminder_notified_at: string | null }>(
      `SELECT submission_state, reminder_notified_at::text AS reminder_notified_at
       FROM marketplace_review_eligibility_pages`,
    );
    expect(resumed.rows.every((row) => row.submission_state === "allowed")).toBe(true);
    expect(resumed.rows.every((row) => row.reminder_notified_at === null)).toBe(true);
  });

  it("sends exactly one reminder once the reminder delay elapses and never resends it", async () => {
    const pool = pools.marketplace;
    const outbox = new FakeNotificationOutbox();
    const runtime = buildRuntime(pool, outbox);
    await deliverOrder(pool, outbox, "ord_1");
    outbox.enqueued.length = 0; // discard the opportunity notifications for this assertion

    // Too early: the reminder delay has not elapsed yet.
    const tooEarly = await runtime.sweepReviewOpportunityReminders({ now: "2026-04-05T00:00:00.000Z" });
    expect(tooEarly.remindersSent).toBe(0);
    expect(outbox.enqueued).toHaveLength(0);

    // 7+ days after eligible_at (2026-04-03), still no review submitted.
    const due = await runtime.sweepReviewOpportunityReminders({ now: "2026-04-11T00:00:00.000Z" });
    expect(due.remindersSent).toBe(2);
    const reminders = outbox.enqueued.filter(
      (entry) => entry.message.messageType === "marketplace.review.opportunity-reminder",
    );
    expect(reminders).toHaveLength(2);

    // Re-running the sweep must not resend.
    const again = await runtime.sweepReviewOpportunityReminders({ now: "2026-04-12T00:00:00.000Z" });
    expect(again.remindersSent).toBe(0);
  });

  it("stops reminding once the submission window has closed with no reminder ever sent", async () => {
    const pool = pools.marketplace;
    const outbox = new FakeNotificationOutbox();
    const runtime = buildRuntime(pool, outbox);
    await deliverOrder(pool, outbox, "ord_1");
    outbox.enqueued.length = 0;

    // eligible_at (2026-04-03) + REVIEW_WINDOW_DAYS (60) has already elapsed,
    // so even though no reminder was ever sent, the sweep must not send one
    // this late -- the submission window is closed.
    const result = await runtime.sweepReviewOpportunityReminders({ now: "2026-07-01T00:00:00.000Z" });
    expect(result.remindersSent).toBe(0);
    expect(outbox.enqueued).toHaveLength(0);
  });

  it("rebuilds historical directional scoring identically and tolerates duplicate fact delivery", async () => {
    const pool = pools.marketplace;
    const review = buildReviewProjectionHandlers(pool);
    const scoring = buildReviewScoringProjectionHandlers(pool);
    const submittedBuyer = event("marketplace.review.submitted", {
      reviewId: "rev_buyer_to_seller",
      orderId: "ord_migration",
      authorAccountId: "acc_buyer",
      subjectAccountId: "acc_seller",
      authorRole: "buyer",
      rating: 5,
      feedback: "Resolved fairly.",
      submittedAt: "2026-04-05T00:00:00.000Z",
      reviewWindowExpiresAt: "2026-06-04T00:00:00.000Z",
    });
    const submittedSeller = event("marketplace.review.submitted", {
      reviewId: "rev_seller_to_buyer",
      orderId: "ord_migration",
      authorAccountId: "acc_seller",
      subjectAccountId: "acc_buyer",
      authorRole: "seller",
      rating: 1,
      feedback: "Partial refund requested.",
      submittedAt: "2026-04-05T00:00:00.000Z",
      reviewWindowExpiresAt: "2026-06-04T00:00:00.000Z",
    });
    const revealedBuyer = event("marketplace.review.revealed", {
      reviewId: "rev_buyer_to_seller",
      revealedAt: "2026-04-06T00:00:00.000Z",
      reason: "counterpart-submitted",
    });
    const revealedSeller = event("marketplace.review.revealed", {
      reviewId: "rev_seller_to_buyer",
      revealedAt: "2026-04-06T00:00:00.000Z",
      reason: "counterpart-submitted",
    });
    const disposition = event("marketplace.review-scoring.disposition-projected.v1", {
      factSchemaVersion: 1,
      orderId: "ord_migration",
      policyVersion: "resolution-aware-v1",
      supportFacts: [
        {
          supportRequestId: "sup_partial_refund",
          sourceStreamVersion: 3,
          status: "resolved",
          responsibility: "seller",
          resolutionType: "partial-refund",
          lifecycleAt: "2026-04-07T00:00:00.000Z",
        },
      ],
      sourceFactVersions: [{ supportRequestId: "sup_partial_refund", sourceStreamVersion: 3, status: "resolved" }],
      buyerToSeller: { scoringDisposition: "included", reasonCode: "subject-responsible" },
      sellerToBuyer: { scoringDisposition: "context-only", reasonCode: "reviewer-responsible" },
      operationalSignal: null,
      projectedAt: "2026-04-07T00:00:00.000Z",
    });

    const replay = async () => {
      await review["marketplace.review.submitted"]!(submittedBuyer);
      await review["marketplace.review.submitted"]!(submittedSeller);
      await review["marketplace.review.revealed"]!(revealedBuyer);
      await review["marketplace.review.revealed"]!(revealedSeller);
      await scoring["marketplace.review-scoring.disposition-projected.v1"]!(disposition);
      await scoring["marketplace.review-scoring.disposition-projected.v1"]!(disposition);
    };
    const snapshot = async () => ({
      reviews: (
        await pool.query(
          `SELECT review_id, scoring_disposition, rating_contribution_status
           FROM marketplace_review_pages
           ORDER BY review_id`,
        )
      ).rows,
      summaries: (
        await pool.query(
          `SELECT account_id, average_rating_as_seller::text, review_count_as_seller, rating_count_as_seller,
                  average_rating_as_buyer::text, review_count_as_buyer, rating_count_as_buyer
           FROM marketplace_review_summary_pages
           ORDER BY account_id`,
        )
      ).rows,
    });

    await replay();
    const migrated = await snapshot();
    expect(migrated.reviews).toEqual([
      {
        review_id: "rev_buyer_to_seller",
        scoring_disposition: "included",
        rating_contribution_status: true,
      },
      {
        review_id: "rev_seller_to_buyer",
        scoring_disposition: "context-only",
        rating_contribution_status: false,
      },
    ]);

    await pool.query(
      `TRUNCATE marketplace_review_pages, marketplace_review_scoring_pages, marketplace_review_summary_pages`,
    );
    await replay();

    await expect(snapshot()).resolves.toEqual(migrated);
  });

  it("never reminds a direction that was suspended before the reminder became due", async () => {
    const pool = pools.marketplace;
    const outbox = new FakeNotificationOutbox();
    const runtime = buildRuntime(pool, outbox);
    const handlers = await deliverOrder(pool, outbox, "ord_1");

    await handlers.support["support.support-request.opened"]!(
      event("support.support-request.opened", {
        supportRequestId: "sup_1",
        orderId: "ord_1",
        openedAt: "2026-04-04T00:00:00.000Z",
      }),
    );

    const result = await runtime.sweepReviewOpportunityReminders({ now: "2026-04-11T00:00:00.000Z" });
    expect(result.remindersSent).toBe(0);
  });

  it("notifies the review subject when their review is revealed, buyer subject with email + web, seller subject web-only", async () => {
    const pool = pools.marketplace;
    const outbox = new FakeNotificationOutbox();
    const reviewHandlers = buildReviewProjectionHandlers(pool);
    const notificationHandlers = buildReviewNotificationProjectionHandlers(pool, outbox);
    await deliverOrder(pool, outbox, "ord_1");
    outbox.enqueued.length = 0;

    // Seller writes a review of the buyer: the buyer is the subject.
    const submitted = event("marketplace.review.submitted", {
      reviewId: "rev_1",
      orderId: "ord_1",
      authorAccountId: "acc_seller",
      subjectAccountId: "acc_buyer",
      authorRole: "seller",
      rating: 5,
      feedback: "Great buyer.",
      submittedAt: "2026-04-05T00:00:00.000Z",
      reviewWindowExpiresAt: "2026-06-04T00:00:00.000Z",
    });
    await reviewHandlers["marketplace.review.submitted"]!(submitted);

    const revealed = event("marketplace.review.revealed", {
      reviewId: "rev_1",
      revealedAt: "2026-04-06T00:00:00.000Z",
      reason: "window-expired",
    });
    await reviewHandlers["marketplace.review.revealed"]!(revealed);
    await notificationHandlers["marketplace.review.revealed"]!(revealed);

    expect(outbox.enqueued).toHaveLength(1);
    const notification = outbox.enqueued[0]!;
    expect(notification.message.messageType).toBe("marketplace.review.revealed");
    expect(notification.message.actor.accountId).toBe("acc_buyer");
    expect(notification.message.channels.map((channel) => channel.channel)).toEqual(["email", "web"]);
  });
});
