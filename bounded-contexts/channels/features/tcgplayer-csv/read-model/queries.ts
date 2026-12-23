import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { parseGradedCardSnapshot } from "@chase-sets/primitives/graded-card-snapshot";
import { buildChannelConditionSourceKeys } from "../../listing-composition/domain/canonical";
import type { TcgplayerConditionMappingRead } from "../domain/composition";
import type {
  ChannelInventorySnapshot,
  ChannelInventorySnapshotRow,
  ChannelSyncRun,
  ChannelSyncRunMember,
  ExtensionLiveChange,
  ManualClaimLeasePolicySnapshot,
  TcgplayerLocalRefusalReason,
} from "../domain/contracts";
import { tcgplayerLocalRefusalReasons, tcgplayerLocalSnapshotRowCeiling } from "../domain/contracts";
import { digestChannelSyncRunMembers } from "../domain/digest";
import { assertBoundedText, assertClosedRecord, assertSafeInteger } from "../domain/validation";
import { tcgplayerExternalListingId } from "../domain/composition";
import type { ConnectorReadbackRunOperation } from "../domain/connector-readback-run";
import { isTcgplayerStagedImportReadbackVerdict } from "../../connector-client/domain/tcgplayer-staged-import-readback-verdict";
import { isTcgplayerLiveMoveReadbackVerdict } from "../../connector-client/domain/tcgplayer-live-move-readback-verdict";

export async function readAppliedListingMembership(
  db: PgQueryable,
  input: Readonly<{ connectionId: string; maxRows: number }>,
): Promise<readonly Readonly<{ channelListingId: string; materialIdentity: string }>[] | null> {
  assertClosedRecord(input, ["connectionId", "maxRows"], "applied membership input");
  assertBoundedText(input.connectionId, "connectionId");
  assertSafeInteger(input.maxRows, 1, tcgplayerLocalSnapshotRowCeiling, "maxRows");
  const latest = await db.query<{ channel_listing_id: string; run_id: string }>(
    `WITH ranked AS (
       SELECT member.channel_listing_id,run.run_id,
         dense_rank() OVER (PARTITION BY member.channel_listing_id ORDER BY run.sequence DESC) AS rank
       FROM channel_sync_runs AS run JOIN channel_sync_run_rows AS member USING (run_id)
       WHERE run.connection_id=$1 AND run.state='applied' AND run.basis_kind='snapshot' AND member.member_kind<>'refused'
     ) SELECT channel_listing_id,run_id FROM ranked WHERE rank=1
       ORDER BY channel_listing_id,run_id LIMIT $2`,
    [input.connectionId, input.maxRows + 1],
  );
  if (
    latest.rows.length > input.maxRows ||
    new Set(latest.rows.map((row) => row.channel_listing_id)).size !== latest.rows.length
  )
    return null;
  const runIds = [...new Set(latest.rows.map((row) => row.run_id))];
  if (runIds.length === 0) return [];
  const runs = await db.query<RunRow>(
    "SELECT * FROM channel_sync_runs WHERE connection_id=$1 AND state='applied' AND run_id=ANY($2::text[])",
    [input.connectionId, runIds],
  );
  const rows = await db.query<Record<string, unknown>>(
    "SELECT * FROM channel_sync_run_rows WHERE run_id=ANY($1::text[]) ORDER BY run_id,ordinal LIMIT $2",
    [runIds, input.maxRows + 1],
  );
  if (runs.rows.length !== runIds.length || rows.rows.length > input.maxRows) return null;
  const membership = new Map<string, ChannelSyncRunMember[]>();
  for (const row of rows.rows) {
    const id = text(row.run_id);
    const members = membership.get(id) ?? [];
    members.push(mapMember(row));
    membership.set(id, members);
  }
  for (const run of runs.rows) {
    const members = membership.get(run.run_id) ?? [];
    if (
      members.length !== run.member_count ||
      digestChannelSyncRunMembers(members) !== run.member_digest ||
      members.some((member) => member.reservationId !== run.reservation_id)
    )
      return null;
  }
  const result: Array<{ channelListingId: string; materialIdentity: string }> = [];
  for (const selected of latest.rows) {
    const members = membership
      .get(selected.run_id)
      ?.filter((member) => member.channelListingId === selected.channel_listing_id);
    if (!members || members.length !== 1 || members[0]!.memberKind === "refused") return null;
    const member = members[0]!;
    if (member.externalKey === null) return null;
    result.push({
      channelListingId: selected.channel_listing_id,
      materialIdentity: tcgplayerExternalListingId(member.externalKey, member.conditionText),
    });
  }
  return result;
}

