import { createHash, randomUUID } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  parseTcgplayerMarketObservationRequest,
  type SecondaryProduct,
  type TcgplayerMarketObservationRequest,
} from "@chase-sets/tcgplayer-market-observations";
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
} from "../../tcgplayer-orders/read-model/seller-binding";
import {
  buildSellerMarketEvidenceRequest,
  marketProductChecks,
  parseSellerMarketEvidenceBatch,
  sellerMarketEvidenceCurrency,
  sellerMarketEvidencePayload,
  sellerMarketEvidencePosture,
  sellerMarketEvidenceProductsPerRequest,
  sellerMarketEvidenceRequestIntervalMs,
  sellerMarketEvidenceRequestLifetimeMs,
  sellerMarketEvidenceSkusPerProduct,
  type SellerMarketEvidenceRequestInput,
  type SellerMarketEvidenceSubmission,
} from "../domain/seller-market-evidence";
import type { SellerMarketEvidenceWork } from "../domain/seller-market-evidence-work";
import { marketSkusSql } from "./market-skus";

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
  expires_at: Date;
  admitted_digest: string | null;
};

export async function issueSellerMarketEvidenceRequest(
  db: PgQueryable,
  scope: SellerMarketEvidenceScope,
  input: SellerMarketEvidenceRequestInput,
  now: Date,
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
       (request_id,connection_id,account_id,pairing_id,grant_id,request,catalog_items,currency_code,issued_at,expires_at)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10)`,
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
    ],
  );
  return request;
}

/**
 * The claim side of the connector executor, called under the connector authority transaction.
 * With access granted it issues the next request when one is due: no answerable request is
 * outstanding, the last was issued at least the interval ago, and the seller has in-stock
 * products linked to a TCGplayer product. Products rotate, least recently requested first.
 * Without access it reports "permission" only when there is something to read, so a seller
 * with nothing to price is never asked for access. A closed account gets no work and no prompt.
 */
export async function claimSellerMarketEvidence(
  db: PgQueryable,
  scope: SellerMarketEvidenceScope,
  access: "required" | "granted",
  now: Date,
): Promise<SellerMarketEvidenceWork | "permission" | null> {
  // Read-only here: issuance takes the account's seller lock and checks again before inserting.
  if (await accountClosed(db, scope.accountId)) return null;
  if (access === "granted") {
    const [last] = (
      await db.query<{ issued_at: Date; expires_at: Date; admitted_digest: string | null }>(
        `SELECT issued_at,expires_at,admitted_digest FROM channel_seller_market_evidence_requests
         WHERE connection_id=$1 ORDER BY issued_at DESC LIMIT 1`,
        [scope.connectionId],
      )
    ).rows;
    if (
      last &&
      ((last.admitted_digest === null && new Date(last.expires_at).getTime() > now.getTime()) ||
        new Date(last.issued_at).getTime() + sellerMarketEvidenceRequestIntervalMs > now.getTime())
    )
      return null;
  }
  const products = await readDueProducts(db, scope, access === "granted" ? sellerMarketEvidenceProductsPerRequest : 1);
  if (!products.length) return null;
  if (access === "required") return "permission";
  const request = await issueSellerMarketEvidenceRequest(
    db,
    scope,
    { products, posture: sellerMarketEvidencePosture },
    now,
  );
  return { request, seller: (await readTcgplayerSellerBinding(db, scope.connectionId))?.seller ?? null };
}

const dueProductSkus = marketSkusSql({
  catalogItemId: "products.catalog_item_id",
  connectionId: "$1",
  accountId: "$2",
});

/**
 * The seller's in-stock catalog items with a linked TCGplayer product and at least one TCGplayer
 * SKU to read, least recently requested on this connection first. A request names one Item per
 * product, so a card and its foil listed under the same product take turns.
 */
async function readDueProducts(
  db: PgQueryable,
  scope: SellerMarketEvidenceScope,
  limit: number,
): Promise<SellerMarketEvidenceRequestInput["products"]> {
  const rows = await db.query<{ catalog_item_id: string; product_id: string; sku_ids: string[] }>(
    `WITH products AS (
       SELECT DISTINCT ref.catalog_item_id, split_part(ref.external_key, ':', 2)::bigint AS product_id
       FROM channels_inventory_item_facts item
       JOIN channels_external_catalog_item_reference_facts ref
         ON ref.provider_key='tcgplayer' AND ref.catalog_item_id=item.catalog_item_id AND ref.link_state='linked'
        AND ref.external_key ~ '^product:[1-9][0-9]{0,9}(:foil)?$'
       WHERE item.account_id=$2 AND item.total_quantity > 0
         AND item.catalog_item_id ~ '^[A-Za-z0-9_:-]{1,128}$'
     ), requested AS (
       SELECT asked.key::bigint AS product_id, asked.value AS catalog_item_id, max(issued_at) AS requested_at
       FROM channel_seller_market_evidence_requests, jsonb_each_text(catalog_items) AS asked
       WHERE connection_id=$1 GROUP BY 1,2
     ), due AS (
       SELECT DISTINCT ON (products.product_id) products.catalog_item_id, products.product_id, requested.requested_at
       FROM products LEFT JOIN requested USING (product_id, catalog_item_id)
       WHERE products.product_id <= 2147483647
         AND EXISTS (${dueProductSkus})
       ORDER BY products.product_id, requested.requested_at NULLS FIRST, products.catalog_item_id
     )
     SELECT products.catalog_item_id, products.product_id::text AS product_id,
       ARRAY(SELECT sku_id::text FROM (${dueProductSkus}) skus ORDER BY skus.sku_id LIMIT $4) AS sku_ids
     FROM due AS products
     ORDER BY products.requested_at NULLS FIRST, products.product_id
     LIMIT $3`,
    [scope.connectionId, scope.accountId, limit, sellerMarketEvidenceSkusPerProduct],
  );
  return rows.rows.map((row) => ({
    catalogItemId: row.catalog_item_id,
    providerProductId: Number(row.product_id),
    skuIds: row.sku_ids.map(Number),
  }));
}

/**
 * Admits one answer to one issued request. Callers hold the connector authority
 * transaction, so the grant checked here is the grant presented by the extension.
 * An identical retry after a lost response is acknowledged without a second fact;
 * any other second answer is refused.
 */
export async function admitSellerMarketEvidence(
  db: PgQueryable,
  scope: SellerMarketEvidenceScope,
  submission: SellerMarketEvidenceSubmission,
  now: Date,
  publish: (payload: ChannelSellerMarketEvidenceAdmittedPayload) => Promise<void>,
): Promise<SellerMarketEvidenceAdmission> {
  // The account lock comes before the request row, the same order closure takes them in.
  if ((await lockTcgplayerSellerAccount(db, scope.accountId)) === "closed")
    throw new ConnectorPairingError("authorization-refused");
  const [row] = (
    await db.query<RequestRow>(
      `SELECT pairing_id,grant_id,request,catalog_items,currency_code,expires_at,admitted_digest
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
  await db.query(
    `UPDATE channel_seller_market_evidence_requests SET admitted_digest=$2,admitted_at=$3,product_checks=$4::jsonb
     WHERE request_id=$1::uuid`,
    [
      submission.requestId,
      digest,
      now,
      JSON.stringify(marketProductChecks(batch.products as readonly SecondaryProduct[], now)),
    ],
  );
  await publish({
    ...sellerMarketEvidencePayload(
      await sellerMarketEvidenceSubject(db, scope, now),
      request,
      row.catalog_items,
      batch,
    ),
    currencyCode: row.currency_code,
  });
  return "admitted";
}

async function accountClosed(db: PgQueryable, accountId: string) {
  const closed = await db.query(
    "SELECT 1 FROM channel_tcgplayer_seller_binding_accounts WHERE account_id=$1 AND closed_at IS NOT NULL",
    [accountId],
  );
  return closed.rows.length > 0;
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
