// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  composeModuleSchemaSql,
  createProjectionAwarePool,
  createSubscriptionRunner,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { module as platformOperationsModule } from "../../../../index";
import { actorContext, buyer } from "../../api/participant-attempt.test-support";
import { normalizeRemedyAuthorization } from "../../domain/remedy";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for Support return milestone tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["platform-operations", "fulfillment"] as const;
const at = "2026-07-08T12:00:00.000Z";
const milestones = { "carrier-accepted": "carrier-accepted", delivered: "return-delivered" } as const;
type Trigger = keyof typeof milestones;

describeDb("a return milestone that releases a refund, while the support request's page is behind", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "support_return_milestone");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await db().query(composeModuleSchemaSql(platformOperationsModule));
    await pools.fulfillment.query(composeModuleSchemaSql({ schemaSql: "" }));
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  const db = () => pools["platform-operations"];

  describe.each(["carrier-accepted", "delivered"] as const)("on %s", (trigger) => {
    it.each(["no page", "a page without the remedy"])("releases the refund once with %s", async (page) => {
      await authorized(trigger);
      if (page !== "no page") await pageWith(null);
      await milestone(trigger);

      const runner = shipments();
      await runner.runOnce();
      expect(await recorded()).toEqual([milestones[trigger]]);
      expect(await released()).toBe(1);
      expect(await blocked()).toBe(0);

      // The page catches up, and Fulfillment's facts are read again from the start.
      await pageWith({ remedyId: "rmd_1", refundTrigger: trigger });
      await db().query("TRUNCATE event_subscription_applications, event_subscription_checkpoints");
      await shipments().runOnce();
      expect(await released()).toBe(1);
      expect(await blocked()).toBe(0);
    });
  });

  it("releases nothing for a milestone that is not the one the remedy waits for", async () => {
    await authorized("delivered");
    await milestone("carrier-accepted");
    await shipments().runOnce();
    expect(await recorded()).toEqual([]);
    expect(await released()).toBe(0);
    expect(await blocked()).toBe(0);
  });

  it.each(["no support request", "a request without a remedy"])("goes on at once with %s", async (request) => {
    if (request !== "no support request") await append("opened", opened);
    const last = await milestone("delivered");
    const runner = shipments();
    await runner.runOnce();
    expect(await recorded()).toEqual([]);
    expect(await blocked()).toBe(0);
    expect(await runner.refreshStatus()).toMatchObject({ lastGlobalPosition: last });
  });

  const opened = {
    supportRequestId: "sup_1",
    orderId: "ord_1",
    orderTotalAmount: "24.00",
    buyerAccountId: buyer.accountId,
    sellerAccountId: "acc_seller",
    flowType: "product-damaged",
    status: "waiting-on-seller",
    priority: "normal",
    openedByAccountId: buyer.accountId,
    openedByRole: "buyer",
    openedAt: at,
    sellerResponseDueAt: null,
    supportReviewDueAt: null,
    sellerConditionAttestationDueAt: null,
    orderReturnContext: null,
    returnInvestigation: null,
    checklist: [],
  };

  const append = (type: string, payload: unknown) =>
    createPostgresEventStore({ pool: db() }).appendToStream({
      streamId: "support.support-request-sup_1",
      expectedVersion: "any",
      context: actorContext(buyer),
      events: [{ eventType: `support.support-request.${type}`, payload: payload as JsonObject }],
    });

  async function authorized(refundTrigger: Trigger) {
    await append("opened", opened);
    await append(
      "remedy-authorized.v1",
      normalizeRemedyAuthorization(
        "sup_1" as never,
        {
          type: "AuthorizeSupportRemedy",
          remedyId: "rmd_1",
          coverageId: null,
          remedy: { kind: "partial-refund", amount: "6.00", currencyCode: "usd" },
          allocation: {
            sellerFundedAmount: "6.00",
            platformFundedAmount: "0.00",
            currencyCode: "usd",
            fundingKind: "seller-funded",
          },
          returnDirective: "return-to-seller",
          refundTrigger,
          policyVersion: "coverage-2026-07",
          reasonCode: "goodwill",
          idempotencyKey: "authorize-1",
          authorizedAt: at,
        } as never,
      ),
    );
  }

  const pageWith = (remedy: JsonObject | null) =>
    db().query(
      `INSERT INTO support_request_pages
         (support_request_id, order_id, buyer_account_id, seller_account_id, flow_type, status, priority,
          opened_by_account_id, opened_by_role, opened_at, updated_at, remedy)
       VALUES ('sup_1', 'ord_1', $1, 'acc_seller', 'product-damaged', 'resolved', 'normal', $1, 'buyer', $2, $2, $3::jsonb)
       ON CONFLICT (support_request_id) DO UPDATE SET remedy = EXCLUDED.remedy`,
      [buyer.accountId, at, remedy && JSON.stringify(remedy)],
    );

  async function milestone(trigger: Trigger) {
    const [stored] = await createPostgresEventStore({ pool: pools.fulfillment }).appendToStream({
      streamId: "fulfillment.return-shipment-rsh_1",
      expectedVersion: "any",
      context: actorContext(buyer),
      events: [
        {
          eventType: `fulfillment.return-shipment.${trigger}.v1`,
          payload: {
            returnShipmentId: "rsh_1",
            remedyId: "rmd_1",
            supportRequestId: "sup_1",
            metadata: { idempotencyKey: `milestone:${trigger}` },
            occurredAt: at,
            deliveredAt: at,
          },
        },
      ],
    });
    return stored!.globalPosition;
  }

  function shipments() {
    const services = platformOperationsModule.createServices(createProjectionAwarePool(db()), {});
    const subscription = platformOperationsModule.buildSubscriptions!(services).find(
      (candidate) => candidate.projectionName === "support-shipment-source-projection",
    )!;
    return createSubscriptionRunner("platform-operations", db(), pools.fulfillment, subscription);
  }

  /** The remedy effects the request holds, in order. */
  const recorded = async () =>
    (
      await db().query<{ effect: string }>(
        `SELECT payload->'fact'->>'effect' AS effect FROM event_store_events
         WHERE event_type = 'support.support-request.remedy-effect-recorded' ORDER BY global_position`,
      )
    ).rows.map((row) => row.effect);

  const count = async (sql: string) => (await db().query<{ count: number }>(sql)).rows[0]!.count;
  const released = () =>
    count(
      "SELECT count(*)::int AS count FROM event_store_events WHERE event_type = 'support.support-request.refund-released.v1'",
    );
  const blocked = () => count("SELECT count(*)::int AS count FROM event_projection_blocked_streams");
});
