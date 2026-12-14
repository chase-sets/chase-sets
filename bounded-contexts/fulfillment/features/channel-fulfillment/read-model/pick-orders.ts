import { createHash } from "node:crypto";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { ChannelFulfillmentRecordSnapshot } from "@chase-sets/event-core/public-event-payloads";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChannelPackagePlanPorts } from "../api/package-plan-ports";
import type { ChannelPickPorts, PickBlock, PickProduct, PickSelection, ReadyPickOrder } from "../api/pick-contract";
import { t } from "../ui/localization/translator";
import { channelFulfillmentRecordId } from "../domain/record";
import { readChannelRecordSnapshot } from "../integrations/snapshot";
import { consolidatePicks, productKey, type PickLine, type PickOrder } from "./pick-list";

type Access = Readonly<{ accountId: string; locationScope?: readonly string[] }>;
type Authority = Readonly<{ channel_fulfillment_record_id: string; tenant_id: string }>;
type Ports = Partial<ChannelPickPorts & ChannelPackagePlanPorts>;
type Store = Pick<EventStore, "readStream">;
const pageSize = 50;

async function readRecord(store: Store, access: Access, authority: Authority) {
  const id = authority.channel_fulfillment_record_id;
  const history = await readCompleteStream(store, { streamId: `fulfillment.channel-fulfillment-record-${id}` });
  // The accepting worker's tenant is not the seller's login tenant. Bind both the stream and
  // the account to the committed authority and reject any state we cannot safely pick.
  if (
    !history.length ||
    history[0]?.tenantId !== authority.tenant_id ||
    history.some(
      (event) =>
        ![
          "fulfillment.channel-fulfillment-record.snapshot-part",
          "fulfillment.channel-fulfillment-record.created",
          "fulfillment.channel-fulfillment-record.label-attached",
        ].includes(event.eventType),
    )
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
  return record;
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
      const product = {
        sku: sale.sku,
        providerKey: record.providerKey,
        catalogItemId: line.catalogItemId,
        productId: line.productId,
      };
      const key = productKey(product);
      products.set(key, product);
      return { key, line, refusedQuantity: sale.refusedQuantity };
    }),
  }));
  const variants = new Map(
    (await channelPickProductResolver([...products.values()])).map((variant) => [productKey(variant), variant]),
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
      const variant = variants.get(candidate.key);
      if (!variant) {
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
        ...variant,
        itemTitle,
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
    const { rows } = await db.query<Authority>(
      `SELECT channel_fulfillment_record_id,tenant_id FROM fulfillment_channel_fulfillment_record_tenant_resolutions
       WHERE seller_account_id=$1 AND status='resolved' AND tenant_id IS NOT NULL
         AND channel_fulfillment_record_id=ANY($2::text[])
         AND NOT EXISTS (
           SELECT 1 FROM event_store_events e
            WHERE e.stream_id='fulfillment.channel-fulfillment-record-' || channel_fulfillment_record_id
              AND (e.event_type NOT IN ('fulfillment.channel-fulfillment-record.created',
                'fulfillment.channel-fulfillment-record.snapshot-part','fulfillment.channel-fulfillment-record.label-attached')
                OR ($3::text[] IS NOT NULL AND EXISTS (
                  SELECT 1 FROM jsonb_array_elements(e.payload->'lines') line
                  WHERE NOT coalesce((line->>'storageLocationId')=ANY($3::text[]),false)))))
       ORDER BY resolved_at,channel_fulfillment_record_id`,
      [access.accountId, recordIds, access.locationScope ?? null],
    );
    const records: ChannelFulfillmentRecordSnapshot[] = [];
    for (const row of rows) {
      // Recheck scope on the assembled record too: large snapshots are stored as parts.
      const record = await readRecord(store, access, row);
      if (record) records.push(record);
    }
    return resolveOrders(records, access.accountId, ports);
  }
  return {
    async listReady(access: Access, cursor?: string) {
      if (!ports.channelPickReadyResolver) return null;
      const ready = access.locationScope?.length === 0 ? [] : await ports.channelPickReadyResolver(access.accountId);
      const ids = ready.map((identity) => channelFulfillmentRecordId({ ...identity, accountId: access.accountId }));
      const orders: ReadyPickOrder[] = [];
      const blocked: PickBlock[] = [];
      // Only current Ready to Ship identities enter this fold; bound snapshots and product
      // lookups per batch, then paginate visible work, never the seller's history.
      for (let start = 0; start < ids.length; start += pageSize) {
        const result = await read(access, ids.slice(start, start + pageSize));
        if (!result) return null;
        orders.push(...result.orders.map((entry) => entry.order));
        blocked.push(...result.blocked);
      }
      const token = (order: ReadyPickOrder) => createHash("sha256").update(order.recordId).digest("hex");
      const offset = cursor ? orders.findIndex((order) => token(order) === cursor) + 1 : 0;
      if (cursor && !offset) return { error: "selection_unavailable" } as const;
      const items = orders.slice(offset, offset + pageSize);
      return {
        orderCount: orders.length,
        blockedCount: blocked.length,
        quantity: orders.reduce((total, order) => total + order.quantity, 0),
        items,
        blocked,
        nextCursor: offset + pageSize < orders.length ? token(items[items.length - 1]!) : null,
      };
    },
    async select(access: Access, input: PickSelection) {
      const resolved = await read(access, input.recordIds);
      if (!resolved) return null;
      const { orders } = resolved;
      if (orders.length !== input.recordIds.length) return { error: "selection_unavailable" } as const;
      return consolidatePicks(orders, input.counts ?? [], input.detail) ?? ({ error: "invalid_counts" } as const);
    },
  };
}
