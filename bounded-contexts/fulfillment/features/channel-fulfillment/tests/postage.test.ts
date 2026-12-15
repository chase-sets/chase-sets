import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { buildTransportEvent, createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type {
  ChannelFulfillmentRecordSnapshot,
  ChannelOrderFulfillmentAcceptedPayload,
} from "@chase-sets/event-core/public-event-payloads";
import {
  PostageRateChangedError,
  type PostageLabelProvider,
  type PostageProviderMode,
  type PurchaseUspsLabelRequest,
  type PurchasedPostageLabel,
} from "@chase-sets/postage-labels";
import type { FulfillmentApiEnv } from "../../../api";
import type {
  ClaimedPostageOperation,
  PostageOperationAuthority,
} from "../../shipments/read-model/postage-operation-authority";
import { createChannelPostage, type PostageOperations } from "../api/postage";
import {
  createTestModeLabelFunding,
  type ChannelLabelFunding,
  type LabelFundingHold,
  type PostageBatch,
  type PostagePreview,
} from "../api/postage-contract";
import { createChannelPostageRoutes } from "../api/postage-route";
import { channelFulfillmentRecordId } from "../domain/record";
import { buildChannelObservationHandlers } from "../integrations/observations";
import { readChannelRecordSnapshot } from "../integrations/snapshot";
import type { ChannelRecordEntry } from "../read-model/pick-orders";
import { accepted, ports } from "./fixtures";

const seller = accepted.accountId;
const actor = {
  accountId: seller,
  tenantId: "tnt_identity",
  sessionId: "sess_1",
  membershipId: "mem_1",
  userId: "usr_1",
  permissions: ["fulfillment.view", "fulfillment.manage"],
  roleKey: "owner",
};
const context = {
  tenantId: actor.tenantId,
  audit: { performedByUserId: actor.userId, forAccountId: seller },
} as EventStoreContext;
const tenant = "tnt_channels_worker";
const acceptedType = "channels.order-fulfillment-observation.accepted";
const recordPrefix = "fulfillment.channel-fulfillment-record-";
const labelType = "fulfillment.channel-fulfillment-record.label-attached";
const active = new Set(["reserved", "invoking", "ambiguous", "provider-succeeded", "effect-applied"]);

/** The purchase ledger's rules, in memory: one operation per key and one active label per order. */
function memoryOperations(clock: () => Date) {
  const rows = new Map<string, PostageOperationAuthority>();
  let sequence = 0;
  const save = (row: PostageOperationAuthority) => (rows.set(row.operation_id, row), row);
  const claim = (operation: PostageOperationAuthority, status: string): ClaimedPostageOperation | null => {
    const row = rows.get(operation.operation_id);
    const now = clock().getTime();
    if (
      !row ||
      row.status !== status ||
      row.lifecycle_generation !== operation.lifecycle_generation ||
      (row.claim_token && row.claim_expires_at && new Date(row.claim_expires_at).getTime() > now)
    )
      return null;
    return save({
      ...row,
      claim_token: randomUUID(),
      claim_expires_at: new Date(now + 60_000).toISOString(),
      lifecycle_generation: row.lifecycle_generation + 1,
    }) as ClaimedPostageOperation;
  };
  const operations: PostageOperations = {
    async reserve(input) {
      const existing = [...rows.values()].find(
        (row) =>
          row.tenant_id === input.tenantId &&
          row.seller_account_id === input.sellerAccountId &&
          row.key_digest === input.keyDigest,
      );
      if (existing) {
        if (existing.request_hash !== input.requestHash) throw new Error("Idempotency key reused for another command.");
        return {
          operation: existing,
          created: false,
          targetConflict: existing.closed_reason === "active-target-conflict",
        };
      }
      const conflict = [...rows.values()].some(
        (row) => row.subject_id === input.subjectId && row.target_key === input.targetKey && active.has(row.status),
      );
      const at = input.now ?? clock().toISOString();
      const row = save({
        operation_key: `postage-operation/v1:${input.keyDigest}`,
        operation_id: `pop_${++sequence}`,
        operation_kind: input.operationKind,
        subject_kind: input.subjectKind,
        subject_id: input.subjectId,
        tenant_id: input.tenantId,
        seller_account_id: input.sellerAccountId,
        key_digest: input.keyDigest,
        request_hash: input.requestHash,
        target_key: input.targetKey,
        provider_name: input.providerName,
        provider_mode: input.providerMode,
        provider_idempotency_key: conflict ? null : `cs_ful_${input.keyDigest.slice(0, 16)}`,
        provider_result_json: null,
        request_json: input.request,
        status: conflict ? "failed-safe" : "reserved",
        lifecycle_generation: 0,
        claim_token: null,
        claim_expires_at: null,
        closed_reason: conflict ? "active-target-conflict" : null,
        provider_invoked: false,
        provider_shipment_id: null,
        provider_label_id: null,
        tracking_identifier: null,
        created_at: at,
        updated_at: at,
        completed_at: conflict ? at : null,
      });
      return { operation: row, created: true, targetConflict: conflict };
    },
    claimReserved: async (operation) => claim(operation, "reserved"),
    claimFinalization: async (operation) => claim(operation, "provider-succeeded"),
    claimAmbiguous: async (operation) => claim(operation, "ambiguous"),
    async transition(input) {
      const row = rows.get(input.claim.operation_id);
      if (
        !row ||
        row.claim_token !== input.claim.claim_token ||
        row.lifecycle_generation !== input.claim.lifecycle_generation ||
        row.status !== input.from ||
        new Date(row.claim_expires_at!).getTime() <= clock().getTime()
      )
        return null;
      return save({
        ...row,
        status: input.to,
        provider_invoked: input.providerInvoked ?? row.provider_invoked,
        provider_shipment_id: input.providerShipmentId ?? row.provider_shipment_id,
        provider_label_id: input.providerLabelId ?? row.provider_label_id,
        tracking_identifier: input.trackingIdentifier ?? row.tracking_identifier,
        provider_result_json: input.providerResult ?? row.provider_result_json,
        closed_reason: input.closedReason ?? row.closed_reason,
        completed_at: input.completedAt ?? row.completed_at,
      });
    },
    async expireInvoking(operationId) {
      const row = rows.get(operationId);
      if (!row || row.status !== "invoking" || new Date(row.claim_expires_at!).getTime() > clock().getTime())
        return null;
      return save({
        ...row,
        status: "ambiguous",
        closed_reason: "invocation-outcome-unknown",
        claim_token: null,
        claim_expires_at: null,
      });
    },
    byDigests: async ({ tenantId, sellerAccountId, keyDigests }) =>
      [...rows.values()].filter(
        (row) =>
          row.tenant_id === tenantId &&
          row.seller_account_id === sellerAccountId &&
          keyDigests.includes(row.key_digest),
      ),
    active: async ({ tenantId, sellerAccountId, subjectIds }) =>
      [...rows.values()].filter(
        (row) =>
          row.tenant_id === tenantId &&
          row.seller_account_id === sellerAccountId &&
          subjectIds.includes(row.subject_id) &&
          active.has(row.status),
      ),
  };
  return { operations, rows };
}

type Behavior = (request: PurchaseUspsLabelRequest, count: number) => "buy" | "fail" | "refuse-rate" | Promise<"buy">;

/** A test-mode provider that records every purchase so a second charge is visible. */
function fakeProvider(mode: PostageProviderMode = "test") {
  const rates: Record<string, number> = { First: 73, GroundAdvantage: 499, Priority: 1045 };
  const purchases: PurchaseUspsLabelRequest[] = [];
  const bought = new Map<string, PurchasedPostageLabel>();
  let behavior: Behavior = () => "buy";
  let recover: (key: string) => PurchasedPostageLabel | null | undefined = (key) => bought.get(key) ?? null;
  const provider: PostageLabelProvider = {
    providerName: "sandbox-usps",
    providerMode: mode,
    quoteUspsLabel: vi.fn(async (request) => ({
      providerName: "sandbox-usps",
      providerMode: mode,
      carrierName: "USPS",
      serviceLevel: request.serviceLevel,
      postageAmountCents: rates[request.serviceLevel]!,
      postageCurrency: "USD",
    })),
    purchaseUspsLabel: vi.fn(async (request) => {
      purchases.push(request);
      const label: PurchasedPostageLabel = {
        providerName: "sandbox-usps",
        providerMode: mode,
        providerShipmentId: `shp_${purchases.length}`,
        providerLabelId: `pl_${request.idempotencyKey}`,
        carrierName: "USPS",
        serviceLevel: request.serviceLevel,
        providerRateId: null,
        labelReference: `ref_${purchases.length}`,
        labelDocumentUrl: `https://sandbox.chasesets.test/labels/${request.subjectId}.pdf`,
        trackingIdentifier: `9400${String(purchases.length).padStart(18, "0")}`,
        postageAmountCents: rates[request.serviceLevel]!,
        postageCurrency: "USD",
        purchasedAt: "2026-12-14T12:00:00.000Z",
      };
      const decided = behavior(request, purchases.length);
      if (decided === "refuse-rate")
        throw new PostageRateChangedError({
          message: "Rate went up.",
          quotedAmountCents: request.maxPostageAmountCents ?? 0,
          currentAmountCents: (request.maxPostageAmountCents ?? 0) + 50,
        });
      // The provider has bought it; a lost or slow response does not undo that.
      bought.set(request.idempotencyKey, label);
      if ((await decided) === "fail") throw new Error("socket hang up");
      return label;
    }),
    recoverPurchasedUspsLabel: vi.fn(async ({ idempotencyKey }) => {
      const found = recover(idempotencyKey);
      if (found === undefined) throw new Error("provider unavailable");
      return found;
    }),
    voidLabel: vi.fn(),
  };
  return {
    provider,
    purchases,
    rates,
    bought,
    setBehavior: (next: Behavior) => void (behavior = next),
    setRecover: (next: typeof recover) => void (recover = next),
  };
}

/** A wallet fake: holds are keyed by operation, so a repeated hold, charge or release counts once. */
function wallet(availableCents: number) {
  const holds = new Map<string, LabelFundingHold>();
  const settled = new Map<string, number>();
  const released = new Set<string>();
  let available = availableCents;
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
      if (!settled.has(hold.operationId)) settled.set(hold.operationId, label.postageAmountCents ?? hold.amountCents);
    },
    async release(hold) {
      if (!holds.has(hold.operationId) || released.has(hold.operationId)) return;
      released.add(hold.operationId);
      available += hold.amountCents;
    },
  };
  return { funding, holds, settled, released, available: () => available };
}

