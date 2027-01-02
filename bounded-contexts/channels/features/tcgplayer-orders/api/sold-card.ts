import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChannelSaleHolds } from "../../reconciliation/domain/contracts";
import { tcgplayerSaleKey, type TcgplayerSaleLine } from "../domain/contracts";
import {
  chosenCard,
  findPossibleCards,
  keepLineCards,
  markCardHeld,
  markCardsReleased,
  markCardsReleasing,
  readLineCards,
  type LineCard,
} from "../read-model/line-cards";

type Order = Readonly<{ accountId: string; connectionId: string; orderNumber: string }>;
/** Runs under the connection's claim, which makes the calls for one order line come one at a time. */
type Fenced = <T>(run: (db: PgQueryable) => Promise<T>) => Promise<T>;
export type SoldCard =
  | Readonly<{ kind: "ordinary" | "unclear" | "cancelled" }>
  | Readonly<{ kind: "card"; card: LineCard }>;

/**
 * Which card an order line is. While only the seller can say, the ordered quantity is held on every card it could be,
 * so none of them is sold again anywhere, and nothing is recorded. The same goes for a line that grew after its card was
 * known. A cancelled order asks nothing and holds nothing.
 */
export async function findSoldCard(
  deps: Readonly<{ db: PgQueryable; channelSaleHolds: ChannelSaleHolds }>,
  fenced: Fenced,
  order: Order,
  line: TcgplayerSaleLine & Readonly<{ skuId: string }>,
  soldAt: string,
  known: readonly LineCard[],
  cancelled: boolean,
): Promise<SoldCard> {
  const identity = JSON.stringify([line.productId, line.skuId]);
  const ofLine = (found: readonly LineCard[]) => found.filter((card) => card.lineIdentity === identity);
  let cards = ofLine(known);
  if (cancelled && cards.length) return { kind: "cancelled" };
  let chosen = chosenCard(cards, line.quantity);
  if (!chosen) {
    const possible = await findPossibleCards(deps.db, { ...order, skuId: line.skuId, soldAt });
    if (possible.kind === "cards") {
      if (cancelled) return { kind: "cancelled" };
      await fenced((db) => keepLineCards(db, order, identity, line.quantity, possible, cards.length === 0));
      cards = ofLine(await readLineCards(deps.db, order));
      chosen = chosenCard(cards, line.quantity);
    } else if (!cards.length) return { kind: "ordinary" };
  }
  if (chosen) return { kind: "card", card: chosen };
  const saleKey = tcgplayerSaleKey(order.accountId, order.connectionId, order.orderNumber, line);
  for (const { inventoryItemId, state, quantity } of cards)
    if (state === "waiting")
      await fenced(async (db) => {
        const { status, heldQuantity } = await deps.channelSaleHolds.hold({
          accountId: order.accountId,
          saleKey,
          itemId: inventoryItemId,
          quantity,
        });
        // Stock that is free later is held then.
        if (status !== "nothing-free")
          await markCardHeld(db, order, identity, inventoryItemId, {
            state: status === "active" ? "held" : "released",
            quantity: heldQuantity,
          });
      });
  return { kind: "unclear" };
}

/**
 * Gives back what a line still holds, but for the card its sale is being recorded on. `gone`: the line records nothing
 * any more, so what the seller chose for it ends as well.
 */
export async function releaseLineCards(
  deps: Readonly<{ channelSaleHolds: ChannelSaleHolds }>,
  fenced: Fenced,
  order: Order,
  line: Pick<TcgplayerSaleLine, "productId" | "skuId">,
  cards: readonly LineCard[],
  because: "another-item-sold" | "order-cancelled",
  outcome: Readonly<{ recordedOn?: string; gone?: boolean }> = {},
): Promise<void> {
  const identity = JSON.stringify([line.productId, line.skuId]);
  const itemIds = cards.flatMap((card) =>
    card.lineIdentity === identity && card.state !== "released" && card.inventoryItemId !== outcome.recordedOn
      ? [card.inventoryItemId]
      : [],
  );
  if (!itemIds.length) return;
  // Written down first: a read that stops after Inventory let go must not leave cards that look held or chosen.
  await fenced((db) => markCardsReleasing(db, order, identity, itemIds, outcome.gone ?? false));
  await fenced(async (db) => {
    await deps.channelSaleHolds.release({
      accountId: order.accountId,
      saleKey: tcgplayerSaleKey(order.accountId, order.connectionId, order.orderNumber, {
        ...line,
        quantity: 1,
        unitPriceAmount: "0.00",
      }),
      itemIds,
      because,
    });
    await markCardsReleased(db, order, identity);
  });
}
