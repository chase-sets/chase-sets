import { createHash } from "node:crypto";
import { assertPgCommitted, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { chunkItems } from "@chase-sets/platform-runtime/bulk-append-lane";
import { isStoreConflict } from "../../../support/request-support/store-conflict";
import type { MarketplaceListingServices } from "../../listings/api/runtime";
import {
  MARKETPLACE_CHANNEL_INBOUND_CLAMP_MAX_LISTINGS,
  MARKETPLACE_CHANNEL_INBOUND_CLAMP_PAGE_SIZE,
  MarketplaceChannelInboundClampError,
  type MarketplaceChannelInboundClampInput,
  type MarketplaceChannelInboundClampPort,
  type MarketplaceChannelInboundClampRecoveryResult,
  type MarketplaceChannelInboundClampResult,
} from "../domain/contracts";

/** A Listing of an item in the run, with what the clamp's own records say about its current version. */
type ItemListing = Readonly<{
  listingId: string;
  inventoryItemId: string;
  streamVersion: number;
  updatedAt: string;
  clampState: "pending" | "engaged" | "recovery" | null;
  observedStreamVersion: number | null;
  pausedStreamVersion: number | null;
  sharedObservedStreamVersion: number | null;
  sharedPausedStreamVersion: number | null;
  /** The newest version at which another run paused it, or may have, and whether every run that did let it go. */
  elsewherePausedStreamVersion: number | null;
  elsewhereReleased: boolean;
}>;

const LISTING_STREAM_PREFIX = "marketplace.listing-";
/** How many Listing streams are read at once. */
const STREAM_READ_BATCH_SIZE = 25;

/** The clamp writes only through keyed Listing commands and decides only from complete Listing streams. */
export type MarketplaceChannelInboundClampListings = Pick<
  MarketplaceListingServices,
  "pauseListing" | "publishListing" | "readAuthoritativeListing" | "readInboundDarkPause" | "endInboundDarkPause"
>;

/**
 * One deterministic Listing attempt per run observation: the pause binds to the version the run observed and
 * the release binds to the version the run paused at, so resume replays the first receipt instead of writing.
 */
export function channelInboundClampAttemptKey(
  kind: "pause" | "release",
  input: Pick<MarketplaceChannelInboundClampInput, "accountId" | "connectionId" | "runId">,
  listingId: string,
  streamVersion: number,
): string {
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        "channel-inbound-clamp",
        kind,
        input.accountId,
        input.connectionId,
        input.runId,
        listingId,
        streamVersion,
      ]),
    )
    .digest("hex")
    .slice(0, 48);
  return `channel_clamp_${kind}_${digest}`;
}

export function createMarketplaceChannelInboundClampRuntime(
  db: PgTransactionalPool,
  listings: MarketplaceChannelInboundClampListings,
): MarketplaceChannelInboundClampPort {
  return {
    engage: async (input, context) => engage(db, listings, input, context),
    recover: async (input, context) => recover(db, listings, input, context),
  };
}

async function engage(
  pool: PgTransactionalPool,
  listings: MarketplaceChannelInboundClampListings,
  input: MarketplaceChannelInboundClampInput,
  context: EventStoreContext,
): Promise<MarketplaceChannelInboundClampResult> {
  validateInput(input);
  await settlePendingElsewhere(pool, listings, input, context);
  await followHeldPauses(pool, listings, input);
  const { candidates, unsettledListingIds, offSaleVersions } = await readCandidates(pool, listings, input);
  let clampedListingCount = 0;
  const recoveryListingIds = new Set<string>(unsettledListingIds);

  for (const candidate of candidates) {
    if (candidate.clampState === "recovery") {
      recoveryListingIds.add(candidate.listingId);
      continue;
    }
    if (candidate.clampState === "engaged") {
      const ownership = await heldByClamp(
        listings,
        input.accountId,
        candidate.listingId,
        candidate.pausedStreamVersion,
      );
      if (ownership === "held") {
        clampedListingCount += 1;
      } else {
        // A release may already have committed without its response. Recovery must replay that saved attempt
        // before deciding whether a changed stream is foreign; do not retire its engaged ownership here.
        recoveryListingIds.add(candidate.listingId);
      }
      continue;
    }

    if (candidate.clampState === "pending") {
      // Resume re-drives the same deterministic pause: a committed pause replays its receipt with zero appends,
      // an uncommitted one appends at the observed version, and any other writer's change conflicts.
      const observedVersion = candidate.observedStreamVersion ?? candidate.streamVersion;
      if (await pausePending(pool, listings, input, candidate.listingId, observedVersion, context)) {
        clampedListingCount += 1;
      } else {
        recoveryListingIds.add(candidate.listingId);
      }
      continue;
    }

    if (candidate.sharedObservedStreamVersion !== null && candidate.sharedPausedStreamVersion !== null) {
      if (
        (await heldByClamp(listings, input.accountId, candidate.listingId, candidate.sharedPausedStreamVersion)) ===
          "held" &&
        (await insertSharedEngagedClamp(pool, input, candidate))
      ) {
        clampedListingCount += 1;
      } else {
        recoveryListingIds.add(candidate.listingId);
      }
      continue;
    }

    if (
      (await insertPendingClamp(pool, input, candidate)) &&
      (await pausePending(pool, listings, input, candidate.listingId, candidate.streamVersion, context))
    ) {
      clampedListingCount += 1;
    } else {
      recoveryListingIds.add(candidate.listingId);
    }
  }

  // An Order may have taken units from a Listing since it was paused.
  await followHeldPauses(pool, listings, input);
  const recoveryListingCount = Math.max(
    recoveryListingIds.size,
    await countUnownedListings(pool, listings, input, offSaleVersions),
  );
  return {
    kind: recoveryListingCount === 0 ? "engaged" : "recovery",
    requestedListingCount: input.listingIds.length,
    affectedListingCount: candidates.length + unsettledListingIds.length,
    clampedListingCount,
    recoveryListingCount,
  };
}

