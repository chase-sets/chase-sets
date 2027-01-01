import { randomUUID } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { CommittedExternalChannelSalePayload } from "@chase-sets/event-core/public-event-payloads";
import type { ChannelEnvironment } from "../../connections/domain/contracts";
import { reconcileOrderAttention } from "../../connection-attention/read-model/order-contributions";
import { recordOriginSales, rememberCardsOfConnection } from "../../ebay-card-origins/read-model/store";
import { openEbayOrderSql } from "../../order-fulfillment-observations/read-model/schema";
import {
  ebayOrderReading,
  ebayOrderRetryMs,
  nextEbayOrderWindow,
  planEbayOrderLine,
  type EbayOrderLineDetail,
  type EbayOrderLineState,
  type EbayOrderProgress,
  type EbayOrderReadProblem,
  type EbaySaleLink,
  type StoredEbayOrderLine,
} from "../domain/orders";
import type { EbayReadOrder } from "../domain/totals";
import { addedCardsCountFromSql, addedCardVariation, findCountedCards, nameSoldCards } from "./added-cards";
import { ebayOrderCheckReasonSql, type EbayOrderCheckReason } from "./check-reason";

type Connection = Readonly<{ accountId: string; connectionId: string }>;
export type EbayOrderReadJob = Connection &
  Readonly<{
    environment: ChannelEnvironment;
    bindingId: string;
    lease: string;
    now: Date;
    failures: number;
    progress: EbayOrderProgress;
  }>;

const leaseSql = "clock_timestamp()+interval '3 minutes'";
/** An ended listing's orders are read for as long as they are read again. */
const readLinkSql = `(ended_at IS NULL OR ended_at>now()-interval '${ebayOrderReading.recheckBackMs / 1000} seconds')`;

/** Records from now on what a listing sells. Runs with the change that makes the listing managed. */
export async function startEbayListingSales(
  db: PgQueryable,
  link: Connection &
    Readonly<{
      externalListingId: string;
      variation: string;
      listingId: string;
      inventoryItemId: string;
      countedFrom: Date;
      salesFrom: Date;
      /** What eBay said this listing had sold before. */
      soldBefore: number;
    }>,
  now: string,
) {
  // The read row is always locked before lines.
  await db.query(
    `INSERT INTO channels_ebay_order_reads(connection_id,account_id) VALUES($1,$2)
     ON CONFLICT(connection_id) DO UPDATE SET due_at=least(channels_ebay_order_reads.due_at,now())`,
    [link.connectionId, link.accountId],
  );
  const identity = [link.connectionId, link.externalListingId, link.variation];
  await db.query(
    `INSERT INTO channels_ebay_sale_links
     (connection_id,external_listing_id,variation,account_id,listing_id,inventory_item_id,counted_from,sales_from,sold_base)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT(connection_id,external_listing_id,variation) DO UPDATE SET account_id=EXCLUDED.account_id,
     listing_id=EXCLUDED.listing_id,inventory_item_id=EXCLUDED.inventory_item_id,counted_from=EXCLUDED.counted_from,
     sales_from=EXCLUDED.sales_from,sold_base=EXCLUDED.sold_base,sold_from=NULL,unexplained=NULL,unexplained_since=NULL,
     check_due_at=NULL,ended_at=NULL`,
    [
      ...identity,
      link.accountId,
      link.listingId,
      link.inventoryItemId,
      link.countedFrom,
      link.salesFrom,
      link.soldBefore,
    ],
  );
  // The seller just confirmed a count that already includes older sales nobody recorded.
  const settled = await db.query<{ order_id: string }>(
    `DELETE FROM channels_ebay_order_lines WHERE connection_id=$1 AND external_listing_id=$2
     AND (variation IN ($3,'added') OR variation IS NULL) AND sold_at<$4 AND state NOT IN ('recording','recorded') RETURNING order_id`,
    [...identity, link.countedFrom],
  );
  await reconcileOrders(
    db,
    link,
    settled.rows.map((row) => row.order_id),
    now,
  );
}

