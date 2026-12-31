import { createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { module as marketplaceModule } from "@chase-sets/marketplace";
import type { MarketplaceServices } from "@chase-sets/marketplace/server";
import type { Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { alike as runsAlike, begun, give } from "./channels-endings";
import * as sync from "./channels-manual";
import { listing, named } from "./channels-words";
import { align as alignChannels, byOwner, context } from "./channels-writes";
import { sides, type Side } from "./databases";
import * as held from "./identity-attempts";
import { ago, day } from "./times";
import { writesIn } from "./writes";

const market = "marketplace";
export const { align, stored, dies } = writesIn(market);
const services = (bench: Bench, side: Side): MarketplaceServices =>
  marketplaceModule.createServices(createProjectionAwarePool(bench.databases.on(side, market)), {});
export const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, market).query(sql, [...values]);
};

type Command = Parameters<MarketplaceServices["listings"]["commandHandler"]>[0]["command"];
export async function commanded(bench: Bench, side: Side, n: number, command: Command) {
  const streamId = `marketplace.listing-${listing(n)}`;
  const { rows } = await bench.databases.on(side, market).query<{
    version: number;
  }>("SELECT current_version::int AS version FROM event_store_streams WHERE stream_id = $1", [streamId]);
  const known = rows[0] ? { expectedVersion: rows[0].version } : {};
  return services(bench, side).listings.commandHandler({ streamId, ...known, command, context: byOwner });
}

const evidenceRequirements = {
  policyId: null,
  policyVersion: null,
  policyHash: "sha256:policy",
  evaluatedAt: ago(3 * day),
  requirementHash: "sha256:requirements",
  matchedRuleIds: [],
  explanationCodes: [],
  requirements: {
    minimumPhotoCount: 0,
    requiredSlots: [],
    sellerTrustRequirements: [],
    buyerAcknowledgment: "none",
  },
} as const;
export const feeLock = {
  unitCount: 1,
  terms: {
    marketplaceSalesFeePercentageBps: 500,
    marketplaceSalesFeeFixedAmount: "0.00",
    marketplaceSalesFeeCapAmount: "25.00",
    shippingAllowancePercentageBps: 500,
    termsScheduleId: "cts_standard",
    termsAgreementId: null,
    termsResolvedAt: ago(3 * day),
  },
  marketplaceSalesFeeUnitAmount: "1.00",
  sellerNetUnitAmount: "9.00",
  feeQuoteFingerprint: "fee",
};
const shipFromAddress = {
  name: "Seller",
  company: null,
  line1: "1 Main St",
  line2: null,
  city: "Chicago",
  state: "IL",
  postalCode: "60601",
  country: "US",
  phone: null,
  email: null,
};
const card = id("cat", 950);
const place = id("loc", 950);

const made = new WeakSet<Bench>();
/** Puts a listing on sale on both sides, of an item of its own that the seller has this many of, or of another's. */
export async function onSale(bench: Bench, n: number, stock: number, of = n) {
  const item = id("inv", 5_000 + of);
  if (!made.has(bench)) {
    made.add(bench);
    for (const side of sides)
      await insert(bench.databases.on(side, market), "marketplace_supply_locations", {
        storage_location_id: place,
        account_id: accounts.owner,
        name: "Shelf",
        ship_from_code: "CHI",
        ship_from_address: {},
        is_archived: false,
        updated_at: ago(3 * day),
      });
  }
  const product = { catalogItemId: card, productId: `${card}::`, selectedOptions: [] };
  for (const side of sides) {
    const db = bench.databases.on(side, market);
    if (of === n)
      await insert(db, "marketplace_supply_items", {
        item_id: item,
        account_id: accounts.owner,
        catalog_catalog_item_id: card,
        product_id: product.productId,
        selected_options: "[]",
        storage_location_id: place,
        total_quantity: stock,
        last_stream_version: 1,
        updated_at: ago(3 * day),
      });
    await commanded(bench, side, n, {
      type: "CreateListing",
      listingId: listing(n) as never,
      accountId: accounts.owner as never,
      inventoryItemId: item,
      catalogItemId: card as never,
      productId: product.productId as never,
      itemLanguageCode: "en",
      itemTitle: "Card",
      itemSubtitle: null,
      selectedOptions: [],
      productSummary: null,
      productMeasureSnapshot: {
        ...product,
        measureVersion: "v1",
        unitLengthInches: 3.5,
        unitWidthInches: 2.5,
        unitHeightInches: 0.01,
        unitWeightOunces: 0.1,
        physicalFlags: ["bendable"],
        stackBehavior: "stackable-thickness",
        source: "profile",
        confidence: "measured",
      },
      storageLocationName: "Shelf",
      shipFromCode: "CHI",
      shipFromAddress,
      priceAmount: "10.00",
      priceCurrencyCode: "USD",
      feeLock,
      quantityCap: 1,
      evidenceRequirements,
    });
    const { version } = await commanded(bench, side, n, {
      type: "PublishListing",
      publishedAt: ago(3 * day),
      readiness: {
        ready: true,
        requirementHash: evidenceRequirements.requirementHash,
        unmetCodes: [],
        coverage: { complete: true, unmetCodes: [], slots: [], activePhotoCount: 0, minimumPhotoCount: 0 },
      },
    });
    await insert(db, "marketplace_listing_pages", {
      listing_id: listing(n),
      account_id: accounts.owner,
      inventory_item_id: item,
      catalog_catalog_item_id: card,
      product_id: product.productId,
      price_amount: "10.00",
      price_currency_code: "USD",
      listing_stream_version: version,
      marketplace_sales_fee_unit_amount: "1.00",
      seller_net_unit_amount: "9.00",
      fee_quote_fingerprint: "fee",
      quantity_cap: 1,
      evidence_requirements: evidenceRequirements,
      status: "active",
      updated_at: ago(3 * day),
    });
  }
}