function setup(
  options: { mode?: PostageProviderMode; funding?: ChannelLabelFunding; budgetMs?: number; concurrency?: number } = {},
) {
  const { eventStore: store } = createInMemoryEventStore();
  let now = new Date("2026-12-14T12:00:00.000Z");
  const clock = () => now;
  const resolvers = ports();
  resolvers.productMeasureResolver.mockImplementation(async (ids) =>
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
  );
  const receive = buildChannelObservationHandlers(store, store.appendToStream, resolvers);
  const unavailable = new Set<string>();
  const records = vi.fn(async (_access: unknown, ids: readonly string[]): Promise<ChannelRecordEntry[]> => {
    const events = await store.readAll();
    return ids.flatMap((id) => {
      const history = events.filter((event) => event.streamId === recordPrefix + id);
      if (!history.length || unavailable.has(id)) return [];
      return [
        {
          record: readChannelRecordSnapshot(history) as ChannelFulfillmentRecordSnapshot,
          tenantId: tenant,
          version: history.at(-1)!.streamVersion,
          labeled: history.some((event) => event.eventType === labelType),
        },
      ];
    });
  });
  const provider = fakeProvider(options.mode);
  const ledger = memoryOperations(clock);
  const postage = createChannelPostage({
    store,
    records,
    operations: ledger.operations,
    provider: provider.provider,
    funding: options.funding ?? createTestModeLabelFunding(provider.provider),
    now: clock,
    budgetMs: options.budgetMs,
    concurrency: options.concurrency,
  });
  let orders = 0;
  /** A small order ships as a letter; a valuable one must ship as a parcel. */
  const accept = async (kind: "letter" | "parcel" = "letter") => {
    const line = accepted.lines[0]!;
    const reference = `order-${++orders}`;
    const data: ChannelOrderFulfillmentAcceptedPayload = {
      ...accepted,
      externalOrderReference: reference,
      lines: [
        {
          ...line,
          saleKey: { ...line.saleKey, orderLineIdentity: reference },
          unitPriceAmount: kind === "letter" ? "1.50" : line.unitPriceAmount,
        },
      ],
      productAmount: kind === "letter" ? "3.00" : accepted.productAmount,
    };
    await receive[acceptedType]!(
      buildTransportEvent(acceptedType, data, {
        tenantId: tenant,
        audit: { performedByUserId: "usr_worker", forAccountId: seller },
      }),
    );
    return channelFulfillmentRecordId(data);
  };
  const labels = async (id?: string) =>
    (await store.readAll()).filter(
      (event) => event.eventType === labelType && (!id || event.streamId === recordPrefix + id),
    );
  const buyAll = async (recordIds: string[]) => {
    const preview = (await postage.preview(actor, recordIds)) as PostagePreview;
    const batch = (await postage.buy(actor, context, {
      recordIds,
      attempt: preview.attempt,
      digest: preview.digest,
    })) as PostageBatch;
    return { preview, batch };
  };
  return {
    store,
    postage,
    provider,
    ledger,
    records,
    unavailable,
    accept,
    labels,
    buyAll,
    advance: (ms: number) => void (now = new Date(now.getTime() + ms)),
  };
}

