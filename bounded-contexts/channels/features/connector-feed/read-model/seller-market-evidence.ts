import { createHash, randomUUID } from "node:crypto";
import { EVENT_STORE_MAX_PAYLOAD_BYTES, type PgQueryable } from "@chase-sets/event-core-postgres";
import {
  parseTcgplayerMarketObservationRequest,
  type SecondaryProduct,
  type TcgplayerMarketObservationRequest,
} from "@chase-sets/tcgplayer-market-observations";
import { tcgplayerProductKeyPattern } from "@chase-sets/tcgplayer-market-observations/option-vocabulary";
import type {
  ChannelSellerMarketEvidenceAdmittedPayload,
  ChannelSellerMarketEvidenceWithdrawnPayload,
} from "@chase-sets/event-core/public-event-payloads";
import { ConnectorPairingError } from "../domain/contracts";
import {
  bindTcgplayerSeller,
  closeTcgplayerSellerAccount,
  deleteTcgplayerSellerBindings,
  lockTcgplayerSellerAccount,
  readTcgplayerSellerBinding,
  tcgplayerSellerAccountClosed,
} from "../../tcgplayer-orders/read-model/seller-binding";
import {
  buildSellerMarketEvidenceRequest,
  marketProductChecks,
  marketProductRead,
  marketProductsWithFiveSales,
  parseSellerMarketEvidenceBatch,
  sellerMarketEvidenceCurrency,
  sellerMarketEvidencePayload,
  sellerMarketEvidenceRequestLifetimeMs,
  sellerMarketEvidenceSkusPerProduct,
  settleMarketRead,
  splitSellerMarketEvidencePayload,
  type MarketReadState,
  type SellerMarketEvidenceProduct,
  type SellerMarketEvidenceRequestInput,
  type SellerMarketEvidenceSubmission,
} from "../domain/seller-market-evidence";
import {
  fullMarketRead,
  marketFirstDayMs,
  marketRefreshAfterMs,
  marketRequestIntervalMs,
  marketUnansweredBackoffMs,
  newestMarketRead,
  newestSalesMarketEvidencePosture,
  nextMarketRequestAt,
  sellerMarketEvidencePosture,
} from "../domain/seller-market-evidence-pace";
import type { MarketListingsOnlyByProduct, SellerMarketEvidenceWork } from "../domain/seller-market-evidence-work";
import { marketSkusSql } from "./market-skus";
import { listingsOnlyFor, matchedSkuColumns, matchedSkusSql, type MatchedSku } from "./matched-skus";

/** The live pairing and grant the request is issued to. A replaced or revoked grant cannot answer it. */
export type SellerMarketEvidenceScope = Readonly<{
  connectionId: string;
  accountId: string;
  pairingId: string;
  grantId: string;
}>;
/** "seller-mismatch" commits the recorded mismatch; the caller then refuses the submission. */
export type SellerMarketEvidenceAdmission = "admitted" | "already-admitted" | "seller-mismatch";
type RequestRow = {
  pairing_id: string;
  grant_id: string;
  request: unknown;
  catalog_items: Record<string, string>;
  currency_code: string;
  listings_only: MarketListingsOnlyByProduct | null;
  expires_at: Date;
  admitted_digest: string | null;
};

export async function issueSellerMarketEvidenceRequest(
  db: PgQueryable,
  scope: SellerMarketEvidenceScope,
  input: SellerMarketEvidenceRequestInput,
  now: Date,
  firstRead = true,
): Promise<TcgplayerMarketObservationRequest> {
  // Under the account's seller lock, so a closure cannot commit between this check and the insert.
  if ((await lockTcgplayerSellerAccount(db, scope.accountId)) === "closed")
    throw new ConnectorPairingError("authorization-refused");
  const request = buildSellerMarketEvidenceRequest(randomUUID(), now.toISOString(), input);
  const catalogItems = Object.fromEntries(
    input.products.map((product) => [String(product.providerProductId), product.catalogItemId]),
  );
  await db.query(
    `INSERT INTO channel_seller_market_evidence_requests
       (request_id,connection_id,account_id,pairing_id,grant_id,request,catalog_items,currency_code,issued_at,expires_at,
        first_read,listings_only)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10,$11,$12::jsonb)`,
    [
      request.requestId,
      scope.connectionId,
      scope.accountId,
      scope.pairingId,
      scope.grantId,
      JSON.stringify(request),
      JSON.stringify(catalogItems),
      sellerMarketEvidenceCurrency,
      now,
      new Date(now.getTime() + sellerMarketEvidenceRequestLifetimeMs),
      firstRead,
      JSON.stringify(listingsOnlyByProduct(input.products)),
    ],
  );
  return request;
}