/**
 * Reads each listing whose newest change on Live came from the seller's extension, oldest change first. A listing
 * a file import changed since is left to `readAppliedListingMembership`, and so is a tie between file imports.
 * Returns null past `maxRows` listings, or when another run member ties with a listing's extension change.
 */
export async function readExtensionLiveChanges(
  db: PgQueryable,
  input: Readonly<{ connectionId: string; maxRows: number }>,
): Promise<readonly ExtensionLiveChange[] | null> {
  assertClosedRecord(input, ["connectionId", "maxRows"], "extension live changes input");
  assertBoundedText(input.connectionId, "connectionId");
  assertSafeInteger(input.maxRows, 1, tcgplayerLocalSnapshotRowCeiling, "maxRows");
  const result = await db.query<{
    channel_listing_id: string;
    external_key: string;
    condition_text: string | null;
    target_quantity: number;
    target_price_amount_minor: string | number;
    proven_at: string | Date | null;
    members: string | number;
  }>(
    `WITH newest AS (
       SELECT member.channel_listing_id,member.external_key,member.condition_text,member.target_quantity,
         member.target_price_amount_minor,run.basis_kind,run.sequence,
         CASE WHEN run.state='applied' THEN run.updated_at END AS proven_at,
         dense_rank() OVER (PARTITION BY member.channel_listing_id ORDER BY run.sequence DESC) AS rank,
         count(*) OVER (PARTITION BY member.channel_listing_id,run.sequence) AS members
       FROM channel_sync_runs AS run JOIN channel_sync_run_rows AS member USING (run_id)
       WHERE member.member_kind<>'refused' AND run.connection_id=$1
         AND (run.state='applied' OR run.move_attempted_at IS NOT NULL)
     ) SELECT channel_listing_id,external_key,condition_text,target_quantity,target_price_amount_minor,proven_at,members
       FROM newest WHERE rank=1 AND basis_kind='connector-readback'
       ORDER BY sequence,channel_listing_id LIMIT $2`,
    [input.connectionId, input.maxRows + 1],
  );
  if (result.rows.length > input.maxRows || result.rows.some((row) => number(row.members) !== 1)) return null;
  return result.rows.map((row) => ({
    channelListingId: row.channel_listing_id,
    materialIdentity: tcgplayerExternalListingId(row.external_key, row.condition_text),
    provenAt: row.proven_at === null ? null : new Date(row.proven_at).toISOString(),
    priceAmountMinor: number(row.target_price_amount_minor),
    quantity: number(row.target_quantity),
  }));
}

/** One upload of a listing's Staged row by a connector-readback run. */
export type StagedUpload = Readonly<{
  provenOnLive: boolean;
  provenInStaged: boolean;
  basisTotalQuantity: number;
  targetQuantity: number;
  targetPriceAmountMinor: number;
}>;

/**
 * Each listing's newest uploads to Staged, newest first, with what their run proved. A move is only journaled after
 * the upload was proven in Staged, so a moved run proves its upload whatever its Live result was. Only uploads of
 * the TCGplayer listing it names now count: a relinked listing left nothing of its own on the new one.
 * Issue: https://github.com/chase-sets/chase-sets/issues/13387
 */
