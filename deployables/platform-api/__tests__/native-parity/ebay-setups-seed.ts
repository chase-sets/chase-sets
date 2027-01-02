import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { accounts, id, insert } from "./callers";

const at = "2026-12-30T11:00:00.000Z";
type Shop = Readonly<{ connectionId: string; accountId: string }>;
type Row = Readonly<Record<string, unknown>>;

/** Places a seller ships from, by what is special about them. */
export const shelves = {
  main: id("loc", 71),
  second: id("loc", 72),
  moved: id("loc", 73),
  bare: id("loc", 74),
  abroad: id("loc", 75),
  archived: id("loc", 76),
  foreign: id("loc", 77),
  unread: id("loc", 78),
} as const;
const address = {
  name: "parity-own-words",
  line1: "1 Main St",
  city: "Austin",
  state: "TX",
  postalCode: " 78701-1234 ",
  country: "US",
};
const streamOf = (place: string) => `inventory.storage-location-${place}`;
/** What a place's events say of it. */
const placed = (place: string, more: Row = {}) => ({
  storageLocationId: place,
  name: `Shelf \ud83d\ude00 ${place.slice(-2)}`,
  description: null,
  shipFromCode: null,
  shipFromAddress: address,
  ...more,
});
const by = (account: string) =>
  ({
    tenantId: "tnt_identity",
    audit: { performedByUserId: id("usr", 1), forAccountId: account },
  }) as unknown as EventStoreContext;
const event = (kind: string, payload: object) => ({
  eventType: `inventory.storage-location.${kind}`,
  payload: JSON.parse(JSON.stringify(payload)),
});

export async function seedPlaces(inventory: PgTransactionalPool) {
  const store = createPostgresEventStore({ pool: inventory });
  const { owner, stranger } = accounts;
  const made = async (
    place: string,
    more: Row = {},
    later?: readonly [kind: string, more?: Row],
    accountId: string = owner,
  ) => {
    await store.appendToStream({
      streamId: streamOf(place),
      expectedVersion: "no_stream",
      context: by(accountId),
      events: [
        event("created", { ...placed(place, more), accountId }),
        ...(later ? [event(later[0], placed(place, later[1]))] : []),
      ],
    });
  };
  const canada = { ...address, postalCode: "K1A 0B1", country: "CA" };
  await made(shelves.main);
  await made(shelves.second, { shipFromAddress: null }, [
    "updated",
    { name: "\u00e9".repeat(90), shipFromAddress: canada },
  ]);
  await made(shelves.moved);
  await made(shelves.bare, { shipFromAddress: null });
  await made(shelves.abroad, { shipFromAddress: { ...address, postalCode: "\u00e91" } });
  await made(shelves.archived, {}, ["archived"]);
  await made(shelves.foreign, {}, undefined, stranger);
  await made(shelves.unread, {}, ["moved"]);
}

const print = (digit: string) => digit.repeat(64);
/** A reason why a connection is not well. */
export const unwell = (reasonCode: string, more: Row = {}) => ({
  reasonCode,
  generation: 1,
  fingerprint: print("c"),
  state: "failing",
  consecutiveFailures: 3,
  trailingFailures: 0,
  opening: { sourceWorkId: print("d"), sourceAttempt: 1, occurredAt: at },
  lastOccurredAt: at,
  ...more,
});

/** Where sellers ship from, and that the last check of this one's setup is to come. */
export async function seedSetups(channels: PgTransactionalPool, inventory: PgTransactionalPool, shop: Shop) {
  await seedPlaces(inventory);
  await insert(channels, "channels_ebay_setup_lifecycle", { connection_id: shop.connectionId });
  await insert(channels, "channels_ebay_setup_cycles", {
    connection_id: shop.connectionId,
    account_id: shop.accountId,
    setup_generation: 1,
    selected_at: at,
    policy_revision: "fallback",
    due_at: "2199-01-01Z",
  });
}

/** Tells that a place has another address now. */
export const moves = (inventory: PgTransactionalPool, place: string) =>
  createPostgresEventStore({ pool: inventory }).appendToStream({
    streamId: streamOf(place),
    expectedVersion: "any",
    context: by(accounts.owner),
    events: [event("updated", placed(place, { shipFromAddress: { ...address, postalCode: "10001" } }))],
  });
