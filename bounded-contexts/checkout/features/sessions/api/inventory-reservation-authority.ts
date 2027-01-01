import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  checkoutSessionSourceCreatesOrders,
  toOrderingSourceForCheckoutOrderCreation,
  type CheckoutOrderingSourceType,
} from "@chase-sets/checkout-order-source";
import {
  evolveCheckoutSession,
  initialCheckoutSessionState,
  type CheckoutSessionEvent,
  type CheckoutSessionState,
} from "../domain/domain";
import { checkoutHoldLines } from "../domain/fulfillment-preview";

/** Lets Inventory hold what this checkout's own events name, for the checkout's own buyer. One read answers for every line. */
export function createCheckoutInventoryReservationAuthority(pool: PgTransactionalPool) {
  const eventStore = createPostgresEventStore({ pool });
  return async (input: Readonly<{ checkoutSessionId: string; context: EventStoreContext }>) => {
    const events = await readCompleteStream(eventStore, { streamId: `checkout.session-${input.checkoutSessionId}` });
    if (!input.context.audit.performedByUserId || events.some((event) => event.tenantId !== input.context.tenantId))
      return null;
    const retainedStates = events.reduce<CheckoutSessionState[]>((states, event) => {
      states.push(
        evolveCheckoutSession(states.at(-1) ?? initialCheckoutSessionState, {
          type: event.eventType,
          data: event.payload,
        } as CheckoutSessionEvent),
      );
      return states;
    }, []);
    const state = retainedStates.at(-1);
    if (
      !state ||
      state.sessionId !== input.checkoutSessionId ||
      state.buyerAccountId !== input.context.audit.forAccountId
    )
      return null;
    const lines = retainedStates.flatMap((retained) => [
      ...(retained.fulfillmentPreviewSnapshot ? checkoutHoldLines(retained.fulfillmentPreviewSnapshot) : []),
      ...retained.checkoutReservations,
    ]);
    return (
      asked: Readonly<{
        lineKey: string;
        inventoryItemId: string;
        quantity: number;
        operation?: "create" | "extend" | "release";
      }>,
    ): Readonly<{ accountId: string; canMutate: boolean }> | null => {
      const matches = lines.filter(
        (line) =>
          line.lineKey === asked.lineKey &&
          line.inventoryItemId === asked.inventoryItemId &&
          line.quantity === asked.quantity,
      );
      const sellers = new Set(matches.map((line) => line.sellerAccountId));
      if (sellers.size !== 1) return null;
      return {
        accountId: matches[0]!.sellerAccountId,
        canMutate: asked.operation === "release" || (!state.cancelledAt && state.orderIds.length === 0),
      };
    };
  };
}

/**
 * Reads the holds a checkout can still turn into orders from its own events, so Ordering can count that stock
 * as available to it. It answers for the checkout's own buyer and source; a checkout that was cancelled or
 * already has its orders has none.
 */
export function createCheckoutHoldReader(pool: PgTransactionalPool, now: () => number = Date.now) {
  const eventStore = createPostgresEventStore({ pool });
  return async (
    input: Readonly<{ checkoutSessionId: string; buyerAccountId: string; sourceType: CheckoutOrderingSourceType }>,
  ) => {
    const events = await readCompleteStream(eventStore, { streamId: `checkout.session-${input.checkoutSessionId}` });
    const state = events.reduce(
      (state, event) =>
        evolveCheckoutSession(state, { type: event.eventType, data: event.payload } as CheckoutSessionEvent),
      initialCheckoutSessionState,
    );
    if (
      state.sessionId !== input.checkoutSessionId ||
      state.buyerAccountId !== input.buyerAccountId ||
      state.sourceType === null ||
      !checkoutSessionSourceCreatesOrders(state.sourceType) ||
      toOrderingSourceForCheckoutOrderCreation(state.sourceType) !== input.sourceType ||
      state.cancelledAt ||
      state.orderIds.length > 0
    )
      return [];
    return state.checkoutReservations
      .filter((hold) => hold.status === "active" && Date.parse(hold.expiresAt) > now())
      .map(({ holdId, sellerAccountId, inventoryItemId, quantity }) => ({
        holdId,
        sellerAccountId,
        inventoryItemId,
        quantity,
      }));
  };
}

/** Reads whose checkout this is from its own events, so Ordering creates its orders for nobody else. */
export function createCheckoutBuyerReader(pool: PgTransactionalPool) {
  const eventStore = createPostgresEventStore({ pool });
  return async (checkoutSessionId: string) => {
    const events = await readCompleteStream(eventStore, { streamId: `checkout.session-${checkoutSessionId}` });
    return events.reduce(
      (state, event) =>
        evolveCheckoutSession(state, { type: event.eventType, data: event.payload } as CheckoutSessionEvent),
      initialCheckoutSessionState,
    ).buyerAccountId;
  };
}
