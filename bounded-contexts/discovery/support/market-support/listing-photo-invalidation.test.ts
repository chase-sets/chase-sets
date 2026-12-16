import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCheckpointKey } from "@chase-sets/bounded-context-runtime";
import { isTransientProjectionError, type ProjectorHandlerContext } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import marketplaceContextManifest from "@chase-sets/marketplace/context" with { type: "json" };
import discoveryContextManifest from "../../context.json" with { type: "json" };
import {
  buildDiscoveryListingPhotoProjectionHandlers,
  DISCOVERY_LISTING_PHOTO_PROJECTION,
  LISTING_PHOTO_NOTIFICATION_WINDOW_MS,
  MARKETPLACE_LISTING_PHOTO_EVENT_TYPES,
  marketplaceListingPhotosCheckpointKey,
} from "./listing-photo-invalidation";
import { buildDiscoveryMarketProjectionHandlers } from "./projection";

type Write = Readonly<{ sql: string; values: readonly unknown[] }>;
type OutboxInsert = Readonly<{
  sourceGlobalPosition: unknown;
  projectionName: unknown;
  patchKey: unknown;
  topics: readonly string[];
  payload: Readonly<{ topics: readonly string[]; changes: readonly unknown[] }>;
  recordedAt: unknown;
}>;

const STORED_LISTING_ROW = {
  listing_id: "lst_1",
  catalog_catalog_item_id: "cat_1",
  // A row read with `listing.*` would carry these; none of them may reach a buyer.
  account_id: "acc_private_seller",
  inventory_item_id: "inv_private",
  storage_location_name: "Back room, box 4",
};

type Ledger = Map<string, Readonly<{ listingId: unknown; notified: unknown }>>;

/**
 * `ledger` stands in for the decision table, which a projection reset never truncates: pass the
 * same one to a second fake to model a rebuild or replay of the same projection.
 */
function fakeDb(listing: Readonly<Record<string, unknown>> | null, ledger: Ledger = new Map()) {
  const writes: Write[] = [];
  const reads: string[] = [];
  const calls: string[] = [];
  const db: PgQueryable = {
    async query<Row>(sql: string, values: readonly unknown[] = []) {
      if (/^\s*SELECT/.test(sql) && sql.includes("FROM discovery_market_listings AS listing")) {
        calls.push("visibility");
        reads.push(sql);
        return { rows: (listing ? [listing] : []) as Row[] };
      }
      if (/^\s*SELECT/.test(sql) && sql.includes("FROM discovery_listing_photo_notification_decisions")) {
        calls.push("ledger");
        return { rows: (ledger.has(String(values[0])) ? [{ event_id: values[0] }] : []) as Row[] };
      }
      writes.push({ sql, values });
      if (sql.includes("INSERT INTO discovery_listing_photo_notification_decisions")) {
        const eventId = String(values[0]);
        if (ledger.has(eventId)) return { rows: [] as Row[] };
        ledger.set(eventId, { listingId: values[1], notified: values[3] });
        return { rows: [{ event_id: eventId }] as Row[] };
      }
      if (sql.includes("INSERT INTO realtime_projection_outbox (")) {
        return { rows: [{ outbox_id: writes.length }] as Row[] };
      }
      return { rows: [] as Row[] };
    },
  };
  const outboxInserts = (): OutboxInsert[] =>
    writes
      .filter((write) => write.sql.includes("INSERT INTO realtime_projection_outbox ("))
      .map(({ values }) => ({
        sourceGlobalPosition: values[0],
        projectionName: values[1],
        patchKey: values[2],
        topics: JSON.parse(String(values[3])) as string[],
        payload: JSON.parse(String(values[4])) as OutboxInsert["payload"],
        recordedAt: values[5],
      }));
  return { db, writes, reads, calls, ledger, outboxInserts };
}

const RECORDED_AT = "2026-12-16T08:00:00.000Z";

function photoEvent(type: string, overrides: { id?: string; globalPosition?: string; recordedAt?: string } = {}) {
  const recordedAt = overrides.recordedAt ?? RECORDED_AT;
  return buildTransportEvent(
    type,
    { photoId: "pho_1" },
    {
      id: overrides.id ?? "evt_photo",
      streamId: "marketplace.listing-lst_1",
      streamVersion: 7,
      globalPosition: overrides.globalPosition ?? "42",
      timing: { occurredAt: recordedAt, recordedAt },
    },
  );
}