/**
 * Another run may have paused a Listing of these items without recording it: its row is still pending, and it puts the
 * Listing back on sale when it ends. Its own receipt says whether the pause landed. If it did, the row becomes engaged
 * and this run can share it. The stream is past the version that run observed, so asking again pauses nothing.
 */
async function settlePendingElsewhere(
  pool: PgQueryable,
  listings: MarketplaceChannelInboundClampListings,
  input: MarketplaceChannelInboundClampInput,
  context: EventStoreContext,
) {
  const pending = await pool.query<{
    connection_id: string;
    run_id: string;
    listing_id: string;
    observed_stream_version: string | number;
  }>(
    `SELECT other.connection_id,other.run_id,other.listing_id,other.observed_stream_version
       FROM marketplace_channel_inbound_clamps AS other
       JOIN event_store_streams AS stream ON stream.stream_id='${LISTING_STREAM_PREFIX}' || other.listing_id
      WHERE other.account_id=$1 AND other.state='pending' AND other.observed_stream_version<stream.current_version
        AND NOT (other.connection_id=$3 AND other.run_id=$4)
        AND other.inventory_item_id IN (
          SELECT payload->>'inventoryItemId' FROM event_store_events
           WHERE event_type='marketplace.listing.created' AND payload->>'accountId'=$1 AND stream_id = ANY($2::text[])
        )
      ORDER BY other.listing_id,other.connection_id,other.run_id`,
    [
      input.accountId,
      input.listingIds.map((listingId) => `${LISTING_STREAM_PREFIX}${listingId}`),
      input.connectionId,
      input.runId,
    ],
  );
  for (const row of pending.rows) {
    const owner = { ...input, connectionId: row.connection_id, runId: row.run_id };
    await pausePending(pool, listings, owner, row.listing_id, toPositiveInteger(row.observed_stream_version), context);
  }
}

/**
 * Pauses the Listing of a pending row and reports whether this run now holds it. When the Listing changed first, the
 * row is let go, so the next try reads the Listing again and pauses it at its new version, if it is still on sale.
 */
async function pausePending(
  pool: PgQueryable,
  listings: MarketplaceChannelInboundClampListings,
  input: MarketplaceChannelInboundClampInput,
  listingId: string,
  observedVersion: number,
  context: EventStoreContext,
): Promise<boolean> {
  let conflicted = false;
  const watched: MarketplaceChannelInboundClampListings = {
    ...listings,
    pauseListing: async ({ idempotencyKey, ...params }, eventContext) => {
      try {
        return await listings.pauseListing({ ...params, idempotencyKey }, eventContext);
      } catch (error) {
        conflicted = isStoreConflict(error);
        throw error;
      }
    },
  };
  let pause = await pauseOnce(watched, input, listingId, observedVersion, context);
  if (conflicted) {
    // The same attempt from another request may have paused it a moment ago. Asked again once the stream is past the
    // observed version, a second conflict proves that this attempt neither paused the Listing nor ever can.
    const sale = await readSale(listings, input.accountId, listingId);
    const moved = sale.kind !== "unreadable" && sale.version > observedVersion;
    conflicted = false;
    pause = moved ? await pauseOnce(watched, input, listingId, observedVersion, context) : { kind: "unknown" };
    if (conflicted) {
      await deletePendingClamp(pool, input, listingId, observedVersion);
      return false;
    }
  }
  if (pause.kind === "paused")
    return (await markPendingEngaged(pool, input, listingId, observedVersion, pause.version)) === 1;
  if (pause.kind === "unsafe") await markRecovery(pool, input, listingId, observedVersion);
  return false;
}

/** A recovery may have released the attempt while its pause was still on the way. A pause that landed is owned again. */
async function markPendingEngaged(
  pool: PgQueryable,
  input: MarketplaceChannelInboundClampInput,
  listingId: string,
  observedVersion: number,
  pausedVersion: number,
) {
  const updated = await pool.query(
    `UPDATE marketplace_channel_inbound_clamps
        SET state='engaged', paused_stream_version=$5, updated_at=now()
      WHERE account_id=$1 AND connection_id=$2 AND run_id=$3 AND listing_id=$4
        AND state IN ('pending','released') AND observed_stream_version=$6`,
    [input.accountId, input.connectionId, input.runId, listingId, pausedVersion, observedVersion],
  );
  return updated.rowCount ?? 0;
}

/**
 * Pauses at exactly the observed version under the run's deterministic attempt, then confirms from the complete
 * stream that the run's pause is the current fact. Unresolved reads retain the saved attempt for retry.
 */