export type Run = Awaited<ReturnType<typeof begun>>;
/** What the run says it holds paused. */
export async function says(
  bench: Bench,
  of: Readonly<{ runId: string; connection: number; listings: readonly number[] }>,
  state = "engaged",
) {
  for (const side of sides)
    await insert(bench.databases.on(side, context), "channels_manual_sync_clamp_status", {
      run_id: of.runId,
      connection_id: named(of.connection),
      account_id: accounts.owner,
      run_revision: 1,
      state,
      requested_listing_count: of.listings.length,
      affected_listing_count: of.listings.length,
      updated_at: ago(day),
    });
}
/** A run whose listings are on sale here, and are paused while it goes on. */
export async function pausing(bench: Bench, stock = 3) {
  const of = await begun(bench);
  for (const n of of.listings) await onSale(bench, n, stock);
  await says(bench, of);
  await engage(bench, of, of.runId);
  return of;
}
export async function engage(bench: Bench, of: Run, runId: string) {
  for (const side of sides) {
    const input = {
      accountId: accounts.owner,
      connectionId: named(of.connection),
      runId,
      listingIds: of.listings.map(listing),
    };
    const { kind } = await services(bench, side).channelInboundClamp.engage(input, byOwner);
    bench.compare.note("listings that a run pauses", kind === "engaged" ? null : `are ${kind} on ${side}`);
  }
  await align(bench);
}

/** The order in which one transaction stores the events of a listing is its own. */
const sold = [
  ["marketplace_channel_inbound_clamps", "to_jsonb(row)", "run_id, listing_id"],
  ["event_store_streams", "to_jsonb(row)", "stream_id"],
  ["event_store_events", "to_jsonb(row) - 'global_position'", "stream_id, stream_version"],
] as const;
export async function alike(bench: Bench, when: string) {
  const { compare, databases } = bench;
  for (const [table, told, key] of sold)
    await compare.rows(
      `Marketplace's ${table}, ${when}`,
      (side: Side) => databases.on(side, market),
      `SELECT (${told})::text AS row FROM ${table} row ORDER BY ${key}`,
    );
  await compare.rows(
    `what a run holds, ${when}`,
    (side: Side) => databases.on(side, context),
    "SELECT to_jsonb(row)::text AS row FROM channels_manual_sync_clamp_status row ORDER BY run_id",
  );
  await runsAlike(bench, when);
}
/** The run says so, and holds this many. One that is in the way of others may be left for a person to look at. */
export async function holds(bench: Bench, name: string, of: Run, state: string, paused: number, isInTheWay = false) {
  const { rows } = await bench.databases
    .on("native", context)
    .query<{ state: string }>("SELECT state FROM channels_manual_sync_clamp_status WHERE run_id = $1", [of.runId]);
  bench.compare.note(
    name,
    rows[0]?.state === state || (isInTheWay && rows[0]?.state === "recovery") ? null : `is ${rows[0]?.state}`,
  );
  const { rows: clamps } = await bench.databases.on("native", market).query<{
    count: string;
  }>("SELECT count(*) FROM marketplace_channel_inbound_clamps WHERE run_id = $1 AND state <> ALL($2)", [of.runId, isInTheWay ? ["released", "recovery"] : ["released"]]);
  bench.compare.note(name, Number(clamps[0]!.count) === paused ? null : `holds ${clamps[0]!.count}`);
}
/**
 * Makes one of which request stored what. Where a host dies, or its database fails, each side goes on with another
 * request at another place, so neither the trace nor the position of an event is the same.
 */
