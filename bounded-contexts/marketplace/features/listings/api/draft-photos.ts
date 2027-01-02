import { createHash } from "node:crypto";
import type { AggregateRepository } from "@chase-sets/event-core/aggregate-repository";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  activeListingPhotos,
  decideMarketplaceListing,
  evolveMarketplaceListing,
  type MarketplaceListingCommand,
  type MarketplaceListingEvent,
  type MarketplaceListingPhoto,
  type MarketplaceListingState,
} from "../domain/domain";
import { MarketplaceEvidenceGovernanceError } from "../domain/evidence-governance";
import type { MarketplaceListingGatePolicyValue } from "../domain/listing-gate-policy";
import { listingPhotoPublicBase, listingPhotoPublicUrl, type ListingPhotoDelivery } from "../domain/listing-photo-urls";

type Draft = Awaited<ReturnType<AggregateRepository<MarketplaceListingState, MarketplaceListingEvent>["load"]>>;
type Owned = Readonly<{ accountId: string; listingId: string }>;

export type DraftPhotos = Readonly<{
  /** Whether photos can still be brought in and named: it was never on sale. */
  open: boolean;
  /** How many more photos fit. */
  room: number;
  /** The seller said which photo is the front and which the back. */
  confirmed: boolean;
  /** In the order buyers will see them. */
  photos: readonly MarketplaceListingPhoto[];
}>;

export type DraftPhotoResult =
  | Readonly<{ outcome: "added" | "known"; photoId: string }>
  | Readonly<{ outcome: "closed" | "other-card" | "full" | "too-large" | "unreadable" }>;

/** Photos another part of Chase Sets brings into a seller's drafts, one at a time, and the seller's word on each side. */
export type DraftPhotoServices = Readonly<{
  /** The seller's own listings among these. The others are left out. */
  readDraftPhotos: (
    params: Readonly<{ accountId: string; listingIds: readonly string[] }>,
  ) => Promise<ReadonlyMap<string, DraftPhotos>>;
  readDraftPhotoLimit: () => Promise<number>;
  /**
   * Stores a photo the way an upload is stored, without saying which side it shows, so a draft that needs both sides
   * can't be published with it yet. A photo the draft already has is not added again.
   */
  addDraftPhoto: (
    params: Owned &
      Readonly<{
        body: Uint8Array;
        contentType: string;
        /** Whether the draft's graded card is still the one the photo shows. Left out, any is. */
        isCard?: (gradedCard: MarketplaceListingState["gradedCard"]) => boolean;
      }>,
    context: EventStoreContext,
  ) => Promise<DraftPhotoResult>;
  confirmDraftPhotos: (
    params: Owned & Readonly<{ front: string; back: string }>,
    context: EventStoreContext,
  ) => Promise<Readonly<{ outcome: "confirmed" | "closed" | "changed" }>>;
}>;

const sides = ["front", "back"] as const;

