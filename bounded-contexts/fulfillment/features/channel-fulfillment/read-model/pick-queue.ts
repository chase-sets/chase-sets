import { createHash, createHmac } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChannelOrderFulfillmentAcceptedPayload } from "@chase-sets/event-core/public-event-payloads";
import type { ChannelPickPorts, HeldPickReason, PickBlock, PickProduct, ReadyPickOrder } from "../api/pick-contract";
import { channelFulfillmentRecordId } from "../domain/record";
import { t } from "../ui/localization/translator";
import { productKey, variantBlock } from "./pick-list";
import { pickRepairDue, projectPickSummary } from "./pick-projection";

export type PickAccess = Readonly<{
  accountId: string;
  tenantId?: string;
  sessionId?: string;
  locationScope?: readonly string[];
}>;
type SessionLink = { batch?: string; size?: number; position?: string };
type Summary = Omit<ReadyPickOrder, "quantity" | "packageNumber" | "packageId"> & {
  packageId: string | null;
  lines: readonly Pick<
    ChannelOrderFulfillmentAcceptedPayload["lines"][number],
    "saleKey" | "inventoryItemId" | "storageLocationId" | "catalogItemId" | "productId" | "quantity"
  >[];
};
const pageSize = 50;
const heldText: Record<HeldPickReason, readonly [string, string]> = {
  "cancel-requested": [
    "fulfillment.features.channelFulfillment.picks.cancelRequested",
    "fulfillment.features.channelFulfillment.picks.cancelRequestedAction",
  ],
  "check-sale": [
    "fulfillment.features.channelFulfillment.picks.checkSale",
    "fulfillment.features.channelFulfillment.picks.checkSaleAction",
  ],
  "on-ebay": [
    "fulfillment.features.channelFulfillment.picks.onEbay",
    "fulfillment.features.channelFulfillment.picks.onEbayAction",
  ],
  "which-card": [
    "fulfillment.features.channelFulfillment.picks.whichCard",
    "fulfillment.features.channelFulfillment.picks.whichCardAction",
  ],
};

function cursors(access: PickAccess) {
  const scope = access.locationScope === undefined ? null : [...new Set(access.locationScope)].sort();
  const sign = (boundary: string) =>
    createHmac("sha256", access.sessionId ?? access.accountId)
      .update(JSON.stringify([access.accountId, scope, boundary]))
      .digest("hex");
  return {
    valid: (cursor: string) => /^[a-f0-9]{128}$/.test(cursor) && cursor.slice(64) === sign(cursor.slice(0, 64)),
    token: (recordId: string) => {
      const boundary = createHash("sha256").update(recordId).digest("hex");
      return boundary + sign(boundary);
    },
  };
}

/** Which of these orders have no package only because an item that is not linked has no known size. */
async function unknownSizes(db: PgQueryable, orders: readonly Readonly<{ id: string; summary: Summary }>[]) {
  const unlinked = new Map(
    orders.flatMap(({ id, summary: { packageId, lines } }) => {
      const identities = lines.flatMap((line) => (line.productId === null ? [line.saleKey.orderLineIdentity] : []));
      return packageId === null && identities.length ? [[id, new Set(identities)] as const] : [];
    }),
  );
  if (!unlinked.size) return new Set<string>();
  const { rows } = await db.query<{ id: string; missing: readonly string[] }>(
    `SELECT created.payload->>'channelFulfillmentRecordId' AS id,
       created.payload->'packagePlan'->'missingProductIds' AS missing
     FROM unnest($1::text[]) AS selected(id)
     JOIN event_store_events created ON created.stream_id='fulfillment.channel-fulfillment-record-' || selected.id
       AND created.event_type='fulfillment.channel-fulfillment-record.created'
     WHERE created.payload->'exceptions'='["missing-product-measures"]'::jsonb`,
    [[...unlinked.keys()]],
  );
  return new Set(
    rows.filter(({ id, missing }) => missing.every((item) => unlinked.get(id)?.has(item))).map((r) => r.id),
  );
}

