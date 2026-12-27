import { readyQueue, type PickAccess as Access } from "./pick-queue";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { ChannelFulfillmentRecordSnapshot } from "@chase-sets/event-core/public-event-payloads";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChannelPackagePlanPorts } from "../api/package-plan-ports";
import type {
  ChannelPickPorts,
  PickBlock,
  PickCount,
  PickDetails,
  PickedCard,
  PickProduct,
  PickSelection,
  ReadyPickOrder,
} from "../api/pick-contract";
import { t } from "../ui/localization/translator";
import { channelFulfillmentRecordId } from "../domain/record";
import { readChannelRecordSnapshot } from "../integrations/snapshot";
import { listedCard } from "./card-details";
import { consolidatePicks, productKey, type PickLine, type PickOrder } from "./pick-list";

type Authority = Readonly<{ channel_fulfillment_record_id: string; tenant_id: string }>;
type Ports = Partial<ChannelPickPorts & ChannelPackagePlanPorts>;
type Store = Pick<EventStore, "readStream">;

/** A selected record with the authority tenant its stream was written under and its stream version. */
export type ChannelRecordEntry = Readonly<{
  record: ChannelFulfillmentRecordSnapshot;
  tenantId: string;
  version: number;
  labeled: boolean;
  /** The order is marked shipped: one of its packages left. */
  dispatched?: boolean;
}>;

async function readRecordEntry(
  store: Store,
  access: Access,
  authority: Authority,
  includeDispatched = false,
): Promise<ChannelRecordEntry | null> {
  const id = authority.channel_fulfillment_record_id;
  const history = await readCompleteStream(store, { streamId: `fulfillment.channel-fulfillment-record-${id}` });
  // The accepting worker's tenant is not the seller's login tenant. Bind both the stream and
  // the account to the committed authority and reject any state we cannot safely pick.
  const allowedEventTypes = [
    "fulfillment.channel-fulfillment-record.snapshot-part",
    "fulfillment.channel-fulfillment-record.created",
    "fulfillment.channel-fulfillment-record.label-attached",
    ...(includeDispatched ? ["fulfillment.channel-fulfillment-record.dispatched"] : []),
  ];
  if (
    !history.length ||
    history[0]?.tenantId !== authority.tenant_id ||
    history.some((event) => !allowedEventTypes.includes(event.eventType))
  )
    return null;
  const record = readChannelRecordSnapshot(history) as ChannelFulfillmentRecordSnapshot | undefined;
  if (
    !record ||
    record.sellerAccountId !== access.accountId ||
    record.channelFulfillmentRecordId !== id ||
    channelFulfillmentRecordId({ ...record, accountId: access.accountId }) !== id ||
    record.status !== "active" ||
    !record.lines.length
  )
    return null;
  const entry = {
    record,
    tenantId: authority.tenant_id,
    version: history.at(-1)!.streamVersion,
    labeled: history.some((event) =>
      [
        "fulfillment.channel-fulfillment-record.label-attached",
        "fulfillment.channel-fulfillment-record.dispatched",
      ].includes(event.eventType),
    ),
    dispatched: history.some((event) => event.eventType === "fulfillment.channel-fulfillment-record.dispatched"),
  };
  // No split plan carries per-line allocations today. Never guess a package or return a partial order.
  const identities = new Set<string>();
  for (const line of record.lines) {
    if (
      !line.storageLocationId ||
      !Number.isSafeInteger(line.quantity) ||
      line.quantity < 1 ||
      line.saleKey.providerKey !== record.providerKey ||
      identities.has(line.saleKey.orderLineIdentity) ||
      (access.locationScope !== undefined &&
        (!Array.isArray(access.locationScope) || !access.locationScope.includes(line.storageLocationId)))
    )
      return null;
    identities.add(line.saleKey.orderLineIdentity);
  }
  return entry;
}

/**
 * Which of these records the caller may see, in any state: the seller's own, with every line inside
 * the caller's location scope. A record that cannot be read whole is not visible to a scoped caller.
 */
