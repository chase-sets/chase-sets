import type { EventRecordToStore, EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  openRequestTerminalInTransaction,
  ownerPredicateKey,
  reserveOwnerPredicateInTransaction,
  reserveOwnerStreamInTransaction,
  withConfigurationEpochTransaction,
} from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { accounts, id } from "./callers";
import { sides, type Side } from "./databases";
import { align } from "./identity-attempts";
import { consumer, locations } from "./inventory-fixtures";
import { stockEvents, unknown } from "./inventory-receipts";
import { card, cards, item, product } from "./inventory-words";

/** Items whose events tell everything there is of them, by what is special about each. */
export const stock = {
  free: 41,
  promised: 42,
  kept: 43,
  soldOut: 44,
  another: 45,
  gap: 46,
  uncertified: 47,
  decided: 48,
  held: 49,
  cut: 50,
  cutPromised: 51,
  crowded: 52,
  crowdedPromised: 53,
  oneOfTwo: 54,
  otherOfTwo: 55,
  ofStranger: 56,
  oddHold: 57,
  oddChange: 58,
  tooMuchHeld: 59,
  letGo: 60,
  besideGap: 61,
  receipted: 62,
  sold: 63,
  soldPromised: 64,
  soldKept: 65,
  soldDecided: 66,
  soldHeld: 67,
  soldCut: 68,
  soldCutPromised: 69,
  soldCrowded: 70,
  soldCrowdedPromised: 71,
  soldBefore: 72,
  setAside: 73,
  oddByHand: 74,
  setAsideDecided: 75,
  setAsideHeld: 76,
  setAsideCut: 77,
  setAsideCrowded: 78,
  shared: 79,
  sharedDamaged: 80,
  back: 81,
  backCertified: 82,
  backBeside: 83,
  backUntold: 84,
  backDecided: 85,
  backHeld: 86,
  backCut: 87,
  backCrowded: 88,
  backGone: 89,
  backByHand: 90,
  backPartly: 91,
  backFull: 92,
  wanted: 93,
  wantedLast: 94,
  wantedDecided: 95,
  wantedHeld: 96,
  wantedCut: 97,
  wantedCrowded: 98,
  wantedBefore: 100,
  wantedLonger: 101,
  wantedTogether: 102,
  wantedBeside: 103,
  wantedAfter: 104,
  wantedFew: 105,
  wantedLate: 106,
  unsaid: 99,
  slab: 107,
  slabNow: 108,
  slabOfTwo: 109,
} as const;

export const contextOf = (account: string) =>
  ({
    tenantId: "tnt_identity",
    audit: { performedByUserId: id("usr", 1), forAccountId: account },
  }) as unknown as EventStoreContext;
export const event = (eventType: string, payload: Readonly<Record<string, unknown>>) =>
  ({ eventType, payload }) as unknown as EventRecordToStore;

type Hold = Readonly<{
  n: number;
  quantity: number;
  /** The order it is for. One without is the seller's own. */
  order?: number;
  /** It began as a buyer's checkout. */
  isConverted?: true;
  /** It is a buyer's checkout still. */
  isCheckout?: true;
  /** It says something nobody knows. */
  isOdd?: true;
  /** What reserved it was let go, and it was not. */
  isLetGo?: true;
  /** Why, unless it says so itself. */
  reason?: string;
}>;
type Item = Readonly<{
  quantity: number;
  /** By how many each changed it, or all that it says. */
  changes?: readonly unknown[];
  /** Why it changed. */
  reason?: string;
  certificate?: string;
  account?: string;
  /** What each cost, in dollars. */
  cost?: string;
  /** What its first lot cost, where its events say so. */
  receipt?: Readonly<Record<string, unknown>>;
  holds?: readonly Hold[];
}>;