export async function readyQueue(
  db: PgQueryable,
  ports: Partial<ChannelPickPorts>,
  access: PickAccess,
  cursor?: string,
  /** Ready orders a caller leaves out of its count and pages, such as ones that already have a label. */
  exclude?: (recordIds: readonly string[]) => Promise<ReadonlySet<string>>,
) {
  const tokens = cursors(access);
  const stale = { error: "selection_unavailable" } as const;
  if (cursor !== undefined && !tokens.valid(cursor)) return stale;
  const { channelPickReadyResolver, channelPickSaleResolver, channelPickProductResolver } = ports;
  if (!channelPickReadyResolver || !channelPickSaleResolver || !channelPickProductResolver) return null;
  const ready = access.locationScope?.length === 0 ? [] : await channelPickReadyResolver(access.accountId);
  const ids = ready.map((identity) => channelFulfillmentRecordId({ ...identity, accountId: access.accountId }));
  // One indexed projection read over current identities. No stream replay, address, postage
  // snapshot or per-location lookup is needed for queue totals, including multipart records.
  const read = async () =>
    ids.length
      ? (
          await db.query<
            {
              summary: Summary | null;
              id: string;
              in_scope?: boolean;
              failed?: boolean;
              retry_due?: boolean;
            } & SessionLink
          >(
            `SELECT authority.pick_summary AS summary,channel_fulfillment_record_id AS id,
              progress.payload->>'batch' AS batch,(progress.payload->>'size')::int AS size,
              progress.global_position::text AS position,
       pick_summary ? 'repairFailedAt' AS failed,
       ${pickRepairDue} AS retry_due,
       CASE WHEN $3::text[] IS NOT NULL AND (pick_summary IS NULL OR pick_summary ? 'repairFailedAt')
         THEN EXISTS (
           SELECT 1 FROM event_store_events created
           CROSS JOIN LATERAL jsonb_array_elements(created.payload->'lines') line
           WHERE created.stream_id='fulfillment.channel-fulfillment-record-' || authority.channel_fulfillment_record_id
             AND created.event_type='fulfillment.channel-fulfillment-record.created'
             AND created.tenant_id=authority.tenant_id AND created.for_account_id=authority.seller_account_id
             AND (line->>'storageLocationId')=ANY($3::text[])
         ) ELSE false END AS in_scope
     FROM fulfillment_channel_fulfillment_record_tenant_resolutions authority
     LEFT JOIN event_store_streams pick ON pick.stream_id='fulfillment.channel-pick-session-' || authority.channel_fulfillment_record_id
     LEFT JOIN event_store_events progress ON progress.stream_id=pick.stream_id AND progress.stream_version=pick.current_version
       AND progress.for_account_id=$1 AND progress.tenant_id=$4
       AND progress.event_type IN ('fulfillment.channel-pick-session.counted','fulfillment.channel-pick-session.joined')
     WHERE seller_account_id=$1 AND status='resolved' AND authority.tenant_id IS NOT NULL
       AND channel_fulfillment_record_id=ANY($2::text[])
       AND ($3::text[] IS NULL OR NOT EXISTS (
         SELECT 1 FROM jsonb_array_elements(pick_summary->'lines') line
         WHERE NOT coalesce((line->>'storageLocationId')=ANY($3::text[]),false)))
       AND NOT EXISTS (
         SELECT 1 FROM event_store_events e
         WHERE e.stream_id='fulfillment.channel-fulfillment-record-' || authority.channel_fulfillment_record_id
           AND e.event_type NOT IN ('fulfillment.channel-fulfillment-record.created',
              'fulfillment.channel-fulfillment-record.snapshot-part','fulfillment.channel-fulfillment-record.label-attached'))
     ORDER BY resolved_at,channel_fulfillment_record_id`,
            [access.accountId, ids, access.locationScope ?? null, access.tenantId ?? null],
          )
        ).rows
      : [];
  // A rollback may have let an older worker checkpoint a creation after the ledgered backfill.
  // Repair one batch, then run the scope filter again. Never report a partially counted queue.
  let projected = await read();
  const missing = projected.filter((row) => (!row.summary && !row.failed) || row.retry_due);
  if (missing.length) {
    const attempted = missing.slice(0, pageSize).map((row) => row.id);
    await db.query(projectPickSummary("repair"), [access.accountId, attempted]);
    // A failed summary is not usable work. Record it once so the next batch can advance.
    const failures = await db.query<{ id: string }>(
      `UPDATE fulfillment_channel_fulfillment_record_tenant_resolutions
        SET pick_summary=jsonb_build_object('repairFailedAt',clock_timestamp())
        WHERE seller_account_id=$1 AND channel_fulfillment_record_id=ANY($2::text[])
          AND status='resolved' AND (pick_summary IS NULL OR ${pickRepairDue})
        RETURNING channel_fulfillment_record_id AS id`,
      [access.accountId, attempted],
    );
    for (const { id } of failures.rows) console.warn("Pick summary could not be rebuilt.", { recordId: id });
    projected = await read();
  }
  const rows = projected.filter(
    (row): row is { summary: Summary; id: string } & SessionLink => row.summary !== null && !row.failed,
  );
  const skipped = exclude && rows.length ? await exclude(rows.map((row) => row.id)) : new Set<string>();
  const pending = projected.filter((row) => row.failed);
  if (projected.some((row) => (!row.summary && !row.failed) || row.retry_due))
    return { error: "pick_summary_catching_up" } as const;
  const requests = rows.flatMap(({ summary }) =>
    summary.lines.map((line) => ({
      connectionId: summary.connectionId,
      externalOrderReference: summary.externalOrderReference,
      saleKey: line.saleKey,
      inventoryItemId: line.inventoryItemId,
      storageLocationId: line.storageLocationId,
      quantity: line.quantity,
    })),
  );
  const sales = requests.length ? await channelPickSaleResolver(access.accountId, requests) : [];
  const products = new Map<string, PickProduct>();
  let index = 0;
  const keys = rows.map(({ summary }) =>
    summary.lines.map((line) => {
      const sale = sales[index++];
      if (!sale) return null;
      if (line.catalogItemId === null || line.productId === null) return "";
      const product = {
        sku: sale.sku,
        providerKey: summary.providerKey,
        catalogItemId: line.catalogItemId,
        productId: line.productId,
      };
      const key = productKey(product);
      products.set(key, product);
      return key;
    }),
  );
  const variants = new Map(
    (products.size ? await channelPickProductResolver(access.accountId, [...products.values()]) : []).map((variant) => [
      productKey(variant),
      variant,
    ]),
  );
  const unsized = await unknownSizes(db, rows);
  const items: ReadyPickOrder[] = [];
  const sessions = new Map<string, { size: number; recordIds: string[]; position: bigint; references: string[] }>();
  const blocked: PickBlock[] = [];
  let orderCount = 0,
    blockedCount = 0,
    quantity = 0,
    // Those of the orders and units above that nothing has to be fixed for first.
    readyCount = 0,
    readyQuantity = 0;
  let after = cursor === undefined;
  let nextCursor: string | null = null;
  function block(entry: PickBlock) {
    blockedCount++;
    if (blocked.length < pageSize) blocked.push(entry);
  }
  // A held order names no location, so only someone who sees them all is told about it.
  const held = access.locationScope === undefined ? await ports.channelPickHeldResolver?.(access.accountId) : undefined;
  for (const { externalOrderReference, reason } of held ?? []) {
    const [why, nextAction] = heldText[reason];
    block({ externalOrderReference, reason: t(why), nextAction: t(nextAction) });
  }
  if (pending.length) {
    const references = new Map(ready.map((order, index) => [ids[index], order.externalOrderReference]));
    for (const { id } of pending) {
      // Without verified location facts we cannot disclose even an order reference to a restricted viewer.
      const externalOrderReference = references.get(id);
      if (access.locationScope === undefined && externalOrderReference)
        block({
          externalOrderReference,
          contactSupport: true,
          reason: t("fulfillment.features.channelFulfillment.picks.rebuild"),
          nextAction: t("fulfillment.features.channelFulfillment.picks.support"),
        });
    }
  }
  for (const [i, { summary, id }] of rows.entries()) {
    if (skipped.has(id)) {
      // A page boundary that has since been left out still marks where the next page starts.
      if (!after && tokens.token(id) === cursor) after = true;
      continue;
    }
    const { lines, packageId, ...identity } = summary;
    const { externalOrderReference } = identity;
    const orderKeys = keys[i]!;
    if (!lines.length || orderKeys.includes(null)) continue;
    if (!packageId) {
      block({
        externalOrderReference,
        reason: unsized.has(id)
          ? t("fulfillment.features.channelFulfillment.picks.unlinkedSize")
          : t("fulfillment.features.channelFulfillment.picks.package"),
        nextAction: unsized.has(id)
          ? t("fulfillment.features.channelFulfillment.picks.unlinkedSizeAction")
          : t("fulfillment.features.channelFulfillment.picks.packageAction"),
      });
      continue;
    }
    // An empty key is a card that is not linked: it is picked by what its listing says.
    const resolved = orderKeys.flatMap((key) => (key ? [variants.get(key)] : []));
    if (resolved.some((variant) => !variant)) {
      block({
        externalOrderReference,
        reason: t("fulfillment.features.channelFulfillment.picks.variant"),
        nextAction: t("fulfillment.features.channelFulfillment.picks.variantAction"),
      });
      continue;
    }
    const incomplete = resolved.find((variant) => variant && variantBlock(variant));
    if (incomplete) block({ externalOrderReference, ...variantBlock(incomplete)! });
    const units = lines.reduce((sum, line) => sum + line.quantity, 0);
    const { batch, size, position } = rows[i]!;
    if (batch && size && position) {
      const saved = sessions.get(batch) ?? { size, recordIds: [], references: [], position: 0n };
      saved.recordIds.push(identity.recordId);
      saved.references.push(externalOrderReference);
      if (BigInt(position) > saved.position) saved.position = BigInt(position);
      sessions.set(batch, saved);
    }
    quantity += units;
    orderCount++;
    if (!incomplete) {
      readyQuantity += units;
      readyCount++;
    }
    if (!after) {
      if (tokens.token(identity.recordId) === cursor) after = true;
    } else if (items.length < pageSize) {
      items.push({ ...identity, quantity: units, packageId, packageNumber: 1 });
    } else if (!nextCursor) nextCursor = tokens.token(items[pageSize - 1]!.recordId);
  }
  if (!after) return stale;
  // Never expose a link or count for a session spanning a hidden or no-longer-ready order.
  const resume = [...sessions.values()]
    .filter((s) => s.recordIds.length === s.size)
    .sort((a, b) => (a.position > b.position ? -1 : 1))
    .slice(0, 10)
    .map(({ recordIds, references }) => ({ recordIds, references }));
  const needsOwner = access.locationScope !== undefined && pending.some((row) => row.in_scope);
  return {
    orderCount,
    blockedCount,
    quantity,
    readyCount,
    readyQuantity,
    items,
    blocked,
    nextCursor,
    resume,
    ...(needsOwner ? { needsOwner: true } : {}),
  };
}