/** The listing is gone from eBay. Sales made before it ended are still read. */
export async function endEbayListingSales(
  db: PgQueryable,
  link: Readonly<{ connectionId: string; externalListingId: string; variation: string }>,
) {
  await db.query(
    `UPDATE channels_ebay_sale_links SET ended_at=now()
     WHERE connection_id=$1 AND external_listing_id=$2 AND variation=$3 AND ended_at IS NULL`,
    [link.connectionId, link.externalListingId, link.variation],
  );
}

/** Forgets a disconnected account's orders, finished or not. Sales already in Inventory stay there. */
export async function forgetEbayOrders(db: PgQueryable, connectionId: string) {
  // Ends a read in progress, so nothing changes after the count.
  await db.query("DELETE FROM channels_ebay_order_reads WHERE connection_id=$1", [connectionId]);
  const { rows } = await db.query<{ openOrders: number; unrecordedSales: number }>(
    `SELECT (SELECT count(*)::int FROM channel_fulfillment_orders
         WHERE connection_id=$1 AND ${openEbayOrderSql}) AS "openOrders",
       (SELECT count(*)::int FROM channels_ebay_order_lines
         WHERE connection_id=$1 AND checked_at IS NULL AND NOT cancelled AND state<>'recorded') AS "unrecordedSales"`,
    [connectionId],
  );
  const unfinished = rows[0];
  if (unfinished && (unfinished.openOrders || unfinished.unrecordedSales))
    console.warn("[channels] a disconnect forgets unfinished eBay orders", { connectionId, ...unfinished });
  await rememberCardsOfConnection(db, connectionId);
  for (const table of ["channels_ebay_order_lines", "channels_ebay_sale_links", "channel_order_attention"])
    await db.query(`DELETE FROM ${table} WHERE connection_id=$1`, [connectionId]);
  // Orders already handed to shipping keep their identity but are no longer work to do here.
  await db.query(
    `UPDATE channel_fulfillment_orders SET provider_order_status=NULL,revision=revision+1
     WHERE connection_id=$1 AND ${openEbayOrderSql}`,
    [connectionId],
  );
}

export async function claimEbayOrderRead(
  db: PgQueryable,
  environment: ChannelEnvironment,
): Promise<EbayOrderReadJob | null> {
  const lease = randomUUID();
  const { rows } = await db.query<{
    connection_id: string;
    account_id: string;
    binding_id: string;
    now: Date;
    failures: number;
    counted_from: Date;
    read_through: Date | null;
    recheck_through: Date | null;
    recheck_started_at: Date | null;
  }>(
    `WITH due AS (
       SELECT reads.connection_id,binding.binding_id,link.counted_from FROM channels_ebay_order_reads reads
       JOIN channels_ebay_seller_bindings binding ON binding.current_connection_id=reads.connection_id
         AND binding.account_id=reads.account_id AND binding.environment=$2 AND binding.capabilities ? 'orders'
       CROSS JOIN LATERAL (SELECT least(min(counted_from),${addedCardsCountFromSql("reads.connection_id")}) AS counted_from
         FROM channels_ebay_sale_links WHERE connection_id=reads.connection_id AND ${readLinkSql}) link
       WHERE reads.due_at<=now() AND (reads.lease_until IS NULL OR reads.lease_until<=now())
         AND link.counted_from IS NOT NULL
       ORDER BY reads.due_at,reads.connection_id LIMIT 1 FOR UPDATE OF reads SKIP LOCKED)
     UPDATE channels_ebay_order_reads reads SET lease_id=$1,lease_until=${leaseSql}
     FROM due WHERE reads.connection_id=due.connection_id
     RETURNING reads.connection_id,reads.account_id,due.binding_id::text,now() AS now,reads.failures,due.counted_from,reads.read_through,
       reads.recheck_through,
       CASE WHEN reads.added_cards_read_at IS NULL AND reads.recheck_through IS NULL THEN NULL
         ELSE reads.recheck_started_at END AS recheck_started_at`,
    [lease, environment],
  );
  const row = rows[0];
  return row
    ? {
        connectionId: row.connection_id,
        accountId: row.account_id,
        environment,
        bindingId: row.binding_id,
        lease,
        now: row.now,
        failures: row.failures,
        progress: {
          countedFrom: row.counted_from,
          readThrough: row.read_through,
          recheckThrough: row.recheck_through,
          recheckStartedAt: row.recheck_started_at,
        },
      }
    : null;
}

