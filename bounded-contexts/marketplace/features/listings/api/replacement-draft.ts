import { createHash } from "node:crypto";
import type { AggregateRepository } from "@chase-sets/event-core/aggregate-repository";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { AccountId, ListingId } from "@chase-sets/primitives/typed-ids";
import type { ListingPhotoStorage } from "../../../support/runtime-support";
import {
  activeListingPhotos,
  decideMarketplaceListing,
  type MarketplaceListingEvent,
  type MarketplaceListingPhoto,
  type MarketplaceListingPhotoAssetVariant,
  type MarketplaceListingState,
} from "../domain/domain";
import { listingPhotoStorageBaseKey } from "../domain/listing-photo-urls";
import type { MarketplaceListingServices } from "./runtime";

type Loaded = Awaited<ReturnType<AggregateRepository<MarketplaceListingState, MarketplaceListingEvent>["load"]>>;
type Card = Readonly<{ accountId: string; itemId: string }>;
type CardWithPast = Card & Readonly<{ earlierItemIds: readonly string[] }>;
type CardListing = Readonly<{ listingId: string | null; unfinished: boolean }>;

/** The listings of one graded card, for a seller who corrects its company, grade or certification number. */
export type ReplacementDraftServices = Readonly<{
  readListing: (card: CardWithPast) => Promise<CardListing>;
  withdrawListings: (card: Card, context: EventStoreContext) => Promise<readonly string[]>;
  /**
   * Makes a draft at the price and with the photos of the listing that was withdrawn last, for the card as it is
   * recorded now. Sides and dates of the photos stay. One withdrawn listing makes at most one draft.
   */
  remakeDraft: (card: CardWithPast, context: EventStoreContext) => Promise<CardListing>;
}>;

