import { createHash } from "node:crypto";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { recordCommittedEvents } from "@chase-sets/event-core/consistency";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext, StoredEvent } from "@chase-sets/event-core/storage";
import { CheckoutDomainError } from "../../../support/runtime-support/common";

const CLAIMED = "checkout.sell-list.sale-claimed";
const RELEASED = "checkout.sell-list.sale-released";
const MAX_ATTEMPTS = 5;

/** One version of a seller's Sell List, and the confirmation that wants to sell from it. */
export type SellListSale = Readonly<{ sellerAccountId: string; sellListVersion: number; confirmationId: string }>;

export const sellListSaleOpenError = () =>
  new CheckoutDomainError(
    "Another sale from this Sell List isn't finished. Go back to it and confirm it again. If you can't, remove what it already sold or listed from your Sell List, then start a new sale.",
    "checkout_sell_list_sale_open",
  );

const conflicted = (error: unknown) => (error as { code?: unknown } | null)?.code === "concurrency_conflict";

/**
 * Lets one confirmation at a time sell from each version of a Sell List. Every request adds its own claim before
 * it asks Marketplace for anything, and takes it back only when it is certain that it sold and listed nothing.
 * So a request that stopped keeps the version for its confirmation, which can be repeated; another confirmation
 * gets its turn once every claim was taken back, or once the list has changed.
 */
export function createSellListSaleClaims(eventStore: EventStore) {
  const streamOf = (sale: SellListSale) =>
    `checkout.sell-list-sale-v1-${createHash("sha256")
      .update(JSON.stringify([sale.sellerAccountId, sale.sellListVersion]))
      .digest("hex")}`;

  /** The confirmation with a claim it has not taken back, if any, and the version of the claims. */
  async function read(sale: SellListSale) {
    const events: readonly StoredEvent[] = await readCompleteStream(eventStore, { streamId: streamOf(sale) });
    let holder: string | null = null;
    let claims = 0;
    for (const event of events) {
      const { sellerAccountId, sellListVersion, confirmationId } = event.payload as SellListSale;
      const known = event.eventType === CLAIMED || (event.eventType === RELEASED && claims > 0);
      if (
        !known ||
        sellerAccountId !== sale.sellerAccountId ||
        sellListVersion !== sale.sellListVersion ||
        typeof confirmationId !== "string" ||
        (claims > 0 && confirmationId !== holder)
      )
        throw new CheckoutDomainError("Sell List sale history is incomplete.", "checkout_confirmation_changed");
      holder = confirmationId;
      claims += event.eventType === CLAIMED ? 1 : -1;
    }
    return { holder: claims > 0 ? holder : null, version: events.length };
  }

  const append = async (sale: SellListSale, eventType: string, version: number, context: EventStoreContext) => {
    if (!eventStore.appendToStreams) throw new Error("A Sell List sale requires atomic append.");
    const results = await eventStore.appendToStreams([
      // The claim is for the list as it was reviewed. Taking it back does not depend on the list any more.
      ...(eventType === CLAIMED
        ? [
            {
              streamId: `checkout.sell-list-${sale.sellerAccountId}`,
              expectedVersion: sale.sellListVersion,
              context,
              events: [],
            },
          ]
        : []),
      {
        streamId: streamOf(sale),
        expectedVersion: version || ("no_stream" as const),
        context,
        events: [{ eventType, payload: { ...sale } }],
      },
    ]);
    recordCommittedEvents(results.flatMap((result) => result.storedEvents));
  };

  /** Claims the version, or says that it changed ("changed") or that another confirmation has it ("taken"). */
  async function claim(sale: SellListSale, context: EventStoreContext, listVersion: () => Promise<number>) {
    for (let attempt = 1; ; attempt += 1) {
      const { holder, version } = await read(sale);
      if (holder !== null && holder !== sale.confirmationId) return "taken" as const;
      try {
        await append(sale, CLAIMED, version, context);
        return "claimed" as const;
      } catch (error) {
        if (!conflicted(error)) throw error;
        if ((await listVersion()) !== sale.sellListVersion) return "changed" as const;
        if (attempt === MAX_ATTEMPTS) throw error;
      }
    }
  }

  /** Takes back this request's own claim. */
  async function release(sale: SellListSale, context: EventStoreContext) {
    for (let attempt = 1; ; attempt += 1) {
      const { version } = await read(sale);
      try {
        return await append(sale, RELEASED, version, context);
      } catch (error) {
        if (!conflicted(error) || attempt === MAX_ATTEMPTS) throw error;
      }
    }
  }

  return { claim, release };
}
