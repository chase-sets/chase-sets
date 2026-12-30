import type { InventoryReservationReleasedPayload } from "@chase-sets/event-core/public-event-payloads";
import type { ProjectorHandlerContext, ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createProjectionDependencyWaitError } from "@chase-sets/bounded-context-runtime";
import type { SupportRequestServices } from "../../api/runtime";

const SUPPORT_ORDER_SOURCE_WAIT_MS = 15 * 60 * 1000;

function supportOrderSourceIsStillWithinWaitWindow(recordedAt: string): boolean {
  const recordedAtMs = Date.parse(recordedAt);
  return Number.isFinite(recordedAtMs) && Date.now() - recordedAtMs <= SUPPORT_ORDER_SOURCE_WAIT_MS;
}

/**
 * Inventory owns the decision to displace a reservation. Support owns the
 * resulting seller-cannot-fulfill case and its deterministic cancel-order
 * resolution, which lets Ordering, Payments, and Notifications keep consuming
 * the same facts used by a seller-initiated cannot-fulfill case.
 */
export function buildInventoryCollisionSupportReactionHandlers(
  supportRequests: Pick<SupportRequestServices, "openAutomatedSellerCannotFulfillRequest">,
): ProjectorHandlerMap {
  return {
    "inventory.reservation.released": async (event, invocationContext?: ProjectorHandlerContext) => {
      const data = event.data as InventoryReservationReleasedPayload;
      if (data.releaseReason !== "hold-collision") {
        return;
      }

      if (invocationContext?.db) {
        const source = await invocationContext.db.query<{ order_id: string }>(
          `SELECT order_id
           FROM support_order_sources
           WHERE order_id = $1
           LIMIT 1`,
          [data.orderId],
        );
        if (source.rows.length === 0 && supportOrderSourceIsStillWithinWaitWindow(event.timing.recordedAt)) {
          throw createProjectionDependencyWaitError(
            `Support order source ${data.orderId} has not been projected yet.`,
            String(event.id),
          );
        }
      }

      const context: EventStoreContext = {
        tenantId: event.tenantId,
        audit: event.audit,
        trace: event.trace,
      };
      await supportRequests.openAutomatedSellerCannotFulfillRequest(
        {
          orderId: data.orderId,
          sellerAccountId: data.sellerAccountId,
          reservationRequestId: data.reservationRequestId,
          holdId: data.holdId,
          releasedAt: data.releasedAt,
        },
        context,
      );
    },
  };
}
