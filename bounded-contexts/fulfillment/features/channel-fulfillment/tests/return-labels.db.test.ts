import { randomUUID } from "node:crypto";
import { Hono } from "hono";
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
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import {
  PostageLabelProviderError,
  PostageRateChangedError,
  type BoughtPostageLabel,
  type PostageLabelProvider,
  type PostageProviderMode,
  type QuoteUspsLabelRequest,
  type UspsShipmentRefund,
} from "@chase-sets/postage-labels";
import type { FulfillmentApiEnv } from "../../../api";
import { module as fulfillment } from "../../../index";
import type { ChannelLabelFunding, LabelFundingHold, PostageBatch, PostagePreview } from "../api/postage-contract";
import { createChannelPostageRoutes } from "../api/postage-route";
import type { ChannelReturnLabels, ReturnLabelReview } from "../api/return-label-contract";
import { channelFulfillmentRecordId } from "../domain/record";
import { readOrderPostage } from "../read-model/order-postage";
import { buildChannelPackageProjectionHandlers } from "../read-model/package-projection";
import { countUnshippedChannelPackages } from "../read-model/pick-orders";
import { accepted, ports } from "./fixtures";

const actor = {
  accountId: accepted.accountId,
  tenantId: "tnt_identity",
  sessionId: "ses_1",
  membershipId: "mem_1",
  userId: "usr_1",
  permissions: ["fulfillment.view", "fulfillment.manage"],
  roleKey: "owner",
};
type Actor = typeof actor & { locationScope?: readonly string[] };
const contextOf = (who: Actor) =>
  ({ tenantId: who.tenantId, audit: { performedByUserId: who.userId, forAccountId: who.accountId } }) as never;
const context = contextOf(actor);
const buyer = { name: "Synthetic Buyer", line1: "9 Buyer Way", city: "Denver", state: "CO", postalCode: "80202" };
const acceptedType = "channels.order-fulfillment-observation.accepted";
const recordId = channelFulfillmentRecordId(accepted);
const outboundCents = 999;
const returnCents = 499;

type Outcome = "sold" | "lost" | "dropped" | "rate-changed";
type Shipment = { id: string; request: QuoteUspsLabelRequest; label: BoughtPostageLabel | null };

/** A provider that sells a shipment at most once, as EasyPost does. Every label it makes is a charge. */
function fakeCarrier(mode: PostageProviderMode) {
  const shipments: Shipment[] = [];
  const buys: string[] = [];
  let outcome: Outcome = "sold";
  let refund: UspsShipmentRefund["status"] | "unanswered" = "refunded";
  const price = (request: QuoteUspsLabelRequest) => returnCents + Number(request.insuranceAmount ?? 0);
  const find = (id: string) => shipments.find((shipment) => shipment.id === id)!;
  const provider: PostageLabelProvider = {
    providerName: "synthetic",
    providerMode: mode,
    liveShipments: mode === "production",
    quoteUspsLabel: async (request) => ({
      providerName: "synthetic",
      providerMode: mode,
      carrierName: "USPS",
      serviceLevel: request.serviceLevel,
      postageAmountCents: price(request),
      postageCurrency: "USD",
    }),
    createUspsShipment: async (request) => {
      const id = `shp_${shipments.length + 1}`;
      shipments.push({ id, request, label: null });
      return { providerName: "synthetic", providerMode: mode, providerShipmentId: id };
    },
    buyUspsShipment: async ({ providerShipmentId, maxPostage }) => {
      const shipment = find(providerShipmentId);
      buys.push(providerShipmentId);
      if (shipment.label) return shipment.label;
      if (outcome === "dropped") throw new Error("connect ECONNREFUSED");
      if (outcome === "rate-changed")
        throw new PostageRateChangedError({
          message: "Rate went up.",
          quotedAmountCents: maxPostage.amountCents,
          currentAmountCents: maxPostage.amountCents + 50,
        });
      const number = shipments.indexOf(shipment) + 1;
      shipment.label = {
        providerName: "synthetic",
        providerMode: mode,
        providerShipmentId,
        providerLabelId: `pl_${number}`,
        carrierName: "USPS",
        serviceLevel: shipment.request.serviceLevel,
        labelDocumentUrl: `https://labels.example.test/${number}.pdf`,
        trackingIdentifier: `94000000000000000000${number}`,
        postageAmountCents: price(shipment.request),
        postageCurrency: "USD",
        purchasedAt: new Date().toISOString(),
      };
      if (outcome === "lost") throw new Error("socket hang up");
      return shipment.label;
    },
    retrieveUspsShipment: async ({ providerShipmentId }) => find(providerShipmentId).label,
    purchaseUspsLabel: async () => {
      throw new PostageLabelProviderError({ kind: "provider", message: "Not used here." });
    },
    voidLabel: async () => {
      throw new PostageLabelProviderError({ kind: "provider", message: "Not used here." });
    },
    refundUspsShipment: async ({ providerShipmentId }) => {
      if (refund === "unanswered") throw new Error("request timed out");
      return { status: refund, refundReference: `re_${providerShipmentId}` };
    },
  };
  return {
    provider,
    shipments,
    buys,
    sold: () => shipments.filter((shipment) => shipment.label).length,
    setOutcome: (next: Outcome) => void (outcome = next),
    setRefund: (next: typeof refund) => void (refund = next),
  };
}