export async function readStagedUploads(
  db: PgQueryable,
  input: Readonly<{
    connectionId: string;
    listings: readonly Readonly<{ channelListingId: string; externalListingId: string | null }>[];
    perListing: number;
  }>,
): Promise<ReadonlyMap<string, readonly StagedUpload[]>> {
  const uploads = new Map<string, StagedUpload[]>();
  const current = new Map(input.listings.map((listing) => [listing.channelListingId, listing.externalListingId]));
  if (!current.size) return uploads;
  const found = await db.query<{
    channel_listing_id: string;
    external_key: string;
    condition_text: string | null;
    proven_on_live: boolean;
    proven_in_staged: boolean;
    basis_total_quantity: number;
    target_quantity: number;
    target_price_amount_minor: string;
  }>(
    `SELECT channel_listing_id, external_key, condition_text, proven_on_live, proven_in_staged, basis_total_quantity,
            target_quantity, target_price_amount_minor
     FROM (
       SELECT r.channel_listing_id, r.external_key, r.condition_text, s.state='applied' AS proven_on_live,
              (s.state='staged-applied' OR s.move_attempted_at IS NOT NULL) AS proven_in_staged,
              r.basis_total_quantity, r.target_quantity, r.target_price_amount_minor::text AS target_price_amount_minor,
              row_number() OVER (PARTITION BY r.channel_listing_id, r.external_key, r.condition_text
                                 ORDER BY s.sequence DESC, s.run_id DESC) AS newest
       FROM channel_sync_run_rows r JOIN channel_sync_runs s ON s.run_id=r.run_id
       WHERE r.channel_listing_id = ANY($1::text[]) AND r.member_kind='composed' AND s.connection_id=$2
         AND s.basis_kind='connector-readback' AND s.upload_attempted_at IS NOT NULL
     ) AS uploads
     WHERE newest <= $3
     ORDER BY channel_listing_id, newest`,
    [[...current.keys()], input.connectionId, input.perListing],
  );
  for (const row of found.rows) {
    if (tcgplayerExternalListingId(row.external_key, row.condition_text) !== current.get(row.channel_listing_id))
      continue;
    const listing = uploads.get(row.channel_listing_id) ?? [];
    listing.push({
      provenOnLive: row.proven_on_live,
      provenInStaged: row.proven_in_staged,
      basisTotalQuantity: row.basis_total_quantity,
      targetQuantity: row.target_quantity,
      targetPriceAmountMinor: Number(row.target_price_amount_minor),
    });
    uploads.set(row.channel_listing_id, listing);
  }
  return uploads;
}

/**
 * Locks a reservation's claimed operations with the seller's current link for exactly each claimed desire.
 * Returns null unless every operation under the reservation is in flight for this pairing and unexpired.
 */
