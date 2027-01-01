import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { OrderId } from "@chase-sets/primitives/typed-ids";
import { OrderingDomainError, type OrderSourceType } from "../domain/common";
import { releasePurchaseLimitClaimsForFailedSource } from "./purchase-limits";
import { releaseListingQuantityClaims } from "./listing-quantity-claims";
import type { OrderedCheckoutLine } from "./ordered-lines";

export type OrderSourceClaim = Readonly<{
  sourceType: OrderSourceType;
  sourceReferenceId: string;
  buyerAccountId: string;
  orderIds: readonly OrderId[];
  status: "pending" | "created" | "compensating";
  /** The checkout's lines its orders hold; null where nobody recorded them. */
  orderedLines: readonly OrderedCheckoutLine[] | null;
}>;

type OwnedOrderSourceClaim = Pick<OrderSourceClaim, "sourceType" | "sourceReferenceId" | "buyerAccountId" | "orderIds">;

export const orderCreationInProgressMessage = "Checkout order creation is already in progress.";

/**
 * After a claim commits, an ordinary creation only runs short database
 * transactions: the API waits at most 5 seconds for a connection and Postgres
 * ends a transaction left idle for 15 seconds. Checking the purchase limits
 * and each seller's turn make the claim recent again, however many listings and
 * sellers there are. A claim this old that nobody has locked belongs to a
 * process that stopped. If that judgement is ever wrong,
 * `lockPendingOrderSourceClaim` still stops the slow process from writing.
 */
export const interruptedOrderCreationAfterSeconds = 60;

type OrderSourceClaimRow = Readonly<{
  source_type: OrderSourceType;
  source_reference_id: string;
  buyer_account_id: string;
  order_ids: unknown;
  status: OrderSourceClaim["status"];
  ordered_lines: unknown;
}>;

function mapOrderSourceClaim(row: OrderSourceClaimRow): OrderSourceClaim {
  if (
    !Array.isArray(row.order_ids) ||
    row.order_ids.length === 0 ||
    row.order_ids.some((value) => typeof value !== "string" || value.trim() === "")
  ) {
    throw new Error("Order source claim must contain at least one valid order id.");
  }
  return {
    sourceType: row.source_type,
    sourceReferenceId: row.source_reference_id,
    buyerAccountId: row.buyer_account_id,
    orderIds: row.order_ids as OrderId[],
    status: row.status,
    orderedLines: Array.isArray(row.ordered_lines) ? row.ordered_lines : null,
  };
}

export async function getOrderSourceClaim(
  db: PgQueryable,
  sourceType: OrderSourceType,
  sourceReferenceId: string,
): Promise<OrderSourceClaim | null> {
  const result = await db.query<OrderSourceClaimRow>(
    `SELECT source_type, source_reference_id, buyer_account_id, order_ids, status, ordered_lines
     FROM ordering_order_source_claims
     WHERE source_type = $1
       AND source_reference_id = $2`,
    [sourceType, sourceReferenceId],
  );
  const row = result.rows[0];
  return row ? mapOrderSourceClaim(row) : null;
}

export async function claimOrderSource(
  db: PgQueryable,
  claim: Readonly<{
    sourceType: OrderSourceType;
    sourceReferenceId: string;
    buyerAccountId: string;
    orderIds: readonly OrderId[];
  }>,
): Promise<Readonly<{ outcome: "claimed" | "existing"; claim: OrderSourceClaim }>> {
  const inserted = await db.query<OrderSourceClaimRow>(
    `INSERT INTO ordering_order_source_claims (
       source_type,
       source_reference_id,
       buyer_account_id,
       order_ids,
       status,
       created_at,
       updated_at
     ) VALUES ($1, $2, $3, $4::jsonb, 'pending', now(), now())
     ON CONFLICT (source_type, source_reference_id) DO NOTHING
     RETURNING source_type, source_reference_id, buyer_account_id, order_ids, status, ordered_lines`,
    [claim.sourceType, claim.sourceReferenceId, claim.buyerAccountId, JSON.stringify(claim.orderIds)],
  );
  const insertedRow = inserted.rows[0];
  if (insertedRow) {
    return { outcome: "claimed", claim: mapOrderSourceClaim(insertedRow) };
  }

  const existing = await getOrderSourceClaim(db, claim.sourceType, claim.sourceReferenceId);
  if (!existing) {
    throw new Error("Order source claim conflict could not be resolved.");
  }
  if (existing.buyerAccountId !== claim.buyerAccountId) {
    throw new OrderingDomainError("Order source identity is already claimed by another buyer account.");
  }
  return { outcome: "existing", claim: existing };
}