async function pauseOnce(
  listings: MarketplaceChannelInboundClampListings,
  input: MarketplaceChannelInboundClampInput,
  listingId: string,
  observedVersion: number,
  context: EventStoreContext,
): Promise<Readonly<{ kind: "paused"; version: number }> | Readonly<{ kind: "unsafe" | "unknown" }>> {
  try {
    const result = await listings.pauseListing(
      {
        accountId: input.accountId,
        listingId,
        reason: "channel-inbound-dark",
        expectedVersion: observedVersion,
        idempotencyKey: channelInboundClampAttemptKey("pause", input, listingId, observedVersion),
      },
      context,
    );
    if (result.version !== observedVersion + 1) return { kind: "unsafe" };
    const ownership = await heldByClamp(listings, input.accountId, listingId, result.version);
    return ownership === "held" ? { kind: "paused", version: result.version } : { kind: ownership };
  } catch (error) {
    return { kind: definiteRefusal(error) ? "unsafe" : "unknown" };
  }
}

function definiteRefusal(error: unknown): boolean {
  const failure = error as { code?: unknown; historyDisposition?: unknown } | null;
  return (
    isStoreConflict(error) ||
    failure?.code === "attempt_conflict" ||
    failure?.code === "invalid_attempt" ||
    failure?.historyDisposition === "unsafe"
  );
}

/**
 * Ownership is confirmed only by the complete stream; an unreadable stream is not a foreign transition. Orders move
 * a paused Listing's version, so the pause made at `version` may stand at a later one.
 */
async function heldByClamp(
  listings: MarketplaceChannelInboundClampListings,
  accountId: string,
  listingId: string,
  version: number | null,
): Promise<"held" | "unsafe" | "unknown"> {
  if (version === null) return "unsafe";
  try {
    const pause = await listings.readInboundDarkPause({ accountId, listingId });
    return standsFrom(pause, version) ? "held" : "unsafe";
  } catch (error) {
    return definiteRefusal(error) ? "unsafe" : "unknown";
  }
}

type InboundDarkPause = Awaited<ReturnType<MarketplaceChannelInboundClampListings["readInboundDarkPause"]>>;

function standsFrom(pause: InboundDarkPause, version: number): boolean {
  return pause !== null && pause.since !== null && pause.since <= version && version <= pause.version;
}

function standsLater(pause: InboundDarkPause, version: number): boolean {
  return pause !== null && pause.version > version && (pause.soldOut || standsFrom(pause, version));
}

/** Null when the stream can't be read: the Listing is then settled at the version the run recorded. */
async function readPause(listings: MarketplaceChannelInboundClampListings, accountId: string, listingId: string) {
  try {
    return await listings.readInboundDarkPause({ accountId, listingId });
  } catch {
    return null;
  }
}

/** Every run that holds the pause holds it at the Listing's version, which Orders move while it is paused. */
async function followPause(pool: PgQueryable, accountId: string, listingId: string, pause: InboundDarkPause) {
  if (pause === null || pause.since === null) return;
  await pool.query(
    `UPDATE marketplace_channel_inbound_clamps
        SET paused_stream_version=$4, updated_at=now()
      WHERE account_id=$1 AND listing_id=$2 AND state='engaged'
        AND paused_stream_version>=$3 AND paused_stream_version<$4`,
    [accountId, listingId, pause.since, pause.version],
  );
}

/** The same for each held Listing of the requested items that moved. */
async function followHeldPauses(
  pool: PgQueryable,
  listings: MarketplaceChannelInboundClampListings,
  input: MarketplaceChannelInboundClampInput,
) {
  const moved = await pool.query<{ listing_id: string }>(
    `SELECT DISTINCT clamp.listing_id
       FROM marketplace_channel_inbound_clamps AS clamp
       JOIN event_store_streams AS stream ON stream.stream_id='marketplace.listing-' || clamp.listing_id
      WHERE clamp.account_id=$1 AND clamp.state='engaged' AND clamp.paused_stream_version<stream.current_version
        AND clamp.inventory_item_id IN (
          SELECT payload->>'inventoryItemId' FROM event_store_events
           WHERE event_type='marketplace.listing.created' AND payload->>'accountId'=$1 AND stream_id = ANY($2::text[])
        )
      ORDER BY clamp.listing_id`,
    [input.accountId, input.listingIds.map((listingId) => `${LISTING_STREAM_PREFIX}${listingId}`)],
  );
  for (const { listing_id } of moved.rows)
    await followPause(pool, input.accountId, listing_id, await readPause(listings, input.accountId, listing_id));
}

/** A withdrawn Listing never goes on sale again. Only a Listing whose pause ended can be one. */
async function isWithdrawn(
  listings: MarketplaceChannelInboundClampListings,
  accountId: string,
  listingId: string,
  pause: NonNullable<InboundDarkPause>,
): Promise<boolean> {
  if (pause.since !== null) return false;
  try {
    const listing = await listings.readAuthoritativeListing({ accountId, listingId });
    return listing.kind === "present" && listing.state.status === "withdrawn";
  } catch {
    return false;
  }
}

/**
 * A sold-out or withdrawn Listing has nothing to put back on sale, so the run lets it go. The last run also ends the
 * pause of a sold-out one, which goes on sale when it has units again unless something else keeps it off.
 */
