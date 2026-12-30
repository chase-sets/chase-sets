import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { recordCommittedEvents } from "@chase-sets/event-core/consistency";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { AppendToStreamInput, EventStoreContext } from "@chase-sets/event-core/storage";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { CheckoutDomainError } from "../../../support/runtime-support/common";
import {
  decideCheckoutCart,
  decideCheckoutCartReadAuthorityFromState,
  evolveCheckoutCart,
  type CheckoutCartEvent,
  type CheckoutCartLine,
  type CheckoutCartState,
} from "../domain/domain";

/** How often a merge decides again after one of the two carts changed under it. */
const CART_MERGE_MAX_REDECISIONS = 3;

const codec = createPassthroughDomainEventCodec<CheckoutCartEvent>();

type LoadedCart = Readonly<{ state: CheckoutCartState; version: number }>;

export type CartMergeDeps = Readonly<{
  eventStore: EventStore;
  loadCart: (streamId: string) => Promise<LoadedCart>;
}>;

export type CartMergeParams = Readonly<{ sourceOwnerId: string; targetAccountId: AccountId }>;

function isEventStoreConflict(error: unknown) {
  return (error as { code?: unknown } | null)?.code === "concurrency_conflict";
}

/** An account can't buy its own listing, so such a line stays in the guest's cart. */
function isOwnListing(line: CheckoutCartLine, accountId: AccountId) {
  return line.selectedListingSnapshot?.sellerAccountId === accountId;
}

function decideMerge(source: CheckoutCartState, target: CheckoutCartState, params: CartMergeParams) {
  let account = target;
  const accountEvents: CheckoutCartEvent[] = [];
  const movedLineIds: CheckoutCartLine["lineId"][] = [];
  for (const line of source.lines) {
    if (account.lines.some((entry) => entry.lineId === line.lineId)) {
      movedLineIds.push(line.lineId);
      continue;
    }
    if (isOwnListing(line, params.targetAccountId)) continue;
    const events = decideCheckoutCart(account, {
      ...line,
      type: "AddCartLine",
      buyerAccountId: params.targetAccountId,
      // The guest's line may hold a picture its request sent. Cart reads take the catalog's.
      itemImageUrl: null,
      itemImageSrcSet: null,
      itemImageLoadingUrl: null,
      itemImageLoadingAlt: null,
      itemImageLoadingSrcSet: null,
    });
    account = events.reduce(evolveCheckoutCart, account);
    accountEvents.push(...events);
    movedLineIds.push(line.lineId);
  }

  const guestEvents =
    movedLineIds.length === source.lines.length
      ? decideCheckoutCart(source, { type: "CheckoutCart", checkedOutAt: new Date().toISOString() })
      : movedLineIds.flatMap((lineId) =>
          decideCheckoutCart(source, {
            type: "RemoveCartLine",
            actingOwnerKey: source.claimedByAccountId ?? params.sourceOwnerId,
            lineId,
          }),
        );
  return { accountEvents, guestEvents, mergedLineCount: movedLineIds.length };
}

/**
 * Moves a guest's cart lines into an account's cart.
 *
 * Both carts are read from their own streams, never from the cart page, which
 * can be behind. The lines the account gains and the lines the guest's cart
 * loses are one append at the two versions read, so a line is always in exactly
 * one of the carts: a merge that stops part-way stored nothing, and a cart that
 * changed meanwhile makes the merge read both again. A line the account already
 * has keeps the account's quantity.
 */
export async function mergeCartIntoAccount(deps: CartMergeDeps, params: CartMergeParams, context: EventStoreContext) {
  if (!deps.eventStore.appendToStreams) {
    throw new Error("Merging carts requires an atomic multi-stream event store.");
  }
  const sourceStreamId = `checkout.cart-${params.sourceOwnerId}`;
  const targetStreamId = `checkout.cart-${params.targetAccountId}`;

  for (let redecisions = 0; ; redecisions += 1) {
    const source = await deps.loadCart(sourceStreamId);
    if (decideCheckoutCartReadAuthorityFromState(source.state, params.targetAccountId).status !== "accepted") {
      throw new CheckoutDomainError("Cart is owned by a different account.");
    }
    if (source.state.lines.length === 0) return { mergedLineCount: 0 };
    const target = await deps.loadCart(targetStreamId);
    const decided = decideMerge(source.state, target.state, params);
    if (decided.mergedLineCount === 0) return { mergedLineCount: 0 };

    const append = (streamId: string, version: number, events: readonly CheckoutCartEvent[]): AppendToStreamInput => ({
      streamId,
      expectedVersion: version === 0 ? "no_stream" : version,
      context,
      events: events.map((event) => codec.encode(event)),
    });
    try {
      const appended = await deps.eventStore.appendToStreams([
        append(targetStreamId, target.version, decided.accountEvents),
        append(sourceStreamId, source.version, decided.guestEvents),
      ]);
      recordCommittedEvents(appended.flatMap((entry) => entry.storedEvents));
      return { mergedLineCount: decided.mergedLineCount };
    } catch (error) {
      if (!isEventStoreConflict(error) || redecisions >= CART_MERGE_MAX_REDECISIONS) throw error;
    }
  }
}
