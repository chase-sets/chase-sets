import { randomUUID } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  skuReadCooldownMs,
  skuReadMaxRetryAfterSeconds,
  skuReadsAnswered,
  type SkuReadResult,
  type SkuReadWork,
} from "../domain/sku-reads";
import { completeReadWindow } from "./dispatch-window";

type Scope = Readonly<{ connectionId: string; accountId: string; pairingId: string; grantId: string }>;

// Every call runs under the connection's live pairing lock (`withAuthority`).

/** Whether the connection's provider dispatch window is still closed (another read, or a cooldown). */
export async function skuReadWindowClosed(db: PgQueryable, connectionId: string, now: Date): Promise<boolean> {
  const window = await db.query(
    "SELECT 1 FROM channel_connector_dispatch_windows WHERE connection_id=$1 AND not_before>$2",
    [connectionId, now],
  );
  return window.rows.length > 0;
}

/**
 * Takes the connection's provider dispatch window for one SKU read and records the work issued
 * against the pairing and grant asking for it. Returns false, issuing nothing, when the window is
 * not free. An unanswered window reopens a minute after the lease, as order history's does.
 */
export async function issueSkuReadClaims(
  db: PgQueryable,
  scope: Scope,
  work: readonly SkuReadWork[],
  leaseUntil: Date,
  now: Date,
): Promise<boolean> {
  const lease = randomUUID();
  const window = await db.query(
    `INSERT INTO channel_connector_dispatch_windows(connection_id,pairing_id,reservation_id,nonce,cooldown_ms,not_before,completed)
     VALUES($1,$2,'sku-reads:'||$3::text,$3::uuid,$4,$5,false)
     ON CONFLICT(connection_id) DO UPDATE SET pairing_id=$2,reservation_id=EXCLUDED.reservation_id,
       nonce=EXCLUDED.nonce,cooldown_ms=$4,not_before=$5,completed=false
     WHERE channel_connector_dispatch_windows.not_before<=$6 RETURNING nonce`,
    [scope.connectionId, scope.pairingId, lease, skuReadCooldownMs, new Date(leaseUntil.getTime() + 60_000), now],
  );
  if (!window.rows.length) return false;
  await db.query("DELETE FROM channel_connector_sku_read_claims WHERE connection_id=$1 AND lease_until<=$2", [
    scope.connectionId,
    now,
  ]);
  await db.query(
    `INSERT INTO channel_connector_sku_read_claims AS issued
       (connection_id,sku_id,pairing_id,grant_id,account_id,product_id,evidence_digest,claim,lease,lease_until)
     SELECT $1,item.sku_id,$2,$3,$4,item.product_id,item.evidence_digest,item.claim,$6::uuid,$7
     FROM jsonb_to_recordset($5::jsonb) AS item(sku_id text, product_id text, evidence_digest text, claim bigint)
     ON CONFLICT (connection_id,sku_id) DO UPDATE SET pairing_id=EXCLUDED.pairing_id,grant_id=EXCLUDED.grant_id,
       account_id=EXCLUDED.account_id,product_id=EXCLUDED.product_id,evidence_digest=EXCLUDED.evidence_digest,
       claim=EXCLUDED.claim,lease=EXCLUDED.lease,lease_until=EXCLUDED.lease_until`,
    [
      scope.connectionId,
      scope.pairingId,
      scope.grantId,
      scope.accountId,
      JSON.stringify(
        work.map((item) => ({
          sku_id: item.skuId,
          product_id: item.productId,
          evidence_digest: item.evidenceDigest,
          claim: item.claim,
        })),
      ),
      lease,
      leaseUntil,
    ],
  );
  return true;
}

/**
 * Admits results only by consuming the claims they answer: issued to this pairing and grant, for
 * this account, under the same Inventory claim and evidence, and still leased. An observation of
 * another product than the one issued is dropped. An answered read reopens the dispatch window at
 * once; any other keeps it closed for the normal cooldown, or TCGplayer's own Retry-After when the
 * connector was throttled, so the next provider read on the connection (SKU or order history) waits
 * for it. Null when nothing was issued for them.
 */
export async function consumeSkuReadClaims(
  db: PgQueryable,
  scope: Scope,
  results: readonly SkuReadResult[],
  retryAfterSeconds: number | null,
  now: Date,
): Promise<readonly SkuReadResult[] | null> {
  const consumed = await db.query<{ sku_id: string; product_id: string; lease: string }>(
    `DELETE FROM channel_connector_sku_read_claims AS issued
     USING unnest($5::text[],$6::bigint[],$7::text[]) AS answered(sku_id,claim,evidence_digest)
     WHERE issued.connection_id=$1 AND issued.pairing_id=$2 AND issued.grant_id=$3 AND issued.account_id=$4
       AND issued.sku_id=answered.sku_id AND issued.claim=answered.claim
       AND issued.evidence_digest=answered.evidence_digest AND issued.lease_until>$8
     RETURNING issued.sku_id,issued.product_id,issued.lease::text`,
    [
      scope.connectionId,
      scope.pairingId,
      scope.grantId,
      scope.accountId,
      results.map((result) => result.skuId),
      results.map((result) => result.claim),
      results.map((result) => result.evidenceDigest),
      now,
    ],
  );
  if (!consumed.rows.length) return null;
  const cooldownMs =
    retryAfterSeconds === null
      ? skuReadsAnswered(results)
        ? 0
        : skuReadCooldownMs
      : Math.max(skuReadCooldownMs, Math.min(retryAfterSeconds, skuReadMaxRetryAfterSeconds) * 1000);
  for (const lease of new Set(consumed.rows.map((row) => row.lease)))
    await completeReadWindow(
      db,
      scope.connectionId,
      scope.pairingId,
      { reservationId: "sku-reads:" + lease, nonce: lease, cooldownMs },
      now,
    );
  const products = new Map(consumed.rows.map((row) => [row.sku_id, row.product_id]));
  return results.filter((result) => {
    const productId = products.get(result.skuId);
    if (productId === undefined) return false;
    return result.outcome.kind !== "observed" || result.outcome.facts.productId === productId;
  });
}