export function createReplacementDraftServices(
  deps: Readonly<{
    db: PgQueryable;
    load: (listingId: string) => Promise<Loaded>;
    commit: (
      listingId: string,
      loaded: Loaded,
      events: readonly MarketplaceListingEvent[],
      context: EventStoreContext,
    ) => Promise<unknown>;
    decidedAgainOnConflict: <Result>(decide: () => Promise<Result>) => Promise<Result>;
    findListingIdsByInventoryItem: MarketplaceListingServices["findListingIdsByInventoryItem"];
    createDraft: (
      draft: Readonly<{ accountId: string; itemId: string; listingId: ListingId; source: MarketplaceListingState }>,
      context: EventStoreContext,
    ) => Promise<unknown>;
    photoStorage?: ListingPhotoStorage | undefined;
  }>,
): ReplacementDraftServices {
  async function listingsOf(accountId: string, itemIds: readonly string[]) {
    const found = await deps.findListingIdsByInventoryItem(itemIds);
    const listings: MarketplaceListingState[] = [];
    for (const listingId of itemIds.flatMap((itemId) => found.get(itemId) ?? [])) {
      const { state } = await deps.load(listingId);
      if (state.listingId !== null && state.accountId === accountId) listings.push(state);
    }
    return listings;
  }

  /** The card's open listing, and the withdrawn one a draft can take its price and photos from. */
  async function look({ accountId, itemId, earlierItemIds }: CardWithPast) {
    const listings = await listingsOf(accountId, [itemId, ...earlierItemIds]);
    const open = listings.find((listing) => listing.inventoryItemId === itemId && listing.status !== "withdrawn");
    const withdrawn = listings.filter(({ status }) => status === "withdrawn");
    if (!withdrawn.length) return { open, source: undefined };
    const { rows } = await deps.db.query<{ stream_id: string }>(
      `SELECT stream_id FROM event_store_events
       WHERE event_type='marketplace.listing.withdrawn' AND stream_id=ANY($1::text[])
       ORDER BY global_position DESC LIMIT 1`,
      [withdrawn.map(({ listingId }) => `marketplace.listing-${listingId}`)],
    );
    const last = withdrawn.find(({ listingId }) => `marketplace.listing-${listingId}` === rows[0]?.stream_id);
    // A listing Chase Sets took down is not brought back this way.
    const usable =
      last?.publicationScope === "native" && last.priceAmount && last.priceCurrencyCode && !last.listingEnforcement;
    return { open, source: usable ? last : undefined };
  }

  const draftOf = (itemId: string, source: MarketplaceListingState) =>
    derivedId("lst", [itemId, source.listingId!]) as ListingId;
  const lacksPhotos = (draft: MarketplaceListingState, source: MarketplaceListingState) =>
    draft.status === "draft" && !draft.evidence.length && activeListingPhotos(source.evidence).length > 0;

  async function copyPhoto(listingId: string, photo: MarketplaceListingPhoto): Promise<MarketplaceListingPhoto | null> {
    const storage = deps.photoStorage;
    if (!storage) throw new Error("Listing photo storage is not configured.");
    // The same photo gets the same files each time, so a copy that stopped leaves nothing behind.
    const photoId = derivedId("lpho", [listingId, photo.photoId]);
    const copy = async (variant: MarketplaceListingPhotoAssetVariant) => {
      const file = await storage.getObject(variant.storageKey);
      if (!file) return null;
      const stored = await storage.putObject({
        key: `${listingPhotoStorageBaseKey(listingId, photoId)}/${variant.storageKey.split("/").at(-1)}`,
        body: file.body,
        contentType: variant.mediaType,
        cacheControl: "public, max-age=31536000, immutable",
      });
      return { ...variant, storageKey: stored.key, publicUrl: stored.publicUrl };
    };
    const [source, ...variants] = await Promise.all([photo.assetSet.source, ...photo.assetSet.variants].map(copy));
    if (!source || variants.includes(null)) return null;
    return {
      ...photo,
      photoId,
      replacesPhotoId: null,
      assetSet: { ...photo.assetSet, source, variants: variants.filter((variant) => variant !== null) },
    };
  }

  /** False once the source's files are gone, because asking again then brings nothing. */
  async function canBringPhotos(source: MarketplaceListingState) {
    for (const { assetSet } of activeListingPhotos(source.evidence)) {
      const files = [assetSet.source, ...assetSet.variants].map(({ storageKey }) =>
        deps.photoStorage?.getObject(storageKey),
      );
      if ((await Promise.all(files)).every(Boolean)) return true;
    }
    return false;
  }

  async function bringPhotos(listingId: string, source: MarketplaceListingState, context: EventStoreContext) {
    const photos: MarketplaceListingPhoto[] = [];
    for (const photo of activeListingPhotos(source.evidence)) {
      const copied = await copyPhoto(listingId, photo);
      if (copied) photos.push(copied);
    }
    if (!photos.length) return;
    await deps.decidedAgainOnConflict(async () => {
      const draft = await deps.load(listingId);
      if (!lacksPhotos(draft.state, source)) return;
      const events = decideMarketplaceListing(draft.state, { type: "AddListingPhotos", photos });
      await deps.commit(listingId, draft, events, context);
    });
  }

  return {
    readListing: async (card) => {
      const { open, source } = await look(card);
      if (!open) return { listingId: null, unfinished: source !== undefined };
      const made = source !== undefined && open.listingId === draftOf(card.itemId, source);
      return {
        listingId: open.listingId,
        unfinished: made && lacksPhotos(open, source) && (await canBringPhotos(source)),
      };
    },

    withdrawListings: async ({ accountId, itemId }, context) => {
      const listings = await listingsOf(accountId, [itemId]);
      for (const { listingId } of listings)
        await deps.decidedAgainOnConflict(async () => {
          const listing = await deps.load(listingId!);
          if (listing.state.status === "withdrawn") return;
          const events = decideMarketplaceListing(listing.state, { type: "WithdrawListing" });
          await deps.commit(listingId!, listing, events, context);
        });
      return listings.map(({ listingId }) => listingId!);
    },

    remakeDraft: async (card, context) => {
      const { open, source } = await look(card);
      if (!source) return { listingId: open?.listingId ?? null, unfinished: false };
      const listingId = draftOf(card.itemId, source);
      if (open && open.listingId !== listingId) return { listingId: open.listingId, unfinished: false };
      if (!open)
        await deps.createDraft(
          { accountId: card.accountId as AccountId, itemId: card.itemId, listingId, source },
          context,
        );
      if (!open || lacksPhotos(open, source)) await bringPhotos(listingId, source, context);
      return { listingId, unfinished: false };
    },
  };
}

const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function derivedId(prefix: string, parts: readonly string[]): string {
  const digest = createHash("sha256")
    .update(JSON.stringify(["slab-correction", prefix, ...parts]))
    .digest();
  const body = Array.from(digest.subarray(0, 26), (byte, index) => alphabet[index === 0 ? byte & 7 : byte & 31]);
  return `${prefix}_${body.join("")}`;
}

/** What Inventory may do with the listings of a card whose details are corrected, bound late to the mounted services. */
export function createMarketplaceReplacementDraftPort(getMarketplaceServices: () => unknown): ReplacementDraftServices {
  const drafts = (): ReplacementDraftServices => {
    const found = (
      getMarketplaceServices() as { listings?: { replacementDrafts?: ReplacementDraftServices } } | undefined
    )?.listings?.replacementDrafts;
    if (!found) throw new Error("Marketplace listings are unavailable.");
    return found;
  };
  return {
    readListing: async (card) => drafts().readListing(card),
    withdrawListings: async (card, context) => drafts().withdrawListings(card, context),
    remakeDraft: async (card, context) => drafts().remakeDraft(card, context),
  };
}
