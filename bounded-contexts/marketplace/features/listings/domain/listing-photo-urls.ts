import type { MarketplaceListingPhotoAssetVariant } from "./domain";

export type ListingPhotoDelivery = Readonly<{ baseUrl: string; allowLocal: boolean }>;

/** The key appears in public image URLs, so it names no account. */
export function listingPhotoStorageBaseKey(listingId: string, photoId: string): string {
  return `marketplace/listings/${listingId}/${photoId}`;
}

/** The listing a current-layout key is stored under. Callers still check the whole key with listingPhotoPublicUrl. */
export function listingIdFromPhotoStorageKey(key: unknown): string | null {
  return typeof key === "string" ? (/^marketplace\/listings\/([\w-]+)\//.exec(key)?.[1] ?? null) : null;
}

export function listingPhotoPublicBase(delivery: ListingPhotoDelivery | undefined): string | null {
  if (!delivery || !/^https?:\/\//i.test(delivery.baseUrl) || /[\s\\?#@]/.test(delivery.baseUrl)) return null;
  const url = URL.parse(delivery.baseUrl);
  if (!url) return null;
  const host = url.hostname.replace(/\.$/, "");
  if (!host) return null;
  const local = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  // Hosted photos use a DNS origin, never a loopback alias or an IP literal.
  const hosted =
    url.protocol === "https:" &&
    !local &&
    !host.endsWith(".localhost") &&
    !host.startsWith("[") &&
    !/^[\d.]+$/.test(host);
  if (!hosted && !(delivery.allowLocal && local)) return null;
  let end = url.href.length;
  while (url.href[end - 1] === "/") end--;
  return url.href.slice(0, end);
}

export function listingPhotoPublicUrl(
  base: string,
  listingId: string,
  photoId: string,
  variant: MarketplaceListingPhotoAssetVariant,
): string | null {
  // Pre-migration keys include the seller account before the listing. Never turn
  // those into public URLs or fall back to the upload-time origin.
  const key = variant.storageKey;
  if (typeof key !== "string" || !/^[\w-]+$/.test(listingId) || !/^[\w-]+$/.test(photoId)) return null;
  const prefix = listingPhotoStorageBaseKey(listingId, photoId) + "/";
  if (!key.startsWith(prefix)) return null;
  const file = key.slice(prefix.length);
  if (!file.startsWith(`${variant.role}-`) || !/^(thumbnail|search-card|catalog-detail)-[a-z0-9-]+\.webp$/.test(file))
    return null;
  return `${base}/${key}`;
}