/**
 * Locks this attempt's claim for the rest of the caller's transaction, and
 * refuses when a retry has released or replaced it. Every reservation and Order
 * of an ordinary checkout is written behind this lock, so an attempt that lost
 * its claim can no longer write anything.
 */
export async function lockPendingOrderSourceClaim(client: PgQueryable, claim: OwnedOrderSourceClaim) {
  const owned = await client.query(
    `SELECT source_type FROM ordering_order_source_claims
     WHERE source_type = $1 AND source_reference_id = $2 AND buyer_account_id = $3
       AND order_ids = $4::jsonb AND status = 'pending'
     FOR UPDATE`,
    [claim.sourceType, claim.sourceReferenceId, claim.buyerAccountId, JSON.stringify(claim.orderIds)],
  );
  if (owned.rows.length === 0) throw new OrderingDomainError(orderCreationInProgressMessage);
}

/** Says that the attempt is getting on. Call it behind `lockPendingOrderSourceClaim`. */
export async function renewOrderSourceClaim(client: PgQueryable, claim: OwnedOrderSourceClaim) {
  await client.query(
    `UPDATE ordering_order_source_claims
     SET updated_at = clock_timestamp()
     WHERE source_type = $1 AND source_reference_id = $2`,
    [claim.sourceType, claim.sourceReferenceId],
  );
}

/** Completes the claim, or finds it completed by the same orders. Either way the answer is what is stored now. */
export async function completeOrderSourceClaim(
  client: PgQueryable,
  claim: Pick<OrderSourceClaim, "sourceType" | "sourceReferenceId" | "buyerAccountId">,
  orderIds: readonly OrderId[],
  orderedLines: readonly OrderedCheckoutLine[] | null,
): Promise<OrderSourceClaim> {
  const result = await client.query<OrderSourceClaimRow>(
    `UPDATE ordering_order_source_claims
     SET order_ids = $4::jsonb,
         status = 'created',
         ordered_lines = $5::jsonb,
         updated_at = now()
     WHERE source_type = $1
       AND source_reference_id = $2
       AND buyer_account_id = $3
       AND status = 'pending'
     RETURNING source_type, source_reference_id, buyer_account_id, order_ids, status, ordered_lines`,
    [
      claim.sourceType,
      claim.sourceReferenceId,
      claim.buyerAccountId,
      JSON.stringify(orderIds),
      orderedLines && JSON.stringify(orderedLines),
    ],
  );
  const completed = result.rows[0];
  if (completed) return mapOrderSourceClaim(completed);
  const existing = await getOrderSourceClaim(client, claim.sourceType, claim.sourceReferenceId);
  if (
    existing?.status !== "created" ||
    existing.buyerAccountId !== claim.buyerAccountId ||
    JSON.stringify(existing.orderIds) !== JSON.stringify(orderIds)
  ) {
    throw new Error("Order source claim could not be completed.");
  }
  return existing;
}

async function deleteCompensatedOrderSourceClaim(client: PgQueryable, claim: OwnedOrderSourceClaim) {
  await client.query(
    `DELETE FROM ordering_order_source_claims
     WHERE source_type = $1 AND source_reference_id = $2 AND buyer_account_id = $3
       AND order_ids = $4::jsonb AND status = 'compensating'`,
    [claim.sourceType, claim.sourceReferenceId, claim.buyerAccountId, JSON.stringify(claim.orderIds)],
  );
}

