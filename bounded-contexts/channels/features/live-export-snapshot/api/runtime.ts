import { createHash, randomUUID } from "node:crypto";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { ConnectorTransportServices } from "../../connector-feed/api/transport";
import type { ConnectorPolicy } from "../../connector-feed/domain/policy";
import type { AdmittedConnectorInboundEvent } from "../../connector-feed/read-model/inbound";
import { persistTcgplayerExportSnapshot } from "../../tcgplayer-csv/api/runtime";
import {
  assertDerivedTcgplayerSnapshot,
  type DerivedTcgplayerSnapshot,
} from "../../tcgplayer-csv/domain/derived-snapshot";
import { liveExportShadowRows, type LiveExportShadowImportPort } from "../domain/shadow-import";
import { listedSkus, type LiveExportSkuLinkPort } from "../domain/listed-skus";

type Dependencies = Readonly<{
  db: PgTransactionalPool;
  readAdmittedConnectorInboundEvents: ConnectorTransportServices["readAdmittedConnectorInboundEvents"];
  resolveConnectorPolicy: () => Promise<Pick<ConnectorPolicy, "maxIngestBytes" | "maxIngestRecords">>;
  /** Inventory checks the newest export of each pass before the cursor moves past it. */
  shadowImport?: LiveExportShadowImportPort;
  /** Inventory links the SKUs an export lists. Absent, exports open no links. */
  noteListed?: LiveExportSkuLinkPort;
}>;
type IngestLimits = Readonly<{ maxRecords: number; maxBytes: number }>;
type PlannedEvent =
  | Readonly<{ kind: "expired" | "refused" }>
  | Readonly<{ kind: "snapshot"; snapshotId: string; sequence: string; payload: DerivedTcgplayerSnapshot }>;
export type TcgplayerLiveExportSnapshotServices = ReturnType<typeof createTcgplayerLiveExportSnapshotRuntime>;

/** A pure function of the admitted provider event, so replaying the event can only find its own snapshot. */
export function liveExportSnapshotId(providerEventId: string): string {
  return `cisn_${createHash("sha256").update(providerEventId, "utf8").digest("hex").slice(0, 40)}`;
}

