import type { PgQueryable } from "@chase-sets/event-core-postgres";

/**
 * One Wallet Funding Refund matter a person has to look at.
 *
 * - `recorded`: the processor reported something that contradicts what is on record for the refund,
 *   or named a refund this funding cannot identify. `reason` is the recorded reason.
 * - `waiting`: a refund that cannot go on by itself. `reason` is its exception, or
 *   `refund-success-after-failure-unverified` while a late success has not been checked.
 */
export type WalletFundingRefundAttentionItem = Readonly<{
  kind: "recorded" | "waiting";
  fundingId: string;
  accountId: string;
  refundId: string | null;
  reason: string;
  processorRefundReference: string | null;
  status: string | null;
  at: string | null;
}>;

export type WalletFundingRefundAttentionPage = Readonly<{
  total: number;
  recordedTotal: number;
  items: readonly WalletFundingRefundAttentionItem[];
}>;

const ITEMS = `
  WITH recorded AS (
    SELECT p.funding_id, p.account_id, 'recorded' AS kind, a.value->>'reason' AS reason,
      COALESCE(a.value->'observation'->>'refundId', a.value->'reservation'->>'refundId') AS refund_id,
      a.value->'observation'->>'processorRefundReference' AS processor_refund_reference,
      a.value->'observation'->>'status' AS status,
      COALESCE(a.value->'observation'->>'at', a.value->>'at') AS at
    FROM payments_wallet_funding_pages p,
      jsonb_array_elements(COALESCE(p.state->'refundAttention', '[]'::jsonb)) a
  ), waiting AS (
    SELECT p.funding_id, p.account_id, 'waiting' AS kind,
      CASE WHEN jsonb_typeof(r.value->'unverifiedSuccess') = 'object'
        THEN 'refund-success-after-failure-unverified' ELSE r.value->>'exception' END AS reason,
      r.key AS refund_id,
      r.value->>'processorRefundReference' AS processor_refund_reference,
      r.value->>'status' AS status,
      r.value->>'updatedAt' AS at
    FROM payments_wallet_funding_pages p, jsonb_each(COALESCE(p.state->'refunds', '{}'::jsonb)) r
    WHERE r.value->>'exception' = 'create-rejected-unknown-live-refund'
      OR jsonb_typeof(r.value->'unverifiedSuccess') = 'object'
  ), items AS (SELECT * FROM recorded UNION ALL SELECT * FROM waiting)`;

/**
 * Lists, across accounts, the Wallet Funding Refund matters that wait for a person, newest first.
 * It reads the funding pages, so it shows what the projection has caught up to.
 */
export async function listWalletFundingRefundAttention(
  db: PgQueryable,
  params: Readonly<{ limit?: number; offset?: number }> = {},
): Promise<WalletFundingRefundAttentionPage> {
  const limit = Math.min(Math.max(Math.trunc(Number(params.limit ?? 50)) || 50, 1), 200);
  const offset = Math.max(Math.trunc(Number(params.offset ?? 0)) || 0, 0);
  const totals = await db.query<{ total: number; recorded_total: number }>(
    `${ITEMS}
     SELECT count(*)::int AS total, (count(*) FILTER (WHERE kind = 'recorded'))::int AS recorded_total FROM items`,
  );
  const rows = await db.query<{
    funding_id: string;
    account_id: string;
    kind: "recorded" | "waiting";
    reason: string;
    refund_id: string | null;
    processor_refund_reference: string | null;
    status: string | null;
    at: string | null;
  }>(
    `${ITEMS}
     SELECT funding_id, account_id, kind, reason, refund_id, processor_refund_reference, status, at
     FROM items ORDER BY at DESC NULLS LAST, funding_id ASC, refund_id ASC NULLS LAST, reason ASC
     LIMIT $1 OFFSET $2`,
    [limit, offset],
  );
  return {
    total: Number(totals.rows[0]?.total ?? 0),
    recordedTotal: Number(totals.rows[0]?.recorded_total ?? 0),
    items: rows.rows.map((row) => ({
      kind: row.kind,
      fundingId: row.funding_id,
      accountId: row.account_id,
      refundId: row.refund_id,
      reason: row.reason,
      processorRefundReference: row.processor_refund_reference,
      status: row.status,
      at: row.at,
    })),
  };
}

/** How many refund creations the processor refused for good since `since`, by the processor's code. */
export async function countRefusedRefundCreations(
  db: PgQueryable,
  since: string,
): Promise<Readonly<{ total: number; byCode: Readonly<Record<string, number>> }>> {
  const result = await db.query<{ code: string; count: number }>(
    `SELECT COALESCE(r.value->'rejection'->>'code', r.value->'rejection'->>'messageCode',
         r.value->'rejection'->>'type', 'unknown') AS code, count(*)::int AS count
     FROM payments_wallet_funding_pages p, jsonb_each(COALESCE(p.state->'refunds', '{}'::jsonb)) r
     WHERE jsonb_typeof(r.value->'rejection') = 'object' AND r.value->>'updatedAt' >= $1
     GROUP BY 1 ORDER BY 1`,
    [since],
  );
  const byCode = Object.fromEntries(result.rows.map((row) => [row.code, Number(row.count)]));
  return { total: Object.values(byCode).reduce((sum, count) => sum + count, 0), byCode };
}
