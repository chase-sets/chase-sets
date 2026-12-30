import { withPgTransaction, type PgTransactionalPool, type PostgresEventStore } from "@chase-sets/event-core-postgres";
import { isDamagedCredential } from "../../credentials/domain/contracts";
import type { EbayGrant } from "../../ebay-connection/domain/configuration";
import { EbaySetupError } from "../../ebay-connection/domain/setup-material";
import { EbayConnectionError } from "../../ebay-connection/domain/oauth";
import type { EbayConnectionServices } from "../../ebay-connection/api/runtime";
import { recordMappedChannelSale } from "../../reconciliation/api/sale-recorder";
import type { ChannelReconciliationRuntimeDependencies } from "../../reconciliation/domain/contracts";
import type { CancelExternalChannelSale } from "@chase-sets/inventory/server";
import { resolveInventoryItemSaleTarget } from "../../reconciliation/read-model/sale-target";
import { reportTrackingWriteBack } from "../../outbound-sync/api/report-tracking-writeback";
import {
  afterEbayOrderWindow,
  EbayOrderReadError,
  ebayOrderReading,
  ebayOrderSaleKey,
  nextEbayOrderWindow,
} from "../domain/orders";
import { ebayShipmentPatienceMs, EbayShipmentRefused, type EbayShipmentRefusal } from "../domain/shipped";
import type { EbayShipTo } from "../domain/shipping";
import {
  answerEbayOrderLine,
  claimEbayOrderRead,
  failEbayOrderRead,
  finishEbayOrderRead,
  moveEbayOrderLine,
  readEbaySalesStatus,
  readUnrecordedEbaySales,
  readUntoldEbayCancellations,
  saveEbayOrders,
  settleCancelledEbaySale,
  type EbayOrderLineIdentity,
  type EbayOrderReadJob,
  type EbayOrderSale,
} from "../read-model/store";
import {
  claimEbayShipment,
  finishEbayShipment,
  postponeEbayShipment,
  type EbayShipmentJob,
} from "../read-model/shipped";
import { saveEbayOpenOrders } from "../read-model/shipping";
import { readChangedEbayOrders, readEbayOrders, readEbayShipTo, readOpenEbayOrders, tellEbayShipped } from "./provider";

type Target = Readonly<{ accountId: string; connectionId: string }>;
// One pass stays inside its schedule, and one window stays inside the claim on it.
const passMs = 45_000;
const windowMs = 90_000;
// A seller is waiting for the label or slip that needs the address.
const addressMs = 8_000;
const shipmentMs = 20_000;
const shipmentsAtOnce = 5;

