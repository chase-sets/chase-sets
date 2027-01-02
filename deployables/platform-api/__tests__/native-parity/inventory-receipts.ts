import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { accounts, id } from "./callers";
import { item, ownWords, words } from "./inventory-words";

type Payload = Readonly<Record<string, unknown>>;

const receipt = (quantity: number, change: Payload = {}): Payload => ({
  quantity,
  status: "actual",
  currencyCode: "USD",
  totalCents: "250",
  allocation: [{ unitCents: "125", quantity }],
  ...change,
});
export const unknown = (quantity: number) =>
  receipt(quantity, { status: "unknown", currencyCode: null, totalCents: null, allocation: [] });

type Correction = readonly [receipt: number, replaced: number, payload: Payload];
type History = Readonly<{
  /** How many the item began with, and what was paid for them. */
  begun: readonly [quantity: number, receipt?: Payload];
  changes?: readonly (readonly [quantity: number, receipt?: Payload])[];
  /** Each names its lot and the entry it replaces by their place among the events with a receipt, itself included. */
  corrections?: readonly Correction[];
}>;

/** More events than are read at once. */
const many = 1_001;
/** What each item came from, by its name in `items`. */
const histories = {
  held: {
    begun: [7, receipt(7, { totalCents: "123456789012345678901234567890", more: [1.5, null] })],
    changes: [[3, receipt(3, { estimate: { rateBps: 7_500, preset: "market-rate-v2" }, note: ownWords })], [-1]],
    corrections: [
      [1, 1, receipt(3, { totalCents: "-2" })],
      [0, 0, unknown(7)],
      [1, 2, receipt(3)],
    ],
  },
  // From before there were receipts.
  alike: { begun: [3], changes: [[2]] },
  graded: { begun: [1, unknown(1)] },
  putAway: { begun: [4] },
  soldOut: {
    begun: [1, unknown(1)],
    changes: Array.from({ length: many - 1 }, (_, n) => (n === many - 2 ? [1, unknown(1)] : [1])),
  },
  ofUnknown: { begun: [3, { quantity: 3 }] },
  bare: { begun: [3] },
  ofStranger: { begun: [3, unknown(3)], changes: [[1, unknown(1)]], corrections: [[0, 0, receipt(3)]] },
} as const satisfies Readonly<Record<string, History>>;
/** How many entries each item tells. */
export const receiptsTold = { held: 5, alike: 0, graded: 1, putAway: 0, soldOut: 2, ofUnknown: 1, bare: 0 } as const;

export const stockEvents = (n: number) => `inventory.item-${item(n)}`;
export const costEvents = (n: number) => `inventory.receipt-cost-${item(n)}`;

export async function seedReceipts(pool: PgTransactionalPool, items: Readonly<Record<keyof typeof histories, number>>) {
  const store = createPostgresEventStore({ pool });
  for (const [name, { begun, changes = [], corrections = [] }] of Object.entries<History>(histories)) {
    const n = items[name as keyof typeof histories];
    const account = name === "ofStranger" ? accounts.stranger : accounts.owner;
    const context = {
      tenantId: "tnt_identity",
      audit: { performedByUserId: id("usr", 1), forAccountId: account },
    } as unknown as EventStoreContext;
    const lot = ([, paid]: readonly [number, Payload?]) => (paid ? { receipt: paid } : {});
    const stored = await store.appendToStream({
      streamId: stockEvents(n),
      expectedVersion: "no_stream",
      context,
      events: [
        {
          eventType: "inventory.item.created",
          payload: { itemId: item(n), accountId: account, totalQuantity: begun[0], ...lot(begun) } as never,
        },
        ...changes.map((change) => ({
          eventType: "inventory.item.adjusted",
          payload: { itemId: item(n), quantityDelta: change[0], reason: words, ...lot(change) } as never,
        })),
      ],
    });
    const entries = stored.filter((event) => "receipt" in event.payload).map((event) => event.eventId as string);
    for (const [index, [of, replaced, paid]] of corrections.entries()) {
      const [corrected] = await store.appendToStream({
        streamId: costEvents(n),
        expectedVersion: index === 0 ? "no_stream" : index,
        context,
        events: [
          {
            eventType: "inventory.receipt.cost-corrected",
            payload: {
              itemId: item(n),
              receiptId: entries[of],
              correctsEntryId: entries[replaced],
              reason: words,
              receipt: paid,
            } as never,
          },
        ],
      });
      entries.push(corrected!.eventId);
    }
  }
}

/** Adds to an item's stock as the API does, and says where that is. */
export async function addStock(pool: PgTransactionalPool, n: number, version: number, quantityDelta: number) {
  const [stored] = await createPostgresEventStore({ pool }).appendToStream({
    streamId: stockEvents(n),
    expectedVersion: version,
    context: {
      tenantId: "tnt_identity",
      audit: { performedByUserId: id("usr", 1), forAccountId: accounts.owner },
    } as unknown as EventStoreContext,
    events: [
      { eventType: "inventory.item.adjusted", payload: { itemId: item(n), quantityDelta, reason: words } as never },
    ],
  });
  return Number(stored!.globalPosition);
}