async function letGo(
  pool: PgQueryable,
  listings: MarketplaceChannelInboundClampListings,
  input: MarketplaceChannelInboundClampInput,
  listingId: string,
  pause: NonNullable<InboundDarkPause>,
  context: EventStoreContext,
): Promise<Readonly<{ released: number; retained: number }>> {
  let retained = false;
  if (pause.since !== null) {
    const others = await pool.query(
      `SELECT 1 FROM marketplace_channel_inbound_clamps
        WHERE account_id=$1 AND listing_id=$2 AND state IN ('pending','engaged')
          AND NOT (connection_id=$3 AND run_id=$4)
        LIMIT 1`,
      [input.accountId, listingId, input.connectionId, input.runId],
    );
    retained = others.rows.length > 0;
    if (!retained) await listings.endInboundDarkPause({ listingId, expectedVersion: pause.version }, context);
  }
  const result = await pool.query(
    `UPDATE marketplace_channel_inbound_clamps
        SET state='released', paused_stream_version=NULL, updated_at=now()
      WHERE account_id=$1 AND connection_id=$2 AND run_id=$3 AND listing_id=$4 AND state IN ('pending','engaged')`,
    [input.accountId, input.connectionId, input.runId, listingId],
  );
  const released = result.rowCount ?? 0;
  return { released, retained: retained ? released : 0 };
}

async function recover(
  pool: PgTransactionalPool,
  listings: MarketplaceChannelInboundClampListings,
  input: MarketplaceChannelInboundClampInput,
  context: EventStoreContext,
): Promise<MarketplaceChannelInboundClampRecoveryResult> {
  validateInput(input);
  await assertRequestedListings(pool, input);
  const rows = await pool.query<{
    listing_id: string;
    observed_stream_version: string | number;
    paused_stream_version: string | number | null;
  }>(
    `SELECT listing_id,observed_stream_version,paused_stream_version
       FROM marketplace_channel_inbound_clamps
      WHERE account_id=$1 AND connection_id=$2 AND run_id=$3 AND state IN ('pending','engaged')
      ORDER BY listing_id`,
    [input.accountId, input.connectionId, input.runId],
  );
  let releasedListingCount = 0;
  let retainedListingCount = 0;
  let recoveryListingCount = 0;

  for (const row of rows.rows) {
    const pause = await readPause(listings, input.accountId, row.listing_id);
    if (pause && (pause.soldOut || (await isWithdrawn(listings, input.accountId, row.listing_id, pause)))) {
      try {
        const { released, retained } = await letGo(pool, listings, input, row.listing_id, pause, context);
        releasedListingCount += released;
        retainedListingCount += retained;
      } catch {
        // The Listing moved, or the answer was lost. The run still holds it and tries again.
        recoveryListingCount += 1;
      }
      continue;
    }
    const recordedVersion =
      row.paused_stream_version === null
        ? await settlePending(
            pool,
            listings,
            input,
            row.listing_id,
            toPositiveInteger(row.observed_stream_version),
            context,
          )
        : toPositiveInteger(row.paused_stream_version);
    if (typeof recordedVersion === "string") {
      if (recordedVersion === "unknown") recoveryListingCount += 1;
      continue;
    }
    await followPause(pool, input.accountId, row.listing_id, pause);
    const pausedVersion = pause !== null && standsFrom(pause, recordedVersion) ? pause.version : recordedVersion;
    const otherOwners = await pool.query(
      `SELECT 1
         FROM marketplace_channel_inbound_clamps AS owner
         JOIN event_store_streams AS stream
           ON stream.stream_id='marketplace.listing-' || owner.listing_id
        WHERE owner.account_id=$1 AND owner.listing_id=$2 AND owner.state='engaged'
          AND owner.paused_stream_version=stream.current_version
          AND NOT (owner.connection_id=$3 AND owner.run_id=$4)
        LIMIT 1`,
      [input.accountId, row.listing_id, input.connectionId, input.runId],
    );
    if (otherOwners.rows.length > 0) {
      const ownership = await heldByClamp(listings, input.accountId, row.listing_id, pausedVersion);
      if (ownership !== "held") {
        if (ownership === "unsafe") await markRecovery(pool, input, row.listing_id, pausedVersion);
        recoveryListingCount += 1;
        continue;
      }
      const released = await releaseOwnership(pool, input, row.listing_id, pausedVersion);
      releasedListingCount += released;
      retainedListingCount += released;
      continue;
    }
    try {
      // The release publishes at the paused version under the run's deterministic attempt: a resumed recovery
      // whose publication already committed replays that receipt, and any other writer's change conflicts.
      await listings.publishListing(
        {
          accountId: input.accountId,
          listingId: row.listing_id,
          expectedVersion: pausedVersion,
          idempotencyKey: channelInboundClampAttemptKey("release", input, row.listing_id, pausedVersion),
        },
        context,
      );
      releasedListingCount += await releaseOwnership(pool, input, row.listing_id, pausedVersion);
    } catch (error) {
      // An Order that took units meanwhile leaves the pause standing, so the run keeps it and tries again.
      if (
        definiteRefusal(error) &&
        !standsLater(await readPause(listings, input.accountId, row.listing_id), pausedVersion)
      )
        await markRecovery(pool, input, row.listing_id, pausedVersion);
      recoveryListingCount += 1;
    }
  }

  const unresolved = await pool.query<{ unresolved: string | number; held: string | number }>(
    `SELECT count(*) AS unresolved, count(*) FILTER (WHERE state IN ('pending','engaged')) AS held
       FROM marketplace_channel_inbound_clamps
      WHERE account_id=$1 AND connection_id=$2 AND run_id=$3 AND state<>'released'`,
    [input.accountId, input.connectionId, input.runId],
  );
  recoveryListingCount = Math.max(recoveryListingCount, toNonNegativeInteger(unresolved.rows[0]?.unresolved));
  return {
    kind: recoveryListingCount === 0 ? "released" : "recovery",
    examinedListingCount: rows.rows.length,
    releasedListingCount,
    retainedListingCount,
    recoveryListingCount,
    heldListingCount: toNonNegativeInteger(unresolved.rows[0]?.held),
  };
}