/** Whether the last request and its answer leave room for the next one now, and whether it was a first read. */
export async function readMarketPace(
  db: PgQueryable,
  connectionId: string,
  now: Date,
): Promise<Readonly<{ open: boolean; lastWasFirstRead: boolean }>> {
  const [last] = (
    await db.query<{
      issued_at: Date;
      expires_at: Date;
      admitted_digest: string | null;
      admitted_at: Date | null;
      next_request_at: Date | null;
      first_read: boolean | null;
    }>(
      `SELECT issued_at,expires_at,admitted_digest,admitted_at,next_request_at,first_read
       FROM channel_seller_market_evidence_requests
       WHERE connection_id=$1 ORDER BY issued_at DESC LIMIT 1`,
      [connectionId],
    )
  ).rows;
  if (!last) return { open: true, lastWasFirstRead: false };
  // The previous release admits an answer without a next time. The whole interval holds then.
  const nextAt = last.next_request_at
    ? new Date(last.next_request_at).getTime()
    : new Date(last.admitted_at ?? last.issued_at).getTime() + marketRequestIntervalMs;
  const answerable = last.admitted_digest === null && new Date(last.expires_at).getTime() > now.getTime();
  return { open: !answerable && nextAt <= now.getTime(), lastWasFirstRead: last.first_read !== false };
}

/**
 * The claim side of the connector executor, called under the connector authority transaction.
 * With access granted it issues the next request when one is due: no answerable request is
 * outstanding, the pace set by the last answer has passed, and an in-stock product is due.
 * First reads and later reads take turns while both are due, so neither waits for the other's backlog.
 * Without access it reports "permission" only when there is something to read, so a seller
 * with nothing to price is never asked for access. A closed account gets no work and no prompt.
 * `matched` are the in-stock SKUs Inventory matched, read before the transaction.
 */
export async function claimSellerMarketEvidence(
  db: PgQueryable,
  scope: SellerMarketEvidenceScope,
  access: "required" | "granted",
  now: Date,
  matched: readonly MatchedSku[] = [],
): Promise<SellerMarketEvidenceWork | "permission" | null> {
  // Read-only here: issuance takes the account's seller lock and checks again before inserting.
  if (await tcgplayerSellerAccountClosed(db, scope.accountId)) return null;
  let lastWasFirstRead = false;
  if (access === "granted") {
    const pace = await readMarketPace(db, scope.connectionId, now);
    if (!pace.open) return null;
    lastWasFirstRead = pace.lastWasFirstRead;
  }
  const { first, later } = await readDueProducts(db, scope, now, matched);
  if (!first.length && !later.length) return null;
  if (access === "required") return "permission";
  const firstRead = first.length > 0 && !(lastWasFirstRead && later.length > 0);
  const full = firstRead || later[0]!.full;
  const products = firstRead ? first : later[0]!.full ? later.slice(0, 1) : later.filter((product) => !product.full);
  // A request names a product once. Another printing listed under it takes the next turn.
  const named = products
    .filter(
      (product, index) =>
        products.findIndex((other) => other.providerProductId === product.providerProductId) === index,
    )
    .map((product) => ({ ...product, listingsOnly: listingsOnlyFor(product.catalogItemId, matched) }));
  const request = await issueSellerMarketEvidenceRequest(
    db,
    scope,
    { products: named, posture: full ? sellerMarketEvidencePosture : newestSalesMarketEvidencePosture },
    now,
    firstRead,
  );
  return {
    request,
    seller: (await readTcgplayerSellerBinding(db, scope.connectionId))?.seller ?? null,
    listingsOnly: listingsOnlyByProduct(named),
  };
}
const listingsOnlyByProduct = (products: readonly SellerMarketEvidenceProduct[]): MarketListingsOnlyByProduct =>
  Object.fromEntries(
    products.flatMap(({ providerProductId, listingsOnly }) =>
      listingsOnly ? [[String(providerProductId), listingsOnly]] : [],
    ),
  );