const ofOrder = (n: number, quantity: number, more: Partial<Hold> = {}): Hold => ({ n, quantity, order: n, ...more });
/** The change that says which item a card is once its details were corrected. */
const left = (n: number) => ({
  quantityDelta: -1,
  reason: "Card details corrected",
  reasonCode: "correction",
  correctedToItemId: item(n),
});
const ofThree = (n: number) => [ofOrder(n, 2), ofOrder(n + 1, 1), ofOrder(n + 2, 2)];
const itemsOf: Readonly<Record<keyof typeof stock, Item>> = {
  free: { quantity: 10 },
  promised: {
    quantity: 10,
    // The one that was a checkout became an order's after the other two did.
    holds: [{ n: 1, quantity: 2 }, ofOrder(2, 2, { isConverted: true }), ofOrder(3, 3), ofOrder(4, 1, { order: 3 })],
  },
  kept: { quantity: 3, holds: [ofOrder(5, 3)] },
  soldOut: { quantity: 1, changes: [-1], certificate: "# 0077" },
  another: { quantity: 1, certificate: "00\uff17 7" },
  gap: { quantity: 1, changes: [1, -2], certificate: "88" },
  besideGap: { quantity: 1, changes: [-1], certificate: "88" },
  uncertified: { quantity: 1, changes: [-1], certificate: "000" },
  decided: { quantity: 9 },
  held: { quantity: 9 },
  receipted: { quantity: 9 },
  cut: { quantity: 9 },
  cutPromised: { quantity: 5, holds: ofThree(11) },
  crowded: { quantity: 8 },
  crowdedPromised: { quantity: 5, holds: ofThree(21) },
  oneOfTwo: { quantity: 1, changes: [-1], certificate: "99" },
  otherOfTwo: { quantity: 1, changes: [-1], certificate: "99" },
  ofStranger: { quantity: 3, account: accounts.stranger },
  oddHold: { quantity: 9, holds: [ofOrder(31, 1, { isOdd: true })] },
  oddChange: { quantity: 9, changes: ["1"] },
  tooMuchHeld: { quantity: 1, holds: [ofOrder(32, 2)] },
  letGo: { quantity: 2, holds: [ofOrder(33, 2, { isLetGo: true })] },
  sold: { quantity: 30, cost: "4.25" },
  soldPromised: {
    quantity: 10,
    holds: [{ n: 51, quantity: 2 }, ofOrder(52, 2, { isConverted: true }), ofOrder(53, 4)],
  },
  soldKept: { quantity: 3, holds: [ofOrder(55, 3)] },
  soldDecided: { quantity: 9 },
  soldHeld: { quantity: 19 },
  soldCut: { quantity: 9 },
  soldCutPromised: { quantity: 5, holds: ofThree(41) },
  soldCrowded: { quantity: 8 },
  soldCrowdedPromised: { quantity: 5, holds: ofThree(61) },
  soldBefore: { quantity: 9 },
  setAside: {
    quantity: 10,
    holds: [
      { n: 71, quantity: 1 },
      { n: 72, quantity: 1, isCheckout: true },
      ofOrder(73, 1),
      ofOrder(74, 2, { isConverted: true }),
    ],
  },
  oddByHand: { quantity: 9, holds: [{ n: 75, quantity: 1, isOdd: true }] },
  setAsideDecided: { quantity: 9 },
  setAsideHeld: { quantity: 19 },
  setAsideCut: { quantity: 9 },
  setAsideCrowded: { quantity: 8 },
  shared: { quantity: 9 },
  sharedDamaged: { quantity: 9 },
  back: { quantity: 3, cost: "2.50" },
  backCertified: { quantity: 1, changes: [-1], certificate: "55" },
  backBeside: { quantity: 1, certificate: "55" },
  // Some came back, and it does not say from which order.
  backUntold: { quantity: 2, changes: [{ quantityDelta: 1, reason: "return-restocked" }] },
  backDecided: { quantity: 9 },
  backHeld: { quantity: 9 },
  backCut: { quantity: 9 },
  backCrowded: { quantity: 8 },
  backGone: { quantity: 1 },
  // Somebody chose this reason, which says nothing of an order.
  backByHand: { quantity: 1, changes: [{ quantityDelta: 1, reason: "return-restocked", sourceRef: null }] },
  backPartly: {
    quantity: 1,
    changes: [{ quantityDelta: 1, reason: "return-restocked", sourceRef: { orderId: "ord_1" } }],
  },
  backFull: { quantity: 2_147_483_647 },
  wanted: { quantity: 30 },
  wantedLast: { quantity: 3, holds: [ofOrder(91, 2)] },
  wantedDecided: { quantity: 9 },
  wantedHeld: { quantity: 19 },
  wantedCut: { quantity: 19 },
  wantedCrowded: { quantity: 8 },
  wantedBefore: { quantity: 12 },
  wantedLonger: { quantity: 9 },
  wantedTogether: { quantity: 60 },
  wantedBeside: { quantity: 60 },
  wantedAfter: { quantity: 60 },
  wantedFew: { quantity: 8 },
  wantedLate: { quantity: 9 },
  unsaid: { quantity: 2, changes: [1, -1], reason: " ", holds: [{ n: 90, quantity: 1, reason: "" }] },
  // Its card's details were corrected, and so were those of the next card that came in.
  slab: {
    quantity: 1,
    receipt: unknown(1),
    changes: [left(108), { quantityDelta: 1, reason: "Counted", receipt: unknown(1) }, left(110)],
  },
  slabNow: { quantity: 1, receipt: unknown(1) },
  // One was sold before the other's details were corrected.
  slabOfTwo: { quantity: 2, receipt: unknown(2), changes: [-1, left(111)] },
};

