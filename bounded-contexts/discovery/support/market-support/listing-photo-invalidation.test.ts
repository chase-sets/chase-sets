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

function fakeDb(listing: Readonly<Record<string, unknown>> | null) {
  const writes: Write[] = [];
  const reads: string[] = [];
  const db: PgQueryable = {
    async query<Row>(sql: string, values: readonly unknown[] = []) {
      if (/^\s*SELECT/.test(sql) && sql.includes("FROM discovery_market_listings AS listing")) {
        reads.push(sql);
        return { rows: (listing ? [listing] : []) as Row[] };
      }
      writes.push({ sql, values });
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
  return { db, writes, reads, outboxInserts };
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

function sourceCheck(applied: boolean) {
  return vi.fn(async (_projectionKey: string) => applied);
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

  it("emits nothing and does not wait on Marketplace for a Listing buyers cannot open", async () => {
    const fake = fakeDb(null);
    const hasSourceProjectionApplied = sourceCheck(false);

    await apply(fake.db, photoEvent("marketplace.listing.photo-removed"), { hasSourceProjectionApplied });

    expect(fake.reads).toHaveLength(1);
    expect(fake.writes).toEqual([]);
    expect(hasSourceProjectionApplied).not.toHaveBeenCalled();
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

  it("writes no Discovery rows, only the realtime outbox", async () => {
    const fake = fakeDb({ ...STORED_LISTING_ROW, item_visible: true });

    await apply(fake.db, photoEvent("marketplace.listing.photos-added"));

    const tables = fake.writes.flatMap((write) => [
      ...write.sql.matchAll(/\b(?:INSERT INTO|UPDATE|DELETE FROM)\s+([a-z_]+)/g),
    ]);
    expect(tables.length).toBeGreaterThan(0);
    expect(tables.map((match) => match[1]).filter((table) => !table!.startsWith("realtime_"))).toEqual([]);
  });

  it("records a replay inside the window under the same outbox key and recorded time", async () => {
    const live = fakeDb({ ...STORED_LISTING_ROW, item_visible: true });
    const replay = fakeDb({ ...STORED_LISTING_ROW, item_visible: true });
    const event = photoEvent("marketplace.listing.photos-added");

    await apply(live.db, event);
    await apply(replay.db, structuredClone(event));

    expect(replay.outboxInserts()).toEqual(live.outboxInserts());
    expect(replay.outboxInserts()[0]?.recordedAt).toBe(RECORDED_AT);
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

  it("runs in its own side-effect-only subscription filtered to the photo facts", () => {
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
      ownedTables: [],
      sideEffectOnly: true,
      requiredDuringBootstrap: false,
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
