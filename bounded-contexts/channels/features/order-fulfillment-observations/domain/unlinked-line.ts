import type { SkuName } from "../../tcgplayer-orders/read-model/orders-to-check";

const cardConditions = /^(?:near mint|lightly played|moderately played|heavily played|damaged)\b/i;
const largerThanACard = /\b(?:oversized?|jumbo)\b/i;

/** What an order says a card is when it is not linked to anything the seller stocks here. */
export function describeUnlinkedLine(name: SkuName) {
  return {
    itemTitle: [name.title, name.setName, name.number].filter((word) => word !== null).join(" · "),
    listing: { condition: name.condition, singleCard: singleCard(name) },
  };
}

/**
 * Whether a listing sells one card of ordinary size. TCGplayer grades and numbers cards and nothing
 * else. An item the seller named or photographed may be a graded slab, so its size is not known.
 */
function singleCard({ title, setName, number, condition, ownTitle }: SkuName) {
  return (
    number !== null &&
    ownTitle === null &&
    cardConditions.test(condition ?? "") &&
    !largerThanACard.test(`${title ?? ""} ${setName ?? ""}`)
  );
}
