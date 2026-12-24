import type {
  ChannelFulfillmentRecordSnapshot,
  ChannelOrderFulfillmentLinePayload,
} from "@chase-sets/event-core/public-event-payloads";
import type { CardDetails, ChannelPickPorts, PickProduct } from "../api/pick-contract";
import { productKey } from "./pick-list";

type UnlinkedLine = Extract<ChannelOrderFulfillmentLinePayload, { productId: null }>;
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
 */
export async function readSlipLines(
  records: readonly ChannelFulfillmentRecordSnapshot[],
  sellerAccountId: string,
  ports: Partial<Pick<ChannelPickPorts, "channelSoldSkuResolver" | "channelPickProductResolver">>,
): Promise<ReadonlyMap<string, readonly SlipLine[]>> {
  const products = new Map<string, PickProduct>();
  const read = records.map((record) => {
    const skus = ports.channelSoldSkuResolver?.(
      sellerAccountId,
      record.lines.map((line) => ({
        connectionId: record.connectionId,
        externalOrderReference: record.externalOrderReference,
        saleKey: line.saleKey,
        storageLocationId: line.storageLocationId,
        inventoryItemId: line.inventoryItemId,
        quantity: line.quantity,
      })),
    );
    return {
      record,
      keys: record.lines.map((line, index) => {
        const sku = skus?.[index] ?? null;
        if (line.productId === null || sku === null) return null;
        const { catalogItemId, productId } = line;
        const product = { providerKey: record.providerKey, sku, catalogItemId, productId };
        const key = productKey(product);
        products.set(key, product);
        return key;
      }),
    };
  });
  const cards = new Map(
    ((products.size && (await ports.channelPickProductResolver?.(sellerAccountId, [...products.values()]))) || []).map(
      (card) => [productKey(card), card],
    ),
  );
  return new Map(
    read.map(({ record, keys }) => [
      record.channelFulfillmentRecordId,
      record.lines.map((line, index): SlipLine => {
        const { quantity } = line;
        if (line.productId === null)
          return {
            ...listedCard(line),
            condition: line.listing.condition || null,
            printing: null,
            language: null,
            quantity,
          };
        const card = cards.get(keys[index] ?? "");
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
}
