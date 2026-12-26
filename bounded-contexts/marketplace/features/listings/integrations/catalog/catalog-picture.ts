import { extractIdFromStreamId } from "@chase-sets/event-core";
import { resolveProjectionDb, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { asArray, asStringArray, CATALOG_ITEM_STREAM_PREFIX } from "@chase-sets/event-core-postgres/catalog-mirror";
import type { MarketplaceCatalogPicture } from "../../domain/catalog-picture";

/** Each Catalog event owns its own column, and `picture` is the first the item has. */
export const marketplaceCatalogPictureSchemaSql = `CREATE UNLOGGED TABLE IF NOT EXISTS marketplace_catalog_item_pictures (
  catalog_item_id text PRIMARY KEY,
  asset jsonb NULL,
  first_image jsonb NULL,
  fallback jsonb NULL,
  picture jsonb GENERATED ALWAYS AS (COALESCE(asset, first_image, fallback)) STORED
);`;

type Fields = Readonly<Record<string, unknown>>;

function fields(value: unknown): Fields {
  return typeof value === "object" && value !== null ? (value as Fields) : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value.trim() || null : null;
}

function size(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function assetPicture(productAssetSets: unknown): MarketplaceCatalogPicture | null {
  for (const assetSet of asArray<unknown>(productAssetSets)) {
    const variants = asArray<unknown>(fields(assetSet).variants)
      .map(fields)
      .flatMap(({ role, publicUrl, width, height, density }) => {
        const url = text(publicUrl);
        return role === "search-card" && url ? [{ url, width: size(width), height: size(height), density }] : [];
      })
      .sort((left, right) => (left.width ?? 0) - (right.width ?? 0));
    const shown = variants.find((variant) => variant.density === 1) ?? variants[0];
    if (shown) {
      const srcset = variants
        .filter((variant) => variant.width !== null)
        .map((variant) => `${variant.url} ${variant.width}w`)
        .join(", ");
      return { url: shown.url, srcset: srcset || null, width: shown.width, height: shown.height };
    }
  }
  return null;
}

function firstPicture(imageUrls: unknown): MarketplaceCatalogPicture | null {
  const url = text(asStringArray(imageUrls)[0]);
  return url ? { url, srcset: null, width: null, height: null } : null;
}

function fallbackPicture(imageFallback: unknown): MarketplaceCatalogPicture | null {
  const fallback = fields(imageFallback);
  const url = text(fallback.url);
  if (!url || fallback.usage !== "permanent") return null;
  const card = fields(fields(fallback.variants).card);
  const srcset = [
    [text(card.oneX), "1x"],
    [text(card.twoX), "2x"],
  ]
    .filter(([source]) => source)
    .map(([source, density]) => `${source} ${density}`)
    .join(", ");
  return { url, srcset: srcset || null, width: null, height: null };
}

export function buildMarketplaceCatalogPictureProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  const keep =
    (
      column: "asset" | "first_image" | "fallback",
      read: (data: Fields) => MarketplaceCatalogPicture | null,
    ): ProjectorHandlerMap[string] =>
    async (event, context) => {
      const picture = read(fields(event.data));
      await resolveProjectionDb(context, db).query(
        `INSERT INTO marketplace_catalog_item_pictures (catalog_item_id, ${column})
         VALUES ($1, $2::jsonb)
         ON CONFLICT (catalog_item_id) DO UPDATE SET ${column} = EXCLUDED.${column}`,
        [
          extractIdFromStreamId(event.streamId, CATALOG_ITEM_STREAM_PREFIX),
          picture === null ? null : JSON.stringify(picture),
        ],
      );
    };

  return {
    "catalog.catalog-item.product-asset-sets-set": keep("asset", (data) => assetPicture(data.productAssetSets)),
    "catalog.catalog-item.image-urls-set": keep("first_image", (data) => firstPicture(data.imageUrls)),
    "catalog.catalog-item.image-fallback-set": keep("fallback", (data) => fallbackPicture(data.imageFallback)),
    "catalog.catalog-item.image-fallback-cleared": keep("fallback", () => null),
  };
}
