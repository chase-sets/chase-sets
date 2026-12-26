import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { BcApiModule } from "@chase-sets/bounded-context-module";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMountedContextTestRuntime,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { ProviderAdapterError, ProviderTimeoutError } from "@chase-sets/http/provider-errors";
import type {
  ProcessorDisputeClosedWithoutEvidence,
  SubmitProcessorDisputeEvidenceInput,
} from "@chase-sets/payment-processing";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { module as paymentsModule } from "../index";

const databaseUrl = process.env.TEST_DATABASE_URL;
const contextNames = ["payments", "ordering", "fulfillment", "platform-operations", "settlement"] as const;
const checkpointKey = "payments-dispute-evidence-submission:payments:v1";
const now = "2026-10-04T12:00:00.000Z";
const context: EventStoreContext = {
  tenantId: "tnt_synthetic_disputes" as never,
  audit: { performedByUserId: "usr_synthetic_disputes" as never, forAccountId: "acc_synthetic_buyer" as never },
};

function sourceModule(contextName: string) {
  return {
    contextName,
    routePrefix: `/api/${contextName}`,
    streamPrefix: `${contextName}.`,
    schemaSql: "",
    apiMounts: [],
    createServices: () => ({}),
    buildApis: () => [],
  } satisfies BcApiModule<Record<string, never>, PgTransactionalPool, Record<string, never>>;
}

const paymentIdFor = (name: string) => `pay_synthetic_${name}`;
const disputeIdFor = (name: string) => `dp_synthetic_${name}`;
const streamFor = (name: string) => `payments.payment-${paymentIdFor(name)}`;

