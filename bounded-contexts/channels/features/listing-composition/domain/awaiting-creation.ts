import type { ChannelPublicationPrice } from "../../publication-port/domain/contracts";
import { hashChannelDesiredState } from "./canonical";
import type {
  ChannelListingCompositionInput,
  ChannelListingCompositionResult,
  ChannelPublicationBlockingReason,
} from "./contracts";
import type { ChannelListingAggregateState } from "./link";

/** Reasons that come from the card's category and references, which may not be written down yet. */
const CARD_REASONS: ReadonlySet<ChannelPublicationBlockingReason> = new Set([
  "category-not-allowed",
  "category-unmapped",
  "category-ambiguous",
]);

/** What a channel showed for a listing nothing was sent for yet. */
export type ShownChannelOffer = Readonly<{ quantity: number; price: ChannelPublicationPrice | null }>;

/**
 * What a listing may be sent while its creation waits, given what it would be sent otherwise. Null sends nothing.
 *
 * A listing no channel has yet waits for its creation, which composes it with the card's category and
 * references. One that is already for sale there can't wait to show less, or the channel would sell stock that is gone. So
 * an end that does not follow from the card goes out, and a lower quantity does, with all else as it was last
 * sent or shown. A higher quantity or another price waits for the creation.
 */
export function composeWhileCreationWaits(
  state: ChannelListingAggregateState,
  listing: ChannelListingCompositionInput["listing"],
  result: ChannelListingCompositionResult,
  shown: ShownChannelOffer | null,
): ChannelListingCompositionResult | null {
  if (state.externalListingId === null && state.lastDesiredStateHash === null) return null;
  const reasons =
    result.kind === "blocked" ? result.reasons : result.intent === "delist" ? result.delist.delistReasons : [];
  if (reasons.some((reason) => !CARD_REASONS.has(reason))) return result;

  if (listing.kind !== "present" || listing.offer.publishableQuantity.kind !== "resolved") return null;
  const quantity = listing.offer.publishableQuantity.value;
  const last = state.desiredStates.find(({ sequence }) => sequence === state.lastDesiredStateSequence)?.payload;
  const composed = result.kind === "publishable" && result.intent !== "delist" ? result.draft : null;
  let draft = composed;
  if (last && state.lastDesiredStateHash !== null) {
    if (last.intent === "delist") return null;
    // What was asked for last may not have arrived, so the channel can still show what it took before.
    if (quantity >= Math.max(last.draft.quantity, state.lastPushedQuantity ?? 0)) return null;
    draft = { ...last.draft, listingRevision: listing.listingRevision, quantity };
  } else if (shown && composed) {
    if (quantity >= shown.quantity) return null;
    draft = { ...composed, price: shown.price ?? composed.price };
  }
  if (!draft) return null;
  const intent = state.externalListingId === null ? "publish" : "update";
  return { kind: "publishable", intent, draft, desiredStateHash: hashChannelDesiredState({ intent, draft }) };
}