export async function lockConnectorReadbackRunOperations(
  db: PgQueryable,
  input: Readonly<{ reservationId: string; connectionId: string; pairingId: string; at: string }>,
): Promise<readonly ConnectorReadbackRunOperation[] | null> {
  // Hold the seller's links first. The desired-state projection writes these rows without the
  // connection lock, so a newer desire either committed before this lock (and the read below, a new
  // statement, sees it) or waits until this transaction ends. The outer join below cannot lock them.
  await db.query(
    `SELECT 1
       FROM channels_channel_listing_links l
      WHERE (l.connection_id,l.channel_listing_id,l.listing_id) IN (
              SELECT o.connection_id,o.channel_listing_id,o.listing_id
                FROM channel_outbound_operations o
               WHERE o.reservation_id=$1)
      ORDER BY l.connection_id,l.channel_listing_id,l.listing_id
      FOR SHARE OF l`,
    [input.reservationId],
  );
  const result = await db.query<{
    operation_id: string;
    attempt_id: string | null;
    claim_generation: string | number;
    source_desired_state_sequence: string | number;
    payload_digest: string;
    channel_listing_id: string;
    listing_id: string;
    listing_revision: string | number;
    payload: unknown;
    external_listing_id: string | null;
    claimed_until: string | Date | null;
    held: boolean;
  }>(
    `SELECT o.operation_id,o.attempt_id,o.claim_generation,o.source_desired_state_sequence,o.payload_digest,
            o.channel_listing_id,o.listing_id,o.listing_revision,o.payload,o.claimed_until,
            (o.connection_id=$2 AND o.claimant_kind='connector' AND o.claim_owner_id=$3 AND o.status='in-flight'
              AND o.claimed_until > $4) AS held,
            l.external_listing_id
       FROM channel_outbound_operations o
       LEFT JOIN channels_channel_listing_links l
         ON l.connection_id=o.connection_id AND l.channel_listing_id=o.channel_listing_id
        AND l.listing_id=o.listing_id AND l.last_desired_state_sequence=o.source_desired_state_sequence
        AND l.last_desired_listing_revision=o.listing_revision AND l.last_desired_intent=o.operation_kind
        AND l.last_desired_state_hash=o.source_desired_state_hash AND l.publish_state <> 'blocked'
      WHERE o.reservation_id=$1
      ORDER BY o.operation_id
      FOR UPDATE OF o`,
    [input.reservationId, input.connectionId, input.pairingId, input.at],
  );
  if (result.rows.length === 0 || result.rows.some((row) => row.held !== true)) return null;
  return result.rows.map((row) => ({
    operationId: row.operation_id,
    attemptId: text(row.attempt_id),
    claimGeneration: number(row.claim_generation),
    desiredStateSequence: number(row.source_desired_state_sequence),
    payloadDigest: row.payload_digest,
    channelListingId: row.channel_listing_id,
    listingId: row.listing_id,
    listingRevision: number(row.listing_revision),
    payload: row.payload,
    externalListingId: row.external_listing_id,
    claimedUntil: instant(row.claimed_until as string | Date),
  }));
}

type RunRow = Readonly<{
  run_id: string;
  revision: string | number;
  sequence: string | number;
  connection_id: string;
  reservation_id: string;
  claimant_kind: "connector" | "manual";
  claimant_id: string;
  lease_expires_at: string | Date;
  manual_claim_lease_policy_snapshot: ManualClaimLeasePolicySnapshot | null;
  state: ChannelSyncRun["state"];
  basis_kind: ChannelSyncRun["basisKind"];
  basis_snapshot_id: string | null;
  basis_snapshot_generation: string | number | null;
  basis_digest: string | null;
  staged_readback: unknown;
  /** Absent from rows read before the Live move columns existed. */
  move_attempted_at?: string | Date | null;
  live_readback?: unknown;
  verification_snapshot_id: string | null;
  verification_snapshot_generation: string | number | null;
  upload_attempted_at: string | Date | null;
  upload_file_name: string | null;
  import_summary: ChannelSyncRun["importSummary"];
  created_at: string | Date;
  updated_at: string | Date;
  member_count: number;
  member_digest: string;
}>;

export type ReadLatestSnapshotRowsInput = Readonly<{
  connectionId: string;
  surface: "live" | "staged";
  maxRows: number;
}>;

export async function readLatestLiveSnapshotMetadata(
  db: PgQueryable,
  connectionId: string,
): Promise<
  readonly Pick<
    ChannelInventorySnapshot,
    "snapshotId" | "snapshotGeneration" | "ingestedAt" | "capturedAt" | "capturedAtSource"
  >[]
> {
  const result = await db.query<{
    snapshot_id: string;
    snapshot_generation: string | number;
    ingested_at: string | Date;
    captured_at: string | Date;
    captured_at_source: ChannelInventorySnapshot["capturedAtSource"];
  }>(
    `SELECT snapshot_id,snapshot_generation,ingested_at,captured_at,captured_at_source
     FROM channel_inventory_snapshots WHERE connection_id=$1 AND surface='live'
     ORDER BY snapshot_generation DESC,snapshot_id COLLATE "C" DESC LIMIT 2`,
    [connectionId],
  );
  const timestamp = (value: string | Date) =>
    value instanceof Date ? (Number.isFinite(value.getTime()) ? value.toISOString() : "invalid") : value;
  return result.rows.map((row) => ({
    snapshotId: row.snapshot_id,
    snapshotGeneration: number(row.snapshot_generation),
    ingestedAt: timestamp(row.ingested_at),
    capturedAt: timestamp(row.captured_at),
    capturedAtSource: row.captured_at_source,
  }));
}