describe("seller batch postage", () => {
  it("reviews one letter with its service, price and total, then buys and records exactly one label", async () => {
    const { accept, postage, provider, labels, buyAll } = setup();
    const id = await accept("letter");
    const preview = (await postage.preview(actor, [id])) as PostagePreview;
    expect(preview).toMatchObject({
      packageCount: 1,
      totalCents: 73,
      currency: "USD",
      canBuy: true,
      funding: { kind: "test" },
      excluded: [],
      byService: [{ service: "First", count: 1, totalCents: 73 }],
    });
    expect(preview.packages[0]).toMatchObject({ recordId: id, mailpiece: "letter", service: "First", amountCents: 73 });
    expect(JSON.stringify(preview)).not.toContain("1 Test St");
    expect(provider.purchases).toHaveLength(0);

    const { batch } = await buyAll([id]);
    expect(batch).toMatchObject({ packageCount: 1, boughtCount: 1, paidCents: 73, done: true, notices: [] });
    expect(batch.packages[0]).toMatchObject({ state: "bought", trackingIdentifier: expect.stringMatching(/^9400/) });
    expect(provider.purchases).toHaveLength(1);
    expect(provider.purchases[0]).toMatchObject({ serviceLevel: "First", labelSize: "7x3", maxPostageAmountCents: 73 });
    expect(await labels(id)).toHaveLength(1);

    const again = (await postage.preview(actor, [id])) as PostagePreview;
    expect(again).toMatchObject({ packageCount: 0, canBuy: false, excluded: [{ recordId: id, code: "labeled" }] });
  });

  it("defaults each package to its plan's service and explains why a parcel is not a letter", async () => {
    const { accept, postage, buyAll } = setup();
    const letter = await accept("letter");
    const parcel = await accept("parcel");
    const preview = (await postage.preview(actor, [letter, parcel])) as PostagePreview;
    expect(preview.packages.map((pkg) => [pkg.mailpiece, pkg.service, pkg.amountCents])).toEqual([
      ["letter", "First", 73],
      ["parcel", "GroundAdvantage", 499],
    ]);
    expect(preview.totalCents).toBe(572);
    expect(preview.packages[1]!.notes.join(" ")).toMatch(/parcel/);
    const { batch } = await buyAll([letter, parcel]);
    expect(batch).toMatchObject({ boughtCount: 2, paidCents: 572, done: true });
  });

  it("buys a hundred packages in one confirmation and refuses more than a hundred", async () => {
    const { accept, postage, provider, buyAll } = setup({ concurrency: 8 });
    const ids: string[] = [];
    for (let index = 0; index < 100; index++) ids.push(await accept(index % 10 ? "letter" : "parcel"));
    const { preview, batch } = await buyAll(ids);
    expect(preview.packageCount).toBe(100);
    expect(batch).toMatchObject({ packageCount: 100, boughtCount: 100, done: true });
    expect(new Set(provider.purchases.map((request) => request.subjectId)).size).toBe(100);
    expect(provider.purchases).toHaveLength(100);

    const app = new Hono<FulfillmentApiEnv>()
      .use("*", async (c, next) => {
        c.set("actor", actor);
        c.set("context", context as never);
        await next();
      })
      .route("/p", createChannelPostageRoutes(postage));
    const tooMany = await app.request("/p/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recordIds: [...ids, "cfr_" + "f".repeat(64)] }),
    });
    expect(tooMany.status).toBe(400);
  });

  it("never buys twice when the same confirmation is sent again, at the same time or later", async () => {
    const { accept, postage, provider, labels } = setup();
    const ids = [await accept(), await accept(), await accept("parcel")];
    const preview = (await postage.preview(actor, ids)) as PostagePreview;
    const confirm = { recordIds: ids, attempt: preview.attempt, digest: preview.digest };
    const [first, second] = (await Promise.all([
      postage.buy(actor, context, confirm),
      postage.buy(actor, context, confirm),
    ])) as PostageBatch[];
    const third = (await postage.buy(actor, context, confirm)) as PostageBatch;
    expect(provider.purchases).toHaveLength(3);
    expect(await labels()).toHaveLength(3);
    expect(third).toMatchObject({ boughtCount: 3, done: true });
    expect([first!.batch, second!.batch, third.batch].every((batch) => batch === third.batch)).toBe(true);

    // A second review of the same orders cannot buy them again either.
    const fresh = (await postage.preview(actor, ids)) as PostagePreview;
    expect(fresh.canBuy).toBe(false);
    expect(fresh.excluded.map((exclusion) => exclusion.code)).toEqual(["labeled", "labeled", "labeled"]);
  });

  it("refuses a confirmation whose rates changed since review and returns the new total without buying", async () => {
    const { accept, postage, provider } = setup();
    const id = await accept();
    const preview = (await postage.preview(actor, [id])) as PostagePreview;
    provider.rates.First = 78;
    const result = await postage.buy(actor, context, {
      recordIds: [id],
      attempt: preview.attempt,
      digest: preview.digest,
    });
    expect(result).toMatchObject({ error: "rates_changed", preview: { totalCents: 78 } });
    expect(provider.purchases).toHaveLength(0);
  });

  it("does not buy a package whose rate rose after confirmation and releases its hold", async () => {
    const money = wallet(10_000);
    const { accept, postage, provider } = setup({ funding: money.funding });
    const ids = [await accept(), await accept()];
    const preview = (await postage.preview(actor, ids)) as PostagePreview;
    provider.setBehavior((request) => (request.subjectId === ids[1] ? "refuse-rate" : "buy"));
    const batch = (await postage.buy(actor, context, {
      recordIds: ids,
      attempt: preview.attempt,
      digest: preview.digest,
    })) as PostageBatch;
    expect(batch.packages.map((pkg) => [pkg.state, pkg.reason])).toEqual([
      ["bought", undefined],
      ["not-bought", "rate-changed"],
    ]);
    expect(batch.notices).toEqual([expect.objectContaining({ code: "rate-changed" })]);
    expect(money.settled.size).toBe(1);
    expect(money.released.size).toBe(1);
    expect(money.available()).toBe(10_000 - 73);
  });

  it("buys what the wallet covers, in order, and says how many it covered", async () => {
    const money = wallet(160);
    const { accept, postage, provider } = setup({ funding: money.funding });
    const ids = [await accept(), await accept(), await accept()];
    const preview = (await postage.preview(actor, ids)) as PostagePreview;
    expect(preview.funding).toEqual({
      kind: "wallet",
      availableCents: 160,
      balanceAfterCents: 160 - 219,
      coversCount: 2,
    });
    expect(preview.canBuy).toBe(true);
    const batch = (await postage.buy(actor, context, {
      recordIds: ids,
      attempt: preview.attempt,
      digest: preview.digest,
    })) as PostageBatch;
    expect(batch).toMatchObject({ boughtCount: 2, notBoughtCount: 1, done: true });
    expect(batch.packages[2]).toMatchObject({ state: "not-bought", reason: "funding-insufficient" });
    expect(batch.notices[0]).toMatchObject({
      code: "funding-insufficient",
      message: "Your wallet covered 2 of 3 labels.",
    });
    expect(provider.purchases).toHaveLength(2);
  });

  it("refuses an order cancelled before confirmation and skips one cancelled after it", async () => {
    const { accept, postage, provider, unavailable } = setup({ concurrency: 1 });
    const ids = [await accept(), await accept()];
    const preview = (await postage.preview(actor, ids)) as PostagePreview;
    unavailable.add(ids[1]!);
    const refused = await postage.buy(actor, context, {
      recordIds: ids,
      attempt: preview.attempt,
      digest: preview.digest,
    });
    expect(refused).toEqual({ error: "selection_unavailable" });

    unavailable.clear();
    const second = (await postage.preview(actor, ids)) as PostagePreview;
    provider.setBehavior((request) => {
      if (request.subjectId === ids[0]) unavailable.add(ids[1]!);
      return "buy";
    });
    const batch = (await postage.buy(actor, context, {
      recordIds: ids,
      attempt: second.attempt,
      digest: second.digest,
    })) as PostageBatch;
    expect(batch.packages.map((pkg) => pkg.state)).toEqual(["bought", "not-bought"]);
    expect(batch.packages[1]).toMatchObject({ reason: "unavailable" });
    expect(provider.purchases).toHaveLength(1);
  });

  it("keeps an unknown outcome on hold, never rebuys it, and settles it once the provider answers", async () => {
    const money = wallet(10_000);
    const { accept, postage, provider, labels, advance } = setup({ funding: money.funding });
    const ids = [await accept(), await accept()];
    const preview = (await postage.preview(actor, ids)) as PostagePreview;
    const confirm = { recordIds: ids, attempt: preview.attempt, digest: preview.digest };
    provider.setBehavior((request) => (request.subjectId === ids[0] ? "fail" : "buy"));
    const batch = (await postage.buy(actor, context, confirm)) as PostageBatch;
    expect(batch.packages[0]).toMatchObject({ state: "checking", nextAction: "Check the label." });
    expect(batch.notices).toEqual([
      expect.objectContaining({
        code: "checking",
        message: "1 label purchase could not be confirmed. You have not been charged twice.",
      }),
    ]);
    expect(batch.done).toBe(true);

    const resumed = (await postage.buy(actor, context, confirm)) as PostageBatch;
    expect(resumed.packages[0]!.state).toBe("checking");
    expect(provider.purchases).toHaveLength(2);
    expect(money.released.size).toBe(0);

    // The provider is unreachable: nothing changes.
    provider.setRecover(() => undefined);
    expect(((await postage.check(actor, context, preview.attempt, ids[0]!)) as PostageBatch).packages[0]!.state).toBe(
      "checking",
    );
    // The provider did buy it: record and charge it once.
    provider.setRecover((key) => provider.bought.get(key) ?? null);
    advance(61_000);
    const checked = (await postage.check(actor, context, preview.attempt, ids[0]!)) as PostageBatch;
    expect(checked.packages[0]).toMatchObject({ state: "bought" });
    expect(checked).toMatchObject({ boughtCount: 2, checkingCount: 0, notices: [] });
    await postage.check(actor, context, preview.attempt, ids[0]!);
    expect(await labels(ids[0])).toHaveLength(1);
    expect(money.settled.size).toBe(2);
    expect(provider.purchases).toHaveLength(2);
  });

  it("closes an unknown outcome as not bought only after the provider has had time to finish", async () => {
    const money = wallet(10_000);
    const { accept, postage, provider, advance } = setup({ funding: money.funding });
    const id = await accept();
    const preview = (await postage.preview(actor, [id])) as PostagePreview;
    provider.setBehavior(() => "fail");
    await postage.buy(actor, context, { recordIds: [id], attempt: preview.attempt, digest: preview.digest });
    provider.setRecover(() => null);
    advance(61_000);
    expect(((await postage.check(actor, context, preview.attempt, id)) as PostageBatch).packages[0]!.state).toBe(
      "checking",
    );
    advance(5 * 60_000);
    const closed = (await postage.check(actor, context, preview.attempt, id)) as PostageBatch;
    expect(closed.packages[0]).toMatchObject({ state: "not-bought", reason: "not-purchased" });
    expect(money.released.size).toBe(1);
    expect(money.available()).toBe(10_000);

    // A fresh review may now buy it, once.
    provider.setBehavior(() => "buy");
    const retry = (await postage.preview(actor, [id])) as PostagePreview;
    expect(retry.canBuy).toBe(true);
    const bought = (await postage.buy(actor, context, {
      recordIds: [id],
      attempt: retry.attempt,
      digest: retry.digest,
    })) as PostageBatch;
    expect(bought.packages[0]!.state).toBe("bought");
  });

  it("resumes after a crash mid-purchase without buying again", async () => {
    const { accept, postage, provider, ledger, labels, advance } = setup();
    const ids = [await accept(), await accept()];
    const preview = (await postage.preview(actor, ids)) as PostagePreview;
    const confirm = { recordIds: ids, attempt: preview.attempt, digest: preview.digest };
    // The process stops while the provider call for the first package is in flight.
    let stop: () => void = () => {};
    provider.setBehavior(
      (request) =>
        new Promise<"buy">((resolve) => {
          if (request.subjectId === ids[0]) stop = () => resolve("buy");
          else resolve("buy");
        }),
    );
    const pending = postage.buy(actor, context, confirm);
    await vi.waitFor(() => expect(provider.purchases).toHaveLength(2));
    const during = (await postage.batch(actor, context, preview.attempt)) as PostageBatch;
    expect(during.packages[0]!.state).toBe("buying");
    // After the purchase claim lapses, the package is checked rather than bought again.
    advance(61_000);
    const resumed = (await postage.buy(actor, context, confirm)) as PostageBatch;
    expect(resumed.packages[0]!.state).toBe("checking");
    expect(provider.purchases).toHaveLength(2);
    const checked = (await postage.check(actor, context, preview.attempt, ids[0]!)) as PostageBatch;
    expect(checked.packages[0]!.state).toBe("bought");
    stop();
    await pending;
    expect(await labels(ids[0])).toHaveLength(1);
    expect(provider.purchases).toHaveLength(2);
    expect([...ledger.rows.values()].every((row) => row.status === "effect-applied")).toBe(true);
  });

  it("refuses to buy with a production provider until wallet funding exists, before any purchase", async () => {
    const { accept, postage, provider } = setup({ mode: "production" });
    const id = await accept();
    const preview = (await postage.preview(actor, [id])) as PostagePreview;
    expect(preview).toMatchObject({
      canBuy: false,
      funding: { kind: "unavailable" },
      blocker: { code: "funding-unavailable" },
    });
    const result = await postage.buy(actor, context, {
      recordIds: [id],
      attempt: preview.attempt,
      digest: preview.digest,
    });
    expect(result).toMatchObject({ error: "cannot_buy" });
    expect(provider.purchases).toHaveLength(0);
  });

  it("lets only managers buy and only the confirming seller read a batch", async () => {
    const { accept, postage } = setup();
    const id = await accept();
    const app = (current: typeof actor) =>
      new Hono<FulfillmentApiEnv>()
        .use("*", async (c, next) => {
          c.set("actor", current);
          c.set("context", {
            tenantId: current.tenantId,
            audit: { performedByUserId: current.userId, forAccountId: current.accountId },
          } as never);
          await next();
        })
        .route("/p", createChannelPostageRoutes(postage));
    const post = (current: typeof actor, path: string, body: unknown) =>
      app(current).request("/p" + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const viewer = { ...actor, permissions: ["fulfillment.view"] };
    const reviewed = await post(viewer, "/preview", { recordIds: [id] });
    expect(reviewed.status).toBe(200);
    expect(reviewed.headers.get("Cache-Control")).toContain("no-store");
    const preview = (await reviewed.json()) as PostagePreview;
    const confirm = { recordIds: [id], attempt: preview.attempt, digest: preview.digest };
    expect((await post(viewer, "/buy", confirm)).status).toBe(403);
    expect((await post(actor, "/buy", { ...confirm, extra: 1 })).status).toBe(400);
    const bought = await post(actor, "/buy", confirm);
    expect(bought.status).toBe(200);
    expect(((await bought.json()) as PostageBatch).boughtCount).toBe(1);
    expect((await post(actor, "/batch", { attempt: preview.attempt })).status).toBe(200);
    expect((await post({ ...actor, accountId: "acc_other" }, "/batch", { attempt: preview.attempt })).status).toBe(404);
    // A new attempt with the old review is refused: the order now has its label.
    const stale = await post(actor, "/buy", { ...confirm, attempt: randomUUID() });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      error: { code: "rates_changed" },
      preview: { canBuy: false, excluded: [{ code: "labeled" }] },
    });
  });
});
