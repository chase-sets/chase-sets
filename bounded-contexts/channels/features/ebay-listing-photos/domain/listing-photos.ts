import { createHash } from "node:crypto";
import { EbaySetupError } from "../../ebay-connection/domain/setup-material";

/** The most cards a seller asks photos for, or confirms, at once. It is also how many one page shows. */
export const maximumPhotoCards = 25;
/** The most photos eBay lets one listing have. */
export const maximumListingPhotos = 24;
/** How often a seller's listings are read for photos in a rolling day, apart from the checks they ask for. */
export const photoReadsPerDay = 20;

/** Why no photo of a card was brought in. */
export type PhotoFailure =
  // eBay does not show the listing among the seller's active ones.
  | "not-listed"
  // The listing has no photo that eBay stores.
  | "no-photos"
  // Marketplace has not made the card's draft listing, or refused it.
  | "no-draft"
  // The card's listing here is no longer a draft.
  | "closed"
  | "access"
  | "incomplete"
  | "unreadable"
  | "seller-daily"
  | "app-daily";

/** Why one photo was not brought in. Its position is the one it has on eBay, from 1. */
export type MissedPhoto = Readonly<{ position: number; reason: "gone" | "too-large" | "unreadable" | "unavailable" }>;

/** A photo that was brought in: which picture on eBay it was, without its address, and what it is here. */
export type BroughtPhoto = Readonly<{ source: string; position: number; photoId: string }>;

// eBay's own picture servers. A photo on any other server is never read, whatever eBay's answer says.
const pictureHosts = /^(?:[a-z0-9-]+\.)*ebayimg\.com$/u;

/** The address of a photo eBay stores, or null for anything else. */
export function pictureAddress(value: unknown): URL | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  const url = URL.parse(value);
  if (
    url?.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    url.hash ||
    !pictureHosts.test(url.hostname) ||
    [...url.searchParams.keys()].some((key) => key !== "set_id")
  )
    return null;
  return url;
}

// eBay keeps a picture in several sizes and names the size in its address. It does not document the names. These
// two forms are the ones its pages use, with the largest size each has.
const sizes: readonly (readonly [RegExp, string])[] = [
  [/\/s-l\d{2,4}(\.[A-Za-z]{3,4})$/u, "/s-l1600$1"],
  [/\/\$_\d{1,3}(\.[A-Za-z]{3,4})$/u, "/$$_57$1"],
];

/** Where to ask for a photo: its largest size first, then the address eBay gave. */
export function pictureSizes(address: URL): readonly URL[] {
  for (const [size, largest] of sizes) {
    if (!size.test(address.pathname)) continue;
    const large = new URL(address);
    large.pathname = address.pathname.replace(size, largest);
    return large.pathname === address.pathname ? [address] : [large, address];
  }
  return [address];
}

/** Names a picture on eBay whatever size its address asks for. */
export const pictureSource = (address: URL) =>
  createHash("sha256").update(pictureSizes(address)[0]!.pathname).digest("hex");

export type PhotoCommand =
  | Readonly<{ intent: "bring"; listingIds: readonly string[] }>
  | Readonly<{
      intent: "confirm";
      cards: readonly Readonly<{ listingId: string; front: string; back: string }>[];
    }>;

const name = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,120}$/u.test(value);

export function parsePhotoCommand(value: unknown): PhotoCommand {
  const refuse = (): never => {
    throw new EbaySetupError("invalid-selection");
  };
  const fields = (row: unknown, ...keys: readonly string[]): Record<string, unknown> => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return refuse();
    const own = Object.keys(row);
    return own.length === keys.length && keys.every((key) => own.includes(key))
      ? (row as Record<string, unknown>)
      : refuse();
  };
  const several = <Entry>(entries: unknown, parse: (entry: unknown) => Entry): readonly Entry[] =>
    Array.isArray(entries) && entries.length > 0 && entries.length <= maximumPhotoCards ? entries.map(parse) : refuse();
  const text = (entry: unknown) => (name(entry) ? entry : refuse());
  const once = (listingIds: readonly string[]) => {
    if (new Set(listingIds).size !== listingIds.length) refuse();
  };
  const intent = value && typeof value === "object" ? Reflect.get(value, "intent") : null;
  if (intent === "bring") {
    const listingIds = several(fields(value, "intent", "listingIds").listingIds, text);
    once(listingIds);
    return { intent, listingIds };
  }
  if (intent !== "confirm") return refuse();
  const cards = several(fields(value, "intent", "cards").cards, (entry) => {
    const card = fields(entry, "listingId", "front", "back");
    const [listingId, front, back] = [text(card.listingId), text(card.front), text(card.back)];
    return front === back ? refuse() : { listingId, front, back };
  });
  once(cards.map(({ listingId }) => listingId));
  return { intent, cards };
}
