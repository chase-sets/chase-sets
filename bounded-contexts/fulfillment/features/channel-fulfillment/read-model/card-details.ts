import type {
  ChannelFulfillmentRecordSnapshot,
  ChannelOrderFulfillmentLinePayload,
} from "@chase-sets/event-core/public-event-payloads";
import type { CardDetails, ChannelPickPorts, PickProduct } from "../api/pick-contract";
import { productKey } from "./pick-list";

type UnlinkedLine = Extract<ChannelOrderFulfillmentLinePayload, { productId: null }>;
type LinkedLine = Exclude<ChannelOrderFulfillmentLinePayload, { productId: null }>;
type SlipPorts = Partial<
  Pick<ChannelPickPorts, "channelSoldSkuResolver" | "channelPickProductResolver" | "channelItemSetResolver">
>;
export type SlipLine = CardDetails & Readonly<{ quantity: number }>;

/**
 * A card that is not linked to stock, in its channel's own words. Channels joins a single card's
 * name, set and number with " · " and leaves out any it does not know, so only a title with all
 * three says which is which. Any other title stays whole.
 */
export function listedCard({ itemTitle, listing }: Pick<UnlinkedLine, "itemTitle" | "listing">) {
  const [name, setName, number, ...rest] = itemTitle.split(" · ");
  return listing.singleCard && name && setName && number && !rest.length
    ? { itemTitle: name, setName, number }
    : { itemTitle, setName: null, number: null };
}

/**
 * What each line of these records says it is, as the pick list says it, whatever became of the order
 * since. A detail nobody recorded or confirmed is null. Never a location, SKU, price or id.
 * The same answer carries labels and shipping, so a source that fails leaves lines with only what
 * the order recorded, and `incomplete` says so.
 */
export async function readSlipLines(
  records: readonly ChannelFulfillmentRecordSnapshot[],
  sellerAccountId: string,
  ports: SlipPorts,
): Promise<Readonly<{ lines: ReadonlyMap<string, readonly SlipLine[]>; incomplete: boolean }>> {
  const found = new Map<LinkedLine, Partial<CardDetails>>();
  let incomplete = false;
  try {
    await findCards(records, sellerAccountId, ports, found);
  } catch (error) {
    incomplete = true;
    const { name, code } = (error ?? {}) as Partial<Record<"name" | "code", unknown>>;
    console.warn("Packing slip card details could not be read.", { name, code });
  }
  const lines = new Map(
    records.map((record) => [
      record.channelFulfillmentRecordId,
      record.lines.map((line): SlipLine => {
        const { quantity } = line;
        if (line.productId === null)
          return {
            ...listedCard(line),
            condition: line.listing.condition || null,
            printing: null,
            language: null,
            quantity,
          };
        const card = found.get(line);
        return {
          itemTitle: line.itemTitle,
          setName: card?.setName || null,
          number: card?.number || null,
          condition: card?.condition || null,
          printing: card?.printing || null,
          language: card?.language || null,
          quantity,
        };
      }),
    ]),
  );
  return { lines, incomplete };
}

/** Adds what is known of each linked line's card to `found` as each source answers. */
async function findCards(
  records: readonly ChannelFulfillmentRecordSnapshot[],
  sellerAccountId: string,
  ports: SlipPorts,
  found: Map<LinkedLine, Partial<CardDetails>>,
) {
  const linked: LinkedLine[] = [];
  const keys = new Map<LinkedLine, string>();
  const products = new Map<string, PickProduct>();
  for (const { providerKey, connectionId, externalOrderReference, lines } of records) {
    const skus = ports.channelSoldSkuResolver?.(
      sellerAccountId,
      lines.map(({ saleKey, storageLocationId, inventoryItemId, quantity }) => ({
        connectionId,
        externalOrderReference,
        saleKey,
        storageLocationId,
        inventoryItemId,
        quantity,
      })),
    );
    for (const [index, line] of lines.entries()) {
      if (line.productId === null) continue;
      linked.push(line);
      const sku = skus?.[index] ?? null;
      if (sku === null) continue;
      const { catalogItemId, productId } = line;
      const product = { providerKey, sku, catalogItemId, productId };
      const key = productKey(product);
      products.set(key, product);
      keys.set(line, key);
    }
  }
  const cards = products.size
    ? await ports.channelPickProductResolver?.(sellerAccountId, [...products.values()])
    : undefined;
  const byKey = new Map(cards?.map((card) => [productKey(card), card]));
  for (const line of linked) {
    const card = byKey.get(keys.get(line) ?? "");
    if (card) found.set(line, card);
  }
  // The order still names the item, which has one set and number whichever of its products sold.
  const rest = linked.filter((line) => !found.has(line));
  if (!rest.length) return;
  const sets = await ports.channelItemSetResolver?.([...new Set(rest.map((line) => line.catalogItemId))]);
  const byItem = new Map(sets?.map((card) => [card.catalogItemId, card]));
  for (const line of rest) found.set(line, byItem.get(line.catalogItemId) ?? {});
}
