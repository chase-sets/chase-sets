import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  PostageLabelProviderError,
  type PostageLabelProvider,
  type PurchasedPostageLabel,
  type UspsShipmentRefund,
} from "@chase-sets/postage-labels";
import { module as fulfillmentModule } from "../../../index";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseBaseUrl ? describe : describe.skip;
const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_test" as never },
};
const at = "2026-06-01T00:00:00.000Z";
const address = {
  name: "Buyer",
  line1: "2 Market St",
  city: "Chicago",
  state: "IL",
  postalCode: "60601",
  country: "US",
};
const purchaseKey = "return-shipment:rsh_1:purchase-label";
const refusal = "fulfillment.return-shipment.label-purchase-failed.v1";
/** The statement that records what the carrier said about an unused label. */
const recordsAnswer = /SET status = \$3/u;

function label(id: string): PurchasedPostageLabel {
  return {
    providerName: "carrier",
    providerMode: "test",
    providerShipmentId: `shp_${id}`,
    providerLabelId: `pl_${id}`,
    providerRateId: "rate_1",
    carrierName: "USPS",
    serviceLevel: "usps_ground_advantage",
    labelReference: `pl_${id}`,
    labelDocumentUrl: `https://labels.test/${id}.pdf`,
    trackingIdentifier: `9400 ${id}`,
    postageAmountCents: 499,
    postageCurrency: "USD",
    purchasedAt: at,
  };
}

