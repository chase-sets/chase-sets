import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { MarketplaceChannelInboundClampCapability } from "../../../support/request-support/marketplace-channel-inbound-clamp";
import type { EbayPost } from "../../ebay-connection/api/legacy-discovery";
import type { EbayConnectionServices } from "../../ebay-connection/api/runtime";
import type { CensusLimits } from "../../ebay-connection/domain/legacy-listings";
import { EbaySetupError } from "../../ebay-connection/domain/setup-material";
import { startAddedCardSales } from "../../ebay-orders/read-model/added-cards";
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
import { createDailyCardLook } from "./daily-look";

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
  const { itemId, seen, confirm } = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  if (typeof itemId !== "string" || !itemId || itemId.length > 256 || confirm !== true)
    throw new EbaySetupError("invalid-selection");
  if (seen !== null && (typeof seen !== "string" || !/^\d{1,18}$/u.test(seen)))
    throw new EbaySetupError("invalid-selection");
  return { itemId, seen };
}

/** Keeps a card from being sold here after the eBay listing it was added from has sold or ended. */
export function createEbayCardOrigins(deps: {
  db: PgTransactionalPool;
  ebayConnection: Pick<EbayConnectionServices, "environment" | "withSellerSetupCredential">;
  marketplaceClamp: MarketplaceChannelInboundClampCapability;
  context: (accountId: string) => EventStoreContext;
  post?: EbayPost;
  censusLimits?: CensusLimits;
}) {
  const lookAtCards = createDailyCardLook(deps);
  let sweepFrom = 0;
  let lookFrom = 0;

  const missingCards = (accountId: string) => readMissingCards(deps.db, accountId);

  async function confirmStillHere(accountId: string, value: unknown) {
    if (!(await confirmCardStillHere(deps.db, accountId, parseConfirmation(value))))
      throw new EbaySetupError("generation-conflict");
    return missingCards(accountId);
  }

  async function processCardOrigins(): Promise<number> {
    if (Date.now() >= sweepFrom) {
      await forgetCardOrigins(deps.db);
      await rememberAddedCards(deps.db);
      await startAddedCardSales(deps.db);
      sweepFrom = Date.now() + sweepMs;
    }
    const done = await applyHolds();
    // Reading eBay comes last, and for one seller at a time, so it never holds up a pause that is due.
    if (Date.now() >= lookFrom && !(await lookAtCards())) lookFrom = Date.now() + sweepMs;
    return done;
  }

  /** Pauses whatever is for sale here of cards that may have sold on eBay, and puts back what it paused once it may. */
  async function applyHolds() {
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
    // While these facts are being rebuilt they may not show the listings that were paused.
    if (!hold.listingIds.length) return false;
    const input = (holdId: string) => ({
      accountId: hold.accountId,
      connectionId: hold.bindingId,
      runId: "ebay-card-" + holdId,
      listingIds: hold.listingIds,
    });
    const context = deps.context(hold.accountId);
    if (!hold.settled) return (await clamp.engage(input(hold.holdIds.at(-1)!), context)).kind === "engaged";
    let held = 0;
    for (const holdId of hold.holdIds) held += (await clamp.recover(input(holdId), context)).heldListingCount;
    return held === 0;
  }

  return { missingCards, confirmStillHere, processCardOrigins };
}
export type EbayCardOriginServices = ReturnType<typeof createEbayCardOrigins>;