/** Lets a test hold a request at one place until it says so. */
function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve: () => resolve() };
}

/** A wallet whose holds are keyed by purchase, so a repeated hold, charge or refund counts once. */
function fakeWallet(startCents: number) {
  const holds = new Map<string, LabelFundingHold>();
  const charged = new Map<string, number>();
  const ended = new Set<string>();
  let available = startCents;
  const funding: ChannelLabelFunding = {
    source: async () => ({ kind: "wallet", availableCents: available, currency: "USD" }),
    async reserve(hold) {
      if (holds.has(hold.operationId)) return "held";
      if (hold.amountCents > available) return "insufficient";
      available -= hold.amountCents;
      holds.set(hold.operationId, hold);
      return "held";
    },
    async settle(hold, label) {
      if (!charged.has(hold.operationId)) charged.set(hold.operationId, label.postageAmountCents ?? hold.amountCents);
    },
    async release(hold) {
      if (!holds.has(hold.operationId) || ended.has(hold.operationId)) return;
      ended.add(hold.operationId);
      available += hold.amountCents;
    },
    async refund({ operationId }) {
      if (!charged.has(operationId) || ended.has(operationId)) return;
      ended.add(operationId);
      available += charged.get(operationId)!;
    },
  };
  return { funding, charged, holds, available: () => available, take: (cents: number) => void (available -= cents) };
}