/**
 * Releases a pending claim that created no Order. A caller that does not own
 * the attempt passes `interruptedAfterSeconds`: the claim is then left alone
 * while it is younger than that, or while its owner is writing behind its lock.
 */
export async function compensatePendingOrderSourceClaim(
  db: PgTransactionalPool,
  claim: OwnedOrderSourceClaim,
  hasDurableOrder: (client: PgQueryable) => Promise<boolean>,
  reconcileSeller: (sellerAccountId: string, client: PgQueryable) => Promise<void> = async () => {
    throw new Error("Capacity compensation requires seller signal reconciliation.");
  },
  interruptedAfterSeconds?: number,
) {
  await withPgTransaction(db, async (client) => {
    const owned = await client.query(
      `SELECT source_type FROM ordering_order_source_claims
       WHERE source_type = $1 AND source_reference_id = $2 AND buyer_account_id = $3
         AND order_ids = $4::jsonb AND status = 'pending'
       ${
         interruptedAfterSeconds === undefined
           ? "FOR UPDATE"
           : "AND updated_at <= clock_timestamp() - make_interval(secs => $5) FOR UPDATE SKIP LOCKED"
       }`,
      [
        claim.sourceType,
        claim.sourceReferenceId,
        claim.buyerAccountId,
        JSON.stringify(claim.orderIds),
        ...(interruptedAfterSeconds === undefined ? [] : [interruptedAfterSeconds]),
      ],
    );
    if (owned.rows.length === 0 || (await hasDurableOrder(client))) {
      return;
    }
    await releasePurchaseLimitClaimsForFailedSource(client, claim);
    await releaseListingQuantityClaims(client, claim.orderIds);
    await client.query(
      `UPDATE ordering_seller_open_order_claims
       SET status = 'released', released_at = now()
       WHERE order_id = ANY($1::text[]) AND status = 'claimed'`,
      [claim.orderIds],
    );
    await client.query(
      `UPDATE ordering_order_source_claims
     SET status = 'compensating', updated_at = now()
     WHERE source_type = $1
       AND source_reference_id = $2
       AND buyer_account_id = $3
       AND order_ids = $4::jsonb
       AND status = 'pending'`,
      [claim.sourceType, claim.sourceReferenceId, claim.buyerAccountId, JSON.stringify(claim.orderIds)],
    );
  });
  await finishOrderSourceCompensation(db, claim, hasDurableOrder, reconcileSeller);
}

export async function finishOrderSourceCompensation(
  db: PgTransactionalPool,
  claim: OwnedOrderSourceClaim,
  hasDurableOrder: (client: PgQueryable) => Promise<boolean>,
  reconcileSeller: (sellerAccountId: string, client: PgQueryable) => Promise<void>,
) {
  await withPgTransaction(db, async (client) => {
    const owned = await client.query(
      `SELECT source_type FROM ordering_order_source_claims
       WHERE source_type = $1 AND source_reference_id = $2 AND buyer_account_id = $3
         AND order_ids = $4::jsonb AND status = 'compensating'
       FOR UPDATE`,
      [claim.sourceType, claim.sourceReferenceId, claim.buyerAccountId, JSON.stringify(claim.orderIds)],
    );
    if (owned.rows.length === 0 || (await hasDurableOrder(client))) return;
    // Released capacity rows retain the seller identities across signal failures.
    // The source lock serializes retries until all signals have converged.
    const sellers = await client.query<{ seller_account_id: string }>(
      `SELECT DISTINCT seller_account_id FROM ordering_seller_open_order_claims
       WHERE order_id = ANY($1::text[]) ORDER BY seller_account_id`,
      [claim.orderIds],
    );
    for (const seller of sellers.rows) await reconcileSeller(seller.seller_account_id, client);
    // No Order owns these rows. Remove them with the source so seed callers
    // can reuse their explicit proposed order ids on a fresh admission.
    await client.query(
      `DELETE FROM ordering_seller_open_order_claims
       WHERE order_id = ANY($1::text[]) AND status = 'released'`,
      [claim.orderIds],
    );
    await deleteCompensatedOrderSourceClaim(client, claim);
  });
}