export async function visibleChannelRecords(
  db: PgQueryable,
  store: Store,
  access: Access,
  recordIds: readonly string[],
): Promise<Set<string>> {
  const visible = new Set<string>();
  if (!recordIds.length) return visible;
  const { rows } = await db.query<Authority>(
    `SELECT channel_fulfillment_record_id,tenant_id FROM fulfillment_channel_fulfillment_record_tenant_resolutions
     WHERE seller_account_id=$1 AND status='resolved' AND tenant_id IS NOT NULL
       AND channel_fulfillment_record_id=ANY($2::text[])`,
    [access.accountId, recordIds],
  );
  const scope = access.locationScope;
  for (const row of rows) {
    const id = row.channel_fulfillment_record_id;
    if (scope === undefined) {
      visible.add(id);
      continue;
    }
    const history = await readCompleteStream(store, { streamId: `fulfillment.channel-fulfillment-record-${id}` });
    const record = readChannelRecordSnapshot(history) as ChannelFulfillmentRecordSnapshot | undefined;
    if (
      history[0]?.tenantId === row.tenant_id &&
      record?.channelFulfillmentRecordId === id &&
      record.sellerAccountId === access.accountId &&
      record.lines.length &&
      record.lines.every((line) => Array.isArray(scope) && scope.includes(line.storageLocationId))
    )
      visible.add(id);
  }
  return visible;
}

/**
 * A seller's real channel labels bought in the last two weeks for packages not yet marked shipped. A
 * package whose order was cancelled or changed since is left out, and an older one is taken to have
 * been shipped some other way.
 *
 * An order can have more than one label. Its first ships as the package the order names and each
 * further one as a package of its own (`packageId` on its purchase), so a label counts until its
 * own package leaves: the order being marked shipped by another of its packages does not end it. A
 * label that a later, still standing label replaced is not one to ship, and is left out.
 */
const unshippedLabels = (account: "$1" | "$2") => `fulfillment_postage_label_operations o
        WHERE o.seller_account_id=${account} AND o.subject_kind='channel-fulfillment-record'
          AND o.operation_kind='purchase-usps-label' AND o.provider_mode='production'
          AND o.status='effect-applied' AND o.updated_at > now() - interval '14 days'
          AND o.request_json->>'combinedInto' IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM event_store_events e
             WHERE e.stream_id='fulfillment.channel-package-' || COALESCE(o.request_json->>'packageId', o.subject_id)
               AND e.event_type='fulfillment.channel-package.dispatched')
          AND NOT EXISTS (
            SELECT 1 FROM fulfillment_postage_label_operations r
             WHERE r.tenant_id=o.tenant_id AND r.seller_account_id=o.seller_account_id
               AND r.subject_kind=o.subject_kind AND r.subject_id=o.subject_id
               AND r.operation_kind='purchase-usps-label' AND r.status='effect-applied'
               AND r.request_json->>'replaces'=o.operation_id)
          AND NOT EXISTS (
            SELECT 1 FROM event_store_events e
             WHERE e.stream_id='fulfillment.channel-fulfillment-record-' || o.subject_id
               AND e.event_type NOT IN ('fulfillment.channel-fulfillment-record.created',
                                        'fulfillment.channel-fulfillment-record.snapshot-part',
                                        'fulfillment.channel-fulfillment-record.label-attached')
               AND NOT (e.event_type='fulfillment.channel-fulfillment-record.dispatched'
                        AND e.payload->>'packageId' IS DISTINCT FROM
                            COALESCE(o.request_json->>'packageId', o.subject_id)))`;

/** How many of a seller's channel packages have a real label and are not marked shipped yet. */
export async function countUnshippedChannelPackages(db: PgQueryable, accountId: string): Promise<number> {
  const { rows } = await db.query<{ packages: number }>(
    `SELECT count(*)::int AS packages FROM ${unshippedLabels("$1")}`,
    [accountId],
  );
  return rows[0]?.packages ?? 0;
}

