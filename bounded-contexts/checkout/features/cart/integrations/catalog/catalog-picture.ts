import { extractIdFromStreamId } from "@chase-sets/event-core";
import { resolveProjectionDb, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { asArray, asStringArray, CATALOG_ITEM_STREAM_PREFIX } from "@chase-sets/event-core-postgres/catalog-mirror";

/**
 * The picture a cart line shows for a catalog item. Each Catalog event owns its
 * own columns, and `image_url` picks the first the item has: its thumbnail
 * asset, its first picture, then a fallback Catalog marked permanent.
 */
export const checkoutCatalogPictureSchemaSql = `CREATE UNLOGGED TABLE IF NOT EXISTS checkout_catalog_item_pictures (
  catalog_item_id text PRIMARY KEY,
  asset_url text NULL,
  asset_srcset text NULL,
  first_image_url text NULL,
  fallback_url text NULL,
  fallback_alt text NULL,
  fallback_srcset text NULL,
  fallback_permanent boolean NOT NULL DEFAULT false,
  image_url text GENERATED ALWAYS AS (
    COALESCE(asset_url, first_image_url, CASE WHEN fallback_permanent THEN fallback_url END)
  ) STORED
);`;

type Fields = Readonly<Record<string, unknown>>;

function fields(value: unknown): Fields {
  return typeof value === "object" && value !== null ? (value as Fields) : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value.trim() || null : null;
}

function thumbnailAsset(productAssetSets: unknown) {
  for (const assetSet of asArray<unknown>(productAssetSets)) {
    const variants = asArray<unknown>(fields(assetSet).variants)
      .map(fields)
      .filter((variant) => variant.role === "thumbnail" && text(variant.publicUrl))
      .sort((left, right) => (Number(left.width) || 0) - (Number(right.width) || 0));
    const shown = variants.find((variant) => variant.density === 1) ?? variants[0];
    if (shown) {
      const srcset = variants
        .filter((variant) => Number(variant.width) > 0)
        .map((variant) => `${text(variant.publicUrl)} ${Number(variant.width)}w`)
        .join(", ");
      return { url: text(shown.publicUrl), srcset: srcset || null };
    }
  }
  return { url: null, srcset: null };
}

function fallbackPicture(imageFallback: unknown) {
  const fallback = fields(imageFallback);
  const url = text(fallback.url);
  if (!url) return { url: null, alt: null, srcset: null, permanent: false };
  const thumbnail = fields(fields(fallback.variants).thumbnail);
  const srcset = [
    [text(thumbnail.oneX), "1x"],
    [text(thumbnail.twoX), "2x"],
  ]
    .filter(([source]) => source)
    .map(([source, density]) => `${source} ${density}`)
    .join(", ");
  return { url, alt: text(fallback.alt), srcset: srcset || null, permanent: fallback.usage === "permanent" };
}

export function buildCheckoutCatalogPictureProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  const setFallback =
    (read: (data: Fields) => unknown): ProjectorHandlerMap[string] =>
    async (event, context) => {
      const fallback = fallbackPicture(read(fields(event.data)));
      await resolveProjectionDb(context, db).query(
        `INSERT INTO checkout_catalog_item_pictures (
           catalog_item_id, fallback_url, fallback_alt, fallback_srcset, fallback_permanent
         ) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (catalog_item_id) DO UPDATE SET
           fallback_url = EXCLUDED.fallback_url,
           fallback_alt = EXCLUDED.fallback_alt,
           fallback_srcset = EXCLUDED.fallback_srcset,
           fallback_permanent = EXCLUDED.fallback_permanent`,
        [
          extractIdFromStreamId(event.streamId, CATALOG_ITEM_STREAM_PREFIX),
          fallback.url,
          fallback.alt,
          fallback.srcset,
          fallback.permanent,
        ],
      );
    };

  return {
    "catalog.catalog-item.image-urls-set": async (event, context) => {
      await resolveProjectionDb(context, db).query(
        `INSERT INTO checkout_catalog_item_pictures (catalog_item_id, first_image_url)
         VALUES ($1, $2)
         ON CONFLICT (catalog_item_id) DO UPDATE SET first_image_url = EXCLUDED.first_image_url`,
        [
          extractIdFromStreamId(event.streamId, CATALOG_ITEM_STREAM_PREFIX),
          text(asStringArray(fields(event.data).imageUrls)[0]),
        ],
      );
    },
    "catalog.catalog-item.product-asset-sets-set": async (event, context) => {
      const asset = thumbnailAsset(fields(event.data).productAssetSets);
      await resolveProjectionDb(context, db).query(
        `INSERT INTO checkout_catalog_item_pictures (catalog_item_id, asset_url, asset_srcset)
         VALUES ($1, $2, $3)
         ON CONFLICT (catalog_item_id) DO UPDATE SET
           asset_url = EXCLUDED.asset_url,
           asset_srcset = EXCLUDED.asset_srcset`,
        [extractIdFromStreamId(event.streamId, CATALOG_ITEM_STREAM_PREFIX), asset.url, asset.srcset],
      );
    },
    "catalog.catalog-item.image-fallback-set": setFallback((data) => data.imageFallback),
    "catalog.catalog-item.image-fallback-cleared": setFallback(() => null),
  };
}