describe("dispute evidence reaches a processor that fails or does not answer (synthetic isolated fixtures)", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;
  let sends: SubmitProcessorDisputeEvidenceInput[];
  let answer: (input: SubmitProcessorDisputeEvidenceInput) => Promise<ProcessorDisputeClosedWithoutEvidence | void>;
  const accept = async () => {};
  const noAnswer = async () => {
    throw new ProviderTimeoutError(10_000);
  };

  beforeAll(async () => {
    if (!databaseUrl) throw new Error("TEST_DATABASE_URL is required; skipped tests are not durability proof.");
    const urls = createMultiContextTestDatabaseUrls(databaseUrl, contextNames, "payments_dispute_evidence_sends");
    await ensureMultiContextTestDatabases(databaseUrl, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    sends = [];
    answer = accept;
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(paymentsModule, pools.payments);
    for (const name of contextNames.filter((name) => name !== "payments")) {
      await bootstrapContextDatabase(sourceModule(name), pools[name]);
    }
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  function mount() {
    const processorGateway = {
      ...createFakePaymentProcessorGateway(),
      submitDisputeEvidence: async (input: SubmitProcessorDisputeEvidenceInput) => {
        sends.push(input);
        const closed = await answer(input);
        if (closed) return closed;
        return {
          outcome: "submitted" as const,
          processorName: "stripe" as const,
          providerDisputeId: input.providerDisputeId,
          processorStatus: "under_review",
          submittedAt: now,
        };
      },
    };
    const module = {
      ...paymentsModule,
      createServices: (pool: PgTransactionalPool) => paymentsModule.createServices(pool, { processorGateway }),
    };
    const runtime = createMountedContextTestRuntime([
      { contextName: "payments", module, pool: pools.payments, ports: {} },
      ...contextNames
        .filter((name) => name !== "payments")
        .map((name) => ({
          contextName: name,
          mountRole: "source-only" as const,
          module: sourceModule(name),
          pool: pools[name],
          ports: {},
        })),
    ]);
    const runner = runtime.subscriptionRunners.find((candidate) => candidate.checkpointKey === checkpointKey)!;
    return {
      /** One pass as the worker runs it: a pass that asks for its event again is tried again later. */
      pass: async () => {
        await runner.runOnce().catch(() => undefined);
      },
      retry: (name: string) => runner.retryBlockedStream(streamFor(name)),
    };
  }

  const append = (name: string, events: readonly Readonly<{ eventType: string; payload: JsonObject }>[]) =>
    createPostgresEventStore({ pool: pools.payments }).appendToStream({
      streamId: streamFor(name),
      expectedVersion: "any",
      context,
      events: [...events],
    });

  const disputed = (
    name: string,
    state: "created" | "updated",
  ): Readonly<{ eventType: string; payload: JsonObject }> => ({
    eventType: "payments.payment-disputed",
    payload: {
      paymentId: paymentIdFor(name),
      orderIds: [`ord_${name}`],
      buyerAccountId: "acc_synthetic_buyer",
      amount: "42.00",
      currencyCode: "usd",
      processorName: "stripe",
      processorPaymentReference: `pi_synthetic_${name}`,
      providerEventId: `evt_synthetic_${name}_${state}`,
      providerDisputeId: disputeIdFor(name),
      providerChargeReference: `ch_synthetic_${name}`,
      processorStatus: "needs_response",
      disputeStatus: `charge.dispute.${state}`,
      disputeMessage: "needs_response",
      disputeLifecycleState: state,
      disputeReason: "product_not_received",
      disputeEvidenceDueAt: "2026-10-18T00:00:00.000Z",
      sellerPayouts: [],
      disputedAt: now,
    },
  });

  /** A captured Payment for one order, and a dispute of it that nothing has read yet. */
  async function openDispute(name: string) {
    const paymentId = paymentIdFor(name);
    const orderId = `ord_${name}`;
    await append(name, [
      {
        eventType: "payments.payment-created",
        payload: {
          paymentId,
          buyerAccountId: "acc_synthetic_buyer",
          orderIds: [orderId],
          orderRefundCaps: [{ orderId, amount: "42.00" }],
          amount: "42.00",
          balanceCreditAmount: "0.00",
          processorAmount: "42.00",
          marketplaceSalesFeeAmount: "0.00",
          marketplaceCheckoutFeeAmount: "0.00",
          sellerNetAmount: "42.00",
          sellerPayoutAmount: "42.00",
          sellerPayouts: [],
          currencyCode: "usd",
          processorName: "stripe",
          processorPaymentKind: "payment-intent",
          processorPaymentReference: `pi_synthetic_${name}`,
          processorClientSecret: null,
          processorStatus: "succeeded",
          sourceContext: null,
          sourceReferenceId: null,
          createdAt: now,
        },
      },
      {
        eventType: "payments.payment-captured",
        payload: {
          paymentId,
          orderIds: [orderId],
          marketplaceCheckoutFeeAmount: "0.00",
          orderRefundCaps: [{ orderId, amount: "42.00" }],
          processorStatus: "succeeded",
          capturedAt: now,
        },
      },
      disputed(name, "created"),
    ]);
  }

  /** What Payments keeps of a shipment with tracking for the order. */
  const shipWithTracking = (name: string) =>
    pools.payments.query(
      `INSERT INTO payments_fulfillment_dispute_evidence_sources
         (shipment_id, order_id, buyer_account_id, seller_account_id, status, carrier_name, tracking_identifier,
          label_attached_at, updated_at)
       VALUES ($1, $2, 'acc_synthetic_buyer', 'acc_synthetic_seller', 'label-attached', 'USPS', $3, $4, $4)`,
      [`shp_${name}`, `ord_${name}`, `940000000000${name.length}`, now],
    );

  async function evidenceEvents(name: string) {
    const result = await pools.payments.query<{ event_type: string }>(
      `SELECT event_type FROM event_store_events
       WHERE stream_id = $1 AND event_type LIKE 'payments.payment-dispute-evidence-%'
       ORDER BY stream_version`,
      [streamFor(name)],
    );
    return result.rows.map((row) => row.event_type.replace("payments.payment-dispute-evidence-", ""));
  }
  async function operations() {
    const result = await pools.payments.query(
      `SELECT payment_id, status FROM payments_provider_operations
       WHERE operation_kind = 'dispute-evidence-submit'
       ORDER BY payment_id`,
    );
    return result.rows;
  }
  async function blocked() {
    const result = await pools.payments.query<{ stream_id: string; error_message: string }>(
      `SELECT stream_id, error_message FROM event_projection_poison_events
       WHERE projection_key = $1 AND state = 'blocked'
       ORDER BY stream_id`,
      [checkpointKey],
    );
    return result.rows;
  }

  it("sends the same evidence again when the processor did not answer", async () => {
    await shipWithTracking("a");
    await openDispute("a");
    const { pass } = mount();

    answer = noAnswer;
    await pass();
    expect(sends).toHaveLength(1);
    expect(await blocked()).toEqual([]);
    expect(await evidenceEvents("a")).toEqual([]);
    // The failed attempt leaves nothing behind that could later be taken for a finished one.
    expect(await operations()).toEqual([]);

    answer = accept;
    await pass();
    expect(sends).toHaveLength(2);
    expect(sends[1]).toEqual(sends[0]);
    expect(await evidenceEvents("a")).toEqual(["submitted"]);
    expect(await operations()).toEqual([{ payment_id: paymentIdFor("a"), status: "succeeded" }]);

    await pass();
    expect(sends).toHaveLength(2);
  });

  it.each([
    [429, "lock_timeout"],
    [409, "idempotency_key_in_use"],
    [503, undefined],
  ])("sends the evidence again after an answer of %i", async (status, code) => {
    await shipWithTracking("a");
    await openDispute("a");
    const { pass } = mount();

    answer = async () => {
      throw new ProviderAdapterError("provider_unavailable", "Synthetic passing problem.", status, false, code);
    };
    await pass();
    expect(await blocked()).toEqual([]);

    answer = accept;
    await pass();
    expect(await evidenceEvents("a")).toEqual(["submitted"]);
  });

  it.each([
    [404, "resource_missing", "status 404, resource_missing"],
    [500, undefined, "status 500"],
  ])("holds only the disputed payment whose answer of %i stands, and says so", async (status, code, answered) => {
    await shipWithTracking("a");
    await shipWithTracking("b");
    await openDispute("a");
    await openDispute("b");
    const { pass, retry } = mount();

    answer = async (input) => {
      if (input.providerDisputeId === disputeIdFor("a")) {
        throw new ProviderAdapterError("configuration", "Synthetic provider text.", status, false, code);
      }
    };
    await pass();
    expect(await blocked()).toEqual([
      {
        stream_id: streamFor("a"),
        error_message: `The payment processor did not confirm the dispute evidence (${answered}).`,
      },
    ]);
    expect(await evidenceEvents("a")).toEqual([]);
    expect(await evidenceEvents("b")).toEqual(["submitted"]);
    expect(await operations()).toEqual([{ payment_id: paymentIdFor("b"), status: "succeeded" }]);

    answer = accept;
    await retry("a");
    expect(await blocked()).toEqual([]);
    expect(await evidenceEvents("a")).toEqual(["submitted"]);
  });

  it("ends the work for a dispute that closed without evidence, also when its stream was already blocked", async () => {
    await shipWithTracking("a");
    await shipWithTracking("b");
    await openDispute("a");
    await openDispute("b");
    const { pass, retry } = mount();
    const closedWithoutEvidence = async (input: SubmitProcessorDisputeEvidenceInput) => ({
      outcome: "closed-without-evidence" as const,
      providerDisputeId: input.providerDisputeId,
      processorStatus: "lost",
    });
    const refuse = async () => {
      throw new ProviderAdapterError("configuration", "Synthetic provider text.", 400);
    };

    answer = (input) => (input.providerDisputeId === disputeIdFor("a") ? refuse() : closedWithoutEvidence(input));
    await pass();
    expect((await blocked()).map((stream) => stream.stream_id)).toEqual([streamFor("a")]);

    answer = closedWithoutEvidence;
    await retry("a");
    expect(await blocked()).toEqual([]);
    for (const name of ["a", "b"]) expect(await evidenceEvents(name)).toEqual([]);
    // Neither is left pending, which reconciliation could later take for sent.
    expect(await operations()).toEqual([
      { payment_id: paymentIdFor("a"), status: "failed" },
      { payment_id: paymentIdFor("b"), status: "failed" },
    ]);

    // Another report on the closed dispute ends the same way, and one that reopened gets its evidence.
    const report = (id: string) => {
      const event = disputed("b", "updated");
      return { ...event, payload: { ...event.payload, providerEventId: id } };
    };
    await append("b", [report("evt_still_closed")]);
    await pass();
    expect(await blocked()).toEqual([]);
    expect(await evidenceEvents("b")).toEqual([]);
    expect(await operations()).toContainEqual({ payment_id: paymentIdFor("b"), status: "failed" });
    answer = accept;
    await append("b", [report("evt_reopened")]);
    await pass();
    expect(await evidenceEvents("b")).toEqual(["submitted"]);
    expect(await operations()).toContainEqual({ payment_id: paymentIdFor("b"), status: "succeeded" });

    // A later dispute of the same payment is still answered.
    const later = disputed("a", "created");
    await append("a", [
      { ...later, payload: { ...later.payload, providerEventId: "evt_later", providerDisputeId: "dp_later" } },
    ]);
    await pass();
    expect(await evidenceEvents("a")).toEqual(["submitted"]);
    expect(sends.at(-1)?.providerDisputeId).toBe("dp_later");
  });

  it("stops holding up other disputes an hour after one that never gets an answer", async () => {
    await shipWithTracking("a");
    await shipWithTracking("b");
    await openDispute("a");
    await pools.payments.query("UPDATE event_store_events SET recorded_at = now() - interval '61 minutes'");
    await openDispute("b");
    const { pass } = mount();

    answer = (input) => (input.providerDisputeId === disputeIdFor("a") ? noAnswer() : accept());
    await pass();
    expect(await blocked()).toEqual([
      { stream_id: streamFor("a"), error_message: "The payment processor did not confirm the dispute evidence." },
    ]);
    expect(await evidenceEvents("b")).toEqual(["submitted"]);
  });

  it("records evidence sent for a dispute that had no tracking at first", async () => {
    await openDispute("a");
    const { pass } = mount();
    await pass();
    expect(sends).toEqual([]);
    expect(await evidenceEvents("a")).toEqual(["unavailable"]);

    await shipWithTracking("a");
    await append("a", [disputed("a", "updated")]);
    await pass();
    expect(sends).toHaveLength(1);
    expect(await evidenceEvents("a")).toEqual(["unavailable", "submitted"]);

    // A later report on the same dispute neither sends nor records it again.
    await append("a", [
      { ...disputed("a", "updated"), payload: { ...disputed("a", "updated").payload, providerEventId: "evt_later" } },
    ]);
    await pass();
    expect(sends).toHaveLength(1);
    expect(await evidenceEvents("a")).toEqual(["unavailable", "submitted"]);
  });
});