export async function readLatestSnapshotRows(
  db: PgQueryable,
  input: ReadLatestSnapshotRowsInput,
): ReturnType<typeof readSnapshotRows> {
  assertClosedRecord(input, ["connectionId", "surface", "maxRows"], "latest snapshot rows input");
  assertBoundedText(input.connectionId, "connectionId");
  if (input.surface !== "live" && input.surface !== "staged") throw new Error("Snapshot surface is invalid.");
  assertSafeInteger(input.maxRows, 1, tcgplayerLocalSnapshotRowCeiling, "maxRows");
  return readSnapshotRows(db, input);
}

export async function readTcgplayerConditionMappingInputs(
  db: PgQueryable,
  input: Readonly<{
    connectionId: string;
    operations: readonly Readonly<{ channelListingId: string; listingId: string }>[];
  }>,
): Promise<readonly TcgplayerConditionMappingRead[]> {
  if (input.operations.length === 0) return [];
  const facts = await db.query<{ channel_listing_id: string; graded_card: unknown }>(
    `SELECT operation.channel_listing_id,listing.graded_card
     FROM unnest($1::text[],$2::text[]) AS operation(channel_listing_id,listing_id)
     JOIN channels_listing_publication_facts AS listing ON listing.listing_id=operation.listing_id`,
    [
      input.operations.map((operation) => operation.channelListingId),
      input.operations.map((operation) => operation.listingId),
    ],
  );
  const sourceByListingId = new Map<string, string>();
  for (const fact of facts.rows) {
    const gradedCard = fact.graded_card === null ? null : parseGradedCardSnapshot(fact.graded_card);
    const sourceKeys = buildChannelConditionSourceKeys([], gradedCard, null);
    if (sourceKeys.length === 1 && sourceKeys[0]) sourceByListingId.set(fact.channel_listing_id, sourceKeys[0]);
  }
  const sourceKeys = [...new Set(sourceByListingId.values())];
  if (sourceKeys.length === 0) return [];
  const mappings = await db.query<{ source_key: string; target_key: string }>(
    `SELECT source_key,target_key FROM channels_channel_mappings
     WHERE connection_id=$1 AND dimension='condition' AND source_key=ANY($2::text[])
       AND review_status IN ('accepted','auto-accepted')`,
    [input.connectionId, sourceKeys],
  );
  const targetsBySourceKey = new Map(mappings.rows.map((mapping) => [mapping.source_key, mapping.target_key]));
  return input.operations.flatMap(({ channelListingId }) => {
    const sourceKey = sourceByListingId.get(channelListingId);
    return sourceKey
      ? [
          {
            channelListingId,
            dimension: "condition" as const,
            sourceKey,
            targetKey: targetsBySourceKey.get(sourceKey) ?? null,
          },
        ]
      : [];
  });
}

export async function readSnapshotRowsById(
  db: PgQueryable,
  input: Readonly<{ snapshotId: string; maxRows: number; externalKeys?: readonly string[] }>,
): ReturnType<typeof readSnapshotRows> {
  assertClosedRecord(
    input,
    ["snapshotId", "maxRows", ...(input.externalKeys ? ["externalKeys"] : [])],
    "snapshot rows by ID input",
  );
  assertBoundedText(input.snapshotId, "snapshotId");
  assertSafeInteger(input.maxRows, 1, tcgplayerLocalSnapshotRowCeiling, "maxRows");
  const identity = await db.query<{ connection_id: string; surface: "live" | "staged" }>(
    "SELECT connection_id,surface FROM channel_inventory_snapshots WHERE snapshot_id=$1",
    [input.snapshotId],
  );
  const row = identity.rows[0];
  return row ? readSnapshotRows(db, { ...input, connectionId: row.connection_id, surface: row.surface }) : null;
}

