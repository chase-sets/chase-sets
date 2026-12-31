import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import type { PostageLabelProvider } from "@chase-sets/postage-labels";
import { module as fulfillmentModule } from "../../../index";
import { PaymentDisputedError } from "../domain/common";
import type { FulfillmentShipmentCommand } from "../domain/domain";
import { createFulfillmentShipmentRuntime } from "./runtime";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = adminDatabaseUrl ? describe : describe.skip;

const at = "2026-08-02T12:00:00.000Z";
const address = { name: "A", line1: "1 Main", city: "Austin", state: "TX", postalCode: "78701", country: "US" };
const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_seller" as never },
};
const seller = { shipmentId: "shp_held", sellerAccountId: "acc_seller" };
const lineId = "spl_held";
const parcel = { package: { lengthInches: 7, widthInches: 5, heightInches: 1, weightOunces: 4 } };

const start: FulfillmentShipmentCommand = { type: "StartShipmentPacking", startedAt: at };
const pack: readonly FulfillmentShipmentCommand[] = [
  start,
  { type: "ConfirmShipmentPackingLine", lineId: lineId as never, confirmedAt: at },
  { type: "PrepareShipmentPackage", packageCount: 1, preparedAt: at },
];
const labelled: readonly FulfillmentShipmentCommand[] = [
  ...pack,
  {
    type: "AttachShipmentLabel",
    shippingMethod: "standard",
    carrierName: "USPS",
    labelReference: "lbl",
    trackingIdentifier: "trk",
    postageProviderName: "synthetic-postage",
    postageProviderMode: "test",
    postageProviderShipmentId: "provider_shipment",
    postageProviderLabelId: "provider_label",
    postageAmountCents: 499,
    postageCurrency: "USD",
    attachedAt: at,
  },
];
const problem: FulfillmentShipmentCommand = {
  type: "RaiseShipmentException",
  exceptionType: "other",
  notes: null,
  raisedAt: at,
};
const shipped: FulfillmentShipmentCommand = { type: "DispatchShipment", dispatchedAt: at };

