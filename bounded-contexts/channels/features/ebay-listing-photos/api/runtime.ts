import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EbayPost } from "../../ebay-connection/api/legacy-discovery";
import { readEbayMatchState } from "../../ebay-connection/api/listing-matches";
import { failed } from "../../ebay-connection/api/provider-answers";
import type { EbayConnectionServices } from "../../ebay-connection/api/runtime";
import { censusLimits, type CensusLimits } from "../../ebay-connection/domain/legacy-listings";
import { EbayConnectionError } from "../../ebay-connection/domain/oauth";
import { EbaySetupError } from "../../ebay-connection/domain/setup-material";
import {
  reserveListingCensus,
  settleListingCensus,
  spendListingCensusCall,
} from "../../ebay-connection/read-model/listing-census-budget";
import { CensusRefused, failure } from "../../ebay-listing-labels/api/runtime";
import { slabIdentity, stockListSeconds } from "../../ebay-listing-stock/domain/listing-stock";
import { readStockRows, readStockRun } from "../../ebay-listing-stock/read-model/store";
import {
  maximumPhotoCards,
  parsePhotoCommand,
  photoReadsPerDay,
  pictureSource,
  type BroughtPhoto,
  type MissedPhoto,
  type PhotoFailure,
} from "../domain/listing-photos";
import {
  claimPhotos,
  contextOf,
  failPhotos,
  finishPhotos,
  forgetPhotos,
  keepPhotoLease,
  PhotoLeaseLost,
  postponePhotos,
  readPhotoRows,
  requestPhotos,
  saveBroughtPhotos,
  type PhotoClaim,
} from "../read-model/store";
import { readSlabDrafts, type SlabDraft } from "../read-model/slab-drafts";
import { fetchPicture, readListingPhotos, type PictureAnswer } from "./pictures";

type Target = Readonly<{ connectionId: string; accountId: string }>;

export type DraftPhotosView = Readonly<{
  /** It was never on sale, so photos can still come in and be named. */
  open: boolean;
  room: number;
  confirmed: boolean;
  photos: readonly Readonly<{ photoId: string; side: string | null; url: string | null; largeUrl: string | null }>[];
}>;

type DraftSlab = Readonly<{ gradingCompany: string; certificationNumber: string | null }> | null;

/** Marketplace's side: a seller's draft listings and the photos in them. */
export type DraftPhotoPort = Readonly<{
  readDrafts: (
    params: Readonly<{ accountId: string; listingIds: readonly string[] }>,
  ) => Promise<ReadonlyMap<string, DraftPhotosView>>;
  /** The most bytes one photo may have. */
  readLimit: () => Promise<number>;
  /** Stores a photo as an upload is stored. One the draft already has is not added again. */
  addPhoto: (
    photo: Readonly<{
      accountId: string;
      listingId: string;
      body: Uint8Array;
      contentType: string;
      /** Asked of the draft's slab as it is when the photo is stored, which can be newer than what Channels knows. */
      isCard?: (slab: DraftSlab) => boolean;
    }>,
    context: EventStoreContext,
  ) => Promise<
    | Readonly<{ outcome: "added" | "known"; photoId: string }>
    | Readonly<{ outcome: "closed" | "other-card" | "full" | "too-large" | "unreadable" }>
  >;
  confirmPhotos: (
    params: Readonly<{ accountId: string; listingId: string; front: string; back: string }>,
    context: EventStoreContext,
  ) => Promise<Readonly<{ outcome: "confirmed" | "closed" | "changed" }>>;
}>;

export type ListingPhotosView =
  | Readonly<{ enabled: false }>
  | Readonly<{
      enabled: true;
      /** The cards of this page, the ones added last first. */
      cards: readonly Readonly<{
        listingId: string;
        title: string | null;
        certificate: string;
        draftId: string;
        /** It was found in the seller's last list, which is too old to ask for photos from. */
        listOld: boolean;
        /** `none` when the photos were never asked for. */
        status: "none" | "waiting" | "done" | "failed";
        reason: PhotoFailure | null;
        missed: readonly MissedPhoto[];
        /** How many photos on eBay did not fit. */
        leftOut: number;
        /** Null when the draft is gone. */
        draft: DraftPhotosView | null;
      }>[];
      total: number;
      page: number;
      pages: number;
      /** Listings whose sides were not saved, because their photos or draft changed after the seller saw them. */
      unsaved: readonly string[];
    }>;

