import {
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
  type PostgresEventStore,
} from "@chase-sets/event-core-postgres";
import type {
  ChannelOrderFulfillmentAcceptedPayload,
  CommittedExternalChannelSalePayload,
} from "@chase-sets/event-core/public-event-payloads";
import type { ConnectorTransportServices } from "../../connector-feed/api/transport";
import type { AdmittedConnectorInboundEvent } from "../../connector-feed/read-model/inbound";
import { tcgplayerSaleKey } from "../../tcgplayer-orders/domain/contracts";
import { resolveOrderLineTarget } from "../../tcgplayer-orders/read-model/line-cards";
import { classifySaleAbsorption } from "../../tcgplayer-orders/domain/absorption";
import { readSaleAbsorption } from "../../tcgplayer-orders/read-model/absorption";
import { readSellerOrderAnswer, readSkuNames } from "../../tcgplayer-orders/read-model/orders-to-check";
import { describeUnlinkedLine } from "../domain/unlinked-line";
import { acceptedReadyToShipSql } from "../read-model/pick-sales";
import { readKeptShipTo } from "../read-model/ship-to";
import { readUnfinishedFulfillment } from "../read-model/unfinished";
import { readUnmatchedOrders, type UnmatchedOrder } from "../read-model/unmatched";
import { hashChannelDesiredState } from "../../listing-composition/domain/canonical";
import { reconcileOrderAttention } from "../../connection-attention/read-model/order-contributions";
import { publishOrderFulfillment } from "./publish";
import {
  assertFulfillmentObservation,
  assertAcceptedReadyToShipQuery,
  composeChannelOrderFulfillmentInbound,
  finishedOrderStatuses,
  fulfillmentObservationDigest,
  fulfillmentObservationKind,
  needsChannelLabel,
  orderFinished,
  translateOrderStatus,
  translateOrderShippingType,
  type ChannelOrderFulfillmentObservation,
  type AcceptedReadyToShipQuery,
  type ChannelOrderShipTo,
} from "../domain/contracts";

type Dependencies = Readonly<{
  db: PgTransactionalPool;
  eventStore: PostgresEventStore;
  readAdmittedConnectorInboundEvents: ConnectorTransportServices["readAdmittedConnectorInboundEvents"];
  /** Asks a channel that keeps its buyers' addresses itself, such as eBay. */
  askShipTo: ReadShipTo;
}>;
type ReadShipTo = (
  accountId: string,
  orders: readonly Readonly<{ connectionId: string; externalOrderReference: string }>[],
) => Promise<readonly (ChannelOrderShipTo | null)[]>;
type Order = {
  status: string;
  content_digest: string | null;
  last_sequence: string;
  accepted_at: Date | string | null;
  revision: string;
};
type FullObservation = Extract<ChannelOrderFulfillmentObservation, { variant: "full" }>;
type State = "awaiting-sale" | "sale-absent" | "accepted" | "refused" | "expired";

export type FulfillmentObservationServices = ReturnType<typeof createFulfillmentObservationRuntime>;

export async function readAcceptedReadyToShipMembership(db: PgQueryable, input: AcceptedReadyToShipQuery) {
  assertAcceptedReadyToShipQuery(input);
  if (input.orderReferences.length === 0) return [];
  const result = await db.query<{ order_reference: string }>(
    `SELECT order_reference FROM channel_fulfillment_orders
    WHERE connection_id=$1 AND order_reference=ANY($2::text[]) AND ${acceptedReadyToShipSql}
    ORDER BY order_reference`,
    [input.connectionId, input.orderReferences],
  );
  return result.rows.map((row) => row.order_reference);
}

/** How long an order's cards may still be matched to stock before it is packed without. */
const unmatchedWaitMs = 30 * 60_000;
/** How long an order waits for the seller's TCGplayer inventory to say what its cards are called. */
const unnamedWaitMs = 86_400_000;