export const orderId = (n: number) => id("ord", 40 + n);
export const holdId = (n: number) => id("hld", 40 + n);
const requestId = (n: number) => id("irr", 40 + n);
const then = "2026-12-20T10:00:00.000Z";

type Stream = readonly [streamId: string, events: readonly EventRecordToStore[]];

function created(n: number, { quantity, certificate, account = accounts.owner, cost, receipt }: Item) {
  return event("inventory.item.created", {
    itemId: item(n),
    accountId: account,
    catalogItemId: card(cards.plain),
    productId: product(cards.plain),
    selectedOptions: [],
    gradedCard: certificate ? { gradingCompany: "PSA", gradeLabel: "10", certificationNumber: certificate } : null,
    storageLocationId: id("loc", account === accounts.owner ? locations.main : locations.ofStranger),
    totalQuantity: quantity,
    acquisitionCostAmount: cost ?? null,
    acquisitionCostCurrencyCode: cost ? "USD" : null,
    ...(receipt ? { receipt } : {}),
  });
}

/** What a hold is made of, and what comes after every other of its item. */
function held(
  n: number,
  { n: of, quantity, order, isConverted, isCheckout, isOdd, isLetGo, reason = "Kept" }: Hold,
): readonly [Stream[], Stream[]] {
  const [hold, reservationRequestId] = [holdId(of), requestId(of)];
  const stream = `inventory.hold-${hold}`;
  const placed = {
    holdId: hold,
    accountId: accounts.owner,
    itemId: item(n),
    quantity,
    reason,
    notes: null,
    ...(isOdd ? { more: 1 } : {}),
  };
  const place = (more: Readonly<Record<string, unknown>>) => event("inventory.hold.placed", { ...placed, ...more });
  const checkout = place({
    purpose: "checkout",
    sourceRef: { checkoutSessionId: "chk_1", lineKey: "1" },
    expiresAt: "2099-01-01T00:00:00Z",
  });
  if (isCheckout) return [[[stream, [checkout]]], []];
  if (order === undefined) return [[[stream, [place({ purpose: "manual", sourceRef: null, expiresAt: null })]]], []];

  const sourceRef = { orderId: orderId(order), reservationRequestId };
  const own = { ...sourceRef, holdId: hold, sellerAccountId: accounts.owner };
  const reserved = event("inventory.reservation.confirmed", { ...own, inventoryItemId: item(n), quantity });
  const released = event("inventory.reservation.released", { ...own, releasedAt: then, releaseReason: "manual" });
  const reservation: Stream = [
    `inventory.reservation-${reservationRequestId}`,
    isLetGo ? [reserved, released] : [reserved],
  ];
  if (!isConverted) return [[[stream, [place({ purpose: "order", sourceRef, expiresAt: null })]], reservation], []];
  const extended = event("inventory.hold.extended", {
    holdId: hold,
    extendedAt: then,
    expiresAt: "2099-01-02T00:00:00Z",
    extensionCount: 1,
  });
  const converted = event("inventory.hold.converted", {
    holdId: hold,
    convertedAt: then,
    purpose: "order",
    sourceRef,
    expiresAt: null,
  });
  return [[[stream, [checkout, extended]]], [[stream, [converted]], reservation]];
}

