import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChannelEnvironment } from "../../connections/domain/contracts";
import { deriveTrackingWriteBackOperationId } from "../../outbound-sync/api/tracking-writeback";
import { ebayOrderRetryMs } from "../domain/orders";
import type { EbayCarrier, EbayShipment } from "../domain/shipped";

type Package = Readonly<{
  tenantId: string;
  accountId: string;
  connectionId: string;
  packageId: string;
  recordId: string;
  orderId: string;
  labelReference: string;
  attemptKey: string;
}>;

/** Queues telling eBay that an order shipped. A second try keeps the day the package really left. */
export async function queueEbayShipment(
  db: PgQueryable,
  shipped: Package & Readonly<{ carrier: EbayCarrier; trackingNumber: string; shippedAt: string }>,
) {
  await db.query(
    `INSERT INTO channels_ebay_shipments
     (operation_id,tenant_id,account_id,connection_id,package_id,record_id,order_id,label_reference,attempt_key,carrier,
      tracking_number,shipped_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,coalesce(
       (SELECT min(shipped_at) FROM channels_ebay_shipments WHERE package_id=$5 AND record_id=$6),$12))
     ON CONFLICT(operation_id) DO NOTHING`,
    [
      deriveTrackingWriteBackOperationId(shipped),
      shipped.tenantId,
      shipped.accountId,
      shipped.connectionId,
      shipped.packageId,
      shipped.recordId,
      shipped.orderId,
      shipped.labelReference,
      shipped.attemptKey,
      shipped.carrier,
      shipped.trackingNumber,
      shipped.shippedAt,
    ],
  );
}

export type EbayShipmentJob = Package &
  EbayShipment &
  Readonly<{
    operationId: string;
    /** Until then no other pass sends it. */
    claimedUntil: Date;
    failures: number;
    /** The account that sold it is still the one connected. */
    connected: boolean;
    queuedAt: Date;
  }>;

export async function claimEbayShipment(
  db: PgQueryable,
  environment: ChannelEnvironment,
): Promise<EbayShipmentJob | null> {
  const { rows } = await db.query<EbayShipmentJob>(
    `WITH due AS (
       SELECT shipment.operation_id,binding.current_connection_id IS NOT NULL AS connected,
         (SELECT coalesce(jsonb_agg(jsonb_build_object('lineItemId',line_item_id,'quantity',quantity) ORDER BY line_item_id),'[]')
          FROM channels_ebay_order_lines line WHERE line.connection_id=shipment.connection_id
            AND line.order_id=shipment.order_id AND line.quantity IS NOT NULL) AS lines
       FROM channels_ebay_shipments shipment LEFT JOIN channels_ebay_seller_bindings binding
         ON binding.current_connection_id=shipment.connection_id AND binding.account_id=shipment.account_id
         AND binding.environment=$1
       WHERE shipment.due_at<=now() ORDER BY shipment.due_at,shipment.operation_id
       LIMIT 1 FOR UPDATE OF shipment SKIP LOCKED)
     UPDATE channels_ebay_shipments shipment SET due_at=date_trunc('milliseconds',now())+interval '3 minutes'
     FROM due WHERE shipment.operation_id=due.operation_id
     RETURNING shipment.operation_id AS "operationId",tenant_id AS "tenantId",account_id AS "accountId",
       connection_id AS "connectionId",package_id AS "packageId",record_id AS "recordId",order_id AS "orderId",
       label_reference AS "labelReference",attempt_key AS "attemptKey",carrier,tracking_number AS "trackingNumber",
       shipped_at AS "shippedAt",due_at AS "claimedUntil",failures,due.connected,due.lines,
       queued_at AS "queuedAt"`,
    [environment],
  );
  return rows[0] ?? null;
}

/** False when a later pass took it over. */
export async function finishEbayShipment(db: PgQueryable, job: EbayShipmentJob): Promise<boolean> {
  const { rows } = await db.query(
    "UPDATE channels_ebay_shipments SET due_at=NULL WHERE operation_id=$1 AND due_at=$2 RETURNING operation_id",
    [job.operationId, job.claimedUntil],
  );
  return rows.length > 0;
}

export async function postponeEbayShipment(db: PgQueryable, job: EbayShipmentJob) {
  const failures = job.failures + 1;
  await db.query(
    `UPDATE channels_ebay_shipments SET failures=$3,due_at=now()+make_interval(secs=>$4)
     WHERE operation_id=$1 AND due_at=$2`,
    [job.operationId, job.claimedUntil, failures, ebayOrderRetryMs(failures) / 1000],
  );
}