export function createFulfillmentObservationRuntime(deps: Dependencies) {
  let afterConnection = "";
  async function interpretConnection(connectionId: string) {
    const progress = await deps.db.query<{ cursor: string | null }>(
      `SELECT cursor FROM channel_fulfillment_consumer WHERE connection_id=$1`,
      [connectionId],
    );
    const cursor = progress.rows[0]?.cursor ?? null;
    const page = await deps.readAdmittedConnectorInboundEvents({
      connectionId,
      inboundKind: fulfillmentObservationKind,
      limit: 100,
      ...(cursor ? { after: cursor } : {}),
    });
    if (page.completeness.kind !== "complete") return 0;
    return withPgTransaction(deps.db, async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`channels.fulfillment:${connectionId}`]);
      const current = await db.query<{ cursor: string | null }>(
        `SELECT cursor FROM channel_fulfillment_consumer WHERE connection_id=$1`,
        [connectionId],
      );
      if ((current.rows[0]?.cursor ?? null) !== cursor) return 0;
      const connection = await db.query<{ account_id: string; now: string }>(
        `SELECT account_id,clock_timestamp()::text AS now FROM channel_connections WHERE connection_id=$1 AND provider_key='tcgplayer'`,
        [connectionId],
      );
      const row = connection.rows[0];
      if (!row) return 0;
      const now = new Date(row.now).toISOString();
      // In the order they were admitted, so a later read of an order always has the last word.
      const events = new Map(
        [...(await readUnfinishedFulfillment(db, connectionId)), ...page.events].map((event) => [
          BigInt(event.sequence),
          event,
        ]),
      );
      let changed = 0;
      for (const [, event] of [...events].sort(([a], [b]) => (a < b ? -1 : 1)))
        changed += await interpret(db, deps.eventStore, row.account_id, event, now);
      if (page.nextCursor !== cursor)
        await db.query(
          `INSERT INTO channel_fulfillment_consumer (connection_id,cursor)
        VALUES ($1,$2) ON CONFLICT (connection_id) DO UPDATE SET cursor=$2
        WHERE channel_fulfillment_consumer.cursor IS DISTINCT FROM $2`,
          [connectionId, page.nextCursor],
        );
      return changed;
    });
  }
  return {
    readAcceptedReadyToShipMembership: (input: AcceptedReadyToShipQuery) =>
      readAcceptedReadyToShipMembership(deps.db, input),
    interpretConnection,
    /**
     * Where these orders ship, in the order asked. TCGplayer's comes from the seller's own read of the
     * order; every other channel is asked now. Null for an order that no longer waits to ship.
     */
    async shippingAddresses(...[accountId, orders]: Parameters<ReadShipTo>): ReturnType<ReadShipTo> {
      const kept = await readKeptShipTo(deps.db, accountId, orders);
      const others = orders.filter((_, index) => kept[index] === undefined);
      const asked = others.length ? await deps.askShipTo(accountId, others) : [];
      const answers = new Map(others.map((order, index) => [order, asked[index] ?? null]));
      return orders.map((order, index) =>
        kept[index] === undefined ? (answers.get(order) ?? null) : (kept[index]?.shipTo ?? null),
      );
    },
    /**
     * The address kept here for one TCGplayer order, and when its read was received: the address is
     * deleted 90 days after that. Null for an order with no kept address, such as one that no longer
     * waits to ship or one of a channel that keeps the address itself. No channel is asked.
     */
    async keptShippingAddress(accountId: string, order: Parameters<ReadShipTo>[1][number]) {
      return (await readKeptShipTo(deps.db, accountId, [order]))[0] ?? null;
    },
    async interpretDueConnections() {
      const due = await deps.db.query<{ connection_id: string }>(
        `SELECT connection_id FROM channel_connections
        WHERE provider_key='tcgplayer' AND connection_id>$1 ORDER BY connection_id LIMIT 20`,
        [afterConnection],
      );
      // A process-local round-robin needs no durable timestamp churn for unchanged orders.
      // Restarting begins the scan again; interpretation and page recovery remain durable.
      let changed = 0;
      for (const row of due.rows) {
        // One that fails ends this pass, and the next goes on after it.
        afterConnection = row.connection_id;
        changed += await interpretConnection(row.connection_id);
        changed += await acceptUnmatched(deps, row.connection_id);
      }
      afterConnection = due.rows.length === 20 ? due.rows.at(-1)!.connection_id : "";
      return changed;
    },
  };
}

