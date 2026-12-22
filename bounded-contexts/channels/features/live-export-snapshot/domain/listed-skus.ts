import type { ChannelSkuReadPort, SkuListing } from "../../connector-feed/domain/sku-reads";
import type { ParsedTcgplayerExport } from "../../tcgplayer-csv/domain/contracts";

/** Inventory opens its channel SKU links from here; noting the same export again changes nothing. */
export type LiveExportSkuLinkPort = ChannelSkuReadPort["noteListed"];

/**
 * The SKUs an export lists, as Inventory links them. A row Inventory would refuse (a field too long,
 * a SKU listed twice with different evidence) is left out rather than refusing the rest.
 */
export function listedSkus(parsed: ParsedTcgplayerExport): readonly Readonly<{ skuId: string; listing: SkuListing }>[] {
  const bySku = new Map<string, Readonly<{ skuId: string; listing: SkuListing }> | null>();
  for (const row of parsed.rows) {
    const skuId = /^product:([1-9]\d{0,15})$/.exec(row.externalKey)?.[1];
    const field = (name: string) => {
      const value: unknown = row.referenceColumns[name];
      return typeof value === "string" && value.length <= 256 ? value : null;
    };
    const [productLine, setName, productName, number, condition] = [
      field("Product Line"),
      field("Set Name"),
      field("Product Name"),
      field("Number"),
      field("Condition"),
    ];
    if (!skuId || productLine === null || setName === null || productName === null || number === null) continue;
    if (condition === null) continue;
    const listed = { skuId, listing: { productLine, setName, productName, number, condition } };
    const previous = bySku.get(skuId);
    if (previous === undefined) bySku.set(skuId, listed);
    else if (previous && JSON.stringify(previous.listing) !== JSON.stringify(listed.listing)) bySku.set(skuId, null);
  }
  return [...bySku.values()].flatMap((entry) => (entry ? [entry] : []));
}
