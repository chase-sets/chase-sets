import { createHash, randomUUID } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  parseTcgplayerMarketObservationRequest,
  type TcgplayerMarketObservationRequest,
} from "@chase-sets/tcgplayer-market-observations";
import type { ChannelSellerMarketEvidenceAdmittedPayload } from "@chase-sets/event-core/public-event-payloads";
import { ConnectorPairingError } from "../domain/contracts";
import { readHistorySeller } from "../../tcgplayer-orders/read-model/history";
import {
  buildSellerMarketEvidenceRequest,
  parseSellerMarketEvidenceBatch,
  sellerMarketEvidenceCurrency,
  sellerMarketEvidencePayload,
  sellerMarketEvidenceRequestLifetimeMs,
  type SellerMarketEvidenceRequestInput,
  type SellerMarketEvidenceSubmission,
} from "../domain/seller-market-evidence";

/** The live pairing and grant the request is issued to. A replaced or revoked grant cannot answer it. */
export type SellerMarketEvidenceScope = Readonly<{
  connectionId: string;
  accountId: string;
  pairingId: string;
  grantId: string;
}>;
export type SellerMarketEvidenceAdmission = "admitted" | "already-admitted";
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
  // Order history import reports the same connection-salted digest. Once it has seen
  // the signed-in seller, market evidence must come from that same seller.
  const historySeller = await readHistorySeller(db, scope.connectionId);
  if (historySeller !== null && historySeller !== submission.seller)
    throw new ConnectorPairingError("authorization-refused");
  const bound = await db.query<{ seller_digest: string }>(
    `INSERT INTO channel_seller_market_evidence_sellers (connection_id,account_id,seller_digest,bound_at)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (connection_id) DO UPDATE SET connection_id=EXCLUDED.connection_id
     RETURNING seller_digest`,
    [scope.connectionId, scope.accountId, submission.seller, now],
  );
  // The connection answers for one TCGplayer seller. Another signed-in account is refused.
  if (bound.rows[0]?.seller_digest !== submission.seller) throw new ConnectorPairingError("authorization-refused");
  await db.query(
    `UPDATE channel_seller_market_evidence_requests SET admitted_digest=$2,admitted_at=$3 WHERE request_id=$1::uuid`,
    [submission.requestId, digest, now],
  );
  await publish({
    ...sellerMarketEvidencePayload(scope, request, row.catalog_items, batch),
    currencyCode: row.currency_code,
  });
  return "admitted";
}