const dueProductSkus = marketSkusSql({
  catalogItemId: "products.catalog_item_id",
  connectionId: "$1",
  accountId: "$2",
});
type DueProduct = SellerMarketEvidenceProduct & Readonly<{ full: boolean }>;

/**
 * One turn's cards in their order. The checks of a card's ids and SKUs run in that order and stop once
 * the turn is full, because they cost the most.
 */
const dueTurnSql = (first: boolean, order: string, limit: string) => `
  SELECT ${first} AS first, products.* FROM (
    SELECT * FROM cards WHERE ${first ? "read_at IS NULL" : "read_at <= $4"} ORDER BY ${order} OFFSET 0
  ) AS products
  WHERE product_id <= 2147483647 AND length(catalog_item_id) <= 128 AND catalog_item_id ~ '^[A-Za-z0-9_:-]+$'
    AND (matched_skus IS NOT NULL OR EXISTS (${dueProductSkus}))
  ORDER BY ${order} LIMIT ${limit}`;

/**
 * The seller's in-stock catalog items with a linked TCGplayer product and at least one TCGplayer
 * SKU to read, that are due, for each of the two turns. The SKU is one Inventory matched to the card,
 * whatever its listing's state, or one of `marketSkusSql`.
 *
 * A card that was never read is due at once: first the ones with the highest price in the seller's own
 * export, then the ones with a listing on sale, then the ones whose stock changed last. A card that was
 * read is due again after the refresh time: first the ones whose stock changed since, then the longest
 * unread. In both turns a card whose last request got no usable answer comes last for a day.
 */
async function readDueProducts(
  db: PgQueryable,
  scope: SellerMarketEvidenceScope,
  now: Date,
  matched: readonly MatchedSku[],
): Promise<Readonly<{ first: readonly DueProduct[]; later: readonly DueProduct[] }>> {
  const rows = await db.query<{
    first: boolean;
    catalog_item_id: string;
    product_id: string;
    full_read: boolean;
    sku_ids: string[];
  }>(
    `WITH stock AS (
       SELECT catalog_item_id, max(updated_at) AS changed_at FROM channels_inventory_item_facts
       WHERE account_id=$2 AND total_quantity > 0 GROUP BY catalog_item_id
     ), listed AS (
       SELECT DISTINCT catalog_item_id FROM channels_listing_publication_facts
       WHERE account_id=$2 AND listing_status='active'
     ), matched AS (${matchedSkusSql(9)}
     ), products AS (
       -- Keep the product link check in step with market-coverage.ts.
       SELECT DISTINCT stock.catalog_item_id, stock.changed_at,
         CASE WHEN ref.external_key ~ '${tcgplayerProductKeyPattern}'
              THEN split_part(ref.external_key, ':', 2)::bigint END AS product_id
       FROM stock JOIN channels_external_catalog_item_reference_facts ref
         ON ref.provider_key='tcgplayer' AND ref.catalog_item_id=stock.catalog_item_id AND ref.link_state='linked'
     ), asked AS (
       SELECT card.key::bigint AS product_id, card.value AS catalog_item_id, max(issued_at) AS asked_at
       FROM channel_seller_market_evidence_requests, jsonb_each_text(catalog_items) AS card
       WHERE connection_id=$1 AND issued_at > $5 GROUP BY 1,2
     ), cards AS MATERIALIZED (
       -- Which cards are due is left to the turns: filtered here, the planner expects a single card
       -- and joins a large store row by row.
       SELECT products.catalog_item_id, products.product_id, products.changed_at, card.read_at,
         matched.sku_ids AS matched_skus, COALESCE(matched.price_minor, 0) AS price_minor,
         products.changed_at > card.read_at AS changed,
         listed.catalog_item_id IS NOT NULL AS listed,
         COALESCE(card.full_read_after <= $3, true) AS full_read,
         asked.asked_at IS NOT NULL AND (card.read_at IS NULL OR card.read_at < asked.asked_at) AS unanswered
       FROM products
       LEFT JOIN listed USING (catalog_item_id)
       LEFT JOIN matched USING (catalog_item_id)
       LEFT JOIN asked USING (product_id, catalog_item_id)
       LEFT JOIN channel_seller_market_evidence_products card
         ON card.connection_id=$1 AND card.provider_product_id=products.product_id
        AND card.catalog_item_id=products.catalog_item_id
     ), due AS (
       (${dueTurnSql(true, "unanswered, price_minor DESC, listed DESC, changed_at DESC, product_id, catalog_item_id", "$6")})
       UNION ALL
       (${dueTurnSql(false, "unanswered, changed DESC, read_at, product_id, catalog_item_id", "$7")})
     )
     SELECT products.first, products.catalog_item_id, products.product_id::text AS product_id, products.full_read,
       ARRAY(SELECT sku_id::text FROM (${dueProductSkus}
         UNION SELECT unnest(products.matched_skus)) skus ORDER BY skus.sku_id LIMIT $8) AS sku_ids
     FROM due AS products`,
    [
      scope.connectionId,
      scope.accountId,
      now,
      new Date(now.getTime() - marketRefreshAfterMs),
      new Date(now.getTime() - marketUnansweredBackoffMs),
      fullMarketRead.products,
      newestMarketRead.products,
      sellerMarketEvidenceSkusPerProduct,
      ...matchedSkuColumns(matched),
    ],
  );
  const turn = (first: boolean) =>
    rows.rows
      .filter((row) => row.first === first)
      .map((row) => ({
        catalogItemId: row.catalog_item_id,
        providerProductId: Number(row.product_id),
        skuIds: row.sku_ids.map(Number),
        full: row.full_read,
      }));
  return { first: turn(true), later: turn(false) };
}