/** Locks and extends the claim, so a later claim or a disconnect stops this one's writes. */
export async function holdEbayOrderRead(db: PgQueryable, job: EbayOrderReadJob) {
  const { rows } = await db.query(
    `UPDATE channels_ebay_order_reads SET lease_until=${leaseSql}
     WHERE connection_id=$1 AND lease_id=$2 AND lease_until>clock_timestamp() RETURNING connection_id`,
    [job.connectionId, job.lease],
  );
  if (!rows.length) throw new Error("ebay-order-read-claim-lost");
}

export async function finishEbayOrderRead(db: PgQueryable, job: EbayOrderReadJob, progress: EbayOrderProgress) {
  // More of the past to read comes straight after other sellers' reads.
  const due = nextEbayOrderWindow(progress, job.now)
    ? job.now
    : new Date((progress.readThrough ?? job.now).getTime() + ebayOrderReading.pollMs);
  await db.query(
    `UPDATE channels_ebay_order_reads SET lease_id=NULL,lease_until=NULL,read_through=$3,recheck_through=$4,
     recheck_started_at=$5,failures=0,problem=NULL,due_at=$6,
     added_cards_read_at=CASE WHEN $4::timestamptz IS NULL AND $5::timestamptz IS NOT NULL
       THEN coalesce(added_cards_read_at,now()) ELSE added_cards_read_at END
     WHERE connection_id=$1 AND lease_id=$2`,
    [job.connectionId, job.lease, progress.readThrough, progress.recheckThrough, progress.recheckStartedAt, due],
  );
}

/** Keeps what was read before the failure, so later sales are never held up by it. */
export async function failEbayOrderRead(
  db: PgQueryable,
  job: EbayOrderReadJob,
  problem: EbayOrderReadProblem,
  progress = job.progress,
) {
  const failures = job.failures + 1;
  await db.query(
    `UPDATE channels_ebay_order_reads SET lease_id=NULL,lease_until=NULL,failures=$3,problem=$4,
     due_at=now()+make_interval(secs=>$5),read_through=$6 WHERE connection_id=$1 AND lease_id=$2`,
    [job.connectionId, job.lease, failures, problem, ebayOrderRetryMs(failures) / 1000, progress.readThrough],
  );
}

type LineRow = {
  order_id: string;
  line_item_id: string;
  state: EbayOrderLineState;
  detail: EbayOrderLineDetail | null;
  variation: string | null;
  quantity: number | null;
  unit_price_amount: string | null;
  cancelled: boolean;
  checked: boolean;
  given_up: boolean;
};
const lineKey = (line: Readonly<{ orderId: string; lineItemId: string }>) =>
  JSON.stringify([line.orderId, line.lineItemId]);

/**
 * Applies what eBay reported. Only lines that sold managed stock, or a card added from its eBay listing, are kept, with
 * what their whole order came to. Any sale of a listing that a card here was added from says that the card sold.
 */
