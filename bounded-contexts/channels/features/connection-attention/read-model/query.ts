import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { SELLER_ATTENTION_SEVERITY_RANK } from "@chase-sets/seller-attention-queue";
import { identity } from "../../connection-health/domain/codecs";
import { openHealthReasonGenerations, readAccountHealthSnapshots } from "../../connection-health/read-model/store";
import {
  manualAttentionQuerySql,
  readManualAttentionContributions,
} from "../../manual-sync/read-model/attention-query";
import { openEbayListingChangesSql } from "../../ebay-publication/read-model/outside-changes";
import { openDifferenceMemberSql } from "../../reconciliation/read-model/differences";
import { ChannelAttentionError, type ChannelConnectionAttention } from "../domain/contracts";
import { readConnectorAttentionContributions } from "./connector-contribution";
import { readOrderAttentionBatch } from "./order-contributions";

const openHealthSql = `SELECT health.connection_id, reason, (reason->'opening'->>'occurredAt')::timestamptz AS opened_at
  FROM channel_connection_health AS health CROSS JOIN LATERAL jsonb_array_elements(health.reasons) AS reason
  WHERE health.account_id=$1 AND reason->>'state' <> 'closed'
    AND NOT (reason->>'reasonCode'='drift' AND EXISTS (
      SELECT 1 FROM channel_reconciliation_state AS run WHERE run.connection_id=health.connection_id
        AND run.account_id=health.account_id AND run.provider_key<>'tcgplayer'
        AND run.drift_generation->>'fingerprint'=reason->>'fingerprint'
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(run.drift_generation->'members') AS member
          WHERE member->>'kind' IN ('foreign-edit','structural'))))
    AND NOT EXISTS (SELECT 1 FROM channel_connection_attention AS attention
      WHERE attention.account_id=$1 AND attention.connection_id=health.connection_id
        AND attention.reason_code=reason->>'reasonCode'
        AND attention.reason_generation=(reason->>'generation')::bigint
        AND attention.fingerprint=reason->>'fingerprint' AND attention.resolved_at IS NOT NULL)`;

/**
 * TCGplayer health says only whether its Live evidence is usable, so its listing differences open no health
 * reason and are attention of their own.
 */
const openListingDriftSql = `SELECT run.connection_id, run.updated_at AS opened_at
  FROM channel_reconciliation_state AS run
  JOIN channel_connections AS connection ON connection.connection_id=run.connection_id
    AND connection.account_id=run.account_id AND connection.status<>'disconnected'
  WHERE run.account_id=$1 AND run.provider_key='tcgplayer' AND run.drift_generation IS NOT NULL
    AND EXISTS (SELECT 1 FROM jsonb_array_elements(run.drift_generation->'members') AS member
      WHERE ${openDifferenceMemberSql})`;

/** eBay's listings are compared one by one, so what is open there comes from those looks. */
const openEbayListingChanges = openEbayListingChangesSql("$1");