const leaseSeconds = 180;
const readMs = 30_000;
/** How long a card waits after each try that did not work. After the last one it is given up. */
const waits = [60, 300, 1200] as const;
const forgetMs = 10 * 60_000;

/** Brings the photos of a seller's own eBay listings into the draft listings of the same cards. */
export function createEbayListingPhotos(deps: {
  db: PgTransactionalPool;
  ebayConnection: Pick<EbayConnectionServices, "environment" | "withSellerSetupCredential">;
  /** Off, sellers see nothing of this and no photo is read. */
  enabled: boolean;
  drafts?: DraftPhotoPort | undefined;
  post?: EbayPost;
  fetchPicture?: (address: URL, maximumBytes: number) => Promise<PictureAnswer>;
  censusLimits?: CensusLimits;
}) {
  const enabled = deps.enabled && Boolean(deps.drafts);
  let forgetFrom = 0;

  async function listingPhotos(
    target: Target,
    wantedPage = 1,
    command?: { value: unknown; context: EventStoreContext },
  ): Promise<ListingPhotosView> {
    const { drafts } = deps;
    if (!enabled || !drafts) {
      if (command) throw new EbayConnectionError("unavailable");
      return { enabled: false };
    }
    const unsaved: string[] = [];
    if (command) {
      const wanted = parsePhotoCommand(command.value);
      const { context } = command;
      if (context.audit.forAccountId !== target.accountId) throw new EbaySetupError("invalid-selection");
      if (wanted.intent === "bring")
        await deps.ebayConnection.withSellerSetupCredential(target, async (db, envelope) => {
          const { census } = await readEbayMatchState(target, db, envelope.rowId);
          if (!census) throw new EbaySetupError("read-only");
          const { cards } = await matchedCards(db, target);
          const fresh = cards.filter(({ listOld }) => !listOld);
          if (!(await requestPhotos(db, target, wanted.listingIds, fresh, context)))
            throw new EbaySetupError("invalid-selection");
        });
      else {
        const cards = new Map((await addedCards(target)).map((card) => [card.listingId, card.draftId]));
        if (wanted.cards.some(({ listingId }) => !cards.has(listingId))) throw new EbaySetupError("invalid-selection");
        for (const { listingId, front, back } of wanted.cards) {
          const { outcome } = await drafts.confirmPhotos(
            { accountId: target.accountId, listingId: cards.get(listingId)!, front, back },
            context,
          );
          if (outcome !== "confirmed") unsaved.push(listingId);
        }
      }
    }
    const added = await addedCards(target);
    const pages = Math.max(1, Math.ceil(added.length / maximumPhotoCards));
    const page = Math.min(Math.max(1, wantedPage), pages);
    const shown = added.slice((page - 1) * maximumPhotoCards, page * maximumPhotoCards);
    const rows = await readPhotoRows(
      deps.db,
      target,
      shown.map(({ listingId }) => listingId),
    );
    const listings = await drafts.readDrafts({
      accountId: target.accountId,
      listingIds: shown.map(({ draftId }) => draftId),
    });
    return {
      enabled: true,
      cards: shown.map(({ listingId, title, certificate, draftId, listOld, matched }) => {
        const known = rows.get(listingId);
        // What was asked for another draft of the same card says nothing about this one.
        const row = known?.draftId === (matched ? draftId : null) ? known : undefined;
        return {
          listingId,
          title,
          certificate,
          draftId,
          listOld,
          status: row?.status ?? "none",
          reason: row?.reason ?? null,
          missed: row?.missed ?? [],
          leftOut: row?.leftOut ?? 0,
          draft: listings.get(draftId) ?? null,
        };
      }),
      total: added.length,
      page,
      pages,
      unsaved,
    };
  }

  /** Cards added one at a time first, then those from the list. */
  async function addedCards(target: Target) {
    const { cards, rows } = await matchedCards(deps.db, target);
    const shown = new Set(cards.map(({ listingId }) => listingId));
    return [
      ...cards.map((card) => ({ ...card, matched: true })),
      ...rows.flatMap(({ listingId, listing: { title, certificate }, status, draftId }) =>
        status === "added" && draftId && !shown.has(listingId)
          ? [{ listingId, title, certificate, draftId, listOld: false, matched: false }]
          : [],
      ),
    ];
  }

  async function matchedCards(db: PgQueryable, target: Target) {
    const run = await readStockRun(db, target);
    const rows = await readStockRows(db, target);
    const old = (run?.readFor ?? 0) > stockListSeconds;
    const cards = await readSlabDrafts(db, target.accountId, run?.list?.choices ?? [], rows);
    return { cards: cards.map((card) => ({ ...card, listOld: old && !card.again })), rows };
  }

  /** Brings in photos for the seller who waits longest. Returns how much was done, so the job asks again until it is none. */
  async function processListingPhotos(): Promise<number> {
    const { environment } = deps.ebayConnection;
    if (!environment) return 0;
    if (Date.now() >= forgetFrom) {
      await forgetPhotos(deps.db);
      forgetFrom = Date.now() + forgetMs;
    }
    const claims = enabled ? await claimPhotos(deps.db, environment, leaseSeconds) : [];
    if (!claims.length) return 0;
    try {
      // Drafts first: Marketplace makes a card's draft a little after the card, and eBay is asked only for the photos of
      // drafts that can take them.
      const { accountId } = claims[0]!;
      const drafts = await deps.drafts!.readDrafts({ accountId, listingIds: claims.map(({ draftId }) => draftId) });
      // A draft found by its slab must still be the only one, however old the list is by now.
      const matched = claims.some((claim) => claim.matched) ? (await matchedCards(deps.db, claims[0]!)).cards : [];
      const slabOf = ({ listingId, draftId }: PhotoClaim) =>
        matched.find((card) => card.listingId === listingId && card.draftId === draftId);
      const ready = claims.filter((claim) => drafts.get(claim.draftId)?.open && (!claim.matched || slabOf(claim)));
      await each(
        claims.filter((claim) => !ready.includes(claim)),
        (claim) => giveUp(claim, drafts.get(claim.draftId)?.open === false ? "closed" : "no-draft"),
      );
      const listed = ready.length ? await readListed(ready) : null;
      if (listed instanceof Error) await each(ready, (claim) => giveUp(claim, failure(listed) ?? "incomplete"));
      else if (listed)
        await each(ready, (claim) =>
          bring(claim, drafts.get(claim.draftId)!, listed.get(claim.listingId), slabOf(claim)),
        );
    } catch (error) {
      if (!(error instanceof PhotoLeaseLost)) throw error;
    }
    return claims.length;
  }

  /** One card that fails waits for its next try and does not stop the others. */
  async function each(claims: readonly PhotoClaim[], work: (claim: PhotoClaim) => Promise<void>) {
    for (const claim of claims)
      try {
        // A worker that stopped while it held the card used up a try as well.
        if (claim.attempts > waits.length + 1) await failPhotos(deps.db, claim, "incomplete");
        else await work(claim);
      } catch (error) {
        if (error instanceof PhotoLeaseLost) throw error;
        console.warn("[channels] the photos of an eBay listing were not brought in", {
          connectionId: claim.connectionId,
          listingId: claim.listingId,
          ...failed(error),
        });
        await giveUp(claim, "incomplete");
      }
  }

  /** What a later try may find better is tried again, with longer waits. */
  async function giveUp(claim: PhotoClaim, reason: PhotoFailure) {
    const wait = reason === "incomplete" || reason === "no-draft" ? waits[claim.attempts - 1] : undefined;
    await (wait ? postponePhotos(deps.db, claim, wait) : failPhotos(deps.db, claim, reason));
  }

  /** The photos of every claimed listing in one read, or the error that says why eBay could not be asked. */
  async function readListed(claims: readonly PhotoClaim[]): Promise<ReadonlyMap<string, readonly URL[]> | Error> {
    const [first] = claims as [PhotoClaim, ...PhotoClaim[]];
    let reservation: string | null = null;
    try {
      const { grant, reserved } = await deps.ebayConnection.withSellerSetupCredential(
        first,
        async (db, envelope, material) => {
          const { scope, census } = await readEbayMatchState(first, db, envelope.rowId);
          if (!census) throw new EbaySetupError("read-only");
          // These reads have their own small daily number and still count toward what all sellers may ask of eBay.
          const budget = await reserveListingCensus(db, "photos:" + scope.bindingId, "review", {
            ...(deps.censusLimits ?? censusLimits),
            sellerChecksPerDay: photoReadsPerDay,
            callsPerCheck: 1,
          });
          if ("deferred" in budget)
            throw new CensusRefused(budget.deferred === "app-daily" ? "app-daily" : "seller-daily");
          return {
            grant: { environment: envelope.environment, accessToken: material.accessToken },
            reserved: budget.reservationId,
          };
        },
      );
      reservation = reserved;
      await spendListingCensusCall(deps.db, reserved);
      return await readListingPhotos(
        deps.post,
        grant,
        claims.map(({ listingId }) => listingId),
        AbortSignal.timeout(readMs),
      );
    } catch (error) {
      if (!(error instanceof Error) || !failure(error)) throw error;
      console.warn("[channels] the photos of a seller's eBay listings could not be read", {
        connectionId: first.connectionId,
        ...failed(error),
        ...("part" in error && "found" in error ? { part: error.part, found: error.found } : {}),
      });
      return error;
    } finally {
      if (reservation) await settleListingCensus(deps.db, reservation);
    }
  }

  async function bring(
    claim: PhotoClaim,
    draft: DraftPhotosView,
    addresses: readonly URL[] | undefined,
    slab: Pick<SlabDraft, "company" | "certificate"> | undefined,
  ) {
    const drafts = deps.drafts!;
    const { accountId, draftId } = claim;
    if (!addresses) return giveUp(claim, "not-listed");
    if (!addresses.length) return giveUp(claim, "no-photos");
    // A photo the seller has since removed from the draft can come again, because they asked again.
    const brought: BroughtPhoto[] = claim.brought.filter(({ photoId }) =>
      draft.photos.some((photo) => photo.photoId === photoId),
    );
    const here = new Set(brought.map(({ source }) => source));
    const wanted = addresses
      .map((address, index) => ({ address, position: index + 1, source: pictureSource(address) }))
      .filter(({ source }) => !here.has(source) && here.add(source));
    const missed: MissedPhoto[] = [];
    const limit = await drafts.readLimit();
    const context = contextOf(accountId, claim.authority);
    const isCard =
      slab &&
      ((card: DraftSlab) =>
        Boolean(card?.certificationNumber) &&
        slabIdentity(card!.gradingCompany, card!.certificationNumber!) ===
          slabIdentity(slab.company, slab.certificate));
    let { room } = draft;
    let leftOut = 0;
    for (const { address, position, source } of wanted) {
      await keepPhotoLease(deps.db, claim, leaseSeconds);
      if (room <= 0) {
        leftOut++;
        continue;
      }
      const picture = await (deps.fetchPicture ?? fetchPicture)(address, limit);
      if (typeof picture === "string") {
        missed.push({ position, reason: picture === "busy" ? "unavailable" : picture });
        continue;
      }
      const result = await drafts.addPhoto(
        { accountId, listingId: draftId, ...picture, ...(isCard ? { isCard } : {}) },
        context,
      );
      if ("photoId" in result) {
        if (result.outcome === "added") room--;
        brought.push({ source, position, photoId: result.photoId });
        await saveBroughtPhotos(deps.db, claim, brought);
      } else if (result.outcome === "closed") return giveUp(claim, "closed");
      // The seller changed the number, so this is no longer the draft of that eBay listing.
      else if (result.outcome === "other-card") return giveUp(claim, "no-draft");
      else if (result.outcome === "full") {
        room = 0;
        leftOut++;
      } else missed.push({ position, reason: result.outcome });
    }
    // eBay's picture server was busy for one of them, which a later try may find better.
    const wait = missed.some(({ reason }) => reason === "unavailable") ? waits[claim.attempts - 1] : undefined;
    await (wait ? postponePhotos(deps.db, claim, wait) : finishPhotos(deps.db, claim, missed, leftOut));
  }

  return { enabled, listingPhotos, processListingPhotos };
}
export type EbayListingPhotoServices = ReturnType<typeof createEbayListingPhotos>;