export async function saveEbayOrders(db: PgQueryable, job: EbayOrderReadJob, orders: readonly EbayReadOrder[]) {
  await holdEbayOrderRead(db, job);
  // The daily re-read can find one order by both its dates. The later answer counts, and each line counts once.
  const found = new Map(orders.flatMap((order) => order.lines).map((line) => [lineKey(line), line]));
  const observed = await nameSoldCards(db, job, [...found.values()]);
  await recordOriginSales(
    db,
    job.bindingId,
    observed.filter((line) => !line.cancelled),
  );
  const counted = await findCountedCards(db, job, observed);
  const links = (
    await db.query<{ listing_id: string; variation: string; counted_from: Date; sales_from: Date }>(
      `SELECT external_listing_id AS listing_id,variation,counted_from,sales_from FROM channels_ebay_sale_links
       WHERE connection_id=$1`,
      [job.connectionId],
    )
  ).rows.map(
    (row): EbaySaleLink => ({
      listingId: row.listing_id,
      variation: row.variation,
      countedFrom: row.counted_from.toISOString(),
      salesFrom: (
        (row.variation === addedCardVariation && counted.get(row.listing_id)) ||
        row.sales_from
      ).toISOString(),
    }),
  );
  const managed = new Map<string, EbaySaleLink[]>();
  for (const link of links) {
    const others = managed.get(link.listingId) ?? [];
    // Once the listing is managed, a line without a SKU goes by what the seller confirmed then.
    managed.set(link.listingId, link.variation === addedCardVariation ? [...others, link] : [link, ...others]);
  }
  const lines = new Map(observed.filter((line) => managed.has(line.listingId)).map((line) => [lineKey(line), line]));
  if (!lines.size) return;
  const stored = new Map(
    (
      await db.query<LineRow>(
        `SELECT order_id,line_item_id,state,detail,variation,quantity,unit_price_amount,cancelled,checked_at IS NOT NULL AS checked,
           EXISTS (SELECT 1 FROM channel_fulfillment_orders told WHERE told.connection_id=$1
             AND told.order_reference=order_id AND told.status='refunded') AS given_up
         FROM channels_ebay_order_lines WHERE connection_id=$1 AND order_id=ANY($2::text[])`,
        [job.connectionId, [...new Set([...lines.values()].map((line) => line.orderId))]],
      )
    ).rows.map((row): [string, { line: StoredEbayOrderLine; givenUp: boolean }] => [
      lineKey({ orderId: row.order_id, lineItemId: row.line_item_id }),
      {
        line: {
          state: row.state,
          detail: row.detail,
          variation: row.variation,
          quantity: row.quantity,
          unitPriceAmount: row.unit_price_amount,
          cancelled: row.cancelled,
          checked: row.checked,
        },
        givenUp: row.given_up,
      },
    ]),
  );
  const changed: string[] = [];
  for (const [key, line] of lines) {
    const prior = stored.get(key);
    const plan = planEbayOrderLine(line, managed.get(line.listingId)!, prior?.line ?? null, prior?.givenUp);
    if (plan === null) continue;
    changed.push(line.orderId);
    const identity = [job.connectionId, line.orderId, line.lineItemId];
    if (plan === "drop")
      await db.query(
        "DELETE FROM channels_ebay_order_lines WHERE connection_id=$1 AND order_id=$2 AND line_item_id=$3",
        identity,
      );
    else
      await db.query(
        `INSERT INTO channels_ebay_order_lines
         (connection_id,order_id,line_item_id,account_id,external_listing_id,variation,quantity,unit_price_amount,sold_at,
          state,detail,cancelled) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT(connection_id,order_id,line_item_id) DO UPDATE SET variation=EXCLUDED.variation,
         quantity=EXCLUDED.quantity,unit_price_amount=EXCLUDED.unit_price_amount,state=EXCLUDED.state,detail=EXCLUDED.detail,
         cancelled=EXCLUDED.cancelled,
         cancellation_untold=channels_ebay_order_lines.cancellation_untold OR (EXCLUDED.cancelled AND NOT channels_ebay_order_lines.cancelled),
         checked_at=CASE WHEN $13 THEN channels_ebay_order_lines.checked_at END`,
        [
          ...identity,
          job.accountId,
          line.listingId,
          plan.variation,
          plan.quantity,
          plan.unitPriceAmount,
          line.soldAt,
          plan.state,
          plan.detail,
          plan.cancelled,
          plan.checked,
        ],
      );
  }
  const kept = new Set([...lines.values()].map((line) => line.orderId));
  await db.query(
    `UPDATE channels_ebay_order_lines line SET order_totals=read.value
     FROM jsonb_each($2::jsonb) read WHERE line.connection_id=$1 AND line.order_id=read.key
       AND line.order_totals IS DISTINCT FROM read.value`,
    [
      job.connectionId,
      JSON.stringify(
        Object.fromEntries(
          orders.filter(({ orderId }) => kept.has(orderId)).map((order) => [order.orderId, order.totals]),
        ),
      ),
    ],
  );
  await reconcileOrders(db, job, changed, job.now.toISOString());
}

