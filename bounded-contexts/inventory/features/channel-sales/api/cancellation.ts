import { createHash } from "node:crypto";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { recordCommittedEvents } from "@chase-sets/event-core/consistency";
import type { InventoryExternalChannelSaleCancelledPayload } from "@chase-sets/event-core/public-event-payloads";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { InventoryRuntimeDeps } from "../../../support/runtime-support";
import { InventoryDomainError } from "../../../support/runtime-support/common";
import { externalChannelSaleEventCodec } from "../domain/codec";
import {
  externalChannelSaleCanonicalKeyBytes,
  externalChannelSaleStreamId,
  parseExternalChannelSaleKey,
} from "../domain/validation";
import type { CancelExternalChannelSaleCommand, ExternalChannelSaleKeyV1 } from "./contracts";

const CANCELLED = "inventory.external-channel-sale.cancelled";

/** A stream of its own, because a sale's stream holds exactly one event for every reader of it. */
export function externalChannelSaleCancellationStreamId(key: ExternalChannelSaleKeyV1): string {
  const digest = createHash("sha256").update(externalChannelSaleCanonicalKeyBytes(key)).digest("base64url");
  return `inventory.external-channel-sale-cancellation-v1-${digest}`;
}

/**
 * Records once that a channel cancelled a sale, so Marketplace can give its units back to the Listing they came from.
 * There is nothing to give back for a sale that was never recorded, took nothing out of stock or named no Listing.
 */
export async function cancelExternalChannelSale(
  deps: Pick<InventoryRuntimeDeps, "eventStore" | "db">,
  command: CancelExternalChannelSaleCommand,
  context: EventStoreContext,
): Promise<void> {
  if (String(context.audit.forAccountId) !== command.accountId)
    throw new InventoryDomainError("External channel sale context must be scoped to the command account.");
  const saleKey = parseExternalChannelSaleKey(command.saleKey);
  const saleId = externalChannelSaleStreamId(saleKey);
  const [recorded] = await readCompleteStream(deps.eventStore, { streamId: saleId });
  if (!recorded) return;
  const { data: sale } = externalChannelSaleEventCodec.decode(recorded);
  if (sale.accountId !== command.accountId)
    throw new InventoryDomainError("External channel sale belongs to another account.");
  const eventId = sale.result.inventoryAdjustmentEventId;
  if (eventId === null) return;
  const { rows } = await deps.db.query<{ position: string; listing_id: string | null; item_id: string }>(
    `SELECT global_position::text AS position,payload->'channelSale'->>'listingId' AS listing_id,
       payload->>'itemId' AS item_id
     FROM event_store_events WHERE event_id=$1`,
    [eventId],
  );
  const change = rows[0];
  if (!change?.listing_id) return;
  const streamId = externalChannelSaleCancellationStreamId(saleKey);
  if ((await readCompleteStream(deps.eventStore, { streamId })).length) return;
  const payload: InventoryExternalChannelSaleCancelledPayload = {
    eventVersion: 1,
    saleId,
    accountId: sale.accountId,
    // Where the stock left, which is another item than the sale names once the card's details were corrected.
    inventoryItemId: change.item_id,
    listingId: change.listing_id,
    stockChange: { eventId, globalPosition: change.position },
  };
  try {
    recordCommittedEvents(
      await deps.eventStore.appendToStream({
        streamId,
        expectedVersion: "no_stream",
        wakeSourceContextName: "inventory",
        events: [{ eventType: CANCELLED, payload }],
        context,
      }),
    );
  } catch (error) {
    // Another try recorded it first.
    if (!(error && typeof error === "object" && "code" in error && error.code === "concurrency_conflict")) throw error;
  }
}