/** With `externalKeys` only those rows are returned, while completeness still covers the whole stored snapshot. */
async function readSnapshotRows(
  db: PgQueryable,
  input: ReadLatestSnapshotRowsInput & Readonly<{ snapshotId?: string; externalKeys?: readonly string[] }>,
): Promise<Readonly<{
  snapshot: ChannelInventorySnapshot;
  rows: readonly ChannelInventorySnapshotRow[];
  membershipCompleteness:
    | Readonly<{ kind: "complete"; total: number }>
    | Readonly<{ kind: "bounded-incomplete"; reason: "parsed-row-count-mismatch" }>;
}> | null> {
  const snapshotResult = await db.query<{
    snapshot_id: string;
    snapshot_generation: string | number;
    connection_id: string;
    surface: "live" | "staged";
    parsed_row_count: number;
    ingested_at: string | Date;
    captured_at: string | Date;
    captured_at_source: ChannelInventorySnapshot["capturedAtSource"];
  }>(
    `SELECT snapshot_id,snapshot_generation,connection_id,surface,parsed_row_count,ingested_at,captured_at,captured_at_source
     FROM channel_inventory_snapshots
     WHERE connection_id=$1 AND surface=$2 AND ($3::text IS NULL OR snapshot_id=$3)
     ORDER BY snapshot_generation DESC,snapshot_id COLLATE "C" DESC LIMIT 1`,
    [input.connectionId, input.surface, input.snapshotId ?? null],
  );
  const snapshot = snapshotResult.rows[0];
  if (!snapshot) return null;
  const rows = await db.query<{
    external_key: string;
    condition_text: string | null;
    total_quantity: number;
    pending_quantity_delta: number;
    price_amount_text: string;
    price_amount_minor: string | number | null;
    reference_columns: Record<string, string>;
    row_number: number;
  }>(
    `SELECT external_key,condition_text,total_quantity,pending_quantity_delta,price_amount_text,price_amount_minor,reference_columns,row_number
     FROM channel_inventory_snapshot_rows
     WHERE snapshot_id=$1 AND ($3::text[] IS NULL OR external_key=ANY($3::text[])) ORDER BY row_number LIMIT $2`,
    [snapshot.snapshot_id, input.maxRows + 1, input.externalKeys ?? null],
  );
  const storedRowCount = input.externalKeys
    ? number(
        (
          await db.query<{ count: string | number }>(
            "SELECT count(*) AS count FROM channel_inventory_snapshot_rows WHERE snapshot_id=$1",
            [snapshot.snapshot_id],
          )
        ).rows[0]?.count,
      )
    : null;
  const mappedSnapshot: ChannelInventorySnapshot = {
    snapshotId: snapshot.snapshot_id,
    snapshotGeneration: number(snapshot.snapshot_generation),
    connectionId: snapshot.connection_id,
    providerKey: "tcgplayer",
    surface: snapshot.surface,
    parsedRowCount: snapshot.parsed_row_count,
    completeness: "unverified",
    ingestedAt: instant(snapshot.ingested_at),
    capturedAt: instant(snapshot.captured_at),
    capturedAtSource: snapshot.captured_at_source,
  };
  const overflow = rows.rows.length > input.maxRows;
  const mappedRows = rows.rows.slice(0, input.maxRows).map((row) => ({
    snapshotId: mappedSnapshot.snapshotId,
    snapshotGeneration: mappedSnapshot.snapshotGeneration,
    connectionId: mappedSnapshot.connectionId,
    providerKey: "tcgplayer" as const,
    surface: mappedSnapshot.surface,
    externalKey: row.external_key,
    conditionText: row.condition_text,
    totalQuantity: row.total_quantity,
    pendingQuantityDelta: row.pending_quantity_delta,
    priceAmountText: row.price_amount_text,
    priceAmountMinor: row.price_amount_minor === null ? null : number(row.price_amount_minor),
    currency: "USD" as const,
    referenceColumns: row.reference_columns,
    rowNumber: row.row_number,
    ingestedAt: mappedSnapshot.ingestedAt,
    capturedAt: mappedSnapshot.capturedAt,
    capturedAtSource: mappedSnapshot.capturedAtSource,
  }));
  const total = storedRowCount ?? mappedRows.length;
  return {
    snapshot: mappedSnapshot,
    rows: mappedRows,
    membershipCompleteness:
      !overflow && total === mappedSnapshot.parsedRowCount
        ? { kind: "complete", total }
        : { kind: "bounded-incomplete", reason: "parsed-row-count-mismatch" },
  };
}