function sourceCheck(applied: boolean, calls?: string[]) {
  return vi.fn(async (_projectionKey: string) => {
    calls?.push("marketplace");
    return applied;
  });
}

async function apply(
  db: PgQueryable,
  event: ReturnType<typeof photoEvent>,
  context: Omit<ProjectorHandlerContext, "db"> = { hasSourceProjectionApplied: sourceCheck(true) },
) {
  const handler = buildDiscoveryListingPhotoProjectionHandlers(db)[event.type];
  expect(handler, `${DISCOVERY_LISTING_PHOTO_PROJECTION} handles ${event.type}`).toBeTypeOf("function");
  await handler!(event, { ...context, db });
}

describe("Discovery listing photo invalidation", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse(RECORDED_AT) + 1_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function ageBy(event: ReturnType<typeof photoEvent>, ageMs: number) {
    vi.setSystemTime(Date.parse(event.timing.recordedAt) + ageMs);
  }

  it.each(MARKETPLACE_LISTING_PHOTO_EVENT_TYPES)(
    "invalidates exactly the listing and item topics of a visible Listing on %s",
    async (type) => {
      const fake = fakeDb({ ...STORED_LISTING_ROW, item_visible: true });
      const hasSourceProjectionApplied = sourceCheck(true);
      const event = photoEvent(type);

      await apply(fake.db, event, { hasSourceProjectionApplied });

      expect(hasSourceProjectionApplied).toHaveBeenCalledWith(marketplaceListingPhotosCheckpointKey);
      expect(fake.outboxInserts()).toEqual([
        {
          sourceGlobalPosition: "42",
          projectionName: "discovery-listing-photo-projection",
          patchKey: "listing-photos:lst_1",
          topics: ["item:cat_1", "listing:lst_1"],
          payload: {
            kind: "projection.patch",
            context: "discovery",
            projection: "discovery-listing-photo-projection",
            topics: ["item:cat_1", "listing:lst_1"],
            changes: [
              {
                op: "summary",
                entity: "discovery.listingPhotos",
                id: "lst_1",
                value: { listing_id: "lst_1", catalog_catalog_item_id: "cat_1" },
              },
            ],
          },
          recordedAt: event.timing.recordedAt,
        },
      ]);
    },
  );

  it("invalidates only the listing topic when the item page does not show the Listing", async () => {
    const fake = fakeDb({ ...STORED_LISTING_ROW, item_visible: false });

    await apply(fake.db, photoEvent("marketplace.listing.photos-added"));

    expect(fake.outboxInserts().map((insert) => insert.topics)).toEqual([["listing:lst_1"]]);
  });

  it("emits nothing for a Listing buyers cannot open once Marketplace has applied the fact, and records that", async () => {
    const fake = fakeDb(null);

    await apply(fake.db, photoEvent("marketplace.listing.photo-removed"));

    expect(fake.reads).toHaveLength(1);
    expect(fake.outboxInserts()).toEqual([]);
    expect([...fake.ledger.entries()]).toEqual([["evt_photo", { listingId: "lst_1", notified: false }]]);
  });

  it("waits for Marketplace before deciding a Listing is hidden, so a later publication shows the photos", async () => {
    // A draft Listing whose photo Marketplace has not applied yet. If the handler skipped it now,
    // a publication read before Marketplace applied the photo would leave buyers stale for good.
    const fake = fakeDb(null);
    const hasSourceProjectionApplied = sourceCheck(false, fake.calls);
    const event = photoEvent("marketplace.listing.photos-added");

    const waiting = apply(fake.db, event, { hasSourceProjectionApplied });

    await expect(waiting).rejects.toThrow("has not applied marketplace.listing.photos-added evt_photo yet.");
    await waiting.catch((error: unknown) => expect(isTransientProjectionError(error)).toBe(true));
    expect(fake.reads).toEqual([]);
    expect(fake.writes).toEqual([]);
    expect(fake.ledger.size).toBe(0);
  });

  it("asks Marketplace before reading the Listing's visibility", async () => {
    const fake = fakeDb({ ...STORED_LISTING_ROW, item_visible: true });

    await apply(fake.db, photoEvent("marketplace.listing.photos-added"), {
      hasSourceProjectionApplied: sourceCheck(true, fake.calls),
    });

    expect(fake.calls).toEqual(["ledger", "marketplace", "visibility"]);
  });

  it("reads the direct listing page's visibility gate for the Listing", async () => {
    const fake = fakeDb(null);

    await apply(fake.db, photoEvent("marketplace.listing.photos-reordered"));

    const [sql] = fake.reads;
    for (const clause of [
      "listing.listing_id = $1",
      "listing.status = 'active'",
      "account.status = 'active'",
      "listing.product_measure_snapshot IS NOT NULL",
      "account.seller_listing_availability_status = 'available'",
    ]) {
      expect(sql).toContain(clause);
    }
  });

  it("waits as a dependency until Marketplace has applied the same event, then invalidates", async () => {
    const fake = fakeDb({ ...STORED_LISTING_ROW, item_visible: true });
    const event = photoEvent("marketplace.listing.photo-replaced");
    ageBy(event, LISTING_PHOTO_NOTIFICATION_WINDOW_MS - 1);

    const waiting = apply(fake.db, event, { hasSourceProjectionApplied: sourceCheck(false) });

    await expect(waiting).rejects.toThrow(
      "marketplace-listing-projection has not applied marketplace.listing.photo-replaced evt_photo yet.",
    );
    await waiting.catch((error: unknown) => expect(isTransientProjectionError(error)).toBe(true));
    expect(fake.writes).toEqual([]);

    await apply(fake.db, event, { hasSourceProjectionApplied: sourceCheck(true) });
    expect(fake.outboxInserts()).toHaveLength(1);
  });

  it("stops waiting once the window has passed: the retry drops the fact without asking Marketplace", async () => {
    const fake = fakeDb({ ...STORED_LISTING_ROW, item_visible: true });
    const event = photoEvent("marketplace.listing.photo-removed");
    const hasSourceProjectionApplied = sourceCheck(false);
    ageBy(event, LISTING_PHOTO_NOTIFICATION_WINDOW_MS);

    await apply(fake.db, event, { hasSourceProjectionApplied });

    expect(hasSourceProjectionApplied).not.toHaveBeenCalled();
    expect(fake.reads).toEqual([]);
    expect(fake.writes).toEqual([]);
  });

  it("drops a retry after the window even when the Marketplace check failed before", async () => {
    const fake = fakeDb({ ...STORED_LISTING_ROW, item_visible: true });
    const event = photoEvent("marketplace.listing.photo-replaced");
    const failing = vi.fn(async (_projectionKey: string): Promise<boolean> => {
      throw new Error("source pool unavailable");
    });

    await expect(apply(fake.db, event, { hasSourceProjectionApplied: failing })).rejects.toThrow(
      "source pool unavailable",
    );
    ageBy(event, LISTING_PHOTO_NOTIFICATION_WINDOW_MS);
    await apply(fake.db, event, { hasSourceProjectionApplied: failing });

    expect(failing).toHaveBeenCalledTimes(1);
    expect(fake.writes).toEqual([]);
  });

  it.each([true, false])(
    "drops the fact when the window passes during the Marketplace check (applied: %s)",
    async (applied) => {
      const fake = fakeDb({ ...STORED_LISTING_ROW, item_visible: true });
      const event = photoEvent("marketplace.listing.photos-added");
      ageBy(event, LISTING_PHOTO_NOTIFICATION_WINDOW_MS - 1);
      const slowCheck = vi.fn(async (_projectionKey: string) => {
        ageBy(event, LISTING_PHOTO_NOTIFICATION_WINDOW_MS + 1_000);
        return applied;
      });

      await apply(fake.db, event, { hasSourceProjectionApplied: slowCheck });

      expect(slowCheck).toHaveBeenCalledTimes(1);
      expect(fake.writes).toEqual([]);
    },
  );

  it("drops the fact when the window passes while the Listing's visibility is read", async () => {
    const fake = fakeDb({ ...STORED_LISTING_ROW, item_visible: true });
    const event = photoEvent("marketplace.listing.photos-added");
    ageBy(event, LISTING_PHOTO_NOTIFICATION_WINDOW_MS - 1);
    const slowDb: PgQueryable = {
      async query<Row>(sql: string, values?: readonly unknown[]) {
        const result = await fake.db.query<Row>(sql, values);
        if (sql.includes("FROM discovery_market_listings AS listing")) {
          ageBy(event, LISTING_PHOTO_NOTIFICATION_WINDOW_MS + 1_000);
        }
        return result;
      },
    };

    await apply(slowDb, event);

    expect(fake.reads).toHaveLength(1);
    expect(fake.writes).toEqual([]);
  });

  it.each([
    ["exactly the window old", LISTING_PHOTO_NOTIFICATION_WINDOW_MS],
    ["from a month ago, as a rebuild or a new subscription's first pass hands it over", 30 * 24 * 60 * 60_000],
  ])("records nothing for a fact %s, before reading or waiting", async (_label, ageMs) => {
    const fake = fakeDb({ ...STORED_LISTING_ROW, item_visible: true });
    const event = photoEvent("marketplace.listing.photos-added");
    const hasSourceProjectionApplied = sourceCheck(true);
    ageBy(event, ageMs);

    await apply(fake.db, event, { hasSourceProjectionApplied });

    expect(hasSourceProjectionApplied).not.toHaveBeenCalled();
    expect(fake.reads).toEqual([]);
    expect(fake.outboxInserts()).toEqual([]);
  });

  it("still notifies just inside the window", async () => {
    const fake = fakeDb({ ...STORED_LISTING_ROW, item_visible: true });
    const event = photoEvent("marketplace.listing.photos-added");
    ageBy(event, LISTING_PHOTO_NOTIFICATION_WINDOW_MS - 1);

    await apply(fake.db, event);

    expect(fake.outboxInserts()).toHaveLength(1);
  });

  it("treats an unreadable recorded time as old", async () => {
    const fake = fakeDb({ ...STORED_LISTING_ROW, item_visible: true });

    await apply(fake.db, photoEvent("marketplace.listing.photos-added", { recordedAt: "not a time" }));

    expect(fake.writes).toEqual([]);
  });

  it("uses five minutes for the window", () => {
    expect(LISTING_PHOTO_NOTIFICATION_WINDOW_MS).toBe(300_000);
  });

  it("refuses to invalidate without a way to check Marketplace", async () => {
    const fake = fakeDb({ ...STORED_LISTING_ROW, item_visible: true });

    await expect(apply(fake.db, photoEvent("marketplace.listing.photo-classified"), {})).rejects.toThrow(
      "needs its subscription's source projection check",
    );
    expect(fake.writes).toEqual([]);
  });

  it("carries only public keys and no broad or account topic", async () => {
    const fake = fakeDb({ ...STORED_LISTING_ROW, item_visible: true });

    await apply(fake.db, photoEvent("marketplace.listing.photos-added"));

    const serialized = JSON.stringify(fake.writes);
    for (const secret of [
      "acc_private_seller",
      "inv_private",
      "Back room",
      "pho_1",
      "public:market",
      "public-account:",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("writes no buyer-facing Discovery rows, only the realtime outbox and its decision", async () => {
    const fake = fakeDb({ ...STORED_LISTING_ROW, item_visible: true });

    await apply(fake.db, photoEvent("marketplace.listing.photos-added"));

    const tables = fake.writes.flatMap((write) => [
      ...write.sql.matchAll(/\b(?:INSERT INTO|UPDATE|DELETE FROM)\s+([a-z_]+)/g),
    ]);
    expect(tables.length).toBeGreaterThan(0);
    expect(
      tables
        .map((match) => match[1])
        .filter(
          (table) => !table!.startsWith("realtime_") && table !== "discovery_listing_photo_notification_decisions",
        ),
    ).toEqual([]);
  });

  it("emits nothing when a rebuild replays a fact it already notified, inside the window", async () => {
    const live = fakeDb({ ...STORED_LISTING_ROW, item_visible: true });
    const event = photoEvent("marketplace.listing.photos-added");
    await apply(live.db, event);
    expect(live.outboxInserts()).toHaveLength(1);

    const rebuild = fakeDb({ ...STORED_LISTING_ROW, item_visible: true }, live.ledger);
    const hasSourceProjectionApplied = sourceCheck(true);
    await apply(rebuild.db, structuredClone(event), { hasSourceProjectionApplied });

    expect(rebuild.writes).toEqual([]);
    expect(hasSourceProjectionApplied).not.toHaveBeenCalled();
  });

  it("emits nothing when a replay after publication meets a fact decided while the Listing was a draft", async () => {
    const draft = fakeDb(null);
    const event = photoEvent("marketplace.listing.photos-added");
    await apply(draft.db, event);
    expect(draft.outboxInserts()).toEqual([]);

    vi.setSystemTime(Date.parse(event.timing.recordedAt) + 60_000);
    const published = fakeDb({ ...STORED_LISTING_ROW, item_visible: true }, draft.ledger);
    await apply(published.db, structuredClone(event));

    expect(published.outboxInserts()).toEqual([]);
  });

  it("notifies once when a blocked-stream retry applies a fact whose first attempt failed", async () => {
    const fake = fakeDb({ ...STORED_LISTING_ROW, item_visible: true });
    const event = photoEvent("marketplace.listing.photo-replaced");
    const failing = vi.fn(async (_projectionKey: string): Promise<boolean> => {
      throw new Error("source pool unavailable");
    });

    await expect(apply(fake.db, event, { hasSourceProjectionApplied: failing })).rejects.toThrow(
      "source pool unavailable",
    );
    expect(fake.ledger.size).toBe(0);
    await apply(fake.db, event);
    await apply(fake.db, event);

    expect(fake.outboxInserts()).toHaveLength(1);
  });

  it("keys its patch apart from the market projection's listing patch", async () => {
    const fake = fakeDb({ ...STORED_LISTING_ROW, item_visible: true });

    await apply(fake.db, photoEvent("marketplace.listing.photos-added"));

    const [insert] = fake.outboxInserts();
    expect(insert?.projectionName).not.toBe("discovery-market-projection");
    expect(insert?.patchKey).not.toBe("listing:lst_1");
  });

  it("waits on the Marketplace projection that applies every photo fact itself", () => {
    const subscription = marketplaceContextManifest.eventSubscriptions.find(
      (candidate) =>
        candidate.sourceContextName === "marketplace" && candidate.projectionName === "marketplace-listing-projection",
    );

    expect(subscription).toBeDefined();
    expect(marketplaceListingPhotosCheckpointKey).toBe(createCheckpointKey(subscription!));
    expect(subscription!.eventTypes).toEqual(expect.arrayContaining([...MARKETPLACE_LISTING_PHOTO_EVENT_TYPES]));
  });

  it("runs in its own subscription filtered to the photo facts, owning only a ledger a reset keeps", () => {
    const subscriptions = discoveryContextManifest.eventSubscriptions.filter(
      (candidate) => candidate.projectionName === DISCOVERY_LISTING_PHOTO_PROJECTION,
    );
    expect(subscriptions).toEqual([
      expect.objectContaining({
        sourceContextName: "marketplace",
        filterToEventTypes: true,
        eventTypes: [...MARKETPLACE_LISTING_PHOTO_EVENT_TYPES],
      }),
    ]);

    const group = discoveryContextManifest.projectionGroups.find(
      (candidate) => candidate.projectionName === DISCOVERY_LISTING_PHOTO_PROJECTION,
    );
    expect(group).toMatchObject({
      sourceContextNames: ["marketplace"],
      ownedTables: ["discovery_listing_photo_notification_decisions"],
      requiredDuringBootstrap: false,
      // replay-only resets leave owned tables in place, so decisions survive a rebuild.
      resetStrategy: "replay-only",
    });
  });

  it("keeps photo facts out of the market projection, so waiting on one never holds its commercial changes", () => {
    const marketHandlers = buildDiscoveryMarketProjectionHandlers(fakeDb(null).db);
    const marketSubscriptions = discoveryContextManifest.eventSubscriptions.filter(
      (candidate) => candidate.projectionName === "discovery-market-projection",
    );

    for (const type of MARKETPLACE_LISTING_PHOTO_EVENT_TYPES) {
      expect(marketHandlers[type], type).toBeUndefined();
      for (const subscription of marketSubscriptions) {
        expect(subscription.eventTypes as readonly string[], subscription.subscriptionName).not.toContain(type);
      }
    }
  });
});
