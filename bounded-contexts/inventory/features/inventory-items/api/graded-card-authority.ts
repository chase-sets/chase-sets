import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createInventoryEventReader } from "../../../support/runtime-support/event-store";
import {
  evolveInventoryItem,
  initialInventoryItemState,
  type GradedCardDetails,
  type InventoryItemEvent,
} from "../domain/domain";
import type { InventorySelectedOptionEntry } from "../integrations/catalog/versioning";

const inventoryItemEventCodec = createPassthroughDomainEventCodec<InventoryItemEvent>();

/**
 * Read-only authority for what an inventory item's own stream records: the Graded Item Details and the selection it
 * was created with, what it is and where it is kept, its cost, and its total quantity as of `streamVersion`.
 *
 * `inventory.item.created` is the first event of the item's stream. Later events change only the total quantity. The
 * quantity and the version come from the same read, so a copy that keeps both knows which later events it still needs.
 * No projection is read, no command is issued and no event is appended.
 */
export function createInventoryItemGradedCardAuthority(pool: PgTransactionalPool) {
  const eventStore = createInventoryEventReader(pool);

  return {
    async resolveInventoryItemGradedCard(
      input: Readonly<{ accountId: string; inventoryItemId: string }>,
    ): Promise<Readonly<{
      gradedCard: GradedCardDetails | null;
      selectedOptions: readonly InventorySelectedOptionEntry[];
      catalogItemId: string;
      productId: string;
      storageLocationId: string;
      totalQuantity: number;
      acquisitionCostAmount: string | null;
      acquisitionCostCurrencyCode: string | null;
      streamVersion: number;
    }> | null> {
      if (
        !input ||
        typeof input !== "object" ||
        Array.isArray(input) ||
        Object.keys(input).some((key) => key !== "accountId" && key !== "inventoryItemId") ||
        typeof input.accountId !== "string" ||
        input.accountId.length === 0 ||
        typeof input.inventoryItemId !== "string" ||
        input.inventoryItemId.length === 0
      ) {
        throw new Error("Invalid inventory item graded card authority input.");
      }
      const history = await readCompleteStream(eventStore, { streamId: `inventory.item-${input.inventoryItemId}` });
      if (history[0]?.eventType !== "inventory.item.created") return null;
      const state = history.reduce(
        (folded, stored) => evolveInventoryItem(folded, inventoryItemEventCodec.decode(stored)),
        initialInventoryItemState,
      );
      if (
        state.id !== input.inventoryItemId ||
        state.accountId !== input.accountId ||
        state.catalogItemId === null ||
        state.productId === null ||
        state.storageLocationId === null
      ) {
        return null;
      }
      // The passthrough codec does not re-validate a stored payload; an item recorded without a key is raw
      // and selects nothing.
      const recordedOptions: unknown = state.selectedOptions;
      return {
        gradedCard: state.gradedCard ?? null,
        selectedOptions: Array.isArray(recordedOptions)
          ? state.selectedOptions.map(({ dimensionId, optionId }) => ({ dimensionId, optionId }))
          : [],
        catalogItemId: state.catalogItemId,
        productId: state.productId,
        storageLocationId: state.storageLocationId,
        totalQuantity: state.totalQuantity,
        acquisitionCostAmount: state.acquisitionCostAmount ?? null,
        acquisitionCostCurrencyCode: state.acquisitionCostCurrencyCode,
        streamVersion: history.at(-1)!.streamVersion,
      };
    },
  };
}