export type EbayOrderSale = Readonly<{
  orderId: string;
  lineItemId: string;
  state: "pending" | "recording" | "unmapped";
  detail: EbayOrderLineDetail | null;
  quantity: number;
  unitPriceAmount: string;
  soldAt: string;
  inventoryItemId: string | null;
  listingId: string | null;
}>;

/**
 * Sales Inventory still has to record, oldest first. Unmapped sales whose item is still in no location this
 * connection sells from come last, so they never keep out a sale that can be recorded.
 */
export async function readUnrecordedEbaySales(
  db: PgQueryable,
  connectionId: string,
): Promise<readonly EbayOrderSale[]> {
  const { rows } = await db.query<Omit<EbayOrderSale, "soldAt"> & { soldAt: Date }>(
    `SELECT line.order_id AS "orderId",line.line_item_id AS "lineItemId",line.state,line.detail,line.quantity,
       line.unit_price_amount AS "unitPriceAmount",line.sold_at AS "soldAt",link.inventory_item_id AS "inventoryItemId",
       link.listing_id AS "listingId"
     FROM channels_ebay_order_lines line LEFT JOIN channels_ebay_sale_links link ON link.connection_id=line.connection_id
       AND link.external_listing_id=line.external_listing_id AND link.variation=line.variation
     LEFT JOIN channel_connections connection ON connection.connection_id=line.connection_id
     LEFT JOIN channels_inventory_item_facts item ON item.item_id=link.inventory_item_id AND item.account_id=connection.account_id
     WHERE line.connection_id=$1 AND line.checked_at IS NULL AND line.state IN ('pending','recording','unmapped')
       AND line.quantity IS NOT NULL AND line.unit_price_amount IS NOT NULL AND line.variation IS NOT NULL
     ORDER BY line.state='unmapped' AND (connection.bindings @>
         jsonb_build_array(jsonb_build_object('storageLocationId',item.storage_location_id))) IS NOT TRUE,
       line.sold_at,line.order_id,line.line_item_id LIMIT 500`,
    [connectionId],
  );
  return rows.map((row) => ({ ...row, soldAt: row.soldAt.toISOString() }));
}

export type EbayOrderLineIdentity = Readonly<{ orderId: string; lineItemId: string }>;

/** Recorded sales eBay cancelled that Inventory has not heard of. A line cancelled while its sale was recorded waits for it. */
export async function readUntoldEbayCancellations(
  db: PgQueryable,
  connectionId: string,
): Promise<readonly EbayOrderLineIdentity[]> {
  const { rows } = await db.query<EbayOrderLineIdentity>(
    `SELECT order_id AS "orderId",line_item_id AS "lineItemId" FROM channels_ebay_order_lines
     WHERE connection_id=$1 AND cancellation_untold AND state='recorded' ORDER BY sold_at,order_id,line_item_id LIMIT 500`,
    [connectionId],
  );
  return rows;
}

export async function settleCancelledEbaySale(db: PgQueryable, job: EbayOrderReadJob, line: EbayOrderLineIdentity) {
  await holdEbayOrderRead(db, job);
  await db.query(
    `UPDATE channels_ebay_order_lines SET cancellation_untold=false
     WHERE connection_id=$1 AND order_id=$2 AND line_item_id=$3`,
    [job.connectionId, line.orderId, line.lineItemId],
  );
}