/**
 * A pause whose outcome was never recorded either landed as the run's own next version, and is then owned like any
 * other, or did not, and leaves nothing to put back.
 */
async function settlePending(
  pool: PgQueryable,
  listings: MarketplaceChannelInboundClampListings,
  input: MarketplaceChannelInboundClampInput,
  listingId: string,
  observedVersion: number,
  context: EventStoreContext,
): Promise<number | "none" | "unknown"> {
  const ownership = await heldByClamp(listings, input.accountId, listingId, observedVersion + 1);
  if (ownership === "unknown") return "unknown";
  if (ownership === "held") {
    // Another writer's dark pause looks the same, so only the run's own receipt proves this one. The stream is
    // already past the observed version, so asking again cannot pause anything.
    const pause = await pauseOnce(listings, input, listingId, observedVersion, context);
    if (pause.kind === "unknown") return "unknown";
    if (pause.kind === "paused") {
      const engaged = await markPendingEngaged(pool, input, listingId, observedVersion, pause.version);
      return engaged === 1 ? pause.version : "unknown";
    }
  }
  await pool.query(
    `UPDATE marketplace_channel_inbound_clamps SET state='released', updated_at=now()
      WHERE account_id=$1 AND connection_id=$2 AND run_id=$3 AND listing_id=$4
        AND state='pending' AND observed_stream_version=$5`,
    [input.accountId, input.connectionId, input.runId, listingId, observedVersion],
  );
  return "none";
}

async function readCandidates(
  pool: PgTransactionalPool,
  listings: MarketplaceChannelInboundClampListings,
  input: MarketplaceChannelInboundClampInput,
): Promise<
  Readonly<{
    candidates: readonly ItemListing[];
    /** They may be on sale, or another run may put them back on sale, so the run is not done until that is settled. */
    unsettledListingIds: readonly string[];
    offSaleVersions: ReadonlyMap<string, number>;
  }>
> {
  const itemListings = await readItemListings(pool, input);
  const candidates: ItemListing[] = [];
  const unsettledListingIds: string[] = [];
  const offSaleVersions = new Map<string, number>();
  for (const batch of chunkItems(itemListings, STREAM_READ_BATCH_SIZE)) {
    const read = await Promise.all(
      batch.map(async (listing) => {
        // The clamp's own record says what to do with these.
        const held = listing.clampState !== null || listing.sharedPausedStreamVersion !== null;
        return { listing, sale: held ? null : await readItemSale(listings, input.accountId, listing) };
      }),
    );
    for (const { listing, sale } of read) {
      if (sale === null) candidates.push(listing);
      else if (sale.kind === "on-sale") candidates.push({ ...listing, streamVersion: sale.version });
      else if (sale.kind === "off-sale") offSaleVersions.set(listing.listingId, sale.version);
      else if (sale.kind === "let-go")
        // The run that paused it has ended, so this one takes the pause over and puts the Listing back at its own end.
        candidates.push({
          ...listing,
          sharedObservedStreamVersion: listing.elsewherePausedStreamVersion! - 1,
          sharedPausedStreamVersion: sale.version,
        });
      else unsettledListingIds.push(listing.listingId);
    }
  }
  return { candidates, unsettledListingIds, offSaleVersions };
}

/**
 * Whether a Listing is on sale, and if not, whether it stays off sale. A standing pause that another run made is put
 * back by that run. It is `let-go` when only runs that already ended made one, and `unreadable` when it is not certain.
 */
async function readItemSale(
  listings: MarketplaceChannelInboundClampListings,
  accountId: string,
  listing: ItemListing,
): Promise<Readonly<{ kind: "on-sale" | "off-sale" | "let-go"; version: number }> | Readonly<{ kind: "unreadable" }>> {
  const sale = await readSale(listings, accountId, listing.listingId);
  if (sale.kind !== "off-sale" || listing.elsewherePausedStreamVersion === null) return sale;
  const pause = await readPause(listings, accountId, listing.listingId);
  if (pause === null || pause.version !== sale.version) return { kind: "unreadable" };
  if (!standsFrom(pause, listing.elsewherePausedStreamVersion)) return sale;
  return listing.elsewhereReleased ? { kind: "let-go", version: pause.version } : { kind: "unreadable" };
}