export async function readRun(db: PgQueryable, runId: string): Promise<ChannelSyncRun | null> {
  const result = await db.query<RunRow>("SELECT * FROM channel_sync_runs WHERE run_id=$1", [runId]);
  return result.rows[0] ? mapRun(db, result.rows[0]) : null;
}

export async function readChannelSyncRunByReservation(
  db: PgQueryable,
  reservationId: string,
  lock = false,
): Promise<ChannelSyncRun | null> {
  const result = await db.query<RunRow>(
    `SELECT * FROM channel_sync_runs WHERE reservation_id=$1${lock ? " FOR UPDATE" : ""}`,
    [reservationId],
  );
  return result.rows[0] ? mapRun(db, result.rows[0]) : null;
}

async function mapRun(db: PgQueryable, row: RunRow): Promise<ChannelSyncRun> {
  const memberResult = await db.query<Record<string, unknown>>(
    "SELECT * FROM channel_sync_run_rows WHERE run_id=$1 ORDER BY ordinal",
    [row.run_id],
  );
  const members = memberResult.rows.map(mapMember);
  const digest = digestChannelSyncRunMembers(members);
  const complete = members.length === row.member_count && digest === row.member_digest;
  return {
    runId: row.run_id,
    revision: number(row.revision),
    sequence: number(row.sequence),
    connectionId: row.connection_id,
    providerKey: "tcgplayer",
    reservationId: row.reservation_id,
    claimant: { claimantKind: row.claimant_kind, claimantId: row.claimant_id },
    leaseExpiresAt: instant(row.lease_expires_at),
    manualClaimLeasePolicySnapshot: row.manual_claim_lease_policy_snapshot,
    state: row.state,
    basisKind: basisKind(row.basis_kind),
    basisSnapshotId: row.basis_snapshot_id,
    basisSnapshotGeneration: nullableNumber(row.basis_snapshot_generation),
    basisDigest: row.basis_digest,
    verificationSnapshotId: row.verification_snapshot_id,
    verificationSnapshotGeneration:
      row.verification_snapshot_generation === null ? null : number(row.verification_snapshot_generation),
    uploadAttemptedAt: row.upload_attempted_at === null ? null : instant(row.upload_attempted_at),
    uploadFileName: row.upload_file_name,
    importSummary: row.import_summary,
    stagedReadback: stagedReadback(row.staged_readback),
    ...liveMove(row),
    createdAt: instant(row.created_at),
    updatedAt: instant(row.updated_at),
    membershipCompleteness: complete
      ? { kind: "complete", total: members.length }
      : { kind: "bounded-incomplete", reason: "member-count-or-digest-mismatch" },
    members,
  };
}

