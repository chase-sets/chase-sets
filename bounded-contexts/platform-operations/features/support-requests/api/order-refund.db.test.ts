// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  composeModuleSchemaSql,
  createCheckpointKey,
  createProjectionAwarePool,
  createSubscriptionRunner,
  resetProjectionGroup,
  resolveModuleProjectionGroups,
  syncProjectionGroup,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { module as platformOperationsModule } from "../../../index";
import { staffEvidenceActor } from "../domain/evidence-access-policy.test-support";
import type { SupportFlowType } from "../domain/common";
import { buildSupportRequestProjectionHandlers } from "../read-model/projection";
import { getSupportOrderRefundBasis, orderRefundSourceCheckpointKeys } from "../read-model/order-refund";
import { returnLabelSourceCheckpointKey } from "../read-model/return-label-cost";
import {
  actorContext,
  attemptId,
  buyer,
  participantFixture,
  requestHash,
  responseSeller,
} from "./participant-attempt.test-support";
import { createSupportRequestRuntime } from "./runtime";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for Support order refund tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["platform-operations", "ordering", "payments", "fulfillment"] as const;
const projectionName = "support-order-refund-source-projection";
const labels = "support-return-label-source-projection";
const now = "2026-10-12T12:00:00.000Z";
const retry = "We're still working out what was paid for this order. Try again in a minute.";

it("reads the state of the subscriptions that write the refund rows", () => {
  const subscriptions = platformOperationsModule.eventSubscriptions?.filter((s) => s.projectionName === projectionName);
  expect(subscriptions?.map(createCheckpointKey)).toEqual(orderRefundSourceCheckpointKeys);
  const labelled = platformOperationsModule.eventSubscriptions?.filter((s) => s.projectionName === labels);
  expect(labelled?.map(createCheckpointKey)).toEqual([returnLabelSourceCheckpointKey]);
});