export async function forgets(bench: Bench, of: Run) {
  const run = `channels.tcgplayer-sync-run-${of.runId}`;
  const [typescript, native] = sides.map((side) => bench.databases.on(side, context));
  for (const side of sides) {
    await bench.databases.on(side, market).query(
      `UPDATE event_store_events SET trace_id = NULL, span_id = NULL WHERE span_id IN
         (SELECT span_id FROM event_store_events WHERE stream_id = ANY($1))`,
      [of.listings.map((n) => `marketplace.listing-${listing(n)}`)],
    );
    await bench.databases
      .on(side, context)
      .query("UPDATE event_store_events SET trace_id = NULL, span_id = NULL WHERE stream_id = $1", [run]);
  }
  const { rows } = await typescript!.query<{
    version: string;
    place: string;
  }>("SELECT stream_version AS version, global_position AS place FROM event_store_events WHERE stream_id = $1", [run]);
  for (const { version, place } of rows)
    await native!.query(
      "UPDATE event_store_events SET global_position = $3 WHERE stream_id = $1 AND stream_version = $2",
      [run, version, place],
    );
}
export const settle = async (bench: Bench) => {
  await align(bench);
  await alignChannels(bench);
};

/** The requirements of a listing and its item's stock are told in an order of each side's own when it goes back. */
export const counts = true;

/** An ended run puts its listings back on sale, and what cannot be is still held. */
export async function offered(bench: Bench) {
  await sync.seeded(bench);
  const { compare } = bench;
  for (const [name, how, door] of [
    ["listings of a released run", "release", "front"],
    ["listings of a refused file", "validation-cancelled", "front"],
    ["listings of a run the other host releases", "release", "back"],
  ] as const) {
    const of = await pausing(bench);
    await compare.same(name, 200, give(bench, of, how), { door, counts });
    await settle(bench);
    await holds(bench, name, of, "released", 0);
    await alike(bench, name);
  }

  const none = await pausing(bench, 0);
  await compare.same("listings that are sold out", 200, give(bench, none, "release"), { counts });
  // Nobody has said that they were sold, so they wait for units.
  await holds(bench, "listings that are sold out", none, "engaged", 3);

  const shared = await pausing(bench);
  await engage(bench, shared, "another run");
  await compare.same("listings that another run holds too", 200, give(bench, shared, "release"), { counts });
  await holds(bench, "listings that another run holds too", shared, "released", 0);

  const seller = await pausing(bench);
  for (const side of sides)
    await commanded(bench, side, seller.listings[0]!, { type: "PauseListing", reason: "seller" });
  await compare.same("a listing the seller paused", 200, give(bench, seller, "release"), { counts });

  const unread = await pausing(bench);
  const damaged = `marketplace.listing-${listing(unread.listings[1]!)}`;
  await everywhere(bench, "UPDATE event_store_events SET payload = '{}' WHERE stream_id = $1 AND stream_version = 1", [
    damaged,
  ]);
  await compare.same("a listing nobody can read", 200, give(bench, unread, "release"), { counts });
  await holds(bench, "a listing nobody can read", unread, "engaged", 1);

  // Nothing was paused for it, whatever Marketplace says.
  const silent = await begun(bench);
  await compare.same("a run that paused nothing", 200, give(bench, silent, "release"));
  const nobodys = await begun(bench);
  await says(bench, nobodys);
  await compare.same("listings that Marketplace does not have", 200, give(bench, nobodys, "release"));
  await settle(bench);
  await alike(bench, "after every run that held some");
}

/** Marketplace fails, waits or loses its answer: the run has ended all the same. */
export async function failures(bench: Bench) {
  await sync.seeded(bench);
  const { compare } = bench;
  const table = "marketplace_channel_inbound_clamps";
  const released = { table, on: `BEFORE UPDATE ON ${table}`, when: "NEW.state = 'released'" };
  const failed = await pausing(bench);
  await dies(bench, ["a listing that is put back", released, true], give(bench, failed, "release"), 200);
  await alignChannels(bench);
  await holds(bench, "listings of a host that died", failed, "engaged", 3);
  // The seller asks for them again, and has what the other side gave at once.
  const again = bench.at(sync.path(failed.connection, "resume-listings"), "owner", { method: "POST" });
  await compare.alone("listings after a host that died", "native", again, "front", 200);
  await settle(bench);
  await holds(bench, "listings after a host that died", failed, "released", 0);
  await forgets(bench, failed);

  const waits = await pausing(bench);
  const lock = (client: PgPoolClient) =>
    client.query(`SELECT FROM ${table} WHERE run_id = $1 FOR UPDATE`, [waits.runId]);
  await held.blocking(
    bench,
    lock,
    async (release) => {
      const answered = compare.same("listings that wait", 200, give(bench, waits, "release"), { counts });
      await held.waiting(bench, market);
      await release();
      await answered;
    },
    market,
  );
  await settle(bench);
  await holds(bench, "listings that wait", waits, "released", 0);

  await bench.restart({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" });
  const before = await stored(bench);
  const of = await pausing(bench);
  await compare.same("listings with one connection", 200, give(bench, of, "release"), { counts });
  compare.note("listings with one connection", (await stored(bench)) > before ? null : "are not put back");
  await holds(bench, "listings with one connection", of, "released", 0);
  await bench.restart();
  await settle(bench);
}