/**
 * Admits one answer to one issued request. Callers hold the connector authority
 * transaction, so the grant checked here is the grant presented by the extension.
 * An identical retry after a lost response is acknowledged without a second fact;
 * any other second answer is refused.
 *
 * The answer is published as one fact, or as several when it is too large for one event. What each
 * card's read found is remembered, so later reads fetch and store only what is new.
 */
export async function admitSellerMarketEvidence(
  db: PgQueryable,
  scope: SellerMarketEvidenceScope,
  submission: SellerMarketEvidenceSubmission,
  now: Date,
  publish: (payloads: readonly ChannelSellerMarketEvidenceAdmittedPayload[]) => Promise<void>,
): Promise<SellerMarketEvidenceAdmission> {
  // The account lock comes before the request row, the same order closure takes them in.
  if ((await lockTcgplayerSellerAccount(db, scope.accountId)) === "closed")
    throw new ConnectorPairingError("authorization-refused");
  const [row] = (
    await db.query<RequestRow>(
      `SELECT pairing_id,grant_id,request,catalog_items,currency_code,listings_only,expires_at,admitted_digest
       FROM channel_seller_market_evidence_requests
       WHERE request_id=$1::uuid AND connection_id=$2 AND account_id=$3 FOR UPDATE`,
      [submission.requestId, scope.connectionId, scope.accountId],
    )
  ).rows;
  // Unknown here means never issued to this seller's connection.
  if (!row) throw new ConnectorPairingError("conflict");
  if (row.pairing_id !== scope.pairingId || row.grant_id !== scope.grantId)
    throw new ConnectorPairingError("authorization-refused");
  const digest = createHash("sha256").update(submission.seller).update("\n").update(submission.batch).digest("hex");
  if (row.admitted_digest !== null) {
    if (row.admitted_digest === digest) return "already-admitted";
    throw new ConnectorPairingError("conflict");
  }
  if (now.getTime() >= new Date(row.expires_at).getTime()) throw new ConnectorPairingError("conflict");
  let request: TcgplayerMarketObservationRequest;
  try {
    request = parseTcgplayerMarketObservationRequest(row.request);
  } catch {
    throw new ConnectorPairingError("conflict");
  }
  const batch = parseSellerMarketEvidenceBatch(submission, request, now);
  // Order history import reports the same connection-salted digest into the same
  // binding. The connection answers for one TCGplayer seller; another is refused.
  if ((await bindTcgplayerSeller(db, scope, submission.seller, now)) === "mismatch") return "seller-mismatch";
  const products = batch.products as readonly SecondaryProduct[];
  // Requests are kept for a week, so the oldest one says whether this connection began more than a day ago.
  const [began] = (
    await db.query<{ first_day: boolean }>(
      `SELECT min(issued_at) > $2 AS first_day FROM channel_seller_market_evidence_requests WHERE connection_id=$1`,
      [scope.connectionId, new Date(now.getTime() - marketFirstDayMs)],
    )
  ).rows;
  await db.query(
    `UPDATE channel_seller_market_evidence_requests
     SET admitted_digest=$2,admitted_at=$3,product_checks=$4::jsonb,next_request_at=$5,five_sales_products=$6::text[]
     WHERE request_id=$1::uuid`,
    [
      submission.requestId,
      digest,
      now,
      JSON.stringify(marketProductChecks(products, now)),
      nextMarketRequestAt(now, {
        salesPages: products.reduce((pages, product) => pages + product.sales.pagesFetched, 0),
        allRead: products.every(marketProductRead),
        firstDay: began!.first_day,
      }),
      marketProductsWithFiveSales(products),
    ],
  );
  const subject = await sellerMarketEvidenceSubject(db, scope, now);
  const settled = await settleMarketReads(db, scope, row.catalog_items, products, {
    full: request.posture!.salesPageBudget > newestMarketRead.salesPages,
    capturedAt: new Date(batch.capturedAt),
    now,
  });
  await publish(
    splitSellerMarketEvidencePayload(
      {
        ...sellerMarketEvidencePayload(
          subject,
          request,
          row.catalog_items,
          { ...batch, products: settled },
          row.listings_only ?? {},
        ),
        currencyCode: row.currency_code,
      },
      EVENT_STORE_MAX_PAYLOAD_BYTES,
    ),
  );
  return "admitted";
}

