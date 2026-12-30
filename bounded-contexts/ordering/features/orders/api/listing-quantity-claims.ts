import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { OrderingDomainError } from "../domain/common";
import { lockOpenEvidenceWindowSource, type EvidenceWindowSourceIdentity } from "./evidence-window-source-release";

/**
 * How long units stay claimed without an answer from Marketplace. Every claim check leaves out expired claims by the
 * database's clock, so units a stopped process claimed for an Order it never created are free again after this long
 * without anyone coming back for them. Marketplace normally counts an Order within seconds.
 */
export const LISTING_QUANTITY_CLAIM_MINUTES = 15;

/** Units of one Listing for one Order, or for one Offer being accepted. */
export type ListingQuantityClaim = Readonly<{
  claimId: string;
  /** What the Order names as its source: the checkout, the acceptance batch, or the Offer. */
  sourceId: string;
  sellerAccountId: string;
  listingId: string;
  units: number;
}>;

export type ListingQuantityShortage = Readonly<{ listingId: string; needed: number; left: number }>;

/**
 * Locks the claims' Listings and returns the first that offers fewer units than these claims ask for, beside the units
 * other Orders and Offers claimed. Listings are locked in one order, after the source claim and before a seller's
 * capacity row. A Listing that follows its stock is Inventory's to guard, and one not read in yet is not checked.
 */
export async function findListingQuantityShortage(
  client: PgQueryable,
  claims: readonly ListingQuantityClaim[],
): Promise<ListingQuantityShortage | null> {
  const needed = new Map<string, number>();
  for (const { listingId, units } of claims) needed.set(listingId, (needed.get(listingId) ?? 0) + units);
  const listings = await client.query<{ listing_id: string; quantity: number; follows_stock: boolean }>(
    `SELECT listing_id, quantity, follows_stock
     FROM ordering_listing_quantities
     WHERE listing_id = ANY($1::text[])
     ORDER BY listing_id
     FOR UPDATE`,
    [[...needed.keys()]],
  );
  const counted = listings.rows.filter((listing) => !listing.follows_stock);
  if (counted.length === 0) return null;
  // Read after the locks, so it includes every claim made before them.
  const claimed = await client.query<{ listing_id: string | null; units: number | null }>(
    `SELECT claim.listing_id, claim.units
     FROM ordering_listing_quantity_start AS start
     LEFT JOIN (
       SELECT once.listing_id, sum(once.units)::integer AS units
       FROM (
         SELECT listing_id, claim_id, max(units) AS units
         FROM ordering_listing_quantity_claims
         WHERE listing_id = ANY($1::text[])
           AND expires_at > now()
           AND claim_id <> ALL($2::text[])
         GROUP BY listing_id, claim_id
       ) AS once
       GROUP BY once.listing_id
     ) AS claim
       ON true
     WHERE start.ready_at IS NOT NULL`,
    [counted.map((listing) => listing.listing_id), claims.map((claim) => claim.claimId)],
  );
  if (claimed.rows.length === 0) return null;
  const taken = new Map(claimed.rows.map((row) => [row.listing_id, Number(row.units)]));
  for (const { listing_id: listingId, quantity } of counted) {
    const left = Math.max(0, quantity - (taken.get(listingId) ?? 0));
    if (needed.get(listingId)! > left) return { listingId, needed: needed.get(listingId)!, left };
  }
  return null;
}

/** Stores the claims, or keeps the attempt's own ones for longer. */
export async function storeListingQuantityClaims(
  client: PgQueryable,
  attemptId: string | null,
  claims: readonly ListingQuantityClaim[],
): Promise<void> {
  const merged = new Map<string, ListingQuantityClaim>();
  for (const claim of claims) {
    const key = JSON.stringify([claim.claimId, claim.listingId]);
    merged.set(key, { ...claim, units: (merged.get(key)?.units ?? 0) + claim.units });
  }
  const rows = [...merged.values()].map((claim) => ({
    attempt_id: attemptId ?? claim.claimId,
    claim_id: claim.claimId,
    listing_id: claim.listingId,
    source_id: claim.sourceId,
    seller_account_id: claim.sellerAccountId,
    units: claim.units,
  }));
  await client.query(
    `INSERT INTO ordering_listing_quantity_claims
       (attempt_id, claim_id, listing_id, source_id, seller_account_id, units, expires_at)
     SELECT claim.attempt_id, claim.claim_id, claim.listing_id, claim.source_id, claim.seller_account_id, claim.units,
            now() + make_interval(mins => $2)
     FROM jsonb_to_recordset($1::jsonb) AS claim(
       attempt_id text, claim_id text, listing_id text, source_id text, seller_account_id text, units integer
     )
     ON CONFLICT (attempt_id, claim_id, listing_id) DO UPDATE
     SET units = EXCLUDED.units,
         expires_at = EXCLUDED.expires_at`,
    [JSON.stringify(rows), LISTING_QUANTITY_CLAIM_MINUTES],
  );
}