export async function readConnectionAttention(
  db: PgQueryable,
  input: Readonly<{ accountId: string; connectionId?: string; orderCursor?: string }>,
): Promise<readonly ChannelConnectionAttention[]> {
  const accountId = identity(input.accountId);
  const connectionId = input.connectionId === undefined ? null : identity(input.connectionId);
  const keys = await db.query<{ connection_id: string }>(
    connectionId === null
      ? `
    WITH manual AS (${manualAttentionQuerySql}), health AS (${openHealthSql}),
    drift AS (${openListingDriftSql} UNION ALL ${openEbayListingChanges}),
    eligible AS (SELECT connection_id, observed_at::timestamptz AS opened_at,
      CASE WHEN clamp_state='recovery' OR run_state='application-unknown' THEN $3::int ELSE $4::int END AS severity_rank FROM manual
      UNION ALL SELECT connection_id, opened_at,
        CASE WHEN reason->>'state'='failing' THEN $2::int ELSE $3::int END AS severity_rank FROM health
      UNION ALL SELECT connection_id,opened_at,$3::int FROM drift
      UNION ALL SELECT connection_id,opened_at,$3::int FROM channel_order_attention WHERE account_id=$1 AND resolved_at IS NULL)
    SELECT connection_id FROM eligible GROUP BY connection_id
    ORDER BY max(severity_rank) DESC, min(opened_at), connection_id LIMIT 100`
      : `SELECT connection_id FROM channel_connections WHERE account_id=$1 AND connection_id=$2`,
    connectionId === null
      ? [
          accountId,
          SELLER_ATTENTION_SEVERITY_RANK.critical,
          SELLER_ATTENTION_SEVERITY_RANK.warning,
          SELLER_ATTENTION_SEVERITY_RANK.info,
        ]
      : [accountId, connectionId],
  );
  if (connectionId !== null && keys.rows.length === 0) throw new ChannelAttentionError("connection-not-found");
  const ids = keys.rows.map((row) => row.connection_id);
  if (ids.length === 0) return [];
  let firstFailure: unknown;
  let failed = false;
  const reads = [
    Promise.resolve()
      .then(() => readManualAttentionContributions(db, accountId, ids))
      .catch((error: unknown) => {
        if (!failed) {
          failed = true;
          firstFailure = error;
        }
        throw error;
      }),
    Promise.resolve()
      .then(() => readAccountHealthSnapshots(db, accountId, ids))
      .catch((error: unknown) => {
        if (!failed) {
          failed = true;
          firstFailure = error;
        }
        throw error;
      }),
    Promise.resolve()
      .then(() =>
        db.query<{
          connection_id: string;
          reason_code: string | null;
          reason_generation: string | null;
          fingerprint: string | null;
          affected_count: number | null;
          drift_visible: boolean | null;
          drift_observed_at: Date | string | null;
        }>(
          `
      SELECT connection.connection_id,attention.reason_code,attention.reason_generation::text,attention.fingerprint,
        CASE WHEN ebay.total IS NOT NULL THEN ebay.total WHEN run.drift_generation IS NULL THEN NULL ELSE (
          SELECT count(*)::int FROM jsonb_array_elements(run.drift_generation->'members') AS member
          WHERE ${openDifferenceMemberSql}
        ) END AS affected_count,
        CASE WHEN run.drift_generation IS NULL OR connection.provider_key='tcgplayer' THEN NULL ELSE EXISTS (
          SELECT 1 FROM jsonb_array_elements(run.drift_generation->'members') AS member
          WHERE member->>'kind' IN ('foreign-edit','structural')) END AS drift_visible,
        CASE WHEN ebay.total IS NOT NULL THEN ebay.opened_at
          WHEN connection.provider_key='tcgplayer' AND connection.status<>'disconnected'
          THEN run.updated_at END AS drift_observed_at
      FROM channel_connections AS connection
      LEFT JOIN channel_connection_health AS health ON health.connection_id=connection.connection_id AND health.account_id=connection.account_id
      LEFT JOIN channel_reconciliation_state AS run ON run.connection_id=connection.connection_id AND run.account_id=connection.account_id
        AND (connection.provider_key='tcgplayer'
          OR health.reasons @> jsonb_build_array(jsonb_build_object('reasonCode','drift','fingerprint',run.drift_generation->>'fingerprint')))
      LEFT JOIN (SELECT connection_id,count(*)::int AS total,max(opened_at) AS opened_at
        FROM (${openEbayListingChanges}) AS open GROUP BY connection_id) AS ebay ON ebay.connection_id=connection.connection_id
      LEFT JOIN channel_connection_attention AS attention ON attention.connection_id=connection.connection_id
        AND attention.account_id=connection.account_id AND attention.resolved_at IS NOT NULL
        AND health.reasons @> jsonb_build_array(jsonb_build_object('reasonCode',attention.reason_code,'generation',attention.reason_generation,'fingerprint',attention.fingerprint))
      WHERE connection.account_id=$1 AND connection.connection_id=ANY($2::text[])`,
          [accountId, ids],
        ),
      )
      .catch((error: unknown) => {
        if (!failed) {
          failed = true;
          firstFailure = error;
        }
        throw error;
      }),
    Promise.resolve()
      .then(() => readOrderAttentionBatch(db, accountId, ids, input.orderCursor))
      .catch((error: unknown) => {
        if (!failed) {
          failed = true;
          firstFailure = error;
        }
        throw error;
      }),
    Promise.resolve()
      .then(() => readConnectorAttentionContributions(db, accountId, ids))
      .catch((error: unknown) => {
        if (!failed) {
          failed = true;
          firstFailure = error;
        }
        throw error;
      }),
  ] as const;
  const [manual, health, resolutions, orders, connector] = await Promise.all(reads).catch(async (error: unknown) => {
    await Promise.allSettled(reads);
    throw failed ? firstFailure : error;
  });
  return ids.map((id) => {
    const snapshot = health.get(id);
    const run = resolutions.rows.find((row) => row.connection_id === id);
    const affected = run?.affected_count;
    const driftObservedAt = affected && run?.drift_observed_at ? new Date(run.drift_observed_at).toISOString() : null;
    return {
      connectionId: id,
      healthState: snapshot?.state ?? "unknown",
      health: (snapshot ? openHealthReasonGenerations(snapshot) : []).filter(
        (reason) =>
          (reason.reasonCode !== "drift" || run?.drift_visible !== false) &&
          !resolutions.rows.some(
            (row) =>
              row.connection_id === id &&
              row.reason_code === reason.reasonCode &&
              Number(row.reason_generation) === reason.generation &&
              row.fingerprint === reason.fingerprint,
          ),
      ),
      manual: manual.find((row) => row.connectionId === id) ?? null,
      orders: orders.get(id)!,
      connector: connector.get(id) ?? null,
      ...(affected === null || affected === undefined
        ? {}
        : {
            drift: {
              affectedListingCount: Math.min(affected, 100),
              hasMore: affected > 100 ? (1 as const) : (0 as const),
              ...(driftObservedAt ? { observedAt: driftObservedAt } : {}),
            },
          }),
    };
  });
}
