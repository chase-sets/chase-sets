import { afterEach, describe, expect, it, vi } from "vitest";
import { createCheckpointKey } from "@chase-sets/bounded-context-runtime";
import { isTransientProjectionError, type ProjectorHandlerContext } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import marketplaceContextManifest from "@chase-sets/marketplace/context" with { type: "json" };
import discoveryContextManifest from "../../context.json" with { type: "json" };
import {
  LISTING_PHOTO_INVALIDATION_WAIT_MS,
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

function photoEvent(type: string, overrides: { id?: string; globalPosition?: string; recordedAt?: string } = {}) {
  const recordedAt = overrides.recordedAt ?? "2026-12-16T08:00:00.000Z";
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
  const handler = buildDiscoveryMarketProjectionHandlers(db)[event.type];
  expect(handler, `discovery-market-projection handles ${event.type}`).toBeTypeOf("function");
  await handler!(event, { ...context, db });
}

describe("Discovery listing photo invalidation", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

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
          projectionName: "discovery-market-projection",
          patchKey: "listing:lst_1",
          topics: ["item:cat_1", "listing:lst_1"],
          payload: {
            kind: "projection.patch",
            context: "discovery",
            projection: "discovery-market-projection",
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
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse(event.timing.recordedAt) + LISTING_PHOTO_INVALIDATION_WAIT_MS - 1);

    const waiting = apply(fake.db, event, { hasSourceProjectionApplied: sourceCheck(false) });

    await expect(waiting).rejects.toThrow(
      "marketplace-listing-projection has not applied marketplace.listing.photo-replaced evt_photo yet.",
    );
    await waiting.catch((error: unknown) => expect(isTransientProjectionError(error)).toBe(true));
    expect(fake.writes).toEqual([]);

    await apply(fake.db, event, { hasSourceProjectionApplied: sourceCheck(true) });
    expect(fake.outboxInserts()).toHaveLength(1);
  });

  it("stops waiting and emits nothing once Marketplace has not applied the event within the wait", async () => {
    const fake = fakeDb({ ...STORED_LISTING_ROW, item_visible: true });
    const event = photoEvent("marketplace.listing.photo-removed");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse(event.timing.recordedAt) + LISTING_PHOTO_INVALIDATION_WAIT_MS);

    await apply(fake.db, event, { hasSourceProjectionApplied: sourceCheck(false) });

    expect(fake.writes).toEqual([]);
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

  it("records a replay under the same outbox key and recorded time, so it adds nothing new", async () => {
    const live = fakeDb({ ...STORED_LISTING_ROW, item_visible: true });
    const replay = fakeDb({ ...STORED_LISTING_ROW, item_visible: true });
    const event = photoEvent("marketplace.listing.photos-added", { recordedAt: "2026-10-01T00:00:00.000Z" });

    await apply(live.db, event);
    await apply(replay.db, structuredClone(event));

    expect(replay.outboxInserts()).toEqual(live.outboxInserts());
    expect(replay.outboxInserts()[0]?.recordedAt).toBe("2026-10-01T00:00:00.000Z");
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

  it("subscribes the market projection to every photo fact", () => {
    const subscription = discoveryContextManifest.eventSubscriptions.find(
      (candidate) =>
        candidate.sourceContextName === "marketplace" && candidate.projectionName === "discovery-market-projection",
    );

    expect(subscription?.eventTypes).toEqual(expect.arrayContaining([...MARKETPLACE_LISTING_PHOTO_EVENT_TYPES]));
  });
});