/** False when the seller already answered the line, which ends Chase Sets' part in it. */
export async function moveEbayOrderLine(
  db: PgQueryable,
  job: EbayOrderReadJob,
  line: Readonly<{ orderId: string; lineItemId: string }>,
  state: EbayOrderLineState,
  detail: EbayOrderLineDetail | null,
  sale: CommittedExternalChannelSalePayload | null = null,
): Promise<boolean> {
  await holdEbayOrderRead(db, job);
  // A change noticed while the sale was being recorded still needs the seller afterwards.
  const { rows } = await db.query(
    `UPDATE channels_ebay_order_lines
     SET state=$4,detail=coalesce($5::text,CASE WHEN detail IN ('quantity-changed','refunded') THEN detail END),
       committed_sale=coalesce($6::jsonb,committed_sale)
     WHERE connection_id=$1 AND order_id=$2 AND line_item_id=$3 AND checked_at IS NULL RETURNING order_id`,
    [job.connectionId, line.orderId, line.lineItemId, state, detail, sale && JSON.stringify(sale)],
  );
  if (!rows.length) return false;
  if (state === "recorded") await checkStockSoon(db, job.connectionId, line);
  await reconcileOrders(db, job, [line.orderId], job.now.toISOString());
  return true;
}

/** A sale that was held back is dealt with. The stock change it caused gets a moment to arrive first. */
async function checkStockSoon(
  db: PgQueryable,
  connectionId: string,
  line: Readonly<{ orderId: string; lineItemId: string }>,
) {
  await db.query(
    `UPDATE channels_ebay_sale_links link SET check_due_at=now()+interval '2 minutes'
     FROM channels_ebay_order_lines line WHERE line.connection_id=$1 AND line.order_id=$2 AND line.line_item_id=$3
       AND link.connection_id=line.connection_id AND link.external_listing_id=line.external_listing_id
       AND link.check_due_at>now()+interval '2 minutes'`,
    [connectionId, line.orderId, line.lineItemId],
  );
}

export type EbaySalesStatus = Readonly<{
  /** False until the seller lets Chase Sets read their eBay orders. */
  access: boolean;
  listings: number;
  /** Every order up to here was read. */
  readThrough: string | null;
  problem: EbayOrderReadProblem | null;
  toCheck: Readonly<{
    count: number;
    orders: readonly Readonly<{
      orderId: string;
      lineItemId: string;
      title: string | null;
      /** The stock the listing sells, when it is known. */
      inventoryItemId: string | null;
      quantity: number | null;
      soldAt: string;
      reason: EbayOrderCheckReason;
      detail: EbayOrderLineDetail | null;
    }>[];
  }>;
}>;