describeDb("deciding a refund from what the order's buyer paid", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "support_order_refund");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await db().query(composeModuleSchemaSql(platformOperationsModule));
    for (const name of ["ordering", "payments", "fulfillment"] as const)
      await pools[name].query(composeModuleSchemaSql({ schemaSql: "" }));
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  it("gives back everything paid for an order that never arrived", async () => {
    await paidOrder("ord_1");
    await sync();
    const id = await open("ord_1", "product-not-received");
    expect((await operations(id)).operatorPolicy).toMatchObject({ refundCap: "58.70", refundPrefill: "58.70" });
    await resolve(id, "product-not-received", "carrier", "carrier-loss");
    expect(await decided(id)).toEqual({ type: "full-refund", amount: "58.70" });
  });

  it("gives back one damaged card and its tax, and only what is left after that", async () => {
    await paidOrder("ord_1");
    await sync();
    const damaged = await open("ord_1", "product-damaged", ["line_b"]);
    expect((await operations(damaged)).operatorPolicy.refundCap).toBe("8.80");
    await resolve(damaged, "product-damaged", "seller", "seller-inadequate-packaging");
    expect(await decided(damaged)).toEqual({ type: "full-refund", amount: "8.80" });

    await refunded("ord_1", "8.80");
    await sync();
    const rest = await open("ord_1", "product-not-received");
    await resolve(rest, "product-not-received", "carrier", "carrier-loss");
    expect(await decided(rest)).toEqual({ type: "full-refund", amount: "49.90" });
  });

  it("gives an order its own share of a payment for two orders", async () => {
    await order("ord_1");
    await order("ord_2");
    await payment("pay_both", ["ord_1", "ord_2"]);
    await sync();
    expect(await getSupportOrderRefundBasis(db(), "ord_2")).toEqual({
      lineIds: ["line_a", "line_b"],
      itemSubtotalAmount: "48.00",
      salesTaxAmount: "5.20",
      taxableAmount: "52.00",
      paidAmount: "58.70",
      refundedAmount: "0.00",
    });
  });

  it("counts only the payment that was captured", async () => {
    await order("ord_1");
    await append("payments", "payments.payment-pay_failed", "payments.payment-created", {
      paymentId: "pay_failed",
      orderIds: ["ord_1"],
      orderRefundCaps: [{ orderId: "ord_1", amount: "99.00" }],
    });
    await payment("pay_ord_1", ["ord_1"]);
    await sync();
    expect(await getSupportOrderRefundBasis(db(), "ord_1")).toMatchObject({ paidAmount: "58.70" });
  });

  it("keeps the earlier rule for an order whose events do not state its amounts", async () => {
    await append("ordering", "ordering.order-ord_old", "ordering.order.created", {
      orderId: "ord_old",
      lines: [{ lineId: "line_a" }, { lineId: "line_b" }],
      totalAmount: "57.20",
    });
    await sync();
    expect(await getSupportOrderRefundBasis(db(), "ord_old")).toBeNull();
    const id = await open("ord_old", "product-not-received");
    await resolve(id, "product-not-received", "carrier", "carrier-loss");
    expect(await decided(id)).toEqual({ type: "full-refund", amount: "48.00" });
  });

  it("asks staff to try again, and suggests no amount, while the amounts are not known", async () => {
    await paidOrder("ord_1");
    const id = await open("ord_1", "product-not-received");
    const app = staffApp();
    const send = () =>
      app.request(`/support-requests/ops/${id}/resolve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(decision("product-not-received", "carrier", "carrier-loss")),
      });
    // Never read, then being read again from the start, then stopped at one of the payment's events.
    for (const unknown of [
      async () => {},
      async () => {
        await sync();
        await resetProjectionGroup(group());
      },
      async () => {
        await sync();
        await db().query(
          `INSERT INTO event_projection_blocked_streams
             (projection_key, stream_id, first_blocked_global_position, first_blocked_stream_version,
              last_seen_global_position, state, updated_at)
           VALUES ($1, 'payments.payment-pay_ord_1', 1, 1, 1, 'blocked', now())`,
          [orderRefundSourceCheckpointKeys[1]],
        );
      },
    ]) {
      await unknown();
      expect((await operations(id)).operatorPolicy).toMatchObject({ refundCap: null, refundPrefill: null });
      const refused = await send();
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: { code: "order-refund-unknown", message: retry } });
      expect(await decided(id)).toBeNull();
    }
    await db().query("UPDATE event_projection_blocked_streams SET state = 'resolved'");
    expect((await send()).status).toBe(200);
    expect(await decided(id)).toEqual({ type: "full-refund", amount: "58.70" });
  });

  it("asks a seller who offers money to try the same offer again, and then takes it", async () => {
    await paidOrder("ord_1");
    const id = await open("ord_1", "product-not-as-described");
    const body = { responseType: "offer-partial-refund", summary: "Some money back.", refundAmount: "50.00" };
    const fixture = participantFixture(createPostgresEventStore({ pool: db() }), db());
    fixture.setActor(responseSeller);
    const send = () =>
      fixture.app.request(`/support-requests/${id}/responses`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": attemptId,
          "X-Support-Request-Hash": requestHash("record-response", body),
        },
        body: JSON.stringify(body),
      });
    const refused = await send();
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({ error: { code: "order-refund-unknown", message: retry } });
    await sync();
    expect((await send()).status).toBe(200);
  });

  it("leaves a silent seller's case for the next pass while its amounts are not known, and decides the others", async () => {
    await paidOrder("ord_1");
    await paidOrder("ord_2");
    await sync();
    await db().query(
      `INSERT INTO event_projection_blocked_streams
         (projection_key, stream_id, first_blocked_global_position, first_blocked_stream_version,
          last_seen_global_position, state, updated_at)
       VALUES ($1, 'ordering.order-ord_1', 1, 1, 1, 'blocked', now())`,
      [orderRefundSourceCheckpointKeys[0]],
    );
    const waiting = await open("ord_1", "product-not-received");
    const known = await open("ord_2", "product-not-received");
    const later = { now: "2027-01-01T00:00:00.000Z" };
    expect(await runtime().sweepSupportRequestDeadlines(later, actorContext(buyer))).toMatchObject({
      autoResolved: 1,
      fallbackEscalated: 0,
    });
    expect(await decided(waiting)).toBeNull();
    expect(await decided(known)).toEqual({ type: "full-refund", amount: "58.70" });

    await db().query("UPDATE event_projection_blocked_streams SET state = 'resolved'");
    await project();
    expect(await runtime().sweepSupportRequestDeadlines(later, actorContext(buyer))).toMatchObject({ autoResolved: 1 });
    expect(await decided(waiting)).toEqual({ type: "full-refund", amount: "58.70" });
  });

  describe("a seller who may not ship while the payment is disputed", () => {
    const disputes = "support-payment-dispute-source-projection";
    /** The case is opened on October 12 at 12:00, so the seller's 48 hours end on October 14. */
    const at = (day: number, hour = 12) => new Date(Date.UTC(2026, 9, day, hour)).toISOString();
    type Report = readonly [state: string, reportedAt: string, disputeId?: string, message?: string];
    async function report([disputeLifecycleState, disputedAt, providerDisputeId = "du_1", message = ""]: Report) {
      await append("payments", "payments.payment-pay_ord_1", "payments.payment-disputed", {
        paymentId: "pay_ord_1",
        orderIds: ["ord_1"],
        providerDisputeId,
        disputeLifecycleState,
        disputeMessage: message || null,
        amount: "58.70",
        disputedAt,
      });
      await syncProjectionGroup(group(disputes));
    }
    const due = async (id: string) => {
      const request = await operations(id);
      return [
        request.seller_response_due_at && new Date(request.seller_response_due_at).toISOString(),
        request.seller_response_paused,
      ];
    };
    const sweep = (time: string) => runtime().sweepSupportRequestDeadlines({ now: time }, actorContext(buyer));

    it.each<[string, readonly Report[], string | null]>([
      [
        "goes on with the time that was left after a win",
        [
          ["created", at(13)],
          ["won", at(20)],
        ],
        at(21),
      ],
      [
        "keeps the whole time when the dispute came first",
        [
          ["created", at(10)],
          ["won", at(20)],
        ],
        at(22),
      ],
      ["stands still while the dispute is open", [["created", at(13)]], null],
      [
        "stands still after a loss until the order ends",
        [
          ["created", at(13)],
          ["lost", at(20)],
        ],
        null,
      ],
      [
        "runs on when the dispute ended before the case",
        [
          ["created", at(1)],
          ["won", at(5)],
        ],
        at(14),
      ],
      ["runs on while the bank only asks", [["created", at(13), "du_1", "warning_needs_response"]], at(14)],
      [
        "counts the time of two overlapping disputes once",
        [
          ["created", at(13)],
          ["created", at(14), "du_2"],
          ["won", at(16)],
          ["won", at(18), "du_2"],
        ],
        at(19),
      ],
    ])("%s", async (_name, reports, expected) => {
      await paidOrder("ord_1");
      await sync();
      const id = await open("ord_1", "product-not-received");
      expect(await due(id)).toEqual([at(14), false]);
      for (const next of reports) await report(next);
      expect(await due(id)).toEqual([expected, expected === null]);

      // Neither the case itself nor its reminder is decided early.
      const passed = await sweep(expected ? new Date(Date.parse(expected) - 1000).toISOString() : at(30));
      expect(passed).toMatchObject({ autoResolved: 0, fallbackEscalated: 0 });
      if (expected === null) {
        expect(passed.responseRemindersEmitted).toBe(0);
        // Only the seller's date is asked about here.
        await db().query("UPDATE support_request_pages SET support_review_due_at = NULL");
        expect((await runtime().listSupportOperationsQueue({ now: at(14, 13), overdue: true })).total).toBe(0);
        return;
      }
      await project();
      expect(await sweep(expected)).toMatchObject({ autoResolved: 1 });
    });

    it("reminds the seller at half of their own time", async () => {
      await paidOrder("ord_1");
      await sync();
      await open("ord_1", "product-not-received");
      await report(["created", at(12, 18)]);
      await report(["won", at(20, 18)]);
      // 6 of 48 hours had passed, so half is over 18 hours after the win.
      expect((await sweep(at(21, 11))).responseRemindersEmitted).toBe(0);
      expect((await sweep(at(21, 12))).responseRemindersEmitted).toBe(1);
    });

    it("goes on when the parcel left or the order was cancelled during the dispute", async () => {
      await paidOrder("ord_1");
      await sync();
      const id = await open("ord_1", "product-not-received");
      await report(["created", at(13)]);
      await db().query(
        `INSERT INTO support_shipment_sources
           (shipment_id, order_id, buyer_account_id, seller_account_id, status, created_at, updated_at, dispatched_at)
         VALUES ('shp_1', 'ord_1', $1, 'acc_seller', 'dispatched', $2, $2, $2)`,
        [buyer.accountId, at(15)],
      );
      expect(await due(id)).toEqual([at(16), false]);
      // A parcel that had left before the dispute was never held.
      await db().query("UPDATE support_shipment_sources SET dispatched_at = $1", [at(12)]);
      expect(await due(id)).toEqual([at(14), false]);
      await db().query("UPDATE support_shipment_sources SET dispatched_at = NULL");
      await db().query("UPDATE support_order_sources SET cancelled_at = $1", [at(17)]);
      expect(await due(id)).toEqual([at(18), false]);
    });

    it("leaves the time of other cases as it is", async () => {
      await paidOrder("ord_1");
      await sync();
      const id = await open("ord_1", "product-not-as-described");
      const before = await due(id);
      await report(["created", at(13)]);
      expect(await due(id)).toEqual(before);
    });
  });

  it("tells support, and nobody else, the most a return can still refund", async () => {
    const id = await returnCase("ord_1");
    expect(await most(id)).toBeNull();
    await syncProjectionGroup(group(labels));
    expect(await most(id)).toBe("58.70");
    for (const party of [buyer.accountId, "acc_seller"])
      expect(await runtime().getReturnDecision({ supportRequestId: id, party })).toEqual({
        objection: null,
        decision: null,
      });

    // The buyer pays for the label, and some of the order is refunded meanwhile.
    await label(id, "requested.v2", { costPayer: "buyer", ...labelDates });
    await syncProjectionGroup(group(labels));
    expect(await most(id)).toBe("58.70");
    await label(id, "label-ready.v1", readyLabel);
    await syncProjectionGroup(group(labels));
    expect(await most(id)).toBe("53.45");
    await refunded("ord_1", "10.00");
    await sync();
    expect(await most(id)).toBe("43.45");
    await refunded("ord_1", "55.00");
    await sync();
    expect(await most(id)).toBe("0.00");

    await record(id, "return-refund-released", { supportRequestId: id, orderId: "ord_1", releasedAt: now });
    expect(await most(id)).toBeNull();
  });

  it("leaves a label the seller pays for out of the most a return can refund", async () => {
    const id = await returnCase("ord_1");
    await label(id, "requested.v2", { costPayer: "seller", ...labelDates });
    await label(id, "label-ready.v1", readyLabel);
    await syncProjectionGroup(group(labels));
    expect(await most(id)).toBe("58.70");
  });

  it("does not say the most a return can refund while its order or its label is not known", async () => {
    const id = await returnCase("ord_1");
    await syncProjectionGroup(group(labels));
    const stop = (key: string, streamId: string) =>
      db().query(
        `INSERT INTO event_projection_blocked_streams
           (projection_key, stream_id, first_blocked_global_position, first_blocked_stream_version,
            last_seen_global_position, state, updated_at)
         VALUES ($1, $2, 1, 1, 1, 'blocked', now())`,
        [key, streamId],
      );
    const goOn = () => db().query("DELETE FROM event_projection_blocked_streams");
    // The case has no label row yet, so any stopped return can be its own.
    await stop(returnLabelSourceCheckpointKey, "fulfillment.return-shipment-rsh_x");
    expect(await most(id)).toBeNull();
    await label(id, "requested.v2", { costPayer: "buyer", ...labelDates });
    await syncProjectionGroup(group(labels));
    expect(await most(id)).toBe("58.70");
    await stop(returnLabelSourceCheckpointKey, `fulfillment.return-shipment-rsh_${id}`);
    expect(await most(id)).toBeNull();
    await goOn();
    await stop(orderRefundSourceCheckpointKeys[0]!, "ordering.order-ord_1");
    expect(await most(id)).toBeNull();
    await goOn();
    expect(await most(id)).toBe("58.70");
    await resetProjectionGroup(group(labels));
    expect(await most(id)).toBeNull();
  });

  const db = () => pools["platform-operations"];
  const staff = staffEvidenceActor();

  function runtime() {
    return createSupportRequestRuntime({
      eventStore: createPostgresEventStore({ pool: db() }),
      checkpointStore: { loadCheckpoint: async () => "0" as never, saveCheckpoint: async () => {} },
      db: db(),
      now: () => now,
    });
  }
  function staffApp() {
    const fixture = participantFixture(createPostgresEventStore({ pool: db() }), db());
    fixture.setActor(staff);
    return fixture.app;
  }

  /** Two cards for 48.00, 4.00 shipping and 5.20 tax. The payment adds 1.50 of the checkout fee. */
  async function order(orderId: string) {
    await append("ordering", `ordering.order-${orderId}`, "ordering.order.created", {
      orderId,
      lines: [{ lineId: "line_a" }, { lineId: "line_b" }],
      itemSubtotalAmount: "48.00",
      salesTaxAmount: "5.20",
      taxSnapshot: { taxableAmount: "52.00" },
      totalAmount: "57.20",
    });
  }
  async function payment(paymentId: string, orderIds: string[]) {
    await append("payments", `payments.payment-${paymentId}`, "payments.payment-created", {
      paymentId,
      orderIds,
      orderRefundCaps: orderIds.map((orderId) => ({ orderId, amount: "58.70" })),
    });
    await append("payments", `payments.payment-${paymentId}`, "payments.payment-captured", {
      paymentId,
      orderIds,
      capturedAt: "2026-10-01T12:00:00.000Z",
    });
  }
  async function paidOrder(orderId: string) {
    await order(orderId);
    await payment(`pay_${orderId}`, [orderId]);
  }
  const refunded = (orderId: string, total: string) =>
    append("payments", `payments.payment-pay_${orderId}`, "payments.payment-refunded", {
      paymentId: `pay_${orderId}`,
      orderIds: [orderId],
      refundedOrderAmounts: [{ orderId, amount: total }],
    });

  const labelDates = { shipByDeadlineAt: now, returnByDeadlineAt: now, requestedAt: now };
  const readyLabel = {
    trackingIdentifier: "9400",
    labelDocumentUrl: "https://labels.example/1",
    postageAmountCents: 525,
    postageCurrency: "USD",
    readyAt: now,
  };
  const label = (supportRequestId: string, type: string, payload: JsonObject) =>
    append(
      "fulfillment",
      `fulfillment.return-shipment-rsh_${supportRequestId}`,
      `fulfillment.return-shipment.${type}`,
      { returnShipmentId: `rsh_${supportRequestId}`, supportRequestId, ...payload },
    );
  const record = (supportRequestId: string, type: string, payload: JsonObject) =>
    append(
      "platform-operations",
      `support.support-request-${supportRequestId}`,
      `support.support-request.${type}`,
      payload,
    );
  /** A paid order whose buyer has to send everything back for the refund. */
  async function returnCase(orderId: string) {
    await paidOrder(orderId);
    await sync();
    const id = await open(orderId, "product-damaged");
    await resolve(id, "product-damaged", "seller", "seller-inadequate-packaging", "return-for-refund");
    expect(await decided(id)).toEqual({ type: "return-for-refund", amount: "58.70" });
    return id;
  }
  async function most(supportRequestId: string) {
    const read = await runtime().getReturnDecision({ supportRequestId, party: null });
    if (!read || !("maximumRefundAmount" in read)) throw new Error("Support reads the amount.");
    return read.maximumRefundAmount;
  }

  async function append(
    source: (typeof contextNames)[number],
    streamId: string,
    eventType: string,
    payload: JsonObject,
  ) {
    await createPostgresEventStore({ pool: pools[source] }).appendToStream({
      streamId,
      expectedVersion: "any",
      context: actorContext(buyer),
      events: [{ eventType, payload }],
    });
  }

  async function open(orderId: string, flowType: SupportFlowType, affectedLineIds?: string[]) {
    await db().query("DELETE FROM support_request_pages WHERE order_id = $1", [orderId]);
    await db().query(
      `INSERT INTO support_order_sources
         (order_id, buyer_account_id, seller_account_id, status, total_amount, created_at, updated_at)
       VALUES ($1, $2, 'acc_seller', 'ready-for-fulfillment', 57.20, now(), now())
       ON CONFLICT DO NOTHING`,
      [orderId, buyer.accountId],
    );
    await db().query(
      `INSERT INTO support_order_affected_line_amounts (order_id, line_id, amount, currency_code)
       VALUES ($1, 'line_a', 40, 'usd'), ($1, 'line_b', 8, 'usd')
       ON CONFLICT DO NOTHING`,
      [orderId],
    );
    // What the shipment rows say about delivery is not what these tests are about.
    await syncProjectionGroup(group("support-shipment-source-projection"));
    const { supportRequestId } = await openRequest(orderId, flowType, affectedLineIds);
    await project();
    return supportRequestId;
  }
  const openRequest = (orderId: string, flowType: SupportFlowType, affectedLineIds?: string[]) =>
    runtime().openSupportRequest(
      { orderId, flowType, accountId: buyer.accountId, ...(affectedLineIds ? { affectedLineIds } : {}) },
      actorContext(buyer),
    );

  const decision = (flowType: string, responsibility: string, reason: string) => ({
    resolutionType: "full-refund",
    summary: "Decided after review.",
    responsibility,
    evidenceBasis: { type: "operator-finding", reference: "support-test.operator-adjudication.v1" },
    responsibilityReasonCode: `${flowType}.${reason}`,
  });
  async function resolve(
    supportRequestId: string,
    flowType: string,
    responsibility: string,
    reason: string,
    resolutionType = "full-refund",
  ) {
    await runtime().resolveSupportRequest(
      {
        supportRequestId,
        accountId: staff.accountId,
        scope: "operations",
        ...(decision(flowType, responsibility, reason) as object),
        resolutionType,
      } as never,
      actorContext(staff),
    );
    await project();
  }
  async function operations(supportRequestId: string) {
    const request = await runtime().getSupportOperationsRequest(supportRequestId);
    if (!request) throw new Error("The support request was not found.");
    return request;
  }
  async function decided(supportRequestId: string) {
    const { rows } = await db().query<{ type: string; amount: string }>(
      `SELECT payload->'resolution'->>'resolutionType' AS type, payload->'resolution'->>'refundAmount' AS amount
       FROM event_store_events
       WHERE event_type = 'support.support-request.resolved' AND payload->>'supportRequestId' = $1`,
      [supportRequestId],
    );
    return rows[0] ?? null;
  }

  /** Brings the case pages up to date with everything recorded on the cases. */
  async function project() {
    const handlers = buildSupportRequestProjectionHandlers(db());
    const store = createPostgresEventStore({ pool: db() });
    const { rows } = await db().query<{ stream_id: string }>(
      "SELECT stream_id FROM event_store_streams WHERE stream_id LIKE 'support.support-request-%'",
    );
    for (const { stream_id: streamId } of rows)
      for (const event of await store.readStream({ streamId }))
        await handlers[event.eventType]?.(toTransportEvent(event));
  }

  const sync = () => syncProjectionGroup(group());
  function group(name = projectionName) {
    const services = platformOperationsModule.createServices(createProjectionAwarePool(db()), {});
    const runners = platformOperationsModule.buildSubscriptions!(services)
      .filter((subscription) => subscription.projectionName === name)
      .map((subscription) =>
        createSubscriptionRunner(
          "platform-operations",
          db(),
          pools[subscription.sourceContextName as "ordering" | "payments" | "fulfillment"],
          subscription,
        ),
      );
    const only = <T extends Readonly<{ projectionName: string }>>(entries: readonly T[] | undefined) =>
      entries?.filter((entry) => entry.projectionName === name);
    const [resolved] = resolveModuleProjectionGroups(
      [
        {
          contextName: "platform-operations",
          pool: db(),
          services,
          projectionHandlerSets: [],
          module: {
            ...platformOperationsModule,
            eventSubscriptions: only(platformOperationsModule.eventSubscriptions),
            projectionGroups: only(platformOperationsModule.projectionGroups),
          },
        },
      ],
      runners,
    );
    if (!resolved) throw new Error(`Missing Platform Operations projection group ${name}.`);
    return resolved;
  }
});