function streamsOf(n: number, { reason = "Counted", ...one }: Item): readonly Stream[] {
  const changed = (one.changes ?? []).map((change) => {
    const told = typeof change === "object" ? change : { quantityDelta: change, reason };
    return event("inventory.item.adjusted", { itemId: item(n), ...told });
  });
  const holds = (one.holds ?? []).map((hold) => held(n, hold));
  return [
    [stockEvents(n), [created(n, one), ...changed]],
    ...holds.flatMap(([first]) => first),
    ...holds.flatMap(([, later]) => later),
  ];
}

const stocked = new WeakSet<Bench>();

/** Stores the items on both sides, once, and has the worker see them. */
export async function stockUp(bench: Bench) {
  if (stocked.has(bench)) return;
  stocked.add(bench);
  await align(bench, "inventory");
  for (const side of sides) {
    const inventory = bench.databases.on(side, "inventory");
    const store = createPostgresEventStore({ pool: inventory });
    for (const [name, one] of Object.entries(itemsOf)) {
      const versions = new Map<string, number>();
      const context = contextOf(one.account ?? accounts.owner);
      for (const [streamId, events] of streamsOf(stock[name as keyof typeof stock], one)) {
        const version = versions.get(streamId) ?? 0;
        await store.appendToStream({ streamId, expectedVersion: version || "no_stream", events, context });
        versions.set(streamId, version + events.length);
        // Which hold is the earliest is told by the millisecond.
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    }
  }
  await bench.sync();
}

/**
 * Has a request of Marketplace's rest on what there is of an item: on its events, and on its place in
 * the seller's stock. What it answers opens the request, which until then nobody can say the end of.
 */
export async function decide({ databases }: Bench, side: Side, of: number | string, request: string) {
  const inventory = databases.on(side, "inventory");
  const itemId = typeof of === "string" ? of : item(of);
  const stream = `inventory.item-${itemId}`;
  const predicate = ownerPredicateKey("repricing-stock", accounts.owner, itemId);
  const { rows } = await inventory.query<{ version: string; generation: string }>(
    `SELECT (SELECT current_version FROM event_store_streams WHERE stream_id = $1)::text AS version,
        COALESCE((SELECT generation FROM event_owner_stream_invalidations WHERE owner_stream_id = $2), 0)::text
          AS generation`,
    [stream, predicate],
  );
  const target = { itemId };
  const reserved = (key: string, version: string) => ({
    reservationId: `${request} ${key}`,
    operationId: request,
    ownerStreamId: key,
    purpose: "parity",
    resourceKey: key,
    consumer: { ...consumer, requestId: request },
    seal: { version: Number(version), storeIncarnation: consumer.incarnation },
    target,
    commandFingerprint: request,
  });
  const { version, generation } = rows[0]!;
  const [ofStream, ofPredicate] = [reserved(stream, version), reserved(predicate, generation)];
  await withConfigurationEpochTransaction(inventory, async (client) => {
    await reserveOwnerStreamInTransaction(client, ofStream);
    await reserveOwnerPredicateInTransaction(client, ofPredicate);
  });
  return () =>
    withConfigurationEpochTransaction(databases.on(side, "marketplace"), (client) =>
      openRequestTerminalInTransaction(client, {
        consumerStoreId: consumer.storeId,
        consumerIncarnation: consumer.incarnation,
        requestId: request,
        commandFingerprint: request,
        target,
        reservations: [ofStream, ofPredicate],
        preparationDeadline: "2099-01-01T00:00:00.000Z",
      }),
    );
}