/**
 * Hands over orders whose cards could not be matched to a recorded sale, so the seller can pack them.
 * No stock is taken here: a card matched later still records its sale by itself, once.
 */
async function acceptUnmatched(deps: Pick<Dependencies, "db" | "eventStore">, connectionId: string) {
  return withPgTransaction(deps.db, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`channels.fulfillment:${connectionId}`]);
    const connection = await db.query<{ account_id: string; location_id: string | null; now: string }>(
      `SELECT account_id,bindings->0->>'storageLocationId' AS location_id,clock_timestamp()::text AS now
      FROM channel_connections WHERE connection_id=$1 AND provider_key='tcgplayer'`,
      [connectionId],
    );
    const seller = connection.rows[0];
    // A connection without a location has nowhere to ship from yet.
    if (!seller?.location_id) return 0;
    const now = new Date(seller.now);
    const orders = await readUnmatchedOrders(db, {
      connectionId,
      readBefore: new Date(now.getTime() - unmatchedWaitMs).toISOString(),
      finishedStatuses: finishedOrderStatuses,
    });
    let accepted = 0;
    for (const order of orders)
      if (
        await acceptUnmatchedOrder(db, deps.eventStore, order, {
          accountId: seller.account_id,
          connectionId,
          locationId: seller.location_id,
          now,
        })
      )
        accepted += 1;
    return accepted;
  });
}

async function acceptUnmatchedOrder(
  db: PgQueryable,
  store: PostgresEventStore,
  order: UnmatchedOrder,
  seller: Readonly<{ accountId: string; connectionId: string; locationId: string; now: Date }>,
) {
  const { accountId, connectionId } = seller;
  let observation: ChannelOrderFulfillmentObservation;
  try {
    assertFulfillmentObservation(order.record);
    observation = order.record;
  } catch {
    return false;
  }
  if (observation.variant !== "full") return false;
  const names = await readSkuNames(
    db,
    connectionId,
    observation.lines.map((line) => line.skuId),
  );
  const mayBeNamed = seller.now.getTime() - Date.parse(order.firstReadAt) < unnamedWaitMs;
  // Which of several cards sold is found out, or asked, only for an order whose sale is being recorded.
  const cardWillBeKnown =
    ["sale", "snapshot-interval"].includes(
      classifySaleAbsorption(await readSaleAbsorption(db, connectionId), observation.orderedAt),
    ) && !(await readSellerOrderAnswer(db, connectionId, observation.externalOrderReference)).leave;
  const lines: ChannelOrderFulfillmentAcceptedPayload["lines"][number][] = [];
  const unlinked: number[] = [];
  for (const line of observation.lines) {
    const saleKey = tcgplayerSaleKey(accountId, connectionId, observation.externalOrderReference, line);
    if (saleKey.orderLineIdentity !== line.providerOrderLineIdentity) return false;
    const resolved = await resolveLines(db, accountId, connectionId, { ...observation, lines: [line] });
    if (resolved.kind === "refused") return false;
    if (resolved.kind === "resolved") {
      lines.push(...resolved.lines);
      continue;
    }
    const sold = { saleKey, quantity: line.quantity, unitPriceAmount: line.unitPriceAmount };
    const stocked = await readStockedLine(db, accountId, connectionId, observation, line);
    if (stocked === "unclear") {
      if (cardWillBeKnown) return false;
    } else if (stocked) {
      lines.push({ ...sold, ...stocked, inventoryItemId: null });
      continue;
    }
    const name = names.get(line.skuId);
    if (!name?.title && mayBeNamed) return false;
    unlinked.push(lines.length);
    lines.push({
      ...sold,
      storageLocationId: seller.locationId,
      inventoryItemId: null,
      catalogItemId: null,
      productId: null,
      ...(name?.title
        ? describeUnlinkedLine(name)
        : { itemTitle: `TCGplayer ${line.productId}`, listing: { condition: null, singleCard: false } }),
    });
  }
  // One package ships from one place, so an unlinked card is packed where the rest of its order is.
  const shelf = lines.find((_, index) => !unlinked.includes(index))?.storageLocationId;
  if (shelf) for (const index of unlinked) lines[index] = { ...lines[index]!, storageLocationId: shelf };
  const now = seller.now.toISOString();
  await acceptOrder(db, store, {
    accountId,
    connectionId,
    observation: { ...observation, providerOrderStatus: order.providerOrderStatus },
    lines,
    sequence: order.sequence,
    revision: order.revision,
    now,
  });
  await db.query(
    `UPDATE channel_fulfillment_observations SET state='accepted',reason=NULL,changed_at=$2,revision=revision+1
    WHERE provider_event_id=$1`,
    [order.providerEventId, now],
  );
  await stopWaiting(db, connectionId, observation.externalOrderReference, order.sequence, now);
  await reconcileOrderAttention(db, accountId, connectionId, observation.externalOrderReference, now);
  return true;
}