/** Whether a Listing is on sale, from its complete stream alone. */
async function readSale(
  listings: MarketplaceChannelInboundClampListings,
  accountId: string,
  listingId: string,
): Promise<Readonly<{ kind: "on-sale" | "off-sale"; version: number }> | Readonly<{ kind: "unreadable" }>> {
  try {
    const listing = await listings.readAuthoritativeListing({ accountId, listingId });
    if (listing.kind !== "present") return { kind: "unreadable" };
    return { kind: listing.state.status === "active" ? "on-sale" : "off-sale", version: listing.version };
  } catch {
    return { kind: "unreadable" };
  }
}

/**
 * Every Listing the account ever created for the items of the requested ones. Membership comes from the creations
 * and versions from the streams, never from the Listing pages: those are a projection, and while it is rebuilt a
 * Listing on sale is missing there or shows an old status.
 */
async function readItemListings(
  pool: PgTransactionalPool,
  input: MarketplaceChannelInboundClampInput,
): Promise<readonly ItemListing[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const requested = await client.query<{ inventory_item_id: string | null }>(
      `SELECT DISTINCT stream_id,payload->>'inventoryItemId' AS inventory_item_id
         FROM event_store_events
        WHERE event_type='marketplace.listing.created' AND payload->>'accountId'=$1
          AND stream_id = ANY($2::text[])`,
      [input.accountId, input.listingIds.map((listingId) => `${LISTING_STREAM_PREFIX}${listingId}`)],
    );
    const inventoryItemIds = new Set<string>();
    for (const row of requested.rows) if (row.inventory_item_id) inventoryItemIds.add(row.inventory_item_id);
    if (
      requested.rows.length !== input.listingIds.length ||
      requested.rows.some(({ inventory_item_id: inventoryItemId }) => !inventoryItemId)
    ) {
      throw new MarketplaceChannelInboundClampError("listing-membership-incomplete");
    }
    // One read however many items there are; `marketplace_listing_created_item_idx` serves its item condition.
    const created = await client.query<{ stream_id: string; inventory_item_id: string }>(
      `SELECT stream_id,payload->>'inventoryItemId' AS inventory_item_id
         FROM event_store_events
        WHERE event_type='marketplace.listing.created' AND payload->>'accountId'=$1
          AND starts_with(stream_id,'${LISTING_STREAM_PREFIX}')
          AND payload->'inventoryItemId' = ANY($2::jsonb[])`,
      [input.accountId, [...inventoryItemIds].map((inventoryItemId) => JSON.stringify(inventoryItemId))],
    );
    const itemByListing = new Map(
      created.rows.map((row) => [row.stream_id.slice(LISTING_STREAM_PREFIX.length), row.inventory_item_id]),
    );
    if (itemByListing.size > MARKETPLACE_CHANNEL_INBOUND_CLAMP_MAX_LISTINGS) {
      throw new MarketplaceChannelInboundClampError("listing-cap-exceeded");
    }
    const itemListings: ItemListing[] = [];
    for (const batch of chunkItems([...itemByListing.keys()].sort(), MARKETPLACE_CHANNEL_INBOUND_CLAMP_PAGE_SIZE)) {
      const current = await client.query<{
        listing_id: string;
        current_version: string | number;
        updated_at: string | Date;
        clamp_state: "pending" | "engaged" | "recovery" | null;
        observed_stream_version: string | number | null;
        paused_stream_version: string | number | null;
        shared_observed_stream_version: string | number | null;
        shared_paused_stream_version: string | number | null;
        elsewhere_paused_stream_version: string | number | null;
        elsewhere_released: boolean | null;
      }>(
        `SELECT listing.listing_id,stream.current_version,stream.updated_at,
                clamp.state AS clamp_state,clamp.observed_stream_version,clamp.paused_stream_version,
                shared.observed_stream_version AS shared_observed_stream_version,
                shared.paused_stream_version AS shared_paused_stream_version,
                elsewhere.paused_stream_version AS elsewhere_paused_stream_version,
                elsewhere.released AS elsewhere_released
           FROM unnest($2::text[]) AS listing (listing_id)
           JOIN event_store_streams AS stream ON stream.stream_id='${LISTING_STREAM_PREFIX}' || listing.listing_id
           LEFT JOIN marketplace_channel_inbound_clamps AS clamp
            ON clamp.account_id=$1 AND clamp.connection_id=$3 AND clamp.run_id=$4
            AND clamp.listing_id=listing.listing_id AND clamp.state IN ('pending','engaged','recovery')
           LEFT JOIN LATERAL (
             SELECT owner.observed_stream_version,owner.paused_stream_version
               FROM marketplace_channel_inbound_clamps AS owner
              WHERE owner.account_id=$1 AND owner.listing_id=listing.listing_id
                AND owner.state='engaged' AND owner.paused_stream_version=stream.current_version
              ORDER BY owner.connection_id,owner.run_id
              LIMIT 1
           ) AS shared ON true
           LEFT JOIN LATERAL (
             SELECT max(COALESCE(other.paused_stream_version,other.observed_stream_version+1)) AS paused_stream_version,
                    (array_agg(other.state='released' ORDER BY COALESCE(other.paused_stream_version,
                      other.observed_stream_version+1) DESC, other.state='released'))[1] AS released
               FROM marketplace_channel_inbound_clamps AS other
              WHERE other.account_id=$1 AND other.listing_id=listing.listing_id
                AND other.state IN ('pending','engaged','released')
                AND NOT (other.connection_id=$3 AND other.run_id=$4)
           ) AS elsewhere ON true
          ORDER BY listing.listing_id`,
        [input.accountId, batch, input.connectionId, input.runId],
      );
      if (current.rows.length !== batch.length) {
        throw new MarketplaceChannelInboundClampError("listing-membership-incomplete");
      }
      for (const row of current.rows) {
        itemListings.push({
          listingId: row.listing_id,
          inventoryItemId: itemByListing.get(row.listing_id)!,
          streamVersion: toPositiveInteger(row.current_version),
          updatedAt: instant(row.updated_at),
          clampState: row.clamp_state,
          observedStreamVersion: toVersion(row.observed_stream_version),
          pausedStreamVersion: toVersion(row.paused_stream_version),
          sharedObservedStreamVersion: toVersion(row.shared_observed_stream_version),
          sharedPausedStreamVersion: toVersion(row.shared_paused_stream_version),
          elsewherePausedStreamVersion: toVersion(row.elsewhere_paused_stream_version),
          elsewhereReleased: row.elsewhere_released === true,
        });
      }
    }
    assertPgCommitted(await client.query("COMMIT"));
    return itemListings;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function insertSharedEngagedClamp(
  pool: PgQueryable,
  input: MarketplaceChannelInboundClampInput,
  candidate: ItemListing,
) {
  const result = await pool.query(
    `INSERT INTO marketplace_channel_inbound_clamps
     (account_id,connection_id,run_id,listing_id,inventory_item_id,state,observed_stream_version,
      paused_stream_version,observed_updated_at,created_at,updated_at)
     SELECT $1,$2,$3,$4,$5,'engaged',$6,$7,$8,now(),now()
      WHERE EXISTS (
        SELECT 1
          FROM marketplace_channel_inbound_clamps AS owner
          JOIN event_store_streams AS stream
            ON stream.stream_id='marketplace.listing-' || owner.listing_id
         WHERE owner.account_id=$1 AND owner.listing_id=$4
           AND owner.observed_stream_version=$6 AND stream.current_version=$7
           AND ((owner.state='engaged' AND owner.paused_stream_version=$7) OR owner.state='released')
      )
     ON CONFLICT (connection_id,run_id,listing_id) DO NOTHING`,
    [
      input.accountId,
      input.connectionId,
      input.runId,
      candidate.listingId,
      candidate.inventoryItemId,
      candidate.sharedObservedStreamVersion,
      candidate.sharedPausedStreamVersion,
      candidate.updatedAt,
    ],
  );
  if ((result.rowCount ?? 0) === 1) return true;
  const existing = await pool.query(
    `SELECT 1
       FROM marketplace_channel_inbound_clamps AS clamp
       JOIN event_store_streams AS stream
         ON stream.stream_id='marketplace.listing-' || clamp.listing_id
      WHERE clamp.account_id=$1 AND clamp.connection_id=$2 AND clamp.run_id=$3 AND clamp.listing_id=$4
        AND clamp.state='engaged' AND clamp.paused_stream_version=$5 AND stream.current_version=$5
      LIMIT 1`,
    [input.accountId, input.connectionId, input.runId, candidate.listingId, candidate.sharedPausedStreamVersion],
  );
  return existing.rows.length === 1;
}

async function assertRequestedListings(db: PgQueryable, input: MarketplaceChannelInboundClampInput) {
  const result = await db.query<{ listing_id: string; inventory_item_id: string }>(
    `WITH requested AS (
       SELECT value AS listing_id
         FROM jsonb_array_elements_text($1::jsonb)
     )
     SELECT requested.listing_id,listing.inventory_item_id
       FROM requested
       LEFT JOIN marketplace_listing_pages AS listing
         ON listing.listing_id=requested.listing_id AND listing.account_id=$2
      ORDER BY requested.listing_id`,
    [JSON.stringify(input.listingIds), input.accountId],
  );
  if (result.rows.length !== input.listingIds.length || result.rows.some((row) => !row.inventory_item_id)) {
    throw new MarketplaceChannelInboundClampError("listing-membership-incomplete");
  }
  return [...new Set(result.rows.map((row) => row.inventory_item_id))].sort();
}

async function insertPendingClamp(
  pool: PgQueryable,
  input: MarketplaceChannelInboundClampInput,
  candidate: ItemListing,
): Promise<boolean> {
  // True only when the run's row stands for exactly the pause it is about to ask for. An overlapping try may have
  // recorded one for another version, and a pause asked for now would then have no owner.
  const inserted = await pool.query(
    `INSERT INTO marketplace_channel_inbound_clamps
     (account_id,connection_id,run_id,listing_id,inventory_item_id,state,observed_stream_version,
      paused_stream_version,observed_updated_at,created_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,'pending',$6,NULL,$7,now(),now())
     ON CONFLICT (connection_id,run_id,listing_id) DO NOTHING`,
    [
      input.accountId,
      input.connectionId,
      input.runId,
      candidate.listingId,
      candidate.inventoryItemId,
      candidate.streamVersion,
      candidate.updatedAt,
    ],
  );
  if ((inserted.rowCount ?? 0) === 1) return true;
  const recorded = await pool.query(
    `SELECT 1 FROM marketplace_channel_inbound_clamps
      WHERE account_id=$1 AND connection_id=$2 AND run_id=$3 AND listing_id=$4
        AND state IN ('pending','released') AND observed_stream_version=$5`,
    [input.accountId, input.connectionId, input.runId, candidate.listingId, candidate.streamVersion],
  );
  return recorded.rows.length === 1;
}

async function deletePendingClamp(
  pool: PgQueryable,
  input: MarketplaceChannelInboundClampInput,
  listingId: string,
  observedVersion: number,
) {
  await pool.query(
    `DELETE FROM marketplace_channel_inbound_clamps
      WHERE account_id=$1 AND connection_id=$2 AND run_id=$3 AND listing_id=$4
        AND state='pending' AND observed_stream_version=$5`,
    [input.accountId, input.connectionId, input.runId, listingId, observedVersion],
  );
}

async function markRecovery(
  pool: PgQueryable,
  input: MarketplaceChannelInboundClampInput,
  listingId: string,
  expectedVersion: number,
) {
  await pool.query(
    `UPDATE marketplace_channel_inbound_clamps
        SET state='recovery', paused_stream_version=NULL, updated_at=now()
      WHERE account_id=$1 AND connection_id=$2 AND run_id=$3 AND listing_id=$4
        AND state<>'released' AND (observed_stream_version=$5 OR paused_stream_version=$5)`,
    [input.accountId, input.connectionId, input.runId, listingId, expectedVersion],
  );
}

async function releaseOwnership(
  pool: PgQueryable,
  input: MarketplaceChannelInboundClampInput,
  listingId: string,
  pausedVersion: number,
) {
  const result = await pool.query(
    `UPDATE marketplace_channel_inbound_clamps
        SET state='released', paused_stream_version=NULL, updated_at=now()
      WHERE account_id=$1 AND connection_id=$2 AND run_id=$3 AND listing_id=$4
        AND state='engaged' AND paused_stream_version=$5`,
    [input.accountId, input.connectionId, input.runId, listingId, pausedVersion],
  );
  return result.rowCount ?? 0;
}

/**
 * How many of the items' Listings this run neither holds paused nor knows to stay off sale, read again after the
 * pauses: a Listing may have been created or put back on sale meanwhile, or be held by another run that can end.
 */
async function countUnownedListings(
  pool: PgTransactionalPool,
  listings: MarketplaceChannelInboundClampListings,
  input: MarketplaceChannelInboundClampInput,
  offSaleVersions: ReadonlyMap<string, number>,
): Promise<number> {
  const unowned = (await readItemListings(pool, input)).filter(
    (listing) =>
      !(listing.clampState === "engaged" && listing.pausedStreamVersion === listing.streamVersion) &&
      !(
        offSaleVersions.get(listing.listingId) === listing.streamVersion &&
        listing.elsewherePausedStreamVersion === null
      ),
  );
  let count = 0;
  for (const batch of chunkItems(unowned, STREAM_READ_BATCH_SIZE)) {
    const offSale = await Promise.all(
      batch.map(
        async (listing) =>
          listing.sharedPausedStreamVersion === null &&
          (await readItemSale(listings, input.accountId, listing)).kind === "off-sale",
      ),
    );
    count += offSale.filter((proven) => !proven).length;
  }
  return count;
}

function validateInput(value: MarketplaceChannelInboundClampInput) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new MarketplaceChannelInboundClampError("invalid-input");
  }
  const keys = Object.keys(value);
  const expected = ["accountId", "connectionId", "runId", "listingIds"];
  if (keys.length !== expected.length || keys.some((key) => !expected.includes(key))) {
    throw new MarketplaceChannelInboundClampError("invalid-input");
  }
  if (![value.accountId, value.connectionId, value.runId].every(isBoundedId)) {
    throw new MarketplaceChannelInboundClampError("invalid-input");
  }
  if (
    !Array.isArray(value.listingIds) ||
    value.listingIds.length < 1 ||
    value.listingIds.length > MARKETPLACE_CHANNEL_INBOUND_CLAMP_MAX_LISTINGS ||
    !value.listingIds.every(isBoundedId) ||
    new Set(value.listingIds).size !== value.listingIds.length
  ) {
    throw new MarketplaceChannelInboundClampError("invalid-input");
  }
}

function isBoundedId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512;
}

function toPositiveInteger(value: string | number): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new MarketplaceChannelInboundClampError("listing-membership-unsafe");
  }
  return parsed;
}

function toVersion(value: string | number | null): number | null {
  return value === null ? null : toPositiveInteger(value);
}

function toNonNegativeInteger(value: string | number | undefined): number {
  const parsed = Number(value ?? 0);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new MarketplaceChannelInboundClampError("listing-membership-unsafe");
  }
  return parsed;
}

function instant(value: string | Date): string {
  const text = value instanceof Date ? value.toISOString() : value;
  if (Number.isNaN(Date.parse(text))) throw new MarketplaceChannelInboundClampError("listing-membership-unsafe");
  return text;
}
