import { MarketplaceListingDomainError } from "./listing-error";
import type { MarketplaceListingPhoto } from "./domain";

/** The needed view one photo shows, as the seller said it. */
export type ListingPhotoView = Readonly<{ photoId: string; slotId: string; viewKind: string | null }>;

export type ListingPhotoViewProblem = "photo-view-gone" | "photo-view-taken" | "photo-view-same-picture";

/** One photo of a request can't show what was said. None of the request was saved. */
export class ListingPhotoViewError extends Error {
  public constructor(
    public readonly code: ListingPhotoViewProblem,
    public readonly photoId: string,
  ) {
    super("A listing photo can't be used for the view chosen for it.");
    this.name = "ListingPhotoViewError";
  }
}

/**
 * The views that change something, once the whole request holds: every photo is still on the listing, no two are
 * chosen for one view, and no picture is used for two. A view an earlier photo has already can be given to another,
 * because that photo may be too small or too old.
 */
export function changedPhotoViews(
  active: readonly MarketplaceListingPhoto[],
  views: readonly ListingPhotoView[],
): readonly ListingPhotoView[] {
  const chosen = new Map(views.map((view) => [view.photoId, view.slotId]));
  if (chosen.size === 0 || chosen.size !== views.length)
    throw new MarketplaceListingDomainError("command-rejected", "Say once for each photo what it shows.");
  const taken = new Set<string>();
  return views.filter((view) => {
    const photo = active.find(({ photoId }) => photoId === view.photoId);
    if (!photo) throw new ListingPhotoViewError("photo-view-gone", view.photoId);
    if (taken.has(view.slotId)) throw new ListingPhotoViewError("photo-view-taken", view.photoId);
    taken.add(view.slotId);
    const twice = active.some((other) => {
      const slotId = chosen.get(other.photoId) ?? other.slotId;
      return slotId !== null && slotId !== view.slotId && other.assetSet.sourceHash === photo.assetSet.sourceHash;
    });
    if (twice) throw new ListingPhotoViewError("photo-view-same-picture", view.photoId);
    return photo.slotId !== view.slotId || photo.viewKind !== view.viewKind;
  });
}
