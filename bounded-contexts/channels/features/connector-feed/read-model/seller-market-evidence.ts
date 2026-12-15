import { createHash, randomUUID } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  parseTcgplayerMarketObservationRequest,
  type TcgplayerMarketObservationRequest,
} from "@chase-sets/tcgplayer-market-observations";
import type {
  ChannelSellerMarketEvidenceAdmittedPayload,
  ChannelSellerMarketEvidenceWithdrawnPayload,
} from "@chase-sets/event-core/public-event-payloads";
import { ConnectorPairingError } from "../domain/contracts";
import { bindTcgplayerSeller, deleteTcgplayerSellerBindings } from "../../tcgplayer-orders/read-model/seller-binding";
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
  // Order history import reports the same connection-salted digest into the same
  // binding. The connection answers for one TCGplayer seller; another is refused.
  if ((await bindTcgplayerSeller(db, scope, submission.seller, now)) === "mismatch") return "seller-mismatch";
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

/**
 * Disconnect removes the connection's requests and seller binding in the disconnect
 * transaction, and tells Pricing to delete the seller's projected rows for it. Nothing
 * is published for a connection that never bound a seller or issued a request.
 */
export async function withdrawSellerMarketEvidence(
  db: PgQueryable,
  scope: Readonly<{ accountId: string; connectionId: string }>,
  now: Date,
  publish: (payload: ChannelSellerMarketEvidenceWithdrawnPayload) => Promise<void>,
): Promise<void> {
  const requests = await db.query(
    "DELETE FROM channel_seller_market_evidence_requests WHERE connection_id=$1 AND account_id=$2",
    [scope.connectionId, scope.accountId],
  );
  const bound = await deleteTcgplayerSellerBindings(db, scope);
  if (!bound && (requests.rowCount ?? 0) === 0) return;
  await publish({
    accountId: scope.accountId,
    connectionId: scope.connectionId,
    reason: "disconnected",
    withdrawnAt: now.toISOString(),
  });
}

/** Account closure removes every request and binding the account holds. Pricing reacts to the closure itself. */
export async function eraseAccountSellerMarketEvidence(db: PgQueryable, accountId: string): Promise<void> {
  await db.query("DELETE FROM channel_seller_market_evidence_requests WHERE account_id=$1", [accountId]);
  await deleteTcgplayerSellerBindings(db, { accountId });
}
