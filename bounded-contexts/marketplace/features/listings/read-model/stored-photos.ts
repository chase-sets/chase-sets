import {
  hydrateStoredListingPhoto,
  type MarketplaceListingPhoto,
  type MarketplaceListingPhotoDraft,
} from "../domain/domain";
import { isRecord } from "../domain/public-values";

/**
 * A stored Listing's photos. An entry that is no photo, or has no pictures of its own, is left out, so that
 * it costs its Listing one photo and not everyone on the same page their Listings. So is a picture of a photo
 * that is no object.
 */
export function readStoredListingPhotos(evidence: unknown): MarketplaceListingPhoto[] {
  if (!Array.isArray(evidence)) return [];
  return evidence.filter(isStoredPhoto).map((photo) =>
    hydrateStoredListingPhoto({
      ...photo,
      assetSet: { ...photo.assetSet, variants: photo.assetSet.variants.filter((variant) => isRecord(variant)) },
    }),
  );
}

function isStoredPhoto(entry: unknown): entry is MarketplaceListingPhotoDraft {
  return (
    isRecord(entry) &&
    typeof entry.photoId === "string" &&
    isRecord(entry.assetSet) &&
    typeof entry.assetSet.sourceHash === "string" &&
    Array.isArray(entry.assetSet.variants)
  );
}
