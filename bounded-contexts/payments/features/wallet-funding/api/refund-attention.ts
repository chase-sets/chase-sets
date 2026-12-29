import type { PgQueryable } from "@chase-sets/event-core-postgres";

/** The processor does not say whether it took a captured funding's money back, or gave a paid refund's back. */
export const RETURNED_MONEY_UNKNOWN = "funding-returned-money-unknown";
/** It is asked again every hour, so this many hours without an answer is not a passing fault. */
const RETURNED_MONEY_UNKNOWN_HOURS = 6;

/** A refund of the payment that the funding did not make, as the last complete list showed it. */
export type WalletFundingForeignRefundItem = Readonly<{
  processorRefundReference: string;
  amount: string | null;
  currencyCode: string | null;
  status: string;
}>;

/**
 * One Wallet Funding Refund matter for an operator.
 *
 * - `recorded`: the processor reported something that contradicts what is on record for the refund,
 *   or named a refund this funding cannot identify. `reason` is the recorded reason and
 *   `attentionIndex` its place in the funding's list, which is how it is acknowledged. A recorded
 *   `refund_terminal_outcome_conflict` also keeps that refund from being released or credited;
 *   `operationStatus` shows where the refund stands.
 * - `waiting`: a refund that cannot go on by itself. `reason` is its exception, or
 *   `refund-success-after-failure-unverified` while a late success has not been checked. A refused
 *   creation held beside other refunds of the payment carries what the last complete list showed.
 *   `funding-returned-money-unknown` names no refund: for hours the processor has not said whether the
 *   funding's payment was disputed or a paid refund of it failed. It ends by itself with an answer.
 *
 * `acknowledgement` is set once an operator has taken the matter on: for a recorded matter by
 * acknowledging it, for a held refused creation by having it looked at again since what the list
 * shows last changed. An acknowledged matter is not counted and is listed only when asked for.
 */
export type WalletFundingRefundAttentionItem = Readonly<{
  kind: "recorded" | "waiting";
  fundingId: string;
  accountId: string;
  refundId: string | null;
  reason: string;
  processorRefundReference: string | null;
  status: string | null;
  operationStatus: string | null;
  at: string | null;
  attentionIndex: number | null;
  acknowledgement: Readonly<{ by: string; reason: string; at: string }> | null;
  foreignRefunds: readonly WalletFundingForeignRefundItem[] | null;
  liveRefundTotal: string | null;
}>;

export type WalletFundingRefundAttentionPage = Readonly<{
  /** Matters no operator has taken on yet, across accounts. */
  total: number;
  /** The recorded ones among them. */
  recordedTotal: number;
  /** Matters an operator has taken on. They stay on record. */
  acknowledgedTotal: number;
  items: readonly WalletFundingRefundAttentionItem[];
}>;

const ITEMS = `
  WITH recorded AS (
    SELECT p.funding_id, p.account_id, 'recorded' AS kind, a.value->>'reason' AS reason,
      COALESCE(a.value->'observation'->>'refundId', a.value->'reservation'->>'refundId') AS refund_id,
      a.value->'observation'->>'processorRefundReference' AS processor_refund_reference,
      a.value->'observation'->>'status' AS status,
      p.state->'refunds'->COALESCE(a.value->'observation'->>'refundId', a.value->'reservation'->>'refundId')
        ->>'status' AS operation_status,
      COALESCE(a.value->'observation'->>'at', a.value->>'at') AS at,
      (a.ordinality - 1)::int AS attention_index,
      CASE WHEN jsonb_typeof(a.value->'acknowledgement') = 'object' THEN a.value->'acknowledgement' END
        AS acknowledgement,
      NULL::jsonb AS other_refunds
    FROM payments_wallet_funding_pages p,
      jsonb_array_elements(COALESCE(p.state->'refundAttention', '[]'::jsonb)) WITH ORDINALITY AS a(value, ordinality)
  ), waiting AS (
    SELECT p.funding_id, p.account_id, 'waiting' AS kind,
      CASE WHEN jsonb_typeof(r.value->'unverifiedSuccess') = 'object'
        THEN 'refund-success-after-failure-unverified' ELSE r.value->>'exception' END AS reason,
      r.key AS refund_id,
      r.value->>'processorRefundReference' AS processor_refund_reference,
      r.value->>'status' AS status,
      r.value->>'status' AS operation_status,
      r.value->>'updatedAt' AS at,
      NULL::int AS attention_index,
      CASE WHEN jsonb_typeof(r.value->'unverifiedSuccess') IS DISTINCT FROM 'object'
          AND jsonb_typeof(r.value->'recheck') = 'object'
          AND r.value->'recheck'->>'at' >= COALESCE(r.value->'otherRefunds'->>'at', r.value->>'updatedAt')
        THEN r.value->'recheck' END AS acknowledgement,
      CASE WHEN jsonb_typeof(r.value->'otherRefunds') = 'object' THEN r.value->'otherRefunds' END AS other_refunds
    FROM payments_wallet_funding_pages p, jsonb_each(COALESCE(p.state->'refunds', '{}'::jsonb)) r
    WHERE r.value->>'exception' = 'create-rejected-unknown-live-refund'
      OR jsonb_typeof(r.value->'unverifiedSuccess') = 'object'
  ), unanswered AS (
    SELECT c.funding_id, c.account_id, 'waiting' AS kind, '${RETURNED_MONEY_UNKNOWN}' AS reason,
      NULL::text AS refund_id, NULL::text AS processor_refund_reference, NULL::text AS status,
      NULL::text AS operation_status,
      to_char(c.returned_money_unanswered_since AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,
      NULL::int AS attention_index, NULL::jsonb AS acknowledgement, NULL::jsonb AS other_refunds
    FROM payments_wallet_funding_creation_reservations c
    WHERE c.returned_money_unanswered_since <= now() - interval '${RETURNED_MONEY_UNKNOWN_HOURS} hours'
  ), items AS (SELECT * FROM recorded UNION ALL SELECT * FROM waiting UNION ALL SELECT * FROM unanswered)`;