export function createEbayOrderRuntime(deps: {
  db: PgTransactionalPool;
  eventStore: Pick<PostgresEventStore, "appendToStreamInTransaction">;
  ebayConnection: Pick<EbayConnectionServices, "environment" | "withSellerSetupCredential">;
  channelSaleRecorder: ChannelReconciliationRuntimeDependencies["channelSaleRecorder"];
  channelSaleCanceller: CancelExternalChannelSale;
  transport?: typeof fetch;
}) {
  // The accepted order facts are stored before Inventory hears about the sale, and Inventory keeps one
  // sale per key, so a stop at any point is finished by the next pass without counting it twice.
  async function record(job: EbayOrderReadJob, sale: EbayOrderSale) {
    const target = await resolveInventoryItemSaleTarget(deps.db, {
      accountId: job.accountId,
      connectionId: job.connectionId,
      inventoryItemId: sale.inventoryItemId,
    });
    if (target.kind === "unmappable") {
      if (sale.state !== "unmapped" || sale.detail !== target.reason)
        await withPgTransaction(deps.db, (db) => moveEbayOrderLine(db, job, sale, "unmapped", target.reason));
      return;
    }
    // The seller may have dealt with it in the meantime.
    if (!(await withPgTransaction(deps.db, (db) => moveEbayOrderLine(db, job, sale, "recording", null)))) return;
    const outcome = await recordMappedChannelSale(deps.channelSaleRecorder, {
      accountId: job.accountId,
      inventoryItemId: target.inventoryItemId,
      ...(sale.listingId === null ? {} : { listingId: sale.listingId }),
      storageLocationId: target.storageLocationId,
      saleKey: ebayOrderSaleKey(job.environment, job.bindingId, sale),
      requestedQuantity: sale.quantity,
      unitPriceAmount: sale.unitPriceAmount,
      currencyCode: "USD",
      soldAt: sale.soldAt,
      connectionAuditReference: job.connectionId,
    });
    await withPgTransaction(deps.db, (db) =>
      "status" in outcome
        ? moveEbayOrderLine(db, job, sale, "recorded", null, outcome.sale)
        : moveEbayOrderLine(db, job, sale, "refused", "inventory-refused"),
    );
  }

  // Inventory hears of a cancellation once per sale, so a stop before the line is settled only repeats it.
  async function cancel(job: EbayOrderReadJob, line: EbayOrderLineIdentity) {
    await deps.channelSaleCanceller({
      accountId: job.accountId,
      saleKey: ebayOrderSaleKey(job.environment, job.bindingId, line),
    });
    await withPgTransaction(deps.db, (db) => settleCancelledEbaySale(db, job, line));
  }

  /** Records what is outstanding, then what was cancelled since. One sale that fails never holds back the others. */
  async function recordSales(job: EbayOrderReadJob, failures: unknown[]) {
    for (const sale of await readUnrecordedEbaySales(deps.db, job.connectionId))
      await record(job, sale).catch((error: unknown) => failures.push(error));
    for (const line of await readUntoldEbayCancellations(deps.db, job.connectionId))
      await cancel(job, line).catch((error: unknown) => failures.push(error));
  }

  async function read<T>(
    target: Target,
    ask: (transport: typeof fetch, grant: EbayGrant, signal: AbortSignal) => Promise<T>,
    timeoutMs = windowMs,
  ) {
    const grant = await deps.ebayConnection
      .withSellerSetupCredential(target, async (_db, envelope, material) => ({
        environment: envelope.environment,
        accessToken: material.accessToken,
      }))
      .catch((error: unknown) => {
        // The grant is being renewed, was just replaced or is damaged. Connection health owns telling the seller.
        if (error instanceof EbaySetupError || error instanceof EbayConnectionError || isDamagedCredential(error))
          throw new EbayOrderReadError("unavailable");
        throw error;
      });
    return ask(deps.transport ?? globalThis.fetch, grant, AbortSignal.timeout(timeoutMs));
  }

  async function processRead(job: EbayOrderReadJob, failures: unknown[]) {
    const window = nextEbayOrderWindow(job.progress, job.now);
    let progress = job.progress;
    if (window) {
      try {
        const orders = await read(job, async (transport, grant, signal) => {
          const created = await readEbayOrders(transport, grant, window, signal);
          if (window.kind === "new") return created;
          const soldSince = new Date(job.now.getTime() - ebayOrderReading.changedBackMs);
          return [...created, ...(await readChangedEbayOrders(transport, grant, window, soldSince, signal))];
        });
        await withPgTransaction(deps.db, (db) => saveEbayOrders(db, job, orders));
        progress = afterEbayOrderWindow(progress, window, job.now);
      } catch (error) {
        if (!(error instanceof EbayOrderReadError)) throw error;
        // Sales already read are still recorded while eBay cannot be read.
        await recordSales(job, failures);
        await failEbayOrderRead(deps.db, job, error.problem);
        return;
      }
    }
    await recordSales(job, failures);
    // Once every sale up to now is known, what is left to ship can be told apart from what is not.
    if (window?.kind === "new" && window.to.getTime() === job.now.getTime()) {
      try {
        const orders = await read(job, readOpenEbayOrders);
        await withPgTransaction(deps.db, (db) => saveEbayOpenOrders(db, deps.eventStore, job, orders));
      } catch (error) {
        if (error instanceof EbayOrderReadError) return failEbayOrderRead(deps.db, job, error.problem, progress);
        // Trouble with shipping is reported, and never keeps new sales from being read.
        failures.push(error);
      }
    }
    await finishEbayOrderRead(deps.db, job, progress);
  }

  async function finishShipment(job: EbayShipmentJob, refusal: EbayShipmentRefusal | null) {
    await withPgTransaction(deps.db, async (db) => {
      if (!(await finishEbayShipment(db, job))) return;
      await reportTrackingWriteBack(deps.eventStore, db, job.tenantId, {
        operationId: job.operationId,
        connectionId: job.connectionId,
        sellerAccountId: job.accountId,
        packageId: job.packageId,
        recordId: job.recordId,
        externalOrderReference: job.orderId,
        labelReference: job.labelReference,
        attemptKey: job.attemptKey,
        kind: "tracking",
        state: refusal ? "rejected" : "applied",
        ...(refusal ? { reason: refusal } : {}),
        occurredAt: new Date().toISOString(),
      });
    });
  }

  async function sendShipment(job: EbayShipmentJob) {
    try {
      if (!job.connected) throw new EbayShipmentRefused("not-connected");
      if (!job.lines.length) throw new EbayShipmentRefused("order-not-found");
      await read(job, (transport, grant, signal) => tellEbayShipped(transport, grant, job, signal), shipmentMs);
    } catch (error) {
      if (error instanceof EbayShipmentRefused) return finishShipment(job, error.reason);
      if (!(error instanceof EbayOrderReadError)) throw error;
      return Date.now() - job.queuedAt.getTime() > ebayShipmentPatienceMs
        ? finishShipment(job, "unavailable")
        : postponeEbayShipment(deps.db, job);
    }
    await finishShipment(job, null);
  }

  return {
    /** Marks shipped orders on eBay with their tracking numbers. */
    async sendDueShipments() {
      const { environment } = deps.ebayConnection;
      if (!environment) return 0;
      const stop = Date.now() + passMs;
      const failures: unknown[] = [];
      let sent = 0;
      const send = async () => {
        while (Date.now() < stop) {
          const job = await claimEbayShipment(deps.db, environment);
          if (!job) return;
          sent += 1;
          await sendShipment(job).catch((error: unknown) => failures.push(error));
        }
      };
      await Promise.all(Array.from({ length: shipmentsAtOnce }, send));
      if (failures.length) throw failures[0];
      return sent;
    },
    async readDueOrders() {
      const { environment } = deps.ebayConnection;
      if (!environment) return 0;
      const stop = Date.now() + passMs;
      const failures: unknown[] = [];
      let processed = 0;
      while (Date.now() < stop) {
        const job = await claimEbayOrderRead(deps.db, environment);
        if (!job) break;
        processed += 1;
        await processRead(job, failures).catch((error: unknown) => failures.push(error));
      }
      // Every seller had their turn; now the job's own health reports the failure.
      if (failures.length) throw failures[0];
      return processed;
    },
    salesStatus: (target: Target) => readEbaySalesStatus(deps.db, target),
    /**
     * Where these orders ship, asked of eBay each time and never stored. Null for an order eBay no
     * longer waits for. Rejects when eBay cannot answer for all of them.
     */
    async shippingAddresses(
      accountId: string,
      orders: readonly Readonly<{ connectionId: string; externalOrderReference: string }>[],
    ): Promise<readonly (EbayShipTo | null)[]> {
      const wanted = new Map<string, string[]>();
      for (const { connectionId, externalOrderReference } of orders)
        wanted.set(connectionId, [...(wanted.get(connectionId) ?? []), externalOrderReference]);
      const found = new Map<string, EbayShipTo | null>();
      const reads = [...wanted].flatMap(([connectionId, orderIds]) =>
        Array.from({ length: Math.ceil(orderIds.length / ebayOrderReading.namedOrders) }, async (_, index) => {
          const start = index * ebayOrderReading.namedOrders;
          const asked = orderIds.slice(start, start + ebayOrderReading.namedOrders);
          const answered = await read(
            { accountId, connectionId },
            (transport, grant, signal) => readEbayShipTo(transport, grant, asked, signal),
            addressMs,
          );
          for (const { orderId, shipTo } of answered) found.set(JSON.stringify([connectionId, orderId]), shipTo);
        }),
      );
      await Promise.all(reads);
      return orders.map(
        ({ connectionId, externalOrderReference }) =>
          found.get(JSON.stringify([connectionId, externalOrderReference])) ?? null,
      );
    },
    async answerOrder(target: Target, value: unknown, now = new Date().toISOString()) {
      const answer = parseAnswer(value);
      await withPgTransaction(deps.db, (db) => answerEbayOrderLine(db, target, answer, now));
      return readEbaySalesStatus(deps.db, target);
    },
  };
}
export type EbayOrderServices = ReturnType<typeof createEbayOrderRuntime>;

function parseAnswer(value: unknown) {
  if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 3) {
    const { orderId, lineItemId, outcome } = value as Record<string, unknown>;
    if (
      typeof orderId === "string" &&
      typeof lineItemId === "string" &&
      orderId.length <= 128 &&
      lineItemId.length <= 128 &&
      (outcome === "handled" || outcome === "record")
    )
      return { orderId, lineItemId, outcome } as const;
  }
  throw new EbayConnectionError("invalid-request");
}