/** Remembers what each card's read found, and returns the products without the sales already recorded. */
async function settleMarketReads(
  db: PgQueryable,
  scope: Readonly<{ connectionId: string }>,
  catalogItems: Readonly<Record<string, string>>,
  products: readonly SecondaryProduct[],
  read: Readonly<{ full: boolean; capturedAt: Date; now: Date }>,
): Promise<readonly SecondaryProduct[]> {
  const known = new Map<number, MarketReadState>();
  const rows = await db.query<{ provider_product_id: string; latest_sale_at: Date | null; full_read_after: Date }>(
    `SELECT card.provider_product_id::text AS provider_product_id, card.latest_sale_at, card.full_read_after
     FROM channel_seller_market_evidence_products card
     JOIN jsonb_each_text($2::jsonb) AS asked
       ON asked.key::bigint=card.provider_product_id AND asked.value=card.catalog_item_id
     WHERE card.connection_id=$1`,
    [scope.connectionId, JSON.stringify(catalogItems)],
  );
  for (const row of rows.rows)
    known.set(Number(row.provider_product_id), {
      latestSaleAt: row.latest_sale_at && new Date(row.latest_sale_at),
      fullReadAfter: new Date(row.full_read_after),
    });
  const settled = [];
  for (const product of products) {
    const { product: kept, state } = settleMarketRead(product, {
      ...read,
      known: known.get(product.productId) ?? null,
    });
    settled.push(kept);
    if (state)
      await db.query(
        `INSERT INTO channel_seller_market_evidence_products
           (connection_id,provider_product_id,catalog_item_id,read_at,latest_sale_at,full_read_after)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (connection_id,provider_product_id,catalog_item_id) DO UPDATE
           SET read_at=EXCLUDED.read_at, latest_sale_at=EXCLUDED.latest_sale_at, full_read_after=EXCLUDED.full_read_after`,
        [
          scope.connectionId,
          product.productId,
          catalogItems[String(product.productId)],
          read.now,
          state.latestSaleAt,
          state.fullReadAfter,
        ],
      );
  }
  return settled;
}

/** The connection's pseudonym in evidence events, created with its first admission. */
async function sellerMarketEvidenceSubject(
  db: PgQueryable,
  scope: Readonly<{ accountId: string; connectionId: string }>,
  now: Date,
): Promise<string> {
  const [row] = (
    await db.query<{ account_id: string; subject: string }>(
      `INSERT INTO channel_seller_market_evidence_subjects AS s (connection_id,account_id,subject,created_at)
       VALUES ($1,$2,$3::uuid,$4)
       ON CONFLICT (connection_id) DO UPDATE SET connection_id=s.connection_id
       RETURNING s.account_id, s.subject::text AS subject`,
      [scope.connectionId, scope.accountId, randomUUID(), now],
    )
  ).rows;
  if (!row || row.account_id !== scope.accountId) throw new ConnectorPairingError("conflict");
  return row.subject;
}