/**
 * The ids of a seller's confirmed postage batches in one tenant that still have a package whose
 * purchase is not closed, newest first: never started, waiting, being bought, being checked, or
 * bought but not yet recorded. Batches whose every purchase is closed are left out before the
 * limit, so any number of finished batches never hides an unfinished one. A confirmation is one
 * `confirmed` event or, when larger, a `confirmed-in-parts` event and the parts recorded with it, so
 * every part's packages are looked at.
 *
 * A batch with real labels for packages not yet marked shipped is listed too, with how many.
 */
export async function unfinishedPostageBatches(
  db: PgQueryable,
  input: Readonly<{ tenantId: string; accountId: string; limit: number }>,
): Promise<{ id: string; toShipCount: number }[]> {
  const prefix = "fulfillment.channel-postage-batch-";
  const { rows } = await db.query<{ stream_id: string; to_ship: number }>(
    `WITH unshipped AS (
       SELECT o.request_json->>'batch' AS batch, count(*)::int AS packages
         FROM ${unshippedLabels("$2")}
        GROUP BY 1)
     SELECT c.stream_id, COALESCE(u.packages, 0) AS to_ship FROM event_store_events c
     LEFT JOIN unshipped u ON u.batch=c.payload->>'batch'
     WHERE c.tenant_id=$1 AND c.for_account_id=$2
       AND c.event_type IN ('fulfillment.channel-postage-batch.confirmed',
                            'fulfillment.channel-postage-batch.confirmed-in-parts',
                            'fulfillment.channel-postage-batch.confirmed-another')
       AND (u.packages > 0 OR EXISTS (
         SELECT 1 FROM event_store_events e
          CROSS JOIN LATERAL jsonb_array_elements(e.payload->'packages') pkg
          WHERE e.stream_id=c.stream_id AND e.tenant_id=c.tenant_id
            AND e.event_type IN ('fulfillment.channel-postage-batch.confirmed',
                                 'fulfillment.channel-postage-batch.confirmed-in-parts',
                                 'fulfillment.channel-postage-batch.confirmed-another',
                                 'fulfillment.channel-postage-batch.confirmed-part')
            AND NOT EXISTS (
              SELECT 1 FROM fulfillment_postage_label_operations o
               WHERE o.seller_account_id=$2 AND o.subject_kind='channel-fulfillment-record'
                 AND o.subject_id=pkg->>'recordId' AND o.operation_kind='purchase-usps-label'
                 AND o.request_json->>'batch'=c.payload->>'batch'
                 AND o.status IN ('effect-applied','failed-safe'))))
       -- Another label confirmed over 15 minutes ago with no purchase recorded is never bought.
       AND (c.event_type <> 'fulfillment.channel-postage-batch.confirmed-another'
         OR c.occurred_at > now() - interval '15 minutes'
         OR EXISTS (
           SELECT 1 FROM fulfillment_postage_label_operations o
            WHERE o.seller_account_id=$2 AND o.subject_kind='channel-fulfillment-record'
              AND o.operation_kind='purchase-usps-label'
              AND o.request_json->>'batch'=c.payload->>'batch'))
     ORDER BY c.global_position DESC LIMIT $3`,
    [input.tenantId, input.accountId, input.limit],
  );
  return rows
    .filter((row) => row.stream_id.startsWith(prefix))
    .map((row) => ({ id: row.stream_id.slice(prefix.length), toShipCount: row.to_ship }));
}