export function createTcgplayerLiveExportSnapshotRuntime(deps: Dependencies) {
  async function consumeConnection(connectionId: string): Promise<number> {
    const connection = await deps.db.query<{ account_id: string }>(
      `SELECT account_id FROM channel_connections WHERE connection_id=$1 AND provider_key='tcgplayer'`,
      [connectionId],
    );
    const accountId = connection.rows[0]?.account_id;
    if (accountId === undefined) return 0;
    const progress = await deps.db.query<{ cursor: string | null }>(
      `SELECT cursor FROM channel_live_export_consumer WHERE connection_id=$1`,
      [connectionId],
    );
    const cursor = progress.rows[0]?.cursor ?? null;
    const checkpoint = readCheckpoint(cursor);
    const page = await deps.readAdmittedConnectorInboundEvents({
      connectionId,
      inboundKind: "export",
      limit: 100,
      ...(checkpoint.after === null ? {} : { after: checkpoint.after }),
    });
    // An incomplete page is not evidence of the admitted set: persist nothing and keep the cursor.
    if (page.completeness.kind !== "complete") return 0;
    if (checkpoint.after === null && page.horizon === checkpoint.completedHorizon) return 0;
    const policy = await deps.resolveConnectorPolicy();
    const limits = { maxRecords: policy.maxIngestRecords, maxBytes: policy.maxIngestBytes };
    const planned = page.events
      .filter((event) => BigInt(event.sequence) > BigInt(checkpoint.completedHorizon))
      .map((event) => planEvent(event, limits));
    const nextCursor = JSON.stringify({
      after: page.nextCursor,
      completedHorizon: page.nextCursor === null ? page.horizon : checkpoint.completedHorizon,
    });
    const owner = randomUUID();
    const claim = await deps.db.query<{ revision: string; cursor: string | null }>(
      `INSERT INTO channel_live_export_consumer (connection_id,owner,lease_until,revision)
      VALUES ($1,$2,clock_timestamp()+interval '2 minutes',1)
      ON CONFLICT (connection_id) DO UPDATE SET owner=$2,lease_until=clock_timestamp()+interval '2 minutes',
        revision=channel_live_export_consumer.revision+1
      WHERE (channel_live_export_consumer.lease_until IS NULL OR channel_live_export_consumer.lease_until<clock_timestamp())
        AND channel_live_export_consumer.cursor IS NOT DISTINCT FROM $3
      RETURNING revision::text,cursor`,
      [connectionId, owner, cursor],
    );
    const claimed = claim.rows[0];
    if (!claimed) return 0;
    const fenced = async <T>(run: (db: PgQueryable) => Promise<T>): Promise<T> =>
      withPgTransaction(deps.db, async (db) => {
        const lock = await db.query(
          `SELECT 1 FROM channel_live_export_consumer WHERE connection_id=$1 AND owner=$2
          AND revision=$3 AND lease_until>clock_timestamp() FOR UPDATE`,
          [connectionId, owner, claimed.revision],
        );
        if (lock.rows.length !== 1) throw new Error("live-export-snapshot-claim-lost");
        return run(db);
      });
    try {
      if (claimed.cursor !== cursor) return 0;
      let persisted = 0;
      for (const plan of planned) {
        if (plan.kind !== "snapshot") continue;
        const ingestedAt = new Date().toISOString();
        // The snapshot table under the owner's advisory lock decides idempotency; an existing id is inert.
        const snapshot = await fenced((db) =>
          persistTcgplayerExportSnapshot(db, {
            snapshotId: plan.snapshotId,
            connectionId,
            surface: "live",
            parsed: plan.payload.parsed,
            ingestedAt,
            // The connector-measured instant verbatim, never ingestion or any consumer clock.
            capturedAt: plan.payload.capturedAt,
            capturedAtSource: "connector-captured",
          }),
        );
        if (snapshot) persisted += 1;
      }
      // Only the newest export matters to Inventory; an older one in the same page would be replaced at once.
      // A failure leaves the cursor, so the next pass offers the same export again.
      const newest = planned.reduce<(typeof planned)[number] | null>(
        (latest, plan) => (plan.kind === "snapshot" ? plan : latest),
        null,
      );
      if (deps.shadowImport && newest?.kind === "snapshot")
        await deps.shadowImport({
          accountId,
          connectionId,
          snapshotId: newest.snapshotId,
          exportSequence: newest.sequence,
          capturedAt: newest.payload.capturedAt,
          contentSha256: newest.payload.fileSha256,
          rows: liveExportShadowRows(newest.payload.parsed),
        });
      await fenced((db) =>
        db.query(
          `UPDATE channel_live_export_consumer SET cursor=$4,last_scanned_at=clock_timestamp()
          WHERE connection_id=$1 AND owner=$2 AND revision=$3`,
          [connectionId, owner, claimed.revision, nextCursor],
        ),
      );
      return persisted;
    } finally {
      await deps.db.query(
        `UPDATE channel_live_export_consumer SET owner=NULL,lease_until=NULL
        WHERE connection_id=$1 AND owner=$2 AND revision=$3`,
        [connectionId, owner, claimed.revision],
      );
    }
  }
  /**
   * Gives Inventory the SKUs of each connection's newest export once its paired connector can read
   * SKUs, however long after the export that access was reported. Until then nothing is linked,
   * because a link holds its listing from import until the connector has read it. A failure leaves
   * the export unnoted, so a later pass offers it again, after the connections tried longer ago.
   */
  async function openListedSkuLinks(noteListed: LiveExportSkuLinkPort, failures: unknown[]): Promise<void> {
    const due = await deps.db.query<{
      connection_id: string;
      account_id: string;
      provider_event_id: string;
      admitted_sequence: string;
    }>(`SELECT connection.connection_id,connection.account_id,newest.provider_event_id,newest.admitted_sequence::text
      FROM channel_connections AS connection
      JOIN channel_connector_pairings AS pairing ON pairing.connection_id=connection.connection_id
        AND pairing.state='paired' AND pairing.sku_reads_granted
      JOIN LATERAL (SELECT event.provider_event_id,event.admitted_sequence FROM channel_connector_inbound_events AS event
        WHERE event.connection_id=connection.connection_id AND event.event_kind='export'
        ORDER BY event.admitted_sequence DESC LIMIT 1) AS newest ON true
      LEFT JOIN channel_live_export_consumer AS consumer ON consumer.connection_id=connection.connection_id
      WHERE connection.provider_key='tcgplayer' AND connection.status='active'
        AND newest.admitted_sequence > COALESCE(consumer.links_noted_sequence,0)
      ORDER BY consumer.links_tried_at NULLS FIRST,newest.admitted_sequence,connection.connection_id LIMIT 20`);
    for (const row of due.rows)
      try {
        await deps.db.query(
          `INSERT INTO channel_live_export_consumer (connection_id,links_tried_at) VALUES ($1,clock_timestamp())
          ON CONFLICT (connection_id) DO UPDATE SET links_tried_at=EXCLUDED.links_tried_at`,
          [row.connection_id],
        );
        const stored = await deps.db.query<{ payload: unknown }>(
          `SELECT payload FROM channel_connector_inbound_payloads WHERE provider_event_id=$1`,
          [row.provider_event_id],
        );
        const policy = await deps.resolveConnectorPolicy();
        const payload = stored.rows[0]?.payload;
        const limits = { maxRecords: policy.maxIngestRecords, maxBytes: policy.maxIngestBytes };
        // An expired or refused export lists nothing; the next one lists every SKU again.
        const listings = isReadableSnapshot(payload, limits) ? listedSkus(payload.parsed) : [];
        if (listings.length)
          await noteListed({
            accountId: row.account_id,
            connectionId: row.connection_id,
            listings,
            exportSequence: row.admitted_sequence,
          });
        await deps.db.query(
          `INSERT INTO channel_live_export_consumer (connection_id,links_noted_sequence) VALUES ($1,$2::bigint)
          ON CONFLICT (connection_id) DO UPDATE SET links_noted_sequence=
            GREATEST(channel_live_export_consumer.links_noted_sequence,EXCLUDED.links_noted_sequence)`,
          [row.connection_id, row.admitted_sequence],
        );
      } catch (error) {
        failures.push(error);
      }
  }
  return {
    consumeConnection,
    /** One connection's failure never keeps the others waiting; the pass still fails so it is reported. */
    async consumeDueConnections() {
      const failures: unknown[] = [];
      if (deps.noteListed) await openListedSkuLinks(deps.noteListed, failures);
      const connections = await deps.db.query<{ connection_id: string }>(`SELECT connection.connection_id
        FROM channel_connections AS connection LEFT JOIN channel_live_export_consumer AS consumer USING (connection_id)
        WHERE connection.provider_key='tcgplayer'
          AND EXISTS (SELECT 1 FROM channel_connector_inbound_events AS event
            WHERE event.connection_id=connection.connection_id AND event.event_kind='export'
              AND event.admitted_sequence > COALESCE((consumer.cursor::jsonb->>'completedHorizon')::bigint,0))
        ORDER BY consumer.last_scanned_at NULLS FIRST,connection.connection_id LIMIT 20`);
      let count = 0;
      for (const row of connections.rows)
        try {
          // It has had its turn even when it fails, so the others come before it.
          await deps.db.query(
            `INSERT INTO channel_live_export_consumer (connection_id,last_scanned_at) VALUES ($1,clock_timestamp())
            ON CONFLICT (connection_id) DO UPDATE SET last_scanned_at=EXCLUDED.last_scanned_at`,
            [row.connection_id],
          );
          count += await consumeConnection(row.connection_id);
        } catch (error) {
          failures.push(error);
        }
      if (failures.length) throw failures[0];
      return count;
    },
  };
}

