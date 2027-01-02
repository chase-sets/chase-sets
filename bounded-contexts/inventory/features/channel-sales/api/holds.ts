import { createHash } from "node:crypto";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { parseTypedId, type AccountId } from "@chase-sets/primitives/typed-ids";
import type { InventoryRuntimeDeps } from "../../../support/runtime-support";
import { ensurePositiveInteger, InventoryDomainError } from "../../../support/runtime-support/common";
import { loadAuthoritativeInventoryStockSnapshot } from "../../../support/runtime-support/stock-snapshot";
import {
  InventoryHoldPlacementError,
  withInventorySystemHoldReleaseAuthority,
  type InventoryHoldServices,
} from "../../holds/api/runtime";
import {
  decideInventoryItem,
  evolveInventoryItem,
  initialInventoryItemState,
  type InventoryItemEvent,
} from "../../inventory-items/domain/domain";
import { externalChannelSaleStreamId } from "../domain/validation";
import type { HoldForChannelSaleResult, InventoryChannelSaleHolds } from "./contracts";

/**
 * Stock kept back while nobody can say which item another channel sold. Recording the sale on one
 * item ends that item's hold in the same write; `release` ends the others. They never end by themselves.
 */
export function createInventoryChannelSaleHolds(
  deps: InventoryRuntimeDeps,
  holds: InventoryHoldServices,
  context: EventStoreContext,
): InventoryChannelSaleHolds {
  const { repository: itemRepository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: createPassthroughDomainEventCodec<InventoryItemEvent>(),
    initialState: () => initialInventoryItemState,
    evolve: evolveInventoryItem,
    decide: decideInventoryItem,
  });

  function requireAccount(accountId: string): AccountId {
    if (String(context.audit.forAccountId) !== accountId)
      throw new InventoryDomainError("Channel sale hold context must be scoped to the command account.");
    return accountId as AccountId;
  }

  return {
    hold: async ({ accountId: rawAccountId, saleKey, itemId, quantity }) => {
      const accountId = requireAccount(rawAccountId);
      ensurePositiveInteger(quantity, "Inventory holds require a positive quantity.");
      const channelSaleId = externalChannelSaleStreamId(saleKey);
      const holdId = channelSaleHoldId(channelSaleId, itemId);
      for (let attempt = 1; ; attempt += 1) {
        const existing = await holds.getHoldState(holdId, accountId);
        if (existing) return standing(existing.status === "active" ? existing.quantity : 0, existing.status);
        // A late repeat must not hold stock for a sale that is already recorded.
        if ((await deps.eventStore.readStream({ streamId: channelSaleId, limit: 1 })).length > 0)
          return standing(0, "recorded");
        const { availableQuantity } = await loadAuthoritativeInventoryStockSnapshot({
          db: deps.db,
          eventStore: deps.eventStore,
          itemRepository,
          itemId,
          accountId,
          context,
        });
        const free = Math.min(availableQuantity, quantity);
        if (free === 0) return standing(0, "nothing-free");
        try {
          await holds.createHold(
            {
              holdId,
              accountId,
              itemId,
              quantity: free,
              reason: "Waiting to learn which card sold on another channel",
              purpose: "channel",
              sourceRef: { channelSaleId },
            },
            context,
          );
          return standing(free, "active");
        } catch (error) {
          // Stock or this hold changed in between: look again.
          if (attempt === 3 || !(isConcurrencyConflict(error) || error instanceof InventoryHoldPlacementError))
            throw error;
        }
      }
    },
    release: async ({ accountId: rawAccountId, saleKey, itemIds, because }) => {
      const accountId = requireAccount(rawAccountId);
      const channelSaleId = externalChannelSaleStreamId(saleKey);
      for (const itemId of new Set(itemIds)) {
        const holdId = channelSaleHoldId(channelSaleId, itemId);
        const isActive = async () => (await holds.getHoldState(holdId, accountId))?.status === "active";
        if (!(await isActive())) continue;
        try {
          await holds.releaseHold(
            {
              accountId,
              holdId,
              releaseReason: because === "order-cancelled" ? "order-cancelled" : "superseded",
            },
            withInventorySystemHoldReleaseAuthority(context),
          );
        } catch (error) {
          if (await isActive()) throw error;
        }
      }
    },
  };
}

/** One hold for an order line and item, however often it is asked for. */
export function channelSaleHoldId(channelSaleId: string, itemId: string) {
  const digest = createHash("sha256")
    .update(JSON.stringify({ schema: "inventory.channel-sale-hold.v1", channelSaleId, itemId }))
    .digest("hex")
    .slice(0, 32);
  return parseTypedId(`hld_channel_${digest}`, "hld");
}

function standing(heldQuantity: number, status: string): HoldForChannelSaleResult {
  if (status === "active" || status === "nothing-free" || status === "recorded") return { status, heldQuantity };
  return { status: "ended", heldQuantity };
}

function isConcurrencyConflict(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "concurrency_conflict";
}
