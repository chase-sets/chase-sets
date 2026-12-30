/**
 * The catalog's picture of an item, as the item page's cards show it: its card rendition, else its
 * first picture, else a fallback Catalog marked permanent. It is a reference picture, never a photo
 * of a seller's item.
 */
export type MarketplaceCatalogPicture = Readonly<{
  url: string;
  srcset: string | null;
  width: number | null;
  height: number | null;
}>;
