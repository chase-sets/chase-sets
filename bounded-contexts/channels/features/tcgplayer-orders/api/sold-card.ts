import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChannelSaleHolds } from "../../reconciliation/domain/contracts";
import { tcgplayerSaleKey, type TcgplayerSaleLine } from "../domain/contracts";
import {
  findPossibleCards,
  keepLineCards,
  markLineCards,
  type LineCard,
  type PossibleCards,
} from "../read-model/line-cards";

type Order = Readonly<{ accountId: string; connectionId: string; orderNumber: string }>;
/** Runs under the connection's claim, which makes the calls for one order line come one at a time. */
type Fenced = <T>(run: (db: PgQueryable) => Promise<T>) => Promise<T>;
export type SoldCard =
  | Exclude<PossibleCards, { kind: "cards" }>
  | Readonly<{ kind: "unclear" | "cancelled" }>
  | Readonly<{ kind: "card"; saidBySeller: boolean; card: Omit<LineCard, "state" | "lineIdentity"> }>;

/**
 * Which card an order line is. While only the seller can say, the ordered quantity is held on every card it could be,
 * so none of them is sold again anywhere, and nothing is recorded. A cancelled order asks nothing and holds nothing.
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
  let cards: readonly Omit<LineCard, "lineIdentity">[] = known.filter((card) => card.lineIdentity === identity);
  if (!cards.length) {
    const possible = await findPossibleCards(deps.db, { ...order, skuId: line.skuId, soldAt });
    if (possible.kind !== "cards") return possible;
    if (cancelled) return { kind: "cancelled" };
    await fenced((db) => keepLineCards(db, order, identity, possible));
    cards = possible.cards.map((card) => ({ ...card, state: possible.certain ? "chosen" : "waiting" }));
  }
  if (cancelled) return { kind: "cancelled" };
  const chosen = cards.find((card) => card.state === "chosen");
  if (chosen) return { kind: "card", saidBySeller: cards.length > 1, card: chosen };
  const saleKey = tcgplayerSaleKey(order.accountId, order.connectionId, order.orderNumber, line);
  for (const { inventoryItemId, state } of cards)
    if (state === "waiting")
      await fenced(async (db) => {
        const { status } = await deps.channelSaleHolds.hold({
          accountId: order.accountId,
          saleKey,
          itemId: inventoryItemId,
          quantity: line.quantity,
        });
        // Stock that is free later is held then.
        if (status !== "nothing-free") await markLineCards(db, order, identity, [inventoryItemId], "held");
      });
  return { kind: "unclear" };
}

/** Gives back what a line still holds, but for the card its sale is being recorded on. */
export async function releaseLineCards(
  deps: Readonly<{ channelSaleHolds: ChannelSaleHolds }>,
  fenced: Fenced,
  order: Order,
  line: Pick<TcgplayerSaleLine, "productId" | "skuId">,
  cards: readonly LineCard[],
  because: "another-item-sold" | "order-cancelled",
  recordedOn: string | null = null,
): Promise<void> {
  const identity = JSON.stringify([line.productId, line.skuId]);
  const itemIds = cards.flatMap((card) =>
    card.lineIdentity === identity && card.state !== "released" && card.inventoryItemId !== recordedOn
      ? [card.inventoryItemId]
      : [],
  );
  if (!itemIds.length) return;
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
    await markLineCards(db, order, identity, itemIds, "released");
  });
}