/** The seller's selected records that are still theirs, active and in the caller's location scope. */
export async function readChannelRecords(
  db: PgQueryable,
  store: Store,
  access: Access,
  recordIds: readonly string[],
  includeDispatched = false,
): Promise<ChannelRecordEntry[]> {
  const allowedEventTypes = [
    "fulfillment.channel-fulfillment-record.created",
    "fulfillment.channel-fulfillment-record.snapshot-part",
    "fulfillment.channel-fulfillment-record.label-attached",
    ...(includeDispatched ? ["fulfillment.channel-fulfillment-record.dispatched"] : []),
  ];
  const { rows } = await db.query<Authority>(
    `SELECT channel_fulfillment_record_id,tenant_id FROM fulfillment_channel_fulfillment_record_tenant_resolutions
     WHERE seller_account_id=$1 AND status='resolved' AND tenant_id IS NOT NULL
       AND channel_fulfillment_record_id=ANY($2::text[])
       AND NOT EXISTS (
         SELECT 1 FROM event_store_events e
          WHERE e.stream_id='fulfillment.channel-fulfillment-record-' || channel_fulfillment_record_id
            AND (e.event_type NOT IN (${allowedEventTypes.map((eventType) => `'${eventType}'`).join(",")})
              OR ($3::text[] IS NOT NULL AND EXISTS (
                SELECT 1 FROM jsonb_array_elements(e.payload->'lines') line
                WHERE NOT coalesce((line->>'storageLocationId')=ANY($3::text[]),false)))))
     ORDER BY resolved_at,channel_fulfillment_record_id`,
    [access.accountId, recordIds, access.locationScope ?? null],
  );
  const entries: ChannelRecordEntry[] = [];
  for (const row of rows) {
    // Recheck scope on the assembled record too: large snapshots are stored as parts.
    const entry = await readRecordEntry(store, access, row, includeDispatched);
    if (entry) entries.push(entry);
  }
  return entries;
}

/**
 * The selected records whose channel sale is still accepted and ready to ship, every line of it.
 * A record whose sale was cancelled, changed or cannot be confirmed is left out.
 */
export async function readReadyChannelRecords(
  db: PgQueryable,
  store: Store,
  ports: Ports,
  access: Access,
  recordIds: readonly string[],
): Promise<ChannelRecordEntry[] | null> {
  const resolver = ports.channelPickSaleResolver;
  if (!resolver) return null;
  const entries = await readChannelRecords(db, store, access, recordIds);
  const requests = entries.flatMap(({ record }) =>
    record.lines.map(({ saleKey, storageLocationId, inventoryItemId, quantity }) => ({
      connectionId: record.connectionId,
      externalOrderReference: record.externalOrderReference,
      saleKey,
      storageLocationId,
      inventoryItemId,
      quantity,
    })),
  );
  if (!requests.length) return entries;
  const sales = await resolver(access.accountId, requests);
  let index = 0;
  return entries.filter(({ record }) => {
    const resolved = record.lines.map(() => sales[index++]);
    return resolved.every(Boolean);
  });
}