/** Gives back the units of Orders that will not be created, or that were cancelled. */
export async function releaseListingQuantityClaims(client: PgQueryable, orderIds: readonly string[]): Promise<void> {
  if (orderIds.length === 0) return;
  await client.query("DELETE FROM ordering_listing_quantity_claims WHERE claim_id = ANY($1::text[])", [orderIds]);
}

/** Gives back the units an attempt to accept claimed, when it is known not to have committed. */
export async function releaseOfferListingQuantities(client: PgQueryable, attemptId: string): Promise<void> {
  await client.query("DELETE FROM ordering_listing_quantity_claims WHERE attempt_id = $1", [attemptId]);
}

type PlannedOrder = Readonly<{
  orderId: string;
  sourceReferenceId: string | null;
  sellerAccountId: string;
  lines: readonly Readonly<{ listingId: string; itemTitle: string; quantity: number }>[];
}>;

function claimsForOrders(orders: readonly PlannedOrder[]): readonly ListingQuantityClaim[] {
  return orders.flatMap((order) =>
    order.lines.map((line) => ({
      claimId: order.orderId,
      sourceId: order.sourceReferenceId ?? order.orderId,
      sellerAccountId: order.sellerAccountId,
      listingId: line.listingId,
      units: line.quantity,
    })),
  );
}

/**
 * Claims the units of a whole checkout before any of its Orders is created. One Listing that offers too few refuses
 * the checkout, as it does while the checkout is planned: nothing is claimed then, for any seller.
 *
 * `lockSource` runs first and throws when the checkout attempt no longer owns its source claim.
 */
export async function claimCheckoutListingQuantities(
  db: PgTransactionalPool,
  orders: readonly PlannedOrder[],
  governedSource?: EvidenceWindowSourceIdentity,
  lockSource?: (client: PgQueryable) => Promise<void>,
): Promise<void> {
  const claims = claimsForOrders(orders);
  await withPgTransaction(db, async (client) => {
    await lockSource?.(client);
    if (governedSource && !(await lockOpenEvidenceWindowSource(client, governedSource))) {
      throw new OrderingDomainError("Evidence window source binding is missing.");
    }
    const shortage = await findListingQuantityShortage(client, claims);
    if (shortage) {
      const line = orders.flatMap((order) => order.lines).find(({ listingId }) => listingId === shortage.listingId);
      throw new OrderingDomainError(`Not enough active supply is available for ${line?.itemTitle ?? "this item"}.`);
    }
    await storeListingQuantityClaims(client, null, claims);
  });
}

/**
 * Turns the units claimed for accepted Offers into their Orders' own. An accepted Offer is a binding sale, so nothing
 * is checked and no Listing is locked: the reaction creating these Orders already holds other sellers' rows. The
 * Offers' claims stay as expired rows, which show that their batch has begun.
 */
export async function moveOfferListingQuantitiesToOrders(
  db: PgTransactionalPool,
  orders: readonly PlannedOrder[],
): Promise<void> {
  const claims = claimsForOrders(orders);
  await withPgTransaction(db, async (client) => {
    await client.query(
      `UPDATE ordering_listing_quantity_claims AS claim
       SET expires_at = now() - interval '1 minute'
       FROM unnest($1::text[], $2::text[], $3::text[]) AS ordered(source_id, seller_account_id, listing_id)
       WHERE claim.source_id = ordered.source_id
         AND claim.seller_account_id = ordered.seller_account_id
         AND claim.listing_id = ordered.listing_id
         AND claim.expires_at > now()`,
      [
        claims.map((claim) => claim.sourceId),
        claims.map((claim) => claim.sellerAccountId),
        claims.map((claim) => claim.listingId),
      ],
    );
    await storeListingQuantityClaims(client, null, claims);
  });
}