type OtherRefunds = Readonly<{ foreignRefunds?: unknown; liveRefundTotal?: unknown }>;

function foreignRefunds(value: OtherRefunds | null): readonly WalletFundingForeignRefundItem[] | null {
  if (!value || !Array.isArray(value.foreignRefunds)) return null;
  const text = (member: unknown) => (typeof member === "string" ? member : null);
  return (value.foreignRefunds as readonly Record<string, unknown>[]).map((refund) => ({
    processorRefundReference: text(refund.processorRefundReference) ?? "",
    amount: text(refund.amount),
    currencyCode: text(refund.currencyCode),
    status: text(refund.status) ?? "unknown",
  }));
}

function acknowledgement(
  value: Readonly<Record<string, unknown>> | null,
): WalletFundingRefundAttentionItem["acknowledgement"] {
  return value && typeof value.by === "string" && typeof value.reason === "string" && typeof value.at === "string"
    ? { by: value.by, reason: value.reason, at: value.at }
    : null;
}

/**
 * Lists, across accounts, the Wallet Funding Refund matters for an operator, newest first. By
 * default only those no operator has taken on; `includeAcknowledged` adds the rest. The totals are
 * the same either way. It reads the funding pages, so it shows what the projection has caught up to.
 */
export async function listWalletFundingRefundAttention(
  db: PgQueryable,
  params: Readonly<{ limit?: number; offset?: number; includeAcknowledged?: boolean }> = {},
): Promise<WalletFundingRefundAttentionPage> {
  const limit = Math.min(Math.max(Math.trunc(Number(params.limit ?? 50)) || 50, 1), 200);
  const offset = Math.max(Math.trunc(Number(params.offset ?? 0)) || 0, 0);
  const totals = await db.query<{ total: number; recorded_total: number; acknowledged_total: number }>(
    `${ITEMS}
     SELECT (count(*) FILTER (WHERE acknowledgement IS NULL))::int AS total,
       (count(*) FILTER (WHERE acknowledgement IS NULL AND kind = 'recorded'))::int AS recorded_total,
       (count(*) FILTER (WHERE acknowledgement IS NOT NULL))::int AS acknowledged_total
     FROM items`,
  );
  const rows = await db.query<{
    funding_id: string;
    account_id: string;
    kind: "recorded" | "waiting";
    reason: string;
    refund_id: string | null;
    processor_refund_reference: string | null;
    status: string | null;
    operation_status: string | null;
    at: string | null;
    attention_index: number | null;
    acknowledgement: Readonly<Record<string, unknown>> | null;
    other_refunds: OtherRefunds | null;
  }>(
    `${ITEMS}
     SELECT funding_id, account_id, kind, reason, refund_id, processor_refund_reference, status, operation_status,
       at, attention_index, acknowledgement, other_refunds
     FROM items WHERE $3::boolean OR acknowledgement IS NULL
     ORDER BY at DESC NULLS LAST, funding_id ASC, refund_id ASC NULLS LAST, reason ASC
     LIMIT $1 OFFSET $2`,
    [limit, offset, params.includeAcknowledged === true],
  );
  return {
    total: Number(totals.rows[0]?.total ?? 0),
    recordedTotal: Number(totals.rows[0]?.recorded_total ?? 0),
    acknowledgedTotal: Number(totals.rows[0]?.acknowledged_total ?? 0),
    items: rows.rows.map((row) => ({
      kind: row.kind,
      fundingId: row.funding_id,
      accountId: row.account_id,
      refundId: row.refund_id,
      reason: row.reason,
      processorRefundReference: row.processor_refund_reference,
      status: row.status,
      operationStatus: row.operation_status,
      at: row.at,
      attentionIndex: row.attention_index === null ? null : Number(row.attention_index),
      acknowledgement: acknowledgement(row.acknowledgement),
      foreignRefunds: foreignRefunds(row.other_refunds),
      liveRefundTotal:
        typeof row.other_refunds?.liveRefundTotal === "string" ? row.other_refunds.liveRefundTotal : null,
    })),
  };
}

/**
 * How many refund creations the processor refused for good since `since`, by the processor's code.
 * A refusal is counted by when it was recorded, so one that is settled later is not counted again.
 */
export async function countRefusedRefundCreations(
  db: PgQueryable,
  since: string,
): Promise<Readonly<{ total: number; byCode: Readonly<Record<string, number>> }>> {
  const result = await db.query<{ code: string; count: number }>(
    `SELECT COALESCE(r.value->'rejection'->>'code', r.value->'rejection'->>'messageCode',
         r.value->'rejection'->>'type', 'unknown') AS code, count(*)::int AS count
     FROM payments_wallet_funding_pages p, jsonb_each(COALESCE(p.state->'refunds', '{}'::jsonb)) r
     WHERE jsonb_typeof(r.value->'rejection') = 'object' AND r.value->>'rejectedAt' >= $1
     GROUP BY 1 ORDER BY 1`,
    [since],
  );
  const byCode = Object.fromEntries(result.rows.map((row) => [row.code, Number(row.count)]));
  return { total: Object.values(byCode).reduce((sum, count) => sum + count, 0), byCode };
}
