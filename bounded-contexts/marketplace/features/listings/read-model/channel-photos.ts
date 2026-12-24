import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { hydrateStoredListingPhoto, type MarketplaceListingPhotoDraft } from "../domain/domain";
import { toPublicListingGallery } from "../domain/evidence-gallery";
import { listingPhotoPublicBase, listingPhotoPublicUrl, type ListingPhotoDelivery } from "../domain/listing-photo-urls";

/** Other marketplaces refuse smaller photos, and more than this many. */
const minimumSide = 500;
const maximumPhotos = 24;
const maximumListings = 5000;

/**
 * The photos other marketplaces can show for a seller's active listings: each at its largest public
 * size, in the seller's order, newest listings first. Listings without a usable photo are left out.
 */
export async function readSellerListingPhotos(
  db: PgQueryable,
  delivery: ListingPhotoDelivery | undefined,
  accountId: string,
): Promise<ReadonlyMap<string, readonly string[]>> {
  const base = listingPhotoPublicBase(delivery);
  if (!base?.startsWith("https:")) return new Map();
  const { rows } = await db.query<{ listing_id: string; evidence: MarketplaceListingPhotoDraft[] }>(
    `SELECT listing_id,evidence FROM marketplace_listing_pages
     WHERE account_id=$1 AND status='active' AND jsonb_typeof(evidence)='array' AND evidence<>'[]'::jsonb
     ORDER BY listing_id DESC LIMIT $2`,
    [accountId, maximumListings],
  );
  return new Map(
    rows.flatMap(({ listing_id: listingId, evidence }): [string, string[]][] => {
      const photos = toPublicListingGallery(evidence.map(hydrateStoredListingPhoto), (photoId, variant) =>
        listingPhotoPublicUrl(base, listingId, photoId, variant),
      ).flatMap(({ assets }) => {
        const [largest] = assets
          .filter((asset) => longest(asset) >= minimumSide)
          .sort((left, right) => longest(right) - longest(left));
        return largest ? [largest.publicUrl] : [];
      });
      return photos.length ? [[listingId, photos.slice(0, maximumPhotos)]] : [];
    }),
  );
}

const longest = (asset: Readonly<{ width: number; height: number }>) => Math.max(asset.width, asset.height);