export async function readEbaySalesStatus(db: PgQueryable, target: Connection): Promise<EbaySalesStatus | null> {
  const { rows } = await db.query<{
    access: boolean;
    listings: number;
    read_through: Date | null;
    problem: EbayOrderReadProblem | null;
    to_check: number;
    orders: EbaySalesStatus["toCheck"]["orders"] | null;
  }>(
    `WITH open AS (
       SELECT line.*,${ebayOrderCheckReasonSql("line")} AS reason FROM channels_ebay_order_lines line
       WHERE line.connection_id=$1 AND line.checked_at IS NULL
         AND (line.state<>'recorded' OR line.cancelled OR line.detail IS NOT NULL)
     ), shown AS (
       SELECT open.*,link.inventory_item_id,listing.item_title FROM open LEFT JOIN channels_ebay_sale_links link
         ON link.connection_id=open.connection_id AND link.external_listing_id=open.external_listing_id
         AND link.variation=open.variation
       LEFT JOIN channels_listing_publication_facts listing ON listing.listing_id=link.listing_id
         AND listing.account_id=open.account_id
       WHERE open.reason IS NOT NULL ORDER BY open.sold_at DESC,open.order_id,open.line_item_id LIMIT 20
     )
     SELECT binding.capabilities ? 'orders' AS access,
       (SELECT count(*)::int FROM channels_ebay_sale_links link
         WHERE link.connection_id=$1 AND link.ended_at IS NULL) AS listings,
       reads.read_through,CASE WHEN EXISTS (SELECT 1 FROM channels_ebay_sale_links link WHERE link.connection_id=$1
         AND ${readLinkSql}) OR ${addedCardsCountFromSql("$1")} IS NOT NULL THEN reads.problem END AS problem,(SELECT count(*)::int FROM open WHERE reason IS NOT NULL) AS to_check,
       (SELECT jsonb_agg(jsonb_build_object('orderId',order_id,'lineItemId',line_item_id,'title',item_title,
         'inventoryItemId',inventory_item_id,'quantity',quantity,'soldAt',sold_at,'reason',reason,'detail',detail)
         ORDER BY sold_at DESC,order_id,line_item_id) FROM shown) AS orders
     FROM channels_ebay_seller_bindings binding
     LEFT JOIN channels_ebay_order_reads reads ON reads.connection_id=binding.current_connection_id
     WHERE binding.current_connection_id=$1 AND binding.account_id=$2`,
    [target.connectionId, target.accountId],
  );
  const row = rows[0];
  return row
    ? {
        access: row.access,
        listings: row.listings,
        readThrough: row.read_through?.toISOString() ?? null,
        problem: row.problem,
        toCheck: {
          count: row.to_check,
          orders: (row.orders ?? []).map((order) => ({ ...order, soldAt: new Date(order.soldAt).toISOString() })),
        },
      }
    : null;
}

/**
 * The seller's answer for one order line. `"handled"` leaves stock alone; `"record"` says a sale made
 * during the matching check is not in the count yet, so it is recorded like any other.
 */
export async function answerEbayOrderLine(
  db: PgQueryable,
  target: Connection,
  answer: Readonly<{ orderId: string; lineItemId: string; outcome: "handled" | "record" }>,
  now: string,
) {
  await db.query("SELECT 1 FROM channels_ebay_order_reads WHERE connection_id=$1 AND account_id=$2 FOR UPDATE", [
    target.connectionId,
    target.accountId,
  ]);
  const identity = [target.connectionId, target.accountId, answer.orderId, answer.lineItemId];
  const line = "connection_id=$1 AND account_id=$2 AND order_id=$3 AND line_item_id=$4 AND checked_at IS NULL";
  const { rows } = await db.query(
    answer.outcome === "handled"
      ? `UPDATE channels_ebay_order_lines line SET checked_at=now()
         WHERE ${line} AND ${ebayOrderCheckReasonSql("line")} IS NOT NULL RETURNING order_id`
      : `UPDATE channels_ebay_order_lines SET
         state=CASE WHEN quantity IS NULL OR unit_price_amount IS NULL THEN 'refused' ELSE 'pending' END,
         detail=CASE WHEN quantity IS NULL OR unit_price_amount IS NULL THEN 'amount-unreadable' END
         WHERE ${line} AND state='in-check' RETURNING order_id`,
    identity,
  );
  if (!rows.length) return;
  if (answer.outcome === "handled") await checkStockSoon(db, target.connectionId, answer);
  if (answer.outcome === "record")
    await db.query("UPDATE channels_ebay_order_reads SET due_at=least(due_at,now()) WHERE connection_id=$1", [
      target.connectionId,
    ]);
  await reconcileOrders(db, target, [answer.orderId], now);
}

async function reconcileOrders(db: PgQueryable, target: Connection, orderIds: readonly string[], now: string) {
  for (const orderId of [...new Set(orderIds)].sort())
    await reconcileOrderAttention(db, target.accountId, target.connectionId, orderId, now);
}