function mapMember(row: Record<string, unknown>): ChannelSyncRunMember {
  const common = {
    operationId: text(row.operation_id),
    attemptId: text(row.attempt_id),
    claimGeneration: number(row.claim_generation),
    reservationId: text(row.reservation_id),
    channelListingId: text(row.channel_listing_id),
    listingId: text(row.listing_id),
    desiredStateSequence: number(row.desired_state_sequence),
    listingRevision: number(row.listing_revision),
    payloadDigest: text(row.payload_digest),
    ordinal: number(row.ordinal),
  };
  const memberKind = text(row.member_kind);
  if (memberKind === "refused") {
    const refusalReason = text(row.refusal_reason);
    if (!isTcgplayerLocalRefusalReason(refusalReason)) {
      throw new Error("Persisted refusal reason is invalid.");
    }
    const mappingDimension = nullableText(row.mapping_dimension);
    const validatedMappingDimension = parseMappingDimension(mappingDimension);
    return {
      ...common,
      memberKind,
      externalKey: nullableText(row.external_key),
      conditionText: nullableText(row.condition_text),
      basisSnapshotId: nullableText(row.basis_snapshot_id),
      basisSnapshotGeneration: nullableNumber(row.basis_snapshot_generation),
      basisTotalQuantity: nullableNumber(row.basis_total_quantity),
      basisPriceAmountMinor: nullableNumber(row.basis_price_amount_minor),
      targetQuantity: nullableNumber(row.target_quantity),
      targetPriceAmountMinor: nullableNumber(row.target_price_amount_minor),
      csvRow: null,
      refusalReason,
      mappingDimension: validatedMappingDimension,
      mappingSourceKey: nullableText(row.mapping_source_key),
    };
  }
  const details = {
    ...common,
    externalKey: text(row.external_key),
    conditionText: nullableText(row.condition_text),
    basisSnapshotId: nullableText(row.basis_snapshot_id),
    basisSnapshotGeneration: nullableNumber(row.basis_snapshot_generation),
    basisTotalQuantity: number(row.basis_total_quantity),
    basisPriceAmountMinor: number(row.basis_price_amount_minor),
    targetQuantity: number(row.target_quantity),
    targetPriceAmountMinor: number(row.target_price_amount_minor),
    refusalReason: null,
    mappingDimension: null,
    mappingSourceKey: null,
  };
  if (memberKind === "already-satisfied") {
    return { ...details, memberKind, csvRow: null, providerAction: "not-attempted-already-satisfied" };
  }
  return { ...details, memberKind: "composed", csvRow: record(row.csv_row_json) };
}

function basisKind(value: unknown): ChannelSyncRun["basisKind"] {
  if (value !== "snapshot" && value !== "connector-readback") throw new Error("Persisted run basis kind is invalid.");
  return value;
}
/** A run's admitted Live move and its Live verdict, present only once the move was journaled. */
function liveMove(row: RunRow): Pick<ChannelSyncRun, "liveMove"> {
  const live = row.live_readback ?? null;
  if (row.move_attempted_at === undefined || row.move_attempted_at === null) {
    if (live !== null) throw new Error("Persisted Live readback has no admitted move.");
    return {};
  }
  if (live !== null && !isTcgplayerLiveMoveReadbackVerdict(live))
    throw new Error("Persisted Live readback verdict is invalid.");
  return { liveMove: { moveAttemptedAt: instant(row.move_attempted_at), liveReadback: live } };
}
function stagedReadback(value: unknown): ChannelSyncRun["stagedReadback"] {
  if (value === null) return null;
  if (!isTcgplayerStagedImportReadbackVerdict(value)) throw new Error("Persisted Staged readback verdict is invalid.");
  return value;
}
function number(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error("Persisted integer is invalid.");
  return parsed;
}
function nullableNumber(value: unknown): number | null {
  return value === null ? null : number(value);
}
function text(value: unknown): string {
  if (typeof value !== "string") throw new Error("Persisted text is invalid.");
  return value;
}
function nullableText(value: unknown): string | null {
  return value === null ? null : text(value);
}
function instant(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}
function record(value: unknown): Readonly<Record<string, string>> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Persisted record is invalid.");
  const result: Record<string, string> = {};
  for (const [key, member] of Object.entries(value)) {
    if (typeof member !== "string") throw new Error("Persisted record member is invalid.");
    result[key] = member;
  }
  return result;
}

function isTcgplayerLocalRefusalReason(value: string): value is TcgplayerLocalRefusalReason {
  return tcgplayerLocalRefusalReasons.some((reason) => reason === value);
}

function parseMappingDimension(value: string | null): "category" | "condition" | "attribute" | null {
  if (value === null || value === "category" || value === "condition" || value === "attribute") return value;
  throw new Error("Persisted mapping dimension is invalid.");
}