/** The seller's own stock of a sold card whose sale was never recorded, or null when it is not linked. */
async function readStockedLine(
  db: PgQueryable,
  accountId: string,
  connectionId: string,
  observation: FullObservation,
  line: FullObservation["lines"][number],
) {
  const target = await resolveOrderLineTarget(db, {
    accountId,
    connectionId,
    orderNumber: observation.externalOrderReference,
    line,
    soldAt: observation.orderedAt,
  });
  if (target.kind === "unclear") return target.kind;
  if (target.kind === "unmappable") return null;
  const fact = await readListedItem(db, target.listingId, accountId);
  return fact?.item_title
    ? {
        storageLocationId: target.storageLocationId,
        catalogItemId: fact.catalog_item_id,
        productId: fact.product_id,
        itemTitle: fact.item_title,
      }
    : null;
}

async function interpret(
  db: PgQueryable,
  store: PostgresEventStore,
  accountId: string,
  event: AdmittedConnectorInboundEvent,
  now: string,
) {
  const prior = await db.query<{ state: State }>(
    `SELECT state FROM channel_fulfillment_observations WHERE provider_event_id=$1`,
    [event.providerEventId],
  );
  if (prior.rows[0] && !["awaiting-sale", "sale-absent"].includes(prior.rows[0].state)) return 0;
  if (event.content.state === "expired" || Date.parse(now) - Date.parse(event.receivedAt) > 7776000000) {
    // Expired bytes cannot be reconstructed from the accepted event or another PII store.
    await db.query(
      `UPDATE channel_fulfillment_observations SET state='expired',reason='input-unavailable',
      changed_at=$2,revision=revision+1 WHERE provider_event_id=$1 AND state IN ('awaiting-sale','sale-absent')`,
      [event.providerEventId, now],
    );
    return 0;
  }
  let observation: ChannelOrderFulfillmentObservation;
  try {
    const payload = event.content.payload;
    if (!("records" in payload) || payload.records.length !== 1) return 0;
    const record = payload.records[0];
    assertFulfillmentObservation(record);
    if ((await composeChannelOrderFulfillmentInbound(record)).externalReference !== event.externalReference) return 0;
    observation = record;
  } catch {
    return 0;
  }
  const digest = await fulfillmentObservationDigest(observation);
  const identity = {
    accountId,
    connectionId: event.connectionId,
    providerKey: observation.providerKey,
    externalOrderReference: observation.externalOrderReference,
  };
  const status = translateOrderStatus(observation.providerOrderStatus);
  const result = await db.query<Order>(
    `SELECT status,content_digest,last_sequence::text,accepted_at,revision::text
    FROM channel_fulfillment_orders WHERE connection_id=$1 AND order_reference=$2`,
    [event.connectionId, observation.externalOrderReference],
  );
  const order = result.rows[0];
  const save = async (state: State, reason: string | null) => {
    const saved = await db.query(
      `INSERT INTO channel_fulfillment_observations
      (provider_event_id,connection_id,account_id,order_reference,digest,sequence,state,reason,received_at,changed_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (provider_event_id) DO UPDATE
      SET state=$7,reason=$8,changed_at=$10,revision=channel_fulfillment_observations.revision+1
      WHERE (channel_fulfillment_observations.state,channel_fulfillment_observations.reason) IS DISTINCT FROM ($7::text,$8::text)
      RETURNING provider_event_id`,
      [
        event.providerEventId,
        event.connectionId,
        accountId,
        observation.externalOrderReference,
        digest,
        event.sequence,
        state,
        reason,
        event.receivedAt,
        now,
      ],
    );
    await reconcileOrderAttention(db, accountId, event.connectionId, observation.externalOrderReference, now);
    return saved.rows.length;
  };
  if (order && BigInt(event.sequence) <= BigInt(order.last_sequence)) return save("refused", "superseded");
  // An order that ended before it was accepted leaves nothing to pack, so its earlier reads stop waiting.
  const end = async () => {
    const reason = status === "cancelled" ? "cancelled-before-acceptance" : "shipped-before-acceptance";
    const waiting = await db.query(
      `UPDATE channel_fulfillment_observations SET state='refused',reason=$4,changed_at=$3,revision=revision+1
      WHERE connection_id=$1 AND order_reference=$2 AND state IN ('awaiting-sale','sale-absent')
      RETURNING provider_event_id`,
      [event.connectionId, observation.externalOrderReference, now, reason],
    );
    if (observation.variant === "status-only" && waiting.rows.length === 0)
      return save("refused", "accepted-reference-required");
    await db.query(
      `INSERT INTO channel_fulfillment_orders (connection_id,order_reference,account_id,status,last_sequence)
      VALUES ($1,$2,$3,$5,$4) ON CONFLICT (connection_id,order_reference) DO UPDATE
      SET status=$5,last_sequence=$4,revision=channel_fulfillment_orders.revision+1
      WHERE channel_fulfillment_orders.last_sequence<$4`,
      [event.connectionId, observation.externalOrderReference, accountId, event.sequence, status],
    );
    return save("refused", reason);
  };
  if (observation.variant === "status-only" && !order?.accepted_at)
    return orderFinished(observation.providerOrderStatus) ? end() : save("refused", "accepted-reference-required");
  if (order?.accepted_at) {
    if (observation.variant === "full") {
      const contentDigest = await fullContentDigest(observation);
      if (contentDigest !== order.content_digest) return save("refused", "accepted-content-changed");
    }
    const updated = await db.query(
      `UPDATE channel_fulfillment_orders SET status=$3,last_sequence=$4,revision=revision+1,provider_order_status=$6::jsonb
      WHERE connection_id=$1 AND order_reference=$2 AND revision=$5 AND last_sequence<$4 AND accepted_at IS NOT NULL
      RETURNING order_reference`,
      [
        event.connectionId,
        observation.externalOrderReference,
        status,
        event.sequence,
        order.revision,
        JSON.stringify(observation.providerOrderStatus),
      ],
    );
    if (updated.rows.length !== 1) throw new Error("Fulfillment acceptance concurrency conflict");
    if (order.status !== status) {
      await publishOrderFulfillment(db, store, {
        eventType: "channels.order-fulfillment-observation.status-changed",
        payload: { ...identity, status },
      });
    }
    return save("accepted", null);
  }
  if (observation.variant !== "full") return 0;
  if (status === "cancelled") return end();
  const resolved = await resolveLines(db, accountId, event.connectionId, observation);
  if (resolved.kind === "refused") return save("refused", resolved.reason);
  if (resolved.kind === "waiting") {
    // The seller settled this order's stock by hand, so the sale it waits for is never recorded.
    if ((await readSellerOrderAnswer(db, event.connectionId, observation.externalOrderReference)).leave)
      return save("refused", "settled-by-seller");
    return save(
      Date.parse(now) - Date.parse(event.receivedAt) >= 86400000 ? "sale-absent" : "awaiting-sale",
      resolved.reason,
    );
  }
  await acceptOrder(db, store, {
    accountId,
    connectionId: event.connectionId,
    observation,
    lines: resolved.lines,
    sequence: event.sequence,
    revision: order?.revision ?? null,
    now,
  });
  await stopWaiting(db, event.connectionId, observation.externalOrderReference, event.sequence, now);
  return save("accepted", null);
}