async function resolveOrders(records: readonly ChannelFulfillmentRecordSnapshot[], seller: string, ports: Ports) {
  const { channelPickSaleResolver, channelPickProductResolver, storageLocationShipFromResolver } = ports;
  if (!channelPickSaleResolver || !channelPickProductResolver || !storageLocationShipFromResolver) return null;
  const requests = records.flatMap(({ connectionId, externalOrderReference, lines }) =>
    lines.map(({ saleKey, storageLocationId, inventoryItemId, quantity }) => ({
      connectionId,
      externalOrderReference,
      saleKey,
      storageLocationId,
      inventoryItemId,
      quantity,
    })),
  );
  const orders: PickOrder[] = [];
  const blocked: PickBlock[] = [];
  if (!requests.length) return { orders, blocked };
  const sales = await channelPickSaleResolver(seller, requests);
  const products = new Map<string, PickProduct>();
  let index = 0;
  const candidates = records.map((record) => ({
    record,
    lines: record.lines.map((line) => {
      const sale = sales[index++];
      if (!sale) return null;
      const { providerKey } = record;
      const { sku, refusedQuantity } = sale;
      if (line.productId === null) {
        // The channel's words are all that is known of it, so its printing and language are blank.
        const card: PickedCard & PickDetails & Readonly<{ itemTitle: string }> = {
          providerKey,
          sku,
          catalogItemId: null,
          productId: null,
          unlinked: true,
          condition: line.listing.condition ?? "",
          printing: "",
          language: "",
          ...listedCard(line),
        };
        return { card, line, refusedQuantity };
      }
      const product = { sku, providerKey, catalogItemId: line.catalogItemId, productId: line.productId };
      const key = productKey(product);
      products.set(key, product);
      return { key, line, refusedQuantity };
    }),
  }));
  const variants = new Map(
    (products.size ? await channelPickProductResolver(seller, [...products.values()]) : []).map((variant) => [
      productKey(variant),
      variant,
    ]),
  );
  const locations = new Map<string, Awaited<ReturnType<typeof storageLocationShipFromResolver>>>();
  for (const { record, lines } of candidates) {
    if (lines.some((line) => !line)) continue;
    const externalOrderReference = record.externalOrderReference;
    if (
      record.exceptions.length ||
      record.packagePlan.packageCount !== 1 ||
      record.packagePlan.packages.length !== 1 ||
      !record.packagePlan.packages[0]?.packageId ||
      record.lines.some(
        (line) =>
          !record.origins.some((origin) => origin.storageLocationId === line.storageLocationId && origin.shipFrom),
      )
    ) {
      blocked.push({
        externalOrderReference,
        reason: t("fulfillment.features.channelFulfillment.picks.package"),
        nextAction: t("fulfillment.features.channelFulfillment.picks.packageAction"),
      });
      continue;
    }
    const order: ReadyPickOrder = {
      recordId: record.channelFulfillmentRecordId,
      providerKey: record.providerKey,
      connectionId: record.connectionId,
      externalOrderReference: record.externalOrderReference,
      packageId: record.packagePlan.packages[0]!.packageId,
      packageNumber: 1,
      orderedAt: record.orderedAt,
      quantity: record.lines.reduce((total, line) => total + line.quantity, 0),
    };
    const picks: PickLine[] = [];
    for (const candidate of lines) {
      if (!candidate) break;
      const card = candidate.card ?? variants.get(candidate.key);
      if (!card) {
        blocked.push({
          externalOrderReference,
          itemTitle: candidate.line.itemTitle,
          reason: t("fulfillment.features.channelFulfillment.picks.variant"),
          nextAction: t("fulfillment.features.channelFulfillment.picks.variantAction"),
        });
        break;
      }
      const { inventoryItemId, storageLocationId, itemTitle, quantity } = candidate.line;
      if (!locations.has(storageLocationId)) {
        locations.set(storageLocationId, await storageLocationShipFromResolver(storageLocationId, seller));
      }
      const location = locations.get(storageLocationId);
      if (!location?.name || !location.ship_from_code) {
        blocked.push({
          externalOrderReference,
          itemTitle,
          reason: t("fulfillment.features.channelFulfillment.picks.location"),
          nextAction: t("fulfillment.features.channelFulfillment.picks.locationAction"),
        });
        break;
      }
      picks.push({
        itemTitle,
        ...card,
        storageLocationId,
        locationCode: location.ship_from_code,
        bin: location.name,
        allocation: { ...order, inventoryItemId, quantity, refusedQuantity: candidate.refusedQuantity },
      });
    }
    if (picks.length === lines.length) orders.push({ order, lines: picks });
  }
  return { orders, blocked };
}

export function createChannelPickReader(db: PgQueryable, store: Store, ports: Ports) {
  async function read(access: Access, recordIds: readonly string[]) {
    const entries = await readChannelRecords(db, store, access, recordIds);
    return resolveOrders(
      entries.map((entry) => entry.record),
      access.accountId,
      ports,
    );
  }
  return {
    listReady: (access: Access, cursor?: string) => readyQueue(db, ports, access, cursor),
    records: (access: Access, recordIds: readonly string[]) => readChannelRecords(db, store, access, recordIds),
    async select(access: Access, input: PickSelection, saved: readonly PickCount[] = [], exact = false) {
      const resolved = await read(access, input.recordIds);
      if (!resolved) return null;
      const { orders } = resolved;
      if (orders.length !== input.recordIds.length) return { error: "selection_unavailable" } as const;
      return (
        consolidatePicks(orders, input.counts ?? [], saved, exact, input.sort) ?? ({ error: "invalid_counts" } as const)
      );
    },
  };
}
