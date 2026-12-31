import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { parseTcgplayerExternalListingId, tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { readRaiseHold, type RaiseHold } from "../../tcgplayer-orders/read-model/raise-hold";
import type { OutboundOperationPayload } from "../domain/contracts";
import { heldRaiseReason, raiseRecheckReason } from "../domain/held-raise";
import { payloadDigest } from "./payload-digest";

// A held raise is looked at again this often, because what TCGplayer shows can change. It goes out at the next claim
// once nothing holds it.
const lookAgainMinutes = 30;

type Shown = Readonly<{ quantity: number; priceAmountMinor: number | null; at: number }>;
export type RaiseCandidate = Readonly<{ operation_id: string; channel_listing_id: string; payload: unknown }>;
/** What the connector is sent instead of the change wanted: its price, at the quantity TCGplayer already shows. */
export type LoweredPayload = Readonly<{ payload: OutboundOperationPayload; digest: string }>;

/**
 * Sorts claimable changes while quantities may not go up. A change that asks for more than TCGplayer was last seen to
 * show waits, unless its price differs too: then it is sent at the shown quantity and its raise waits. A listing
 * nobody has seen yet is sent as it is, and `refuseHeldRaises` judges it by what the extension read, unless
 * `unseenWaits`: then the connector reads the orders first, and the listing waits for that.
 */
export async function sortHeldRaises<Row extends RaiseCandidate>(
  db: PgQueryable,
  connectionId: string,
  hold: RaiseHold,
  rows: readonly Row[],
  unseenWaits = false,
): Promise<
  Readonly<{
    sent: readonly Row[];
    held: readonly string[];
    unseen: readonly string[];
    lowered: ReadonlyMap<string, LoweredPayload>;
  }>
> {
  const listings = await readShownListings(
    db,
    connectionId,
    rows.map((row) => row.channel_listing_id),
  );
  const sent: Row[] = [];
  const held: string[] = [];
  const unseen: string[] = [];
  const lowered = new Map<string, LoweredPayload>();
  for (const row of rows) {
    const payload = row.payload as OutboundOperationPayload;
    const listing = listings.get(row.channel_listing_id);
    if (unseenWaits && payload.kind === "draft" && !listing?.shown) {
      unseen.push(row.operation_id);
      continue;
    }
    if (
      payload.kind !== "draft" ||
      !listing?.shown ||
      payload.draft.quantity <= listing.shown.quantity ||
      (hold.skus !== null && (listing.sku === null || !hold.skus.includes(listing.sku)))
    ) {
      sent.push(row);
      continue;
    }
    const { quantity, priceAmountMinor } = listing.shown;
    if (quantity === 0 || payload.draft.price.amountMinor === priceAmountMinor) {
      held.push(row.operation_id);
      continue;
    }
    const price: OutboundOperationPayload = { kind: "draft", draft: { ...payload.draft, quantity } };
    lowered.set(row.operation_id, { payload: price, digest: payloadDigest(price) });
    sent.push(row);
  }
  return { sent, held, unseen, lowered };
}

export async function markHeldRaises(db: PgQueryable, operationIds: readonly string[], at: string): Promise<void> {
  if (!operationIds.length) return;
  await db.query(
    `UPDATE channel_outbound_operations SET last_rejection_code=$2,staged_hold_count=0,revision=revision+1,
       next_attempt_at=$3::timestamptz+make_interval(mins=>$4)
     WHERE operation_id=ANY($1::text[]) AND status='pending'`,
    [operationIds, heldRaiseReason, at, lookAgainMinutes],
  );
}

/**
 * The last check before an upload, against the quantity the extension just read on TCGplayer. When a member would
 * raise it while raises are held, or was claimed while they had to wait, nothing is bound or written: what TCGplayer shows is kept on the change, and the
 * whole reservation is sorted again at the next claim. Answers whether the run is refused.
 */
export async function refuseHeldRaises(
  db: PgQueryable,
  input: Readonly<{
    connectionId: string;
    reservationId: string;
    pairingId: string;
    members: readonly Readonly<{
      operationId: string;
      attemptId: string;
      externalListingId: string;
      targetQuantity: number;
      basisTotalQuantity: number;
      basisPriceAmountMinor: number;
    }>[];
    at: string;
  }>,
): Promise<boolean> {
  const raises = input.members.filter((member) => member.targetQuantity > member.basisTotalQuantity);
  if (!raises.length) return false;
  // A run that is already bound was judged when it was bound; its replay only repeats the answer.
  const bound = await db.query("SELECT 1 FROM channel_sync_runs WHERE reservation_id=$1", [input.reservationId]);
  if (bound.rows.length) return false;
  const hold = await readRaiseHold(db, input.connectionId, null);
  const waited = new Set(
    (
      await db.query<{ operation_id: string }>(
        `SELECT operation_id FROM channel_outbound_operations
         WHERE reservation_id=$1 AND operation_id=ANY($2::text[]) AND no_raise_claim_generation=claim_generation`,
        [input.reservationId, raises.map((member) => member.operationId)],
      )
    ).rows.map((row) => row.operation_id),
  );
  const held = raises.filter(
    (member) =>
      waited.has(member.operationId) ||
      (hold !== null && (hold.skus === null || hold.skus.includes(skuOf(member.externalListingId) ?? ""))),
  );
  if (!held.length) return false;
  const kept = await db.query(
    `UPDATE channel_outbound_operations o SET last_rejection_code=$5,shown_quantity=seen.quantity,
       shown_price_amount_minor=seen.price,shown_at=$6
     FROM jsonb_to_recordset($4::jsonb) AS seen(operation_id text,attempt_id text,quantity integer,price bigint)
     WHERE o.operation_id=seen.operation_id AND o.attempt_id=seen.attempt_id AND o.reservation_id=$1
       AND o.connection_id=$2 AND o.claimant_kind='connector' AND o.claim_owner_id=$3 AND o.status='in-flight'`,
    [
      input.reservationId,
      input.connectionId,
      input.pairingId,
      JSON.stringify(
        input.members.map((member) => ({
          operation_id: member.operationId,
          attempt_id: member.attemptId,
          quantity: member.basisTotalQuantity,
          price: member.basisPriceAmountMinor,
        })),
      ),
      raiseRecheckReason,
      input.at,
    ],
  );
  // Members this pairing does not hold are left to the bind, which refuses them for what they are.
  return Number(kept.rowCount ?? 0) > 0;
}

/**
 * Whether a run whose upload was allowed may no longer move to Live, because it raises a quantity that is held by now.
 * The whole run stays in Staged, since a move publishes all of it. Its changes are sorted again after the next read of
 * Live.
 */
export async function runRaisesHeldQuantity(
  db: PgQueryable,
  input: Readonly<{ connectionId: string; reservationId: string }>,
): Promise<boolean> {
  const raises = (
    await db.query<{ external_key: string; condition_text: string | null }>(
      `SELECT r.external_key,r.condition_text FROM channel_sync_run_rows r JOIN channel_sync_runs s ON s.run_id=r.run_id
       WHERE s.reservation_id=$1 AND s.connection_id=$2 AND r.member_kind='composed'
         AND r.target_quantity>r.basis_total_quantity`,
      [input.reservationId, input.connectionId],
    )
  ).rows;
  if (!raises.length) return false;
  const hold = await readRaiseHold(db, input.connectionId, null);
  if (hold === null || hold.skus === null) return hold !== null;
  const { skus } = hold;
  return raises.some((row) =>
    skus.includes(skuOf(tcgplayerExternalListingId(row.external_key, row.condition_text)) ?? ""),
  );
}

function skuOf(externalListingId: string | null): string | null {
  const key = externalListingId === null ? null : parseTcgplayerExternalListingId(externalListingId)?.externalKey;
  return /^(?:product:)?([1-9]\d*)$/.exec(key ?? "")?.[1] ?? null;
}

/** What TCGplayer was last seen to show for each listing: the newest Live export, own proven change or refused run. */
async function readShownListings(
  db: PgQueryable,
  connectionId: string,
  channelListingIds: readonly string[],
): Promise<ReadonlyMap<string, Readonly<{ sku: string | null; shown: Shown | null }>>> {
  const links = (
    await db.query<{ channel_listing_id: string; external_listing_id: string }>(
      `SELECT channel_listing_id,external_listing_id FROM channels_channel_listing_links
       WHERE connection_id=$1 AND channel_listing_id=ANY($2::text[]) AND external_listing_id IS NOT NULL`,
      [connectionId, channelListingIds],
    )
  ).rows.flatMap((link) => {
    const key = parseTcgplayerExternalListingId(link.external_listing_id);
    return key ? [{ listing: link.channel_listing_id, external: link.external_listing_id, ...key }] : [];
  });
  if (!links.length) return new Map();
  const seen = (
    await db.query<{ channel_listing_id: string; quantity: number; price: string | null; at: Date | string }>(
      `WITH wanted AS (
         SELECT * FROM jsonb_to_recordset($2::jsonb) AS w(listing text,external_key text,condition text)
       ), live AS (
         SELECT snapshot_id,captured_at FROM channel_inventory_snapshots
         WHERE connection_id=$1 AND provider_key='tcgplayer' AND surface='live'
         ORDER BY snapshot_generation DESC LIMIT 1
       )
       SELECT w.listing AS channel_listing_id,r.total_quantity AS quantity,r.price_amount_minor::text AS price,
         live.captured_at AS at
       FROM wanted w CROSS JOIN live JOIN channel_inventory_snapshot_rows r
         ON r.snapshot_id=live.snapshot_id AND r.external_key=w.external_key AND r.condition_identity=w.condition
       UNION ALL
       SELECT w.listing,run.target_quantity,run.target_price_amount_minor::text,run.at
       FROM wanted w CROSS JOIN LATERAL (
         SELECT r.target_quantity,r.target_price_amount_minor,COALESCE(s.move_attempted_at,s.updated_at) AS at
         FROM channel_sync_run_rows r JOIN channel_sync_runs s ON s.run_id=r.run_id
         WHERE r.channel_listing_id=w.listing AND r.member_kind<>'refused' AND s.connection_id=$1
           AND r.external_key=w.external_key AND COALESCE(r.condition_text,'')=w.condition
           AND (s.state='applied' OR s.move_attempted_at IS NOT NULL)
         ORDER BY s.sequence DESC LIMIT 1) AS run
       UNION ALL
       SELECT o.channel_listing_id,o.shown_quantity,o.shown_price_amount_minor::text,o.shown_at
       FROM wanted w JOIN channel_outbound_operations o ON o.connection_id=$1 AND o.channel_listing_id=w.listing
         AND o.status='pending' AND o.shown_at IS NOT NULL`,
      [
        connectionId,
        JSON.stringify(
          links.map((link) => ({
            listing: link.listing,
            external_key: link.externalKey,
            condition: link.conditionText ?? "",
          })),
        ),
      ],
    )
  ).rows;
  const newest = new Map<string, Shown>();
  for (const row of seen) {
    const at = new Date(row.at).getTime();
    if (at < (newest.get(row.channel_listing_id)?.at ?? -Infinity)) continue;
    newest.set(row.channel_listing_id, {
      quantity: Number(row.quantity),
      priceAmountMinor: row.price === null ? null : Number(row.price),
      at,
    });
  }
  return new Map(
    links.map((link) => [link.listing, { sku: skuOf(link.external), shown: newest.get(link.listing) ?? null }]),
  );
}