/** Records an order as accepted and hands it to Fulfillment, in the caller's transaction. */
async function acceptOrder(
  db: PgQueryable,
  store: PostgresEventStore,
  input: Readonly<{
    accountId: string;
    connectionId: string;
    observation: FullObservation;
    lines: ChannelOrderFulfillmentAcceptedPayload["lines"];
    sequence: string;
    revision: string | null;
    now: string;
  }>,
) {
  const { accountId, connectionId, observation, now } = input;
  const status = translateOrderStatus(observation.providerOrderStatus);
  const payload: ChannelOrderFulfillmentAcceptedPayload = {
    accountId,
    connectionId,
    providerKey: observation.providerKey,
    externalOrderReference: observation.externalOrderReference,
    status,
    orderedAt: observation.orderedAt,
    acceptedAt: now,
    shippingOption: translateOrderShippingType(observation.providerShippingType),
    // The buyer's address stays with the connector's read, which expires; an event would keep it for good.
    shipTo: null,
    ...(needsChannelLabel(observation) ? { label: "channel" } : {}),
    lines: input.lines,
    productAmount: observation.productAmount,
    shippingAmount: observation.shippingAmount,
    currencyCode: observation.currency.code,
  };
  const accepted = await db.query(
    `INSERT INTO channel_fulfillment_orders
    (connection_id,order_reference,account_id,status,content_digest,last_sequence,accepted_at,provider_order_status)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb) ON CONFLICT (connection_id,order_reference) DO UPDATE
    SET status=$4,content_digest=$5,last_sequence=$6,accepted_at=$7,provider_order_status=$8::jsonb,
      revision=channel_fulfillment_orders.revision+1
    WHERE channel_fulfillment_orders.accepted_at IS NULL AND channel_fulfillment_orders.last_sequence<$6
      AND channel_fulfillment_orders.revision=$9
    RETURNING order_reference`,
    [
      connectionId,
      observation.externalOrderReference,
      accountId,
      status,
      await fullContentDigest(observation),
      input.sequence,
      now,
      JSON.stringify(observation.providerOrderStatus),
      input.revision,
    ],
  );
  if (accepted.rows.length !== 1) throw new Error("Fulfillment acceptance concurrency conflict");
  await publishOrderFulfillment(db, store, {
    eventType: "channels.order-fulfillment-observation.accepted",
    payload,
  });
}

