import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { MarketplaceChannelInboundClampCapability } from "../../../support/request-support/marketplace-channel-inbound-clamp";
import { EbaySetupError } from "../../ebay-connection/domain/setup-material";
import {
  cardMayGoOnSale,
  claimOriginHold,
  confirmCardStillHere,
  finishOriginHold,
  forgetCardOrigins,
  readMissingCards,
  rememberAddedCards,
  type OriginHold,
} from "../read-model/store";

const sweepMs = 10 * 60_000;
const holdsPerPass = 50;

/** Channels' answer for Marketplace: whether a card may go on sale that was added from an eBay listing. */
export function createEbayCardOriginAuthority(db: PgQueryable) {
  return {
    mayGoOnSale: ({ accountId, inventoryItemId }: Readonly<{ accountId: string; inventoryItemId: string }>) =>
      cardMayGoOnSale(db, accountId, inventoryItemId),
  };
}

function parseConfirmation(value: unknown) {
  const { itemId, confirm } = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  if (typeof itemId !== "string" || !itemId || itemId.length > 256 || confirm !== true)
    throw new EbaySetupError("invalid-selection");
  return itemId;
}

/** Keeps a card from being sold here after the eBay listing it was added from has sold or ended. */
export function createEbayCardOrigins(deps: {
  db: PgTransactionalPool;
  marketplaceClamp: MarketplaceChannelInboundClampCapability;
  context: (accountId: string) => EventStoreContext;
}) {
  let sweepFrom = 0;

  const missingCards = (accountId: string) => readMissingCards(deps.db, accountId);

  async function confirmStillHere(accountId: string, value: unknown) {
    if (!(await confirmCardStillHere(deps.db, accountId, parseConfirmation(value))))
      throw new EbaySetupError("generation-conflict");
    return missingCards(accountId);
  }

  /** Pauses the listings here of cards that sold or ended on eBay, and puts back the ones it paused once it may. */
  async function processCardOrigins(): Promise<number> {
    if (Date.now() >= sweepFrom) {
      await forgetCardOrigins(deps.db);
      await rememberAddedCards(deps.db);
      sweepFrom = Date.now() + sweepMs;
    }
    if (deps.marketplaceClamp.kind !== "available") return 0;
    let done = 0;
    for (; done < holdsPerPass; done++) {
      const hold = await claimOriginHold(deps.db);
      if (!hold) break;
      try {
        if (await apply(deps.marketplaceClamp.port, hold)) await finishOriginHold(deps.db, hold);
      } catch (error) {
        console.warn("[channels] the listings of a card that left eBay could not be paused or put back", {
          itemId: hold.itemId,
          settled: hold.settled,
          error: error instanceof Error ? error.name : "unknown",
        });
      }
    }
    return done;
  }

  /** The pause is Marketplace's own, which remembers what it paused and leaves every other pause alone. */
  async function apply(
    clamp: Extract<MarketplaceChannelInboundClampCapability, { kind: "available" }>["port"],
    hold: OriginHold,
  ) {
    // Without a listing nothing is on sale, but a listing these facts do not show yet may be.
    if (!hold.listingIds.length) return false;
    const input = {
      accountId: hold.accountId,
      connectionId: hold.bindingId,
      runId: "ebay-card-" + hold.holdId,
      listingIds: hold.listingIds,
    };
    const context = deps.context(hold.accountId);
    if (hold.settled) return (await clamp.recover(input, context)).heldListingCount === 0;
    const { kind } = await clamp.engage(input, context);
    // A listing that changed on its own meanwhile, such as one that was withdrawn, is never the clamp's again.
    return kind === "engaged" || (hold.attempts > 1 && !hold.onSale);
  }

  return { missingCards, confirmStillHere, processCardOrigins };
}
export type EbayCardOriginServices = ReturnType<typeof createEbayCardOrigins>;