/**
 * Resolves an evidence event's pseudonym to the seller it belongs to. Null once the
 * connection disconnected or the account closed, so a replayed event projects nothing.
 */
export async function resolveSellerMarketEvidenceSubject(
  db: PgQueryable,
  subject: string,
): Promise<Readonly<{ accountId: string; connectionId: string }> | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(subject)) return null;
  const [row] = (
    await db.query<{ account_id: string; connection_id: string }>(
      `SELECT s.account_id,s.connection_id FROM channel_seller_market_evidence_subjects s
       WHERE s.subject=$1::uuid
         AND NOT EXISTS (SELECT 1 FROM channel_tcgplayer_seller_binding_accounts a
           WHERE a.account_id=s.account_id AND a.closed_at IS NOT NULL)`,
      [subject],
    )
  ).rows;
  return row ? { accountId: row.account_id, connectionId: row.connection_id } : null;
}

/**
 * Disconnect removes the connection's requests, pseudonym and seller binding in the
 * disconnect transaction. Pricing stops resolving the pseudonym at once. The withdrawal that
 * tells Pricing to delete its rows is queued under the pseudonym alone and published later by
 * `publishSellerMarketEvidenceWithdrawals`, in its own transaction and batched with other
 * connections' withdrawals, so the permanent event is not written by the transaction that
 * names the connection. Nothing is queued for a connection that never had evidence admitted.
 */
export async function withdrawSellerMarketEvidence(
  db: PgQueryable,
  scope: Readonly<{ accountId: string; connectionId: string }>,
): Promise<void> {
  await lockTcgplayerSellerAccount(db, scope.accountId);
  await db.query("DELETE FROM channel_seller_market_evidence_requests WHERE connection_id=$1 AND account_id=$2", [
    scope.connectionId,
    scope.accountId,
  ]);
  await deleteTcgplayerSellerBindings(db, scope);
  const [subject] = (
    await db.query<{ subject: string }>(
      `DELETE FROM channel_seller_market_evidence_subjects WHERE connection_id=$1 AND account_id=$2
       RETURNING subject::text AS subject`,
      [scope.connectionId, scope.accountId],
    )
  ).rows;
  if (!subject) return;
  await db.query(
    `INSERT INTO channel_seller_market_evidence_pending_withdrawals (subject,reason) VALUES ($1::uuid,'disconnected')
     ON CONFLICT (subject) DO NOTHING`,
    [subject.subject],
  );
}

/**
 * Publishes up to `limit` queued withdrawals, across connections, and removes them in the same
 * transaction. Pending rows hold only the pseudonym, so the batch records no seller.
 */
export async function publishSellerMarketEvidenceWithdrawals(
  db: PgQueryable,
  limit: number,
  now: Date,
  publish: (payload: ChannelSellerMarketEvidenceWithdrawnPayload) => Promise<void>,
): Promise<number> {
  const pending = (
    await db.query<{ subject: string; reason: "disconnected" }>(
      `DELETE FROM channel_seller_market_evidence_pending_withdrawals
       WHERE subject IN (
         SELECT subject FROM channel_seller_market_evidence_pending_withdrawals
         ORDER BY subject LIMIT $1 FOR UPDATE SKIP LOCKED)
       RETURNING subject::text AS subject, reason`,
      [limit],
    )
  ).rows;
  for (const row of pending.sort((a, b) => a.subject.localeCompare(b.subject)))
    await publish({ subject: row.subject, reason: row.reason, withdrawnAt: now.toISOString() });
  return pending.length;
}

/**
 * Account closure is terminal. Under the account's seller lock it records the closure, so
 * the account is never issued or admitted evidence, bound or imported again, and removes
 * every request, pseudonym and binding the account holds. Pricing reacts to the closure
 * itself, so nothing is queued for it.
 */
export async function eraseAccountSellerMarketEvidence(db: PgQueryable, accountId: string, now: Date): Promise<void> {
  await closeTcgplayerSellerAccount(db, accountId, now);
  await db.query("DELETE FROM channel_seller_market_evidence_requests WHERE account_id=$1", [accountId]);
  await db.query("DELETE FROM channel_seller_market_evidence_subjects WHERE account_id=$1", [accountId]);
  await deleteTcgplayerSellerBindings(db, { accountId });
}