/** An accepted order leaves nothing for its earlier reads to wait for. */
async function stopWaiting(db: PgQueryable, connectionId: string, orderReference: string, before: string, now: string) {
  await db.query(
    `UPDATE channel_fulfillment_observations SET state='refused',reason='superseded',changed_at=$3,revision=revision+1
    WHERE connection_id=$1 AND order_reference=$2 AND state IN ('awaiting-sale','sale-absent') AND sequence<$4`,
    [connectionId, orderReference, now, before],
  );
}

/** What an accepted order must keep saying. Its status moves on, and its address may be corrected. */
async function fullContentDigest(observation: FullObservation) {
  return hashChannelDesiredState({ ...observation, providerOrderStatus: null, shipTo: null });
}
async function resolveLines(db: PgQueryable, accountId: string, connectionId: string, observation: FullObservation) {
  const lines: ChannelOrderFulfillmentAcceptedPayload["lines"][number][] = [];
  for (const line of observation.lines) {
    const expectedIdentity = tcgplayerSaleKey(
      accountId,
      connectionId,
      observation.externalOrderReference,
      line,
    ).orderLineIdentity;
    if (expectedIdentity !== line.providerOrderLineIdentity)
      return { kind: "waiting", reason: "sale-not-found" } as const;
    const target = await resolveOrderLineTarget(db, {
      accountId,
      connectionId,
      orderNumber: observation.externalOrderReference,
      line,
      soldAt: observation.orderedAt,
    });
    if (target.kind === "unclear") return { kind: "waiting", reason: "sale-not-found" } as const;
    if (target.kind === "unmappable") return { kind: "waiting", reason: "unmapped" } as const;
    const candidates = await db.query<{
      committed_sale: CommittedExternalChannelSalePayload;
      facts_fingerprint: string;
    }>(
      `SELECT committed_sale,facts_fingerprint FROM channel_order_lines WHERE connection_id=$1
        AND committed_sale->'saleKey'->>'providerKey'=$2 AND committed_sale->'saleKey'->>'orderLineIdentity'=$3 LIMIT 2`,
      [connectionId, observation.providerKey, line.providerOrderLineIdentity],
    );
    if (candidates.rows.length > 1) return { kind: "refused", reason: "ambiguous-sale" } as const;
    const candidate = candidates.rows[0];
    if (!candidate) return { kind: "waiting", reason: "sale-not-found" } as const;
    const sale = candidate.committed_sale;
    const fingerprint = hashChannelDesiredState({
      productId: line.productId,
      skuId: line.skuId,
      quantity: line.quantity,
      unitPriceAmount: line.unitPriceAmount,
      soldAt: new Date(observation.orderedAt).toISOString(),
      currencyCode: observation.currency.code,
    });
    if (
      sale.accountId !== accountId ||
      sale.inventoryItemId !== target.inventoryItemId ||
      sale.requestedQuantity !== line.quantity ||
      candidate.facts_fingerprint !== fingerprint
    )
      return { kind: "refused", reason: "sale-facts-mismatch" } as const;
    const fact = await readListedItem(db, target.listingId, accountId);
    if (!fact?.item_title) return { kind: "waiting", reason: "unmapped" } as const;
    lines.push({
      saleKey: sale.saleKey,
      inventoryItemId: sale.inventoryItemId,
      storageLocationId: sale.storageLocationId,
      catalogItemId: fact.catalog_item_id,
      productId: fact.product_id,
      itemTitle: fact.item_title,
      quantity: line.quantity,
      unitPriceAmount: line.unitPriceAmount,
    });
  }
  return { kind: "resolved", lines } as const;
}

/** The Product a listing sells and what it calls it. */
async function readListedItem(db: PgQueryable, listingId: string, accountId: string) {
  const listing = await db.query<{ catalog_item_id: string; product_id: string; item_title: string | null }>(
    `SELECT listing.catalog_item_id,item.product_id,listing.item_title FROM channels_listing_publication_facts listing
      JOIN channel_fulfillment_item_facts item ON item.item_id=listing.inventory_item_id AND item.account_id=listing.account_id
      WHERE listing_id=$1 AND listing.account_id=$2`,
    [listingId, accountId],
  );
  return listing.rows[0];
}
