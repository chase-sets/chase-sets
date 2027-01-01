import type { EventStoreContext } from "@chase-sets/event-core/storage";

/** Who sells this line of the checkout, and whether the checkout may still change what it holds. */
export type InventoryCheckoutLineAuthority = (
  line: Readonly<{
    lineKey: string;
    inventoryItemId: string;
    quantity: number;
    operation?: "create" | "extend" | "release";
  }>,
) => Promise<Readonly<{ accountId: string; canMutate?: boolean }> | null>;

/** Opens a checkout to answer for its lines as it is when each is asked for, or null when it is not the caller's. */
export type InventoryCheckoutReservationAuthority = (
  input: Readonly<{ checkoutSessionId: string; context: EventStoreContext }>,
) => Promise<InventoryCheckoutLineAuthority | null>;