describeDb("a return label found after its return moved on", () => {
  let pool: PgTransactionalPool;
  /** Fails the first statement it matches, as a worker that stops there would leave things. */
  let stopsAt: RegExp | null = null;
  /** Refund requests by shipment. Reading how one stands is not a request. */
  let requests: string[] = [];
  const refunds = new Map<string, UspsShipmentRefund["status"]>();
  let answer: UspsShipmentRefund["status"] = "submitted";
  const found = vi.fn<() => Promise<PurchasedPostageLabel | null>>();
  const voidLabel = vi.fn();
  const refundUspsShipment = vi.fn(async ({ providerShipmentId }: { providerShipmentId: string }) => {
    const known = refunds.get(providerShipmentId);
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (!known) {
      requests.push(providerShipmentId);
      refunds.set(providerShipmentId, answer);
    }
    return { status: refunds.get(providerShipmentId)!, refundReference: providerShipmentId };
  });
  const provider = (overrides: Partial<PostageLabelProvider> = {}): PostageLabelProvider => ({
    providerName: "carrier",
    providerMode: "test",
    purchaseUspsLabel: vi.fn(),
    recoverPurchasedUspsLabel: found,
    refundUspsShipment,
    voidLabel,
    ...overrides,
  });
  /** The account a worker is set up with after the one that bought the label. */
  const replaced = () => provider({ providerMode: "production", refundUspsShipment: undefined });
  const returns = (postageLabelProvider = provider()) =>
    fulfillmentModule.createServices(
      {
        connect: () => pool.connect(),
        query: async (sql: string, values?: readonly unknown[]) => {
          if (stopsAt?.test(sql)) {
            stopsAt = null;
            throw new Error("the worker stopped");
          }
          return pool.query(sql, values);
        },
      } as PgTransactionalPool,
      { postageLabelProvider },
    ).returnShipments;
  const reconcile = (postageLabelProvider?: PostageLabelProvider) =>
    returns(postageLabelProvider).labelPurchase.reconcileStaleReturnLabelPurchases();
  const issue = (purchaseUspsLabel: PostageLabelProvider["purchaseUspsLabel"]) =>
    returns(provider({ purchaseUspsLabel })).labelPurchase.issueReturnLabel(
      {
        returnShipmentId: "rsh_1",
        remedyId: "rmd_1",
        supportRequestId: "sup_1",
        orderId: "ord_1",
        outboundShipmentId: "shp_out",
        affectedOrderLineIds: ["oli_1"],
        returnDirective: "return-to-seller",
        serviceLevel: "usps_ground_advantage",
        costPayer: "platform",
        packageRequirements: { weightOunces: 10, lengthInches: 9, widthInches: 6, heightInches: 2 },
        policyVersion: "return-policy-v1",
        idempotencyKey: "issue-1",
      } as never,
      context,
    );

  const command = (type: string, data: Record<string, unknown>) =>
    returns().commandHandler({
      streamId: "fulfillment.return-shipment-rsh_1",
      context,
      command: {
        type,
        metadata: {
          correlationRemedyId: "rmd_1",
          causationId: null,
          idempotencyKey: `seed:${type}`,
          policyVersion: "return-policy-v1",
        },
        ...data,
      } as never,
    });
  const request = () =>
    command("RequestReturnShipment", {
      returnShipmentId: "rsh_1",
      remedyId: "rmd_1",
      supportRequestId: "sup_1",
      orderId: "ord_1",
      outboundShipmentId: "shp_out",
      affectedOrderLineIds: ["oli_1"],
      returnDirective: "return-to-seller",
      shipFromSnapshot: address,
      destinationSnapshot: {
        destinationType: "seller",
        sellerAccountId: "acc_seller",
        snapshotVersion: "outbound-shipment-origin-v1",
        displayName: "Seller return",
        displayInstructions: "Use the label.",
        postalAddress: address,
        region: "us",
        selectedAt: at,
      },
      packageRequirements: { weightOunces: 10, lengthInches: 9, widthInches: 6, heightInches: 2 },
      costPayer: "platform",
      shipByDeadlineAt: "2026-06-10T00:00:00.000Z",
      returnByDeadlineAt: "2026-06-20T00:00:00.000Z",
      requestedAt: at,
    });
  const cancel = () => command("CancelReturnShipment", { reason: null, cancelledAt: at });
  const expire = () => command("ExpireReturnShipment", { reason: null, expiredAt: at });
  const attach = (id: string) => {
    const bought = label(id);
    return command("MarkReturnShipmentLabelReady", {
      carrierName: bought.carrierName,
      trackingIdentifier: bought.trackingIdentifier,
      labelProviderReference: bought.labelReference,
      labelDocumentUrl: bought.labelDocumentUrl,
      postageProviderName: bought.providerName,
      postageProviderMode: bought.providerMode,
      postageProviderShipmentId: bought.providerShipmentId,
      postageProviderLabelId: bought.providerLabelId,
      readyAt: at,
    });
  };
  const leavePurchase = () =>
    pool.query(
      `INSERT INTO fulfillment_return_shipment_label_operations
         (operation_key, operation_kind, return_shipment_id, remedy_id, provider_name, provider_mode, idempotency_key,
          status, created_at, updated_at)
       VALUES ($1, 'purchase-label', 'rsh_1', 'rmd_1', 'carrier', 'test', $1, 'pending', $2, $2)`,
      [purchaseKey, at],
    );
  const wait = (interval: string) =>
    pool.query(
      `UPDATE fulfillment_return_shipment_label_operations
       SET created_at = created_at - $1::interval, updated_at = updated_at - $1::interval
       WHERE completed_at IS NULL`,
      [interval],
    );
  /** The purchase was started just now, unlike the one the other tests find. */
  const startPurchaseNow = () =>
    pool.query("UPDATE fulfillment_return_shipment_label_operations SET created_at = $1, updated_at = $1", [
      new Date().toISOString(),
    ]);
  const operations = async () =>
    (
      await pool.query<{ operation: string }>(
        `SELECT concat_ws(' ', operation_kind, provider_shipment_id, status) AS operation
         FROM fulfillment_return_shipment_label_operations ORDER BY created_at, operation_key`,
      )
    ).rows.map(({ operation }) => operation);
  const recorded = async () =>
    (
      await pool.query<{ event_type: string; payload: Record<string, unknown> }>(
        `SELECT event_type, payload FROM event_store_events
         WHERE tenant_id = 'tnt_fulfillment' ORDER BY stream_version`,
      )
    ).rows;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["fulfillment"], "unused_return_label");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pool = createMultiContextTestPools(urls).fulfillment;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ fulfillment: pool });
    await bootstrapContextDatabase(fulfillmentModule, pool);
    stopsAt = null;
    requests = [];
    refunds.clear();
    answer = "submitted";
    found.mockReset().mockResolvedValue(label("found"));
    refundUspsShipment.mockClear();
    await request();
    await leavePurchase();
  });
  afterAll(async () => closeMultiContextTestPools({ fulfillment: pool }));

  it.each([
    ["cancelled", cancel],
    ["expired", expire],
  ])("is given back once when the return was %s, and followed until the carrier decides", async (_, closes) => {
    await closes();
    expect(await reconcile()).toEqual({ checked: 1, attached: 0, failed: 0, voided: 1, refused: 0, problems: [] });
    expect(requests).toEqual(["shp_found"]);
    expect(await operations()).toEqual([
      "purchase-label shp_found succeeded",
      "orphan-label-void shp_found provider-succeeded",
    ]);

    // The carrier has the request: it is asked how it stands once a day.
    await wait("6 hours");
    expect((await reconcile()).checked).toBe(0);
    await wait("1 day");
    expect(await reconcile()).toMatchObject({ checked: 1, voided: 0, refused: 0 });
    refunds.set("shp_found", "refunded");
    await wait("1 day");
    expect(await reconcile()).toMatchObject({ checked: 1, voided: 0, refused: 0 });
    expect((await operations())[1]).toBe("orphan-label-void shp_found succeeded");
    await wait("1 day");
    expect((await reconcile()).checked).toBe(0);
    expect(requests).toEqual(["shp_found"]);
    expect(voidLabel).not.toHaveBeenCalled();
    expect(await recorded()).toEqual([]);
  });

  it("tells support when the carrier refuses, even weeks later", async () => {
    await cancel();
    await reconcile();
    refunds.set("shp_found", "rejected");
    await wait("1 day");
    expect(await reconcile()).toMatchObject({ checked: 1, voided: 0, refused: 1, problems: [] });
    expect((await operations())[1]).toBe("orphan-label-void shp_found failed");
    const facts = await recorded();
    expect(facts.map(({ event_type }) => event_type)).toEqual([refusal]);
    expect(facts[0]!.payload).toMatchObject({
      returnShipmentId: "rsh_1",
      failureReason: "unused-label-refund-refused",
      postageProviderName: "carrier",
      postageProviderMode: "test",
    });
    await wait("1 day");
    expect((await reconcile()).checked).toBe(0);
  });

  it.each([
    ["before the purchase is closed", /WITH closed/u, "submitted"],
    ["before the carrier's answer is recorded", recordsAnswer, "submitted"],
    ["before a refusal is recorded", recordsAnswer, "rejected"],
  ] as const)("is asked for once when the worker stops %s", async (_, statement, says) => {
    answer = says;
    await cancel();
    stopsAt = statement;
    expect(await reconcile()).toMatchObject({ problems: [{ returnShipmentId: "rsh_1", detail: "Error" }] });
    expect(stopsAt).toBeNull();
    await wait("6 minutes");
    await reconcile();
    await wait("6 minutes");
    await reconcile();
    expect(requests).toEqual(["shp_found"]);
    expect(await operations()).toEqual([
      "purchase-label shp_found succeeded",
      `orphan-label-void shp_found ${says === "rejected" ? "failed" : "provider-succeeded"}`,
    ]);
    expect((await recorded()).map(({ event_type }) => event_type)).toEqual(says === "rejected" ? [refusal] : []);
  });

  it("is asked for again when the carrier could not be reached", async () => {
    await cancel();
    refundUspsShipment.mockRejectedValueOnce(new Error("connection lost"));
    expect(await reconcile()).toMatchObject({ checked: 1, voided: 0, problems: [{ returnShipmentId: "rsh_1" }] });
    expect((await operations())[1]).toBe("orphan-label-void shp_found pending");
    expect((await reconcile()).checked).toBe(0);
    await wait("6 minutes");
    expect(await reconcile()).toMatchObject({ checked: 1, voided: 1, problems: [] });
    expect(requests).toEqual(["shp_found"]);
  });

  it("is asked for once by two workers, whether they find the purchase or the void", async () => {
    await cancel();
    let release = () => {};
    const both = new Promise<void>((resolve) => (release = resolve));
    let waiting = 0;
    found.mockImplementation(async () => {
      if (++waiting === 2) release();
      await both;
      return label("found");
    });
    refundUspsShipment.mockRejectedValueOnce(new Error("connection lost"));
    const first = await Promise.all([reconcile(), reconcile()]);
    expect(first.flatMap(({ problems }) => problems)).toHaveLength(1);
    expect(refundUspsShipment).toHaveBeenCalledTimes(1);
    expect(await operations()).toHaveLength(2);

    await wait("6 minutes");
    const second = await Promise.all([reconcile(), reconcile()]);
    expect(second.map(({ voided }) => voided).sort()).toEqual([0, 1]);
    expect(refundUspsShipment).toHaveBeenCalledTimes(2);
    expect(requests).toEqual(["shp_found"]);
  });

  it("counts the answer of the worker that holds the void when a slow one answers too", async () => {
    await cancel();
    let other: Awaited<ReturnType<typeof reconcile>> | undefined;
    refundUspsShipment.mockImplementationOnce(async () => {
      await wait("6 minutes");
      other = await reconcile();
      return { status: "submitted", refundReference: "shp_found" };
    });
    expect(await reconcile()).toMatchObject({ checked: 1, voided: 0, problems: [] });
    expect(other).toMatchObject({ checked: 1, voided: 1, problems: [] });
    expect(requests).toEqual(["shp_found"]);
  });

  it("is given back when it was bought while the return got another one", async () => {
    await pool.query("DELETE FROM fulfillment_return_shipment_label_operations");
    const issued = await issue(async () => {
      await attach("own");
      return label("found");
    });
    expect(issued).toMatchObject({ outcome: "label-ready", trackingIdentifier: "9400 own" });
    expect(await operations()).toEqual(["purchase-label shp_found provider-succeeded"]);
    expect(await reconcile()).toMatchObject({ checked: 1, attached: 0, voided: 1, problems: [] });
    expect(requests).toEqual(["shp_found"]);
  });

  it("is given back when the return was cancelled while the label was being bought", async () => {
    await pool.query("DELETE FROM fulfillment_return_shipment_label_operations");
    const issued = issue(async () => {
      await cancel();
      return label("found");
    });
    await expect(issued).rejects.toThrow("no longer awaiting a label");
    expect(await operations()).toEqual(["purchase-label shp_found provider-succeeded"]);
    expect(await reconcile()).toMatchObject({ checked: 1, attached: 0, voided: 1, problems: [] });
    expect(requests).toEqual(["shp_found"]);
  });

  it("is given back when the carrier's answer was lost and the label only turned up later", async () => {
    await pool.query("DELETE FROM fulfillment_return_shipment_label_operations");
    found.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    const issued = await issue(async () => {
      await cancel();
      throw new Error("connection lost");
    });
    expect(issued).toEqual({ outcome: "in-progress", returnShipmentId: "rsh_1" });
    await wait("6 minutes");
    expect(await reconcile()).toMatchObject({ checked: 1, failed: 0, voided: 0, problems: [] });
    expect(await operations()).toEqual(["purchase-label pending"]);
    expect(await reconcile()).toMatchObject({ checked: 1, failed: 0, voided: 1, problems: [] });
    expect(requests).toEqual(["shp_found"]);
  });

  it("is no longer looked for once the carrier cannot have sold it", async () => {
    await pool.query("DELETE FROM fulfillment_return_shipment_label_operations");
    found.mockResolvedValue(null);
    const repeatsAddress = "Unable to verify Jane Doe, 417 Montgomery Street";
    await issue(async () => {
      throw new PostageLabelProviderError({
        kind: "provider",
        message: repeatsAddress,
        providerCode: "SHIPMENT.PURCHASE.FAILURE",
        httpStatus: 422,
      });
    });
    await wait("29 minutes");
    expect(await reconcile()).toMatchObject({ checked: 1, failed: 0 });
    await wait("2 minutes");
    expect(await reconcile()).toMatchObject({ checked: 1, failed: 1, voided: 0 });
    expect(await operations()).toEqual(["purchase-label failed"]);
    // The return is told what the carrier answered at the time, by its code: its text can repeat an address.
    expect(await issue(vi.fn())).toMatchObject({
      outcome: "failed",
      failureDetail: "The postage provider answered SHIPMENT.PURCHASE.FAILURE, HTTP 422, and no label was found.",
    });
    expect(JSON.stringify(await recorded())).not.toContain("Montgomery");
    expect((await reconcile()).checked).toBe(0);
  });

  it.each([
    ["provider shipment", { providerShipmentId: "shp_own" }],
    ["label", { providerLabelId: "pl_own" }],
    ["tracking number", { trackingIdentifier: "9400OWN" }],
  ])("is kept when the return has its %s", async (_, same) => {
    await attach("own");
    found.mockResolvedValue({ ...label("found"), ...same });
    expect(await reconcile()).toMatchObject({ checked: 1, attached: 1, voided: 0 });
    expect(refundUspsShipment).not.toHaveBeenCalled();
    expect(await operations()).toHaveLength(1);
  });

  it.each(["at once", "after a while"])(
    "leaves the return's own label standing when another one is refused %s, and is named by the pass",
    async (refused) => {
      await attach("own");
      if (refused === "after a while") {
        expect(await reconcile()).toMatchObject({ checked: 1, voided: 1, refused: 0, problems: [] });
        refunds.set("shp_found", "rejected");
        await wait("1 day");
      }
      answer = "rejected";
      expect(await reconcile()).toMatchObject({
        checked: 1,
        attached: 0,
        failed: 0,
        refused: 1,
        problems: [{ returnShipmentId: "rsh_1", detail: "unused-label-refund-refused carrier test" }],
      });
      expect(requests).toEqual(["shp_found"]);
      expect((await operations())[1]).toBe("orphan-label-void shp_found failed");
      expect(await recorded()).toEqual([]);
      expect((await reconcile()).checked).toBe(0);
    },
  );

  it("is attached when the return still waits for it", async () => {
    expect(await reconcile()).toEqual({ checked: 1, attached: 1, failed: 0, voided: 0, refused: 0, problems: [] });
    expect(refundUspsShipment).not.toHaveBeenCalled();
    expect((await recorded()).map(({ event_type }) => event_type)).toEqual([
      "fulfillment.return-shipment.label-ready.v1",
    ]);
  });

  it.each([
    ["has not answered", "pending"],
    ["has not decided", "provider-succeeded"],
  ])("tells support when its postage account is replaced while the carrier %s", async (_, status) => {
    await cancel();
    if (status === "pending") refundUspsShipment.mockRejectedValueOnce(new Error("connection lost"));
    await reconcile();
    expect((await operations())[1]).toBe(`orphan-label-void shp_found ${status}`);
    refundUspsShipment.mockClear();

    // Its own account has two days to come back.
    await wait("47 hours");
    expect((await reconcile(replaced())).checked).toBe(0);
    await wait("1 hour");
    expect(await reconcile(replaced())).toMatchObject({ checked: 1, voided: 0, refused: 1, problems: [] });
    expect((await operations())[1]).toBe("orphan-label-void shp_found failed");
    expect(refundUspsShipment).not.toHaveBeenCalled();
    const facts = await recorded();
    expect(facts.map(({ event_type }) => event_type)).toEqual([refusal]);
    // The account that bought it, which is where its refund can be checked.
    expect(facts[0]!.payload).toMatchObject({
      failureReason: "unused-label-account-changed",
      postageProviderName: "carrier",
      postageProviderMode: "test",
    });
    await wait("2 days");
    expect((await reconcile()).checked).toBe(0);
  });

  it("is given back by its own account when that returns in time", async () => {
    await cancel();
    await startPurchaseNow();
    await wait("6 minutes");
    // The worker that finds the purchase is set up with another account.
    expect(await reconcile(replaced())).toMatchObject({ checked: 1, voided: 0, refused: 0, problems: [] });
    expect(found).not.toHaveBeenCalled();
    expect(await operations()).toEqual(["purchase-label pending"]);
    await wait("47 hours");
    expect(await reconcile(replaced())).toMatchObject({ checked: 1, failed: 0, problems: [] });
    expect(await recorded()).toEqual([]);
    expect(await reconcile()).toMatchObject({ checked: 1, voided: 1, refused: 0 });
    expect(requests).toEqual(["shp_found"]);
  });

  const unconfirmed = {
    failureReason: "label-purchase-unconfirmed",
    postageProviderName: "carrier",
    postageProviderMode: "test",
  };
  const holdLabel = (id: string) =>
    pool.query(
      `UPDATE fulfillment_return_shipment_label_operations
       SET status = 'provider-succeeded', provider_shipment_id = $1, provider_label_id = $2, tracking_identifier = $3`,
      [`shp_${id}`, `pl_${id}`, `9400 ${id}`],
    );

  it.each([
    ["still waits for it", async () => {}],
    ["was cancelled", cancel],
  ])("is for support to check when its purchase's account is replaced and the return %s", async (_, moves) => {
    await moves();
    await startPurchaseNow();
    await wait("47 hours");
    expect(await reconcile(replaced())).toMatchObject({ checked: 1, failed: 0, problems: [] });
    expect(await operations()).toEqual(["purchase-label pending"]);
    await wait("1 hour");
    // A worker that stops before the purchase closes has told support already, and tells it once.
    stopsAt = /SET status = 'failed'/u;
    expect(await reconcile(replaced())).toMatchObject({ failed: 0, problems: [{ returnShipmentId: "rsh_1" }] });
    expect(await reconcile(replaced())).toMatchObject({ checked: 1, failed: 1, problems: [] });
    expect(await operations()).toEqual(["purchase-label failed"]);
    const facts = await recorded();
    expect(facts.map(({ event_type }) => event_type)).toEqual([refusal]);
    expect(facts[0]!.payload).toMatchObject(unconfirmed);
    expect(found).not.toHaveBeenCalled();
    expect((await reconcile(replaced())).checked).toBe(0);
  });

  it("is for support to check when it was bought but nobody can look it up", async () => {
    await startPurchaseNow();
    await holdLabel("found");
    found.mockResolvedValue(null);
    await wait("47 hours");
    expect(await reconcile()).toMatchObject({ checked: 1, failed: 0, problems: [] });
    expect(await operations()).toEqual(["purchase-label shp_found provider-succeeded"]);
    await wait("1 hour");
    expect(await reconcile()).toMatchObject({ checked: 1, failed: 1, problems: [] });
    expect((await recorded())[0]!.payload).toMatchObject(unconfirmed);
  });

  it("is given back without a lookup when the purchase says which label it bought", async () => {
    await cancel();
    await holdLabel("found");
    found.mockResolvedValue(null);
    expect(await reconcile()).toMatchObject({ checked: 1, failed: 0, voided: 1, problems: [] });
    expect(requests).toEqual(["shp_found"]);
  });

  it("keeps the void for the account that bought it when another one finds the purchase", async () => {
    await cancel();
    await holdLabel("found");
    expect(await reconcile(replaced())).toMatchObject({ checked: 1, failed: 0, voided: 0, problems: [] });
    expect((await operations())[1]).toBe("orphan-label-void shp_found pending");
    await wait("6 minutes");
    expect(await reconcile()).toMatchObject({ checked: 1, voided: 1 });
    expect(requests).toEqual(["shp_found"]);
  });

  it("closes the purchase of the return's own label with any account", async () => {
    await attach("own");
    await holdLabel("own");
    expect(await reconcile(replaced())).toMatchObject({ checked: 1, attached: 1, problems: [] });
    expect(await operations()).toEqual(["purchase-label shp_own succeeded"]);
    expect(await recorded()).toEqual([]);
  });

  it("has its purchase named by the pass when the return has a label of its own", async () => {
    await attach("own");
    expect(await reconcile(replaced())).toMatchObject({
      checked: 1,
      failed: 1,
      problems: [{ returnShipmentId: "rsh_1", detail: "label-purchase-unconfirmed carrier test" }],
    });
    expect(await operations()).toEqual(["purchase-label failed"]);
    expect(await recorded()).toEqual([]);
  });

  it("is named by the pass when its account is replaced and the return has a label of its own", async () => {
    await attach("own");
    await reconcile();
    await wait("2 days");
    expect(await reconcile(replaced())).toMatchObject({
      checked: 1,
      refused: 1,
      problems: [
        {
          returnShipmentId: "rsh_1",
          detail: "unused-label-account-changed carrier test",
        },
      ],
    });
    expect((await operations())[1]).toBe("orphan-label-void shp_found failed");
    expect(await recorded()).toEqual([]);
    await wait("2 days");
    expect((await reconcile(replaced())).checked).toBe(0);
  });

  it("waits while its own account cannot refund labels", async () => {
    await cancel();
    const unable = provider({ refundUspsShipment: undefined });
    expect(await reconcile(unable)).toMatchObject({ checked: 1, voided: 0, refused: 0, problems: [] });
    await wait("2 days");
    expect((await reconcile(unable)).checked).toBe(0);
    expect(await reconcile()).toMatchObject({ checked: 1, voided: 1 });
  });
});