function isReadableSnapshot(payload: unknown, limits: IngestLimits): payload is DerivedTcgplayerSnapshot {
  try {
    assertDerivedTcgplayerSnapshot(payload, limits);
    return true;
  } catch {
    return false;
  }
}

function readCheckpoint(cursor: string | null): Readonly<{ after: string | null; completedHorizon: string }> {
  if (cursor === null) return { after: null, completedHorizon: "0" };
  const value: unknown = JSON.parse(cursor);
  if (
    typeof value !== "object" ||
    value === null ||
    !("after" in value) ||
    !(value.after === null || typeof value.after === "string") ||
    !("completedHorizon" in value) ||
    typeof value.completedHorizon !== "string" ||
    !/^(0|[1-9]\d{0,18})$/.test(value.completedHorizon)
  )
    throw new Error("live-export-snapshot-checkpoint-invalid");
  return { after: value.after, completedHorizon: value.completedHorizon };
}

function planEvent(event: AdmittedConnectorInboundEvent, limits: IngestLimits): PlannedEvent {
  // An identity row without payload is not a snapshot; it must never relabel an older one.
  if (event.content.state === "expired") return { kind: "expired" };
  const payload: unknown = event.content.payload;
  // tcgplayer-orders invalid-record precedent: a payload the effective policy refuses persists nothing and is passed.
  if (!isReadableSnapshot(payload, limits)) return { kind: "refused" };
  return {
    kind: "snapshot",
    snapshotId: liveExportSnapshotId(event.providerEventId),
    sequence: event.sequence,
    payload,
  };
}