describeDb("A shipment whose payment is disputed", () => {
  let pool: PgTransactionalPool;
  const purchaseUspsLabel = vi.fn(async () => ({
    providerName: "synthetic-postage",
    providerMode: "test",
    providerShipmentId: "provider_shipment",
    providerLabelId: "provider_label",
    providerRateId: "provider_rate",
    carrierName: "USPS",
    serviceLevel: "GroundAdvantage",
    labelReference: "label",
    labelDocumentUrl: "https://labels.example/label.pdf",
    trackingIdentifier: "tracking",
    postageAmountCents: 499,
    postageCurrency: "USD",
    purchasedAt: at,
  }));

  const voidLabel = vi.fn(async () => ({
    providerName: "synthetic-postage",
    providerMode: "test",
    refundReference: "refund",
    refundStatus: "submitted",
    voidedAt: at,
  }));

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(adminDatabaseUrl!, ["fulfillment"], "fulfillment_dispute_hold");
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, urls);
    pool = createMultiContextTestPools(urls).fulfillment;
  });
  beforeEach(async () => {
    purchaseUspsLabel.mockClear();
    voidLabel.mockClear();
    await resetMultiContextTestSchemas({ fulfillment: pool });
    await bootstrapContextDatabase(fulfillmentModule, pool);
  });
  afterAll(async () => closeMultiContextTestPools({ fulfillment: pool }));

  async function shipment(...commands: readonly FulfillmentShipmentCommand[]) {
    const eventStore = createPostgresEventStore({ pool });
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => undefined },
      db: pool,
      postageLabelProvider: {
        providerName: "synthetic-postage",
        providerMode: "test",
        purchaseUspsLabel,
        voidLabel,
      } as unknown as PostageLabelProvider,
    });
    const streamId = "fulfillment.shipment-shp_held";
    let state!: Awaited<ReturnType<typeof services.commandHandler>>["state"];
    for (const command of [
      {
        type: "CreateShipment",
        shipmentId: "shp_held" as never,
        orderId: "ord_held" as never,
        buyerAccountId: "acc_buyer" as never,
        sellerAccountId: "acc_seller" as never,
        shippingOption: "standard",
        shippingDestinationSnapshot: address,
        shippingOriginSnapshot: address,
        lines: [
          {
            lineId: lineId as never,
            orderLineId: "oli_held",
            catalogItemId: "cat_held",
            productId: "cat_held::",
            itemTitle: "Card",
            itemSubtitle: null,
            productSummary: null,
            quantity: 1,
          },
        ],
        createdAt: at,
      },
      ...commands,
    ] satisfies FulfillmentShipmentCommand[]) {
      ({ state } = await services.commandHandler({ streamId, command, context }));
    }
    await pool.query(
      `INSERT INTO fulfillment_shipment_pages (
         shipment_id, tenant_id, order_id, buyer_account_id, seller_account_id, shipping_option,
         shipping_destination_snapshot, shipping_origin_snapshot,
         status, package_status, dispatched_at, created_at, updated_at
       ) VALUES ('shp_held','tnt_test','ord_held','acc_buyer','acc_seller','standard',$1,$1,$2,$3,$4,$5,$5)`,
      [JSON.stringify(address), state.status, state.packageStatus, state.dispatchedAt, at],
    );
    await pool.query(
      `INSERT INTO fulfillment_shipment_tenant_resolutions
         (shipment_id, tenant_id, seller_account_id, status, reason_code, resolved_at)
       VALUES ('shp_held','tnt_test','acc_seller','resolved','authoritative-history',$1) ON CONFLICT DO NOTHING`,
      [at],
    );
    return { services, types: async () => (await eventStore.readStream({ streamId })).map((event) => event.eventType) };
  }

  const dispute = (state: "inquiry" | "open" | "won" | "lost", id = "dp_1", orderIds = ["ord_other", "ord_held"]) =>
    pool.query(
      `INSERT INTO fulfillment_payment_dispute_holds (
         provider_dispute_id, payment_id, order_ids, state, amount, disputed_at, reported_at
       ) VALUES ($1,'pay_1',$2,$3,10,$4,$4)
       ON CONFLICT (provider_dispute_id) DO UPDATE SET state = EXCLUDED.state`,
      [id, orderIds, state, at],
    );

  type Services = Awaited<ReturnType<typeof shipment>>["services"];
  const hold = async (services: Services) => (await services.getSellerShipment("shp_held", "acc_seller"))?.payment_hold;
  const steps = {
    "start packing": [[], (s: Services, key) => s.startPackingShipment({ ...seller, ...key }, context)],
    "confirm a line": [[start], (s: Services, key) => s.confirmPackingLine({ ...seller, lineId, ...key }, context)],
    "count a line": [
      [start],
      (s: Services, key) => s.setPackingLineQuantity({ ...seller, lineId, confirmedQuantity: 1, ...key }, context),
    ],
    "finish packing": [
      pack.slice(0, 2),
      (s: Services, key) => s.packShipment({ ...seller, packageCount: 1, ...key }, context),
    ],
    "buy a label": [pack, (s: Services, key) => s.purchaseUspsLabel({ ...seller, ...parcel, ...key }, context)],
    "mark shipped": [labelled, (s: Services, key) => s.dispatchShipment({ ...seller, ...key }, context)],
    "mark delivered without shipping": [
      [problem],
      (s: Services, key) => s.deliverShipment({ ...seller, ...key }, context),
    ],
  } satisfies Record<
    string,
    readonly [
      readonly FulfillmentShipmentCommand[],
      (services: Services, key: Readonly<{ mutationAttemptId?: string }>) => Promise<unknown>,
    ]
  >;

  describe.each(Object.keys(steps) as (keyof typeof steps)[])("%s", (name) => {
    const [before, step] = steps[name];

    it.each(["open", "lost"] as const)("is refused while the dispute is %s", async (state) => {
      const { services, types } = await shipment(...before);
      const events = await types();
      await dispute(state);
      expect(await hold(services)).toBe(state);
      await expect(step(services, { mutationAttemptId: randomUUID() })).rejects.toThrow(PaymentDisputedError);
      // A label is only ever bought with a key: the table no longer takes the rows of a purchase without one.
      if (name !== "buy a label") await expect(step(services, {})).rejects.toThrow(PaymentDisputedError);
      expect(await types()).toEqual(events);
      expect(purchaseUspsLabel).not.toHaveBeenCalled();
    });

    it("works again with the same key when the dispute is won", async () => {
      const { services } = await shipment(...before);
      const key = { mutationAttemptId: randomUUID() };
      await dispute("open");
      await expect(step(services, key)).rejects.toThrow(PaymentDisputedError);
      await dispute("won");
      expect(await hold(services)).toBeNull();
      await expect(step(services, key)).resolves.toBeDefined();
    });
  });

  it.each(["open", "lost"] as const)(
    "buys no label when a dispute is %s before the carrier is asked",
    async (state) => {
      const { services, types } = await shipment(...pack);
      const events = await types();
      const query = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>;
      // The dispute is stored right after the purchase is, so the first look at the hold found none.
      const spy = vi.spyOn(pool, "query").mockImplementation((async (...args: unknown[]) => {
        const result = await query(...args);
        if (String(args[0]).includes("INSERT INTO fulfillment_postage_label_operations")) {
          spy.mockRestore();
          await dispute(state);
        }
        return result;
      }) as never);
      const buy = (mutationAttemptId: string) =>
        services.purchaseUspsLabel({ ...seller, ...parcel, mutationAttemptId }, context);
      const key = randomUUID();
      try {
        await expect(buy(key)).rejects.toThrow(PaymentDisputedError);
      } finally {
        spy.mockRestore();
      }
      expect(purchaseUspsLabel).not.toHaveBeenCalled();
      const operations = await pool.query(
        "SELECT status, closed_reason, provider_invoked FROM fulfillment_postage_label_operations",
      );
      expect(operations.rows).toEqual([
        { status: "failed-safe", closed_reason: "payment-disputed", provider_invoked: false },
      ]);
      expect(await types()).toEqual(events);
      // The same request is told why, and a new one can buy once the dispute is won.
      await expect(buy(key)).rejects.toThrow("the order's payment was disputed first");
      await dispute("won");
      await expect(buy(randomUUID())).resolves.toMatchObject({ trackingIdentifier: "tracking" });
      expect(purchaseUspsLabel).toHaveBeenCalledOnce();
    },
  );

  describe.each([
    {
      name: "purchase",
      before: pack,
      run: (s: Services, mutationAttemptId: string) =>
        s.purchaseUspsLabel({ ...seller, ...parcel, mutationAttemptId }, context),
    },
    {
      name: "void",
      before: labelled,
      run: (s: Services, mutationAttemptId: string) => s.voidLabel({ ...seller, mutationAttemptId }, context),
    },
  ])("a label $name that fails before the carrier is asked", ({ name, before, run }) => {
    const query = () => pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>;
    const updates = (sql: unknown) => String(sql).includes("UPDATE fulfillment_postage_label_operations");
    const operations = async () =>
      (
        await pool.query(
          "SELECT status, closed_reason, provider_invoked FROM fulfillment_postage_label_operations ORDER BY created_at",
        )
      ).rows;
    async function ready() {
      const made = await shipment(...before);
      if (name === "void") {
        await pool.query(
          `UPDATE fulfillment_shipment_pages
           SET postage_provider_name = 'synthetic-postage', postage_provider_mode = 'test',
               postage_provider_shipment_id = 'provider_shipment', postage_provider_label_id = 'provider_label',
               tracking_identifier = 'trk'`,
        );
      }
      return made;
    }
    /** Runs the request while the database fails the statements `fails` picks, before or after they are done. */
    async function failing(
      request: () => Promise<unknown>,
      fails: (sql: unknown, count: number) => "before" | "after" | null,
    ) {
      const real = query();
      let count = 0;
      const spy = vi.spyOn(pool, "query").mockImplementation((async (...args: unknown[]) => {
        const when = fails(args[0], updates(args[0]) ? ++count : count);
        if (when === "before") throw new Error("connection lost");
        const result = await real(...args);
        if (when === "after") throw new Error("connection lost");
        return result;
      }) as never);
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        return await request().then(
          () => "done",
          (error: Error) => error.message,
        );
      } finally {
        spy.mockRestore();
        logged.mockRestore();
      }
    }
    const closed = `Postage label ${name} was closed before it reached the carrier. Start a new one.`;
    const pending = `Postage label ${name} is pending durable reconciliation.`;
    const row = { status: "failed-safe", closed_reason: "failed-before-carrier", provider_invoked: false };

    // Updates of the operation in order: the claim, the step to the carrier, the close.
    it.each([
      ["the claim fails", 1, "before"],
      ["the claim's answer is lost", 1, "after"],
      ["the step to the carrier fails", 2, "before"],
      ["its answer is lost", 2, "after"],
    ] as const)("is closed when %s", async (_, nth, when) => {
      const { services } = await ready();
      const key = randomUUID();
      const answer = await failing(
        () => run(services, key),
        (sql, count) => (updates(sql) && count === nth ? when : null),
      );
      expect(answer).toBe(closed);
      expect(await operations()).toEqual([row]);
      await expect(run(services, key)).rejects.toThrow(closed);
      expect(purchaseUspsLabel).not.toHaveBeenCalled();
      expect(voidLabel).not.toHaveBeenCalled();
      // Nothing is left for the reconciliation, and a new request goes through.
      const stale = await services.listStalePostageOperationLocators({ staleBefore: "2999-01-01T00:00:00.000Z" });
      expect(stale).toEqual([]);
      await expect(run(services, randomUUID())).resolves.toBeDefined();
      expect(name === "void" ? voidLabel : purchaseUspsLabel).toHaveBeenCalledOnce();
    });

    it("is said to be pending when it can't be closed either", async () => {
      const { services } = await ready();
      const key = randomUUID();
      const answer = await failing(
        () => run(services, key),
        (sql) => (updates(sql) ? "before" : null),
      );
      expect(answer).toBe(pending);
      expect(await operations()).toEqual([{ status: "reserved", closed_reason: null, provider_invoked: false }]);
      await expect(run(services, key)).rejects.toThrow(pending);
      await expect(run(services, randomUUID())).rejects.toThrow("already owns this label target");
    });

    it("stays with the reconciliation once the carrier was asked", async () => {
      const { services } = await ready();
      (name === "void" ? voidLabel : purchaseUspsLabel).mockRejectedValueOnce(new Error("no answer"));
      await expect(run(services, randomUUID())).rejects.toThrow("outcome is ambiguous");
      expect(await operations()).toEqual([
        { status: "ambiguous", closed_reason: "invocation-outcome-unknown", provider_invoked: true },
      ]);
    });
  });

  it("buys no label when the second look for a dispute fails", async () => {
    const { services } = await shipment(...pack);
    const real = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>;
    let looks = 0;
    const spy = vi.spyOn(pool, "query").mockImplementation((async (...args: unknown[]) => {
      if (
        /^SELECT .*fulfillment_payment_dispute_holds/s.test(String(args[0]).trim()) &&
        /AS payment_hold$/.test(String(args[0]).trim()) &&
        ++looks === 2
      )
        throw new Error("connection lost");
      return real(...args);
    }) as never);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let answer = "";
    try {
      await services
        .purchaseUspsLabel({ ...seller, ...parcel, mutationAttemptId: randomUUID() }, context)
        .catch((error: Error) => (answer = error.message));
    } finally {
      spy.mockRestore();
      logged.mockRestore();
    }
    expect(looks).toBe(2);
    // Once the claim has lapsed, the scheduled reconciliation finds nothing to buy.
    await pool.query("UPDATE fulfillment_postage_label_operations SET claim_expires_at = now() - interval '1 minute'");
    for (const locator of await services.listStalePostageOperationLocators({ staleBefore: "2999-01-01T00:00:00.000Z" }))
      await services.reconcilePostageOperationLocator(locator);
    expect(purchaseUspsLabel).not.toHaveBeenCalled();
    expect(answer).toContain("was closed before it reached the carrier");
    const rows = await pool.query("SELECT status, closed_reason FROM fulfillment_postage_label_operations");
    expect(rows.rows).toEqual([{ status: "failed-safe", closed_reason: "failed-before-carrier" }]);
  });

  it("is not held by an inquiry, by another order's dispute, or after it shipped", async () => {
    const { services } = await shipment(start);
    await dispute("inquiry");
    await dispute("open", "dp_2", ["ord_other"]);
    expect(await hold(services)).toBeNull();
    await expect(services.confirmPackingLine({ ...seller, lineId }, context)).resolves.toBeDefined();
    await resetMultiContextTestSchemas({ fulfillment: pool });
    await bootstrapContextDatabase(fulfillmentModule, pool);

    const sent = await shipment(...labelled, shipped);
    await dispute("open");
    expect(await hold(sent.services)).toBeNull();
    await expect(sent.services.deliverShipment(seller, context)).resolves.toBeDefined();
  });

  it("stays held while one of two disputes is open", async () => {
    const { services } = await shipment();
    await dispute("won");
    await dispute("open", "dp_2");
    expect(await hold(services)).toBe("open");
    await dispute("lost", "dp_2");
    expect(await hold(services)).toBe("lost");
  });

  it("answers a repeated step that was done before the dispute", async () => {
    const { services } = await shipment(...labelled);
    const key = { mutationAttemptId: randomUUID() };
    const first = await services.dispatchShipment({ ...seller, ...key }, context);
    await dispute("open");
    await expect(services.dispatchShipment({ ...seller, ...key }, context)).resolves.toEqual(first);
  });

  it("lets the seller take back a line and report a problem, and shows the buyer no hold", async () => {
    const { services } = await shipment(...pack.slice(0, 2));
    await dispute("open");
    await expect(services.unconfirmPackingLine({ ...seller, lineId }, context)).resolves.toBeDefined();
    await expect(
      services.raiseShipmentException({ ...seller, exceptionType: "other" }, context),
    ).resolves.toBeDefined();
    expect((await services.getBuyerShipment("shp_held", "acc_buyer"))?.payment_hold).toBeNull();
  });
});