export function createDraftPhotoServices(deps: {
  load: (listingId: string) => Promise<Draft>;
  commit: (
    listingId: string,
    draft: Draft,
    events: readonly MarketplaceListingEvent[],
    context: EventStoreContext,
  ) => Promise<unknown>;
  decidedAgainOnConflict: <Result>(decide: () => Promise<Result>) => Promise<Result>;
  readPolicy: () => Promise<MarketplaceListingGatePolicyValue>;
  store: (
    photo: Owned &
      Readonly<{ body: Uint8Array; contentType: string; existingEvidence: readonly MarketplaceListingPhoto[] }>,
  ) => Promise<readonly MarketplaceListingPhoto[]>;
  removeStored: (photos: readonly MarketplaceListingPhoto[]) => Promise<void>;
  contentTypes: ReadonlySet<string>;
}): DraftPhotoServices {
  const ordered = (state: MarketplaceListingState) =>
    [...activeListingPhotos(state.evidence)].sort(
      (left, right) => left.sortOrder - right.sortOrder || (left.photoId < right.photoId ? -1 : 1),
    );
  const owned = (state: MarketplaceListingState, accountId: string) =>
    state.listingId !== null && state.accountId === accountId;
  const open = (state: MarketplaceListingState) =>
    state.status === "draft" && !state.hasBeenPublished && Object.keys(state.channelActivations).length === 0;

  return {
    readDraftPhotos: async ({ accountId, listingIds }) => {
      const { maxListingEvidenceCount } = await deps.readPolicy();
      const drafts = new Map<string, DraftPhotos>();
      for (const listingId of new Set(listingIds)) {
        const { state } = await deps.load(listingId);
        if (!owned(state, accountId)) continue;
        const photos = ordered(state);
        drafts.set(listingId, {
          open: open(state),
          room: Math.max(0, maxListingEvidenceCount - photos.length),
          confirmed: sides.every((side) => photos.some(({ slotId }) => slotId === side)),
          photos,
        });
      }
      return drafts;
    },

    readDraftPhotoLimit: async () => (await deps.readPolicy()).maxListingEvidenceUploadBytes,

    addDraftPhoto: async ({ accountId, listingId, body, contentType, isCard }, context) => {
      const policy = await deps.readPolicy();
      if (body.byteLength > policy.maxListingEvidenceUploadBytes) return { outcome: "too-large" };
      if (!body.byteLength || !deps.contentTypes.has(contentType)) return { outcome: "unreadable" };
      const hash = createHash("sha256").update(body).digest("hex");
      /** What the draft as it is now says about this photo, or null when it can take it. */
      const judge = ({ state }: Draft): DraftPhotoResult | null => {
        if (!owned(state, accountId) || !open(state)) return { outcome: "closed" };
        if (isCard && !isCard(state.gradedCard)) return { outcome: "other-card" };
        const photos = activeListingPhotos(state.evidence);
        const known = photos.find(({ assetSet }) => assetSet.sourceHash === hash);
        if (known) return { outcome: "known", photoId: known.photoId };
        return photos.length >= policy.maxListingEvidenceCount ? { outcome: "full" } : null;
      };
      const before = await deps.load(listingId);
      const settled = judge(before);
      if (settled) return settled;
      let stored: readonly MarketplaceListingPhoto[];
      try {
        stored = await deps.store({
          accountId,
          listingId,
          body,
          contentType,
          existingEvidence: before.state.evidence,
        });
      } catch (error) {
        if (!(error instanceof MarketplaceEvidenceGovernanceError)) throw error;
        if (error.code === "too-many-evidence" || error.code === "total-bytes-exceeded") return { outcome: "full" };
        return { outcome: error.code === "pixel-budget-exceeded" ? "too-large" : "unreadable" };
      }
      const result = await deps.decidedAgainOnConflict(async (): Promise<DraftPhotoResult> => {
        // Read again: the draft may have changed while the photo was stored.
        const draft = await deps.load(listingId);
        const changed = judge(draft);
        if (changed) return changed;
        const photos = stored.map((photo) => ({ ...photo, sortOrder: ordered(draft.state).length }));
        const events = decideMarketplaceListing(draft.state, { type: "AddListingPhotos", photos });
        await deps.commit(listingId, draft, events, context);
        return { outcome: "added", photoId: photos[0]!.photoId };
      });
      // After an error the files stay, because the draft may have recorded them all the same.
      if (result.outcome !== "added") await deps.removeStored(stored);
      return result;
    },

    confirmDraftPhotos: ({ accountId, listingId, front, back }, context) =>
      deps.decidedAgainOnConflict(async () => {
        const draft = await deps.load(listingId);
        if (!owned(draft.state, accountId) || !open(draft.state)) return { outcome: "closed" };
        const photos = ordered(draft.state);
        const chosen = [front, back];
        if (front === back || !chosen.every((id) => photos.some(({ photoId }) => photoId === id)))
          return { outcome: "changed" };
        const isSide = (view: string | null) => sides.some((side) => side === view);
        const commands: MarketplaceListingCommand[] = photos.flatMap((photo) => {
          const side = sides[chosen.indexOf(photo.photoId)] ?? null;
          const named = side
            ? photo.slotId === side && photo.viewKind === side
            : !isSide(photo.slotId) && !isSide(photo.viewKind);
          return named
            ? []
            : [{ type: "ClassifyListingPhoto", photoId: photo.photoId, slotId: side, viewKind: side } as const];
        });
        const shown = photos.map(({ photoId }) => photoId);
        const orderedPhotoIds = [...chosen, ...shown.filter((photoId) => !chosen.includes(photoId))];
        if (orderedPhotoIds.some((photoId, index) => photoId !== shown[index]))
          commands.push({ type: "ReorderListingPhotos", orderedPhotoIds });
        const events: MarketplaceListingEvent[] = [];
        let state = draft.state;
        for (const command of commands) {
          const decided = decideMarketplaceListing(state, command);
          state = decided.reduce(evolveMarketplaceListing, state);
          events.push(...decided);
        }
        if (events.length) await deps.commit(listingId, draft, events, context);
        return { outcome: "confirmed" };
      }),
  };
}

/**
 * What other contexts may do with the photos of a seller's drafts, bound late to the mounted Marketplace services. Only
 * a host that shows photos passes `delivery`; without it their addresses are null.
 */
export function createMarketplaceDraftPhotoPort(
  getMarketplaceServices: () => unknown,
  delivery?: ListingPhotoDelivery | undefined,
) {
  const base = listingPhotoPublicBase(delivery);
  const drafts = (): DraftPhotoServices => {
    const found = (getMarketplaceServices() as { listings?: { draftPhotos?: DraftPhotoServices } } | undefined)
      ?.listings?.draftPhotos;
    if (!found) throw new Error("Marketplace draft photos are unavailable.");
    return found;
  };
  return {
    readDrafts: async (params: Parameters<DraftPhotoServices["readDraftPhotos"]>[0]) =>
      new Map(
        [...(await drafts().readDraftPhotos(params))].map(([listingId, draft]) => [
          listingId,
          {
            ...draft,
            photos: draft.photos.map(({ photoId, slotId, assetSet }) => {
              const sizes = assetSet.variants
                .filter(({ role }) => role === "catalog-detail")
                .sort((left, right) => left.width - right.width);
              const address = (variant: (typeof sizes)[number] | undefined) =>
                base && variant ? listingPhotoPublicUrl(base, listingId, photoId, variant) : null;
              return { photoId, side: slotId, url: address(sizes[0]), largeUrl: address(sizes.at(-1)) };
            }),
          },
        ]),
      ),
    readLimit: async () => drafts().readDraftPhotoLimit(),
    addPhoto: async (...input: Parameters<DraftPhotoServices["addDraftPhoto"]>) => drafts().addDraftPhoto(...input),
    confirmPhotos: async (...input: Parameters<DraftPhotoServices["confirmDraftPhotos"]>) =>
      drafts().confirmDraftPhotos(...input),
  };
}