describe("return labels for sales-channel orders", () => {
  let pools: Record<"fulfillment", PgTransactionalPool>;
  let pool: PgTransactionalPool;
  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL required for return labels.");
    const urls = createMultiContextTestDatabaseUrls(url, ["fulfillment"], "channel_return_labels");
    await ensureMultiContextTestDatabases(url, urls);
    pools = createMultiContextTestPools(urls);
    pool = pools.fulfillment;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(fulfillment, pool);
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  async function setup({
    mode = "production",
    outbound = true,
    ship = mode === "production",
  }: { mode?: PostageProviderMode; outbound?: boolean; ship?: boolean } = {}) {
    const carrier = fakeCarrier(mode);
    const wallet = fakeWallet(5_000);
    const resolvers = ports();
    const { channelFulfillment } = fulfillment.createServices(pool, {
      ...resolvers,
      productMeasureResolver: async (ids) =>
        ids.map((productId) => ({
          product_id: productId,
          measure_snapshot: {
            productId,
            catalogItemId: "cat_1",
            measureVersion: "v1",
            selectedOptions: [],
            unitLengthInches: 3.5,
            unitWidthInches: 2.5,
            unitHeightInches: 0.01,
            unitWeightOunces: 0.1,
            physicalFlags: ["bendable"],
            stackBehavior: "stackable-height",
            source: "profile",
            confidence: "measured",
          },
        })),
      channelPickSaleResolver: async (_, lines) => lines.map(() => ({ sku: "103", refusedQuantity: 0 })),
      postageLabelProvider: carrier.provider,
      channelLabelFunding: wallet.funding,
    });
    const { observationHandlers, postage, packageShipping } = channelFulfillment;
    await observationHandlers[acceptedType]!(
      buildTransportEvent(acceptedType, accepted, {
        tenantId: "tnt_channels_worker",
        audit: { performedByUserId: "usr_worker", forAccountId: accepted.accountId },
      }),
    );
    const store = createPostgresEventStore({ pool });
    let attempt = "";
    if (outbound) {
      const preview = (await postage.preview(actor, context, [recordId])) as PostagePreview;
      attempt = preview.attempt;
      const batch = (await postage.buy(actor, context, {
        recordIds: [recordId],
        attempt,
        digest: preview.digest,
      })) as PostageBatch;
      expect(batch).toMatchObject({ boughtCount: 1, done: true });
    }
    if (ship) {
      expect(await packageShipping.ship(actor, context, { attempt, packageIds: [recordId] })).toMatchObject({
        shipped: 1,
      });
      const project = buildChannelPackageProjectionHandlers(pool);
      for (const event of await store.readAll()) await project[event.eventType]?.(toTransportEvent(event));
    }
    const post = async (path: string, body: object, who: Actor = actor) => {
      const app = new Hono<FulfillmentApiEnv>()
        .use("*", async (c, next) => {
          c.set("actor", who as never);
          c.set("context", contextOf(who));
          await next();
        })
        .route("/p", createChannelPostageRoutes(postage));
      const response = await app.request(`/p/return-label${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as never };
    };
    const read = async () => (await post("", { recordId })).body as ChannelReturnLabels;
    const review = async () => {
      const { status, body } = await post("/review", { recordId, from: buyer });
      expect(status).toBe(200);
      return body as ReturnLabelReview;
    };
    /** What the page sends when the seller confirms a review. */
    const confirmation = async () => {
      const { digest, amountCents } = await review();
      return { recordId, attempt: randomUUID(), digest, amountCents, from: buyer };
    };
    const buy = async (input: object) => (await post("/buy", input)).body as ChannelReturnLabels;
    return {
      carrier,
      wallet,
      resolvers,
      postage,
      store,
      attempt,
      post,
      read,
      review,
      confirmation,
      buy,
      cost: async () =>
        (
          await readOrderPostage(pool, {
            tenantId: "tnt_channels_worker",
            accountId: accepted.accountId,
            orders: [accepted],
          })
        )[0],
    };
  }
  /** Moves the return label rows back in time, as if nobody had touched them since. */
  const age = (minutes: number) =>
    pool.query(
      `UPDATE fulfillment_postage_label_operations
          SET created_at = created_at - make_interval(mins => $1), updated_at = updated_at - make_interval(mins => $1)
        WHERE operation_kind = 'purchase-return-label' OR request_json->>'batch' LIKE 'return:%'`,
      [minutes],
    );

  describe("the label the order goes out with, asked about by two requests at once", () => {
    /** How many of this database's connections wait for a row another one holds. */
    const waiting = (count: number) =>
      vi.waitFor(
        async () => {
          const { rows } = await pool.query<{ waiting: number }>(
            `SELECT count(*)::int AS waiting FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`,
          );
          expect(rows[0]!.waiting).toBe(count);
        },
        { timeout: 10_000, interval: 20 },
      );

    /** A bought label and one void of it that has asked the carrier, whose answer waits for `answer`. */
    async function voiding() {
      const { carrier, wallet, postage, attempt } = await setup({ ship: false });
      const answer = signal();
      const asked = signal();
      const refund = carrier.provider.refundUspsShipment!;
      let asks = 0;
      carrier.provider.refundUspsShipment = async (input) => {
        asks++;
        asked.resolve();
        await answer.promise;
        return refund(input);
      };
      const ask = () => postage.void(actor, context, attempt, recordId);
      const first = ask();
      await asked.promise;
      // Someone else holds the purchase, so the test decides who waits for it first.
      const holder = await pool.connect();
      await holder.query("BEGIN");
      await holder.query(
        "SELECT 1 FROM fulfillment_postage_label_operations WHERE operation_kind = 'purchase-usps-label' FOR UPDATE",
      );
      const letGo = async () => {
        await holder.query("COMMIT");
        holder.release();
      };
      return { wallet, ask, first, answer, letGo, asks: () => asks };
    }
    const refunded = { packages: [{ void: "refunded" }] };
    const onItsWay = { packages: [{ void: expect.stringMatching(/^(asking|refunding|refunded)$/) }] };

    it("lets a second void in while the carrier's answer is being recorded, and asks the carrier once", async () => {
      const { wallet, ask, first, answer, letGo, asks } = await voiding();
      const second = ask();
      await waiting(1);
      answer.resolve();
      await waiting(2);
      await letGo();
      const results = await Promise.allSettled([first, second]);
      expect(results.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"]);
      for (const result of results) expect(result).toMatchObject({ value: onItsWay });
      expect(asks()).toBe(1);
      expect(await ask()).toMatchObject(refunded);
      expect(wallet.available()).toBe(5_000);
    });

    it("shows the void to a request that waited until the label was given up", async () => {
      const { wallet, ask, first, answer, letGo, asks } = await voiding();
      answer.resolve();
      await waiting(1);
      const second = ask();
      await waiting(2);
      await letGo();
      await first;
      expect(await second).toMatchObject(onItsWay);
      expect(asks()).toBe(1);
      expect(await ask()).toMatchObject(refunded);
      expect(wallet.available()).toBe(5_000);
    });

    it("answers a confirmation sent twice with the same purchase, also while its label is being bought", async () => {
      const { carrier, wallet, postage, resolvers } = await setup({ outbound: false, ship: false });
      const preview = (await postage.preview(actor, context, [recordId])) as PostagePreview;
      const buy = () =>
        postage.buy(actor, context, { recordIds: [recordId], attempt: preview.attempt, digest: preview.digest });

      // One request reads that nothing is confirmed yet and stops there.
      const goOn = signal();
      const reading = signal();
      const shipFrom = resolvers.storageLocationShipFromResolver.getMockImplementation()!;
      resolvers.storageLocationShipFromResolver.mockImplementationOnce(async (...input) => {
        reading.resolve();
        await goOn.promise;
        return shipFrom(...input);
      });
      const slow = buy();
      await reading.promise;

      // The other confirms the batch and is asking the carrier for its label.
      const sell = signal();
      const selling = signal();
      const buyShipment = carrier.provider.buyUspsShipment!;
      carrier.provider.buyUspsShipment = async (input) => {
        selling.resolve();
        await sell.promise;
        return buyShipment(input);
      };
      const quick = buy();
      await selling.promise;

      goOn.resolve();
      const answered = (await slow) as PostageBatch;
      expect(answered).not.toHaveProperty("error");
      expect(answered).toMatchObject({ boughtCount: 0, done: false });
      sell.resolve();
      expect(await quick).toMatchObject({ batch: answered.batch, boughtCount: 1, done: true });
      expect(await buy()).toMatchObject({ batch: answered.batch, boughtCount: 1, done: true });
      expect(carrier.buys).toHaveLength(1);
      expect(wallet.charged.size).toBe(1);
    });
  });

  it("buys one from the buyer to the seller, once however often it is confirmed, and tells no marketplace", async () => {
    const { carrier, wallet, store, confirmation, buy, read, review, cost, postage, attempt } = await setup();
    expect(await read()).toMatchObject({ labels: [], canReview: true, to: { line1: "2 Test St" } });
    expect(await cost()).toBe(outboundCents);
    const sentBefore = await postage.documents(actor, context, attempt);
    const eventsBefore = (await store.readAll()).length;

    const reviewed = await review();
    expect(reviewed).toMatchObject({
      amountCents: returnCents,
      canBuy: true,
      from: { line1: "9 Buyer Way" },
      to: { line1: "2 Test St" },
      funding: { kind: "wallet", balanceAfterCents: 5_000 - outboundCents - returnCents },
    });
    expect(carrier.shipments).toHaveLength(1);

    const input = await confirmation();
    const bought = await buy(input);
    expect(bought).toMatchObject({
      canReview: false,
      blocked: { code: "exists" },
      labels: [
        {
          state: "bought",
          amountCents: returnCents,
          trackingNumber: "940000000000000000002",
          labelUrl: "https://labels.example.test/2.pdf",
          canVoid: true,
        },
      ],
    });
    expect(carrier.shipments[1]!.request).toMatchObject({
      serviceLevel: "GroundAdvantage",
      insuranceAmount: null,
      sender: { street1: "9 Buyer Way" },
      recipient: { street1: "2 Test St" },
    });
    expect(await buy(input)).toEqual(bought);
    expect(await Promise.all([buy(input), buy(input)])).toEqual([bought, bought]);
    expect(carrier.buys).toEqual(["shp_1", "shp_2"]);
    expect(wallet.available()).toBe(5_000 - outboundCents - returnCents);

    // Nothing was recorded that a marketplace is told from, and the order's own package did not change.
    expect(await store.readAll()).toHaveLength(eventsBefore);
    expect(await postage.documents(actor, context, attempt)).toEqual(sentBefore);
    expect(await countUnshippedChannelPackages(pool, accepted.accountId)).toBe(0);
    expect(await cost()).toBe(outboundCents + returnCents);
    // The buyer's address is not kept with the purchase.
    const { rows } = await pool.query("SELECT row_to_json(o)::text AS row FROM fulfillment_postage_label_operations o");
    expect(JSON.stringify(rows)).not.toContain("Buyer Way");
  });

  it("buys one of several confirmations made at once, and none from an old review", async () => {
    const { carrier, wallet, confirmation, buy, post, read, resolvers } = await setup();
    const inputs = [await confirmation(), await confirmation(), await confirmation()];
    // Each request reads the order's return labels, then where they go. None goes on until all three
    // have read that there is none.
    const location = await resolvers.storageLocationShipFromResolver("loc_1", accepted.accountId);
    let arrived = 0;
    let open = () => {};
    const all = new Promise<void>((resolve) => (open = resolve));
    resolvers.storageLocationShipFromResolver.mockImplementation(async () => {
      if (++arrived === inputs.length) open();
      await all;
      return location;
    });
    await Promise.all(inputs.map(buy));
    expect(carrier.sold()).toBe(2);
    expect(wallet.charged.size).toBe(2);
    // One stands. The others were refused, on the ledger or before it, and sending them again buys nothing.
    for (const input of inputs) await buy(input);
    expect((await read()).labels).toMatchObject([{ state: "bought" }]);
    // A new confirmation of the old review finds the label there.
    expect(await post("/buy", { ...inputs[0], attempt: randomUUID() })).toMatchObject({
      status: 409,
      body: { error: { code: "return_blocked" }, returns: { blocked: { code: "exists" } } },
    });
    expect(carrier.sold()).toBe(2);
  });

  it("finds a label whose answer was lost, on its check or by the worker, and charges it once", async () => {
    const { carrier, wallet, confirmation, buy, post, postage, read, cost } = await setup();
    carrier.setOutcome("lost");
    const input = await confirmation();
    const [label] = (await buy(input)).labels;
    expect(label).toMatchObject({ state: "checking", canCheck: true });
    expect(label).not.toHaveProperty("labelUrl");
    expect(await read()).toMatchObject({ canReview: false, blocked: { code: "busy" } });
    expect(await cost()).toBeNull();
    // Confirming it again neither buys nor charges.
    expect((await buy(input)).labels[0]).toMatchObject({ state: "checking" });
    expect(wallet.charged.size).toBe(1);

    const checked = await post("/check", { recordId, id: label!.id });
    expect(checked.body).toMatchObject({ labels: [{ state: "bought", trackingNumber: expect.any(String) }] });
    expect(carrier.buys).toEqual(["shp_1", "shp_2"]);
    expect(wallet.available()).toBe(5_000 - outboundCents - returnCents);

    // The next one is left to the worker.
    await post("/void", { recordId, id: label!.id });
    await buy(await confirmation());
    expect((await postage.settlePurchases()).checked).toBe(0);
    await age(6);
    expect(await postage.settlePurchases()).toMatchObject({ checked: 1, finished: 1, problems: [] });
    expect((await read()).labels.map((each) => each.state)).toEqual(["refunded", "bought"]);
    expect(carrier.buys).toEqual(["shp_1", "shp_2", "shp_3"]);
    expect(wallet.available()).toBe(5_000 - outboundCents - returnCents);
  });

  it("buys the same shipment on a check when the carrier never sold it, and the worker never buys", async () => {
    const { carrier, wallet, confirmation, buy, post, postage } = await setup();
    carrier.setOutcome("dropped");
    const [label] = (await buy(await confirmation())).labels;
    await age(6);
    expect(await postage.settlePurchases()).toMatchObject({ checked: 1, waiting: 1 });
    expect(carrier.buys).toEqual(["shp_1", "shp_2"]);
    expect((await post("/check", { recordId, id: label!.id })).body).toMatchObject({ labels: [{ state: "checking" }] });
    carrier.setOutcome("sold");
    expect((await post("/check", { recordId, id: label!.id })).body).toMatchObject({ labels: [{ state: "bought" }] });
    expect(carrier.shipments).toHaveLength(2);
    expect(carrier.sold()).toBe(2);
    expect(wallet.available()).toBe(5_000 - outboundCents - returnCents);
  });

  it("closes without a charge when the price rose or the wallet does not cover it, and can be reviewed again", async () => {
    const { carrier, wallet, confirmation, buy, review } = await setup();
    const before = wallet.available();
    carrier.setOutcome("rate-changed");
    const rose = await confirmation();
    const closed = await buy(rose);
    expect(closed).toMatchObject({
      labels: [],
      canReview: true,
      notBought: { reason: expect.stringContaining("price went up") },
    });
    expect(wallet.available()).toBe(before);
    carrier.setOutcome("sold");
    // The same confirmation stays closed: a new price needs a new review.
    expect(await buy(rose)).toEqual(closed);
    expect(carrier.sold()).toBe(1);

    const short = await confirmation();
    wallet.take(before - 100);
    expect(await buy(short)).toMatchObject({
      labels: [],
      notBought: { reason: expect.stringContaining("wallet did not cover") },
    });
    expect(await review()).toMatchObject({ canBuy: false, blocker: { code: "funding-insufficient" } });
    expect(carrier.sold()).toBe(1);
    expect(wallet.available()).toBe(100);
  });

  it("buys nothing when an address or the price is not the one reviewed", async () => {
    const { carrier, confirmation, post, resolvers } = await setup();
    const input = await confirmation();
    const refused = { status: 409, body: { error: { code: "cannot_buy" } } };
    expect(await post("/buy", { ...input, from: { ...buyer, line1: "10 Buyer Way" } })).toMatchObject(refused);
    expect(await post("/buy", { ...input, amountCents: 9_999 })).toMatchObject(refused);
    const location = await resolvers.storageLocationShipFromResolver("loc_1", accepted.accountId);
    resolvers.storageLocationShipFromResolver.mockResolvedValue({
      ...location!,
      ship_from_address: { ...location!.ship_from_address!, line1: "5 New St" },
    } as never);
    expect(await post("/buy", input)).toMatchObject(refused);
    expect(await post("/review", { recordId, from: { ...buyer, postalCode: "8020" } })).toMatchObject({
      status: 400,
      body: { invalid: ["postalCode"] },
    });
    expect(carrier.shipments).toHaveLength(1);
  });

  it("never starts a purchase more than 15 minutes after it was confirmed", async () => {
    const { carrier, wallet, confirmation, buy, postage, read } = await setup();
    /** The purchase as a request that stopped right after recording it left it. */
    const unstarted = () =>
      pool.query(
        `UPDATE fulfillment_postage_label_operations
            SET status='reserved', closed_reason=NULL, claim_token=NULL, claim_expires_at=NULL, completed_at=NULL
          WHERE operation_kind='purchase-return-label' AND status='failed-safe'`,
      );
    carrier.setOutcome("rate-changed");
    const input = await confirmation();
    await buy(input);
    await unstarted();
    carrier.setOutcome("sold");
    await age(16);
    expect(await buy(input)).toMatchObject({
      labels: [],
      canReview: true,
      notBought: { reason: expect.stringContaining("15 minutes") },
    });
    await unstarted();
    await age(6);
    expect((await read()).labels).toMatchObject([{ state: "checking" }]);
    expect(await postage.settlePurchases()).toMatchObject({ checked: 1, finished: 1 });
    expect(await read()).toMatchObject({ labels: [], canReview: true });
    expect(carrier.sold()).toBe(1);
    expect(wallet.available()).toBe(5_000 - outboundCents);
  });

  it("gives one back once, returns its postage when the carrier refunds it, and then sells another", async () => {
    const { carrier, wallet, confirmation, buy, post, postage, read, cost } = await setup();
    const [label] = (await buy(await confirmation())).labels;
    const paid = wallet.available();
    const drop = () => post("/void", { recordId, id: label!.id });
    carrier.setRefund("unanswered");
    expect((await drop()).body).toMatchObject({
      labels: [{ state: "voiding", canVoid: true }],
      blocked: { code: "voiding" },
    });
    expect(await cost()).toBeNull();
    carrier.setRefund("submitted");
    const submitted = (await drop()).body as ChannelReturnLabels;
    expect(submitted).toMatchObject({ labels: [{ state: "refunding" }], canReview: true });
    expect(submitted.labels[0]).not.toHaveProperty("labelUrl");
    expect(wallet.available()).toBe(paid);
    // Until the refund is decided the cost is not known. The worker follows it.
    expect(await cost()).toBeNull();
    carrier.setRefund("refunded");
    await age(7 * 60);
    expect(await postage.settleVoids()).toEqual({ checked: 1, failed: 0 });
    expect((await read()).labels).toMatchObject([{ state: "refunded" }]);
    expect(wallet.available()).toBe(paid + returnCents);
    expect(await cost()).toBe(outboundCents);
    expect(await drop()).toMatchObject({ status: 409 });

    expect((await buy(await confirmation())).labels.map((each) => each.state)).toEqual(["refunded", "bought"]);
    expect(await cost()).toBe(outboundCents + returnCents);
  });

  it("keeps a label the carrier did not refund, with its cost", async () => {
    const { carrier, wallet, confirmation, buy, post, cost } = await setup();
    const [label] = (await buy(await confirmation())).labels;
    const paid = wallet.available();
    carrier.setRefund("rejected");
    expect((await post("/void", { recordId, id: label!.id })).body).toMatchObject({
      labels: [{ state: "refused", labelUrl: expect.any(String) }],
      blocked: { code: "exists" },
    });
    expect(wallet.available()).toBe(paid);
    expect(await cost()).toBe(outboundCents + returnCents);
  });

  it("needs an order that left, and in test mode only its test label", async () => {
    const waiting = await setup({ ship: false });
    expect(await waiting.read()).toMatchObject({ canReview: false, blocked: { code: "not-shipped" } });
    expect(await waiting.post("/review", { recordId, from: buyer })).toMatchObject({
      status: 409,
      body: { error: { code: "return_blocked" } },
    });
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(fulfillment, pool);
    const unlabeled = await setup({ mode: "test", outbound: false });
    expect(await unlabeled.read()).toMatchObject({ blocked: { code: "not-shipped" } });
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(fulfillment, pool);
    const tested = await setup({ mode: "test" });
    const [label] = (await tested.buy(await tested.confirmation())).labels;
    expect(label).toMatchObject({ state: "bought", testLabel: true });
    expect(tested.wallet.holds.size).toBe(0);
    expect((await tested.post("/void", { recordId, id: label!.id })).body).toMatchObject({
      labels: [{ state: "voided" }],
      canReview: true,
    });
    expect(await tested.cost()).toBeNull();
  });

  it("is found by the marketplace's order number, and only by people who may see and buy for the order", async () => {
    const { confirmation, buy, post, carrier } = await setup();
    const find = (reference: string, who?: Actor) => post("/find", { externalOrderReference: reference }, who);
    expect((await find(` ${accepted.externalOrderReference} `)).body).toEqual({
      orders: [{ recordId, externalOrderReference: "synthetic-order", providerKey: "tcgplayer" }],
    });
    expect((await find("synthetic")).body).toEqual({ orders: [] });
    const input = await confirmation();
    const strangers: Actor[] = [
      { ...actor, accountId: "acc_other" },
      { ...actor, locationScope: ["loc_2"] },
    ];
    for (const who of strangers) {
      expect((await find("synthetic-order", who)).body).toEqual({ orders: [] });
      for (const [path, body] of [
        ["", { recordId }],
        ["/review", { recordId, from: buyer }],
        ["/buy", input],
      ] as const)
        expect(await post(path, body, who)).toMatchObject({
          status: 409,
          body: { error: { code: "selection_unavailable" } },
        });
    }
    const viewer = { ...actor, permissions: ["fulfillment.view"] };
    expect((await post("", { recordId }, viewer)).status).toBe(200);
    expect((await post("/buy", input, viewer)).status).toBe(403);
    const [label] = (await buy(input)).labels;
    for (const path of ["/check", "/void"])
      expect((await post(path, { recordId, id: label!.id }, viewer)).status).toBe(403);
    expect(carrier.sold()).toBe(2);
  });
});
