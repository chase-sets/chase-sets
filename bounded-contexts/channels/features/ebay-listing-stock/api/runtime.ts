import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { discoverLegacyListings, postEbayJson, type EbayPost } from "../../ebay-connection/api/legacy-discovery";
import { readEbayMatchState } from "../../ebay-connection/api/listing-matches";
import type { EbayConnectionServices } from "../../ebay-connection/api/runtime";
import { ebayCertificate } from "../../ebay-connection/domain/condition";
import { censusLimits, type CensusLimits, type LegacyProgress } from "../../ebay-connection/domain/legacy-listings";
import { EbayConnectionError } from "../../ebay-connection/domain/oauth";
import { EbaySetupError } from "../../ebay-connection/domain/setup-material";
import {
  reserveListingCensus,
  settleListingCensus,
  spendListingCensusCall,
} from "../../ebay-connection/read-model/listing-census-budget";
import { CensusRefused, failure, naming } from "../../ebay-listing-labels/api/runtime";
import { rememberCardToAdd } from "../../ebay-card-origins/read-model/store";
import { readListedSlabs } from "../../ebay-publication/read-model/new-listings";
import {
  groupSkipped,
  judgeStockListings,
  parseStockCommand,
  shownStockListings,
  slabIdentity,
  slabOptions,
  stockListSeconds,
  stockReadsPerDay,
  type SlabOption,
  type StockChoice,
  type StockGroup,
  type StockRefusal,
} from "../domain/listing-stock";
import {
  claimStockRun,
  failStockRun,
  finishStockList,
  forgetStock,
  postponeStockRun,
  readStockRows,
  readStockRun,
  requestStockList,
  saveStockPicks,
  saveStockProgress,
  settleStockRow,
  startStockReading,
  StockLeaseLost,
  type StockRow,
  type StockRunClaim,
  type StockStage,
} from "../read-model/store";

type Target = Readonly<{ connectionId: string; accountId: string }>;

/** Inventory's side: which certificates it has, and one item with its draft listing per confirmed eBay listing. */
export type ListedSlabPort = Readonly<{
  readKnownSlabs: (
    params: Readonly<{ accountId: string; certificationNumbers: readonly string[] }>,
  ) => Promise<readonly Readonly<{ gradingCompany: string; certificationNumber: string }>[]>;
  /** The item that `addListedSlab` makes of this source. */
  listedSlabItemId: (slab: Readonly<{ accountId: string; source: string }>) => string;
  /** A repeat for the same source answers with the same item. */
  addListedSlab: (
    slab: Readonly<{
      accountId: string;
      source: string;
      catalogItemId: string;
      selectedOptions: readonly SlabOption[];
      certificationNumber: string;
      storageLocationId: string;
      priceUsd: string;
      confirmedAt: Date;
    }>,
    context: EventStoreContext,
  ) => Promise<
    | Readonly<{ outcome: "added"; itemId: string; listingId: string }>
    | Readonly<{ outcome: "refused"; reason: "certificate" | "location" | "card" | "grade" }>
    | Readonly<{ outcome: "refused"; reason: "sold-out"; itemId: string }>
  >;
}>;

export type ListingStockView =
  | Readonly<{ enabled: false }>
  | Readonly<{
      enabled: true;
      /** What the seller does first: allow Chase Sets to read their listings, or run a listing check. */
      needs: "access" | "check" | null;
      /** `expired` is a list too old to add from. */
      stage: StockStage | "expired" | null;
      reason: string | null;
      list: Readonly<{
        proof: string;
        /** Every listing that can be added, also beyond the ones shown. */
        total: number;
        choices: readonly StockChoice[];
        skipped: readonly StockGroup[];
      }> | null;
      /** The storage locations the seller matched to an eBay location. */
      storageLocationIds: readonly string[];
      /** Whether the photos of these listings can come along. */
      photos: boolean;
      /** Confirmed listings that were not added yet. */
      unfinished: number;
      results: readonly Readonly<{
        listingId: string;
        title: string | null;
        certificate: string;
        added: boolean;
        reason: StockRefusal | null;
        /** The item it became, now or before. */
        itemId: string | null;
        draftId: string | null;
      }>[];
    }>;

type RequestPhotos = (
  db: PgQueryable,
  target: Target,
  listingIds: readonly string[],
  wanted: boolean,
  context: EventStoreContext,
) => Promise<void>;

const leaseSeconds = 180;
const readMs = 60_000;
const maximumAttempts = 4;
/** A list that takes longer than this to read is given up. */
const readSeconds = 900;
const forgetMs = 10 * 60_000;
/** One request adds for this long and leaves the rest for the next, so its answer always arrives. */
const addMs = 20_000;

/** Lets a seller turn the graded cards in their eBay listings into inventory, one item and draft listing each. */
export function createEbayListingStock(deps: {
  db: PgTransactionalPool;
  ebayConnection: Pick<EbayConnectionServices, "environment" | "withSellerSetupCredential">;
  /** Off, sellers see nothing of this and eBay is not read for it. */
  enabled: boolean;
  /** Mounted in the API only; the worker reads eBay and never adds stock. */
  slabs?: ListedSlabPort | undefined;
  /** Keeps the seller's word on photos for the cards they confirm; null where photos are off. */
  requestPhotos?: RequestPhotos | null;
  post?: EbayPost;
  censusLimits?: CensusLimits;
  addMs?: number;
}) {
  let forgetFrom = 0;

  async function listingStock(
    target: Target,
    command?: { value: unknown; context: EventStoreContext },
  ): Promise<ListingStockView> {
    const { slabs } = deps;
    if (!deps.enabled || !slabs) {
      if (command) throw new EbayConnectionError("unavailable");
      return { enabled: false };
    }
    const wanted = command ? parseStockCommand(command.value) : null;
    if (command && command.context.audit.forAccountId !== target.accountId)
      throw new EbaySetupError("invalid-selection");
    const before = await deps.ebayConnection.withSellerSetupCredential(target, async (db, envelope) => {
      const { scope, census, setup } = await readEbayMatchState(target, db, envelope.rowId);
      const seen = await readListedSlabs(db, scope.bindingId);
      const storageLocationIds = setup.locationPairs.map(({ storageLocationId }) => storageLocationId);
      const listed = seen && new Set(seen.map(({ certificate }) => ebayCertificate(certificate)));
      const run = await readStockRun(db, target);
      if (wanted && !census) throw new EbaySetupError("read-only");
      if (wanted?.intent === "read") await requestStockList(db, target);
      else if (wanted) {
        if (run?.stage !== "ready" || run.readFor! > stockListSeconds || !listed)
          throw new EbaySetupError("generation-conflict");
        if (wanted.intent === "add") {
          if (wanted.proof !== run.list!.proof) throw new EbaySetupError("generation-conflict");
          if (!storageLocationIds.includes(wanted.storageLocationId) || (wanted.photos && !deps.requestPhotos))
            throw new EbaySetupError("invalid-selection");
          const choices = new Map(run.list!.choices.map((choice) => [choice.key, choice]));
          const picks = wanted.listings.map(({ key, catalogItemId, gradeId }) => {
            const listing = choices.get(key);
            if (!listing?.grades.some(({ optionId }) => optionId === gradeId))
              throw new EbaySetupError("invalid-selection");
            return { listing, catalogItemId, gradeId };
          });
          await saveStockPicks(db, target, wanted.storageLocationId, picks);
          await deps.requestPhotos?.(
            db,
            target,
            picks.map(({ listing }) => listing.listingId),
            wanted.photos,
            command!.context,
          );
        }
      }
      return { census, listed, storageLocationIds };
    });
    if (wanted?.intent === "add" || wanted?.intent === "finish")
      await addWaiting(slabs, target, before.listed!, command!.context);

    const run = await readStockRun(deps.db, target);
    const rows = await readStockRows(deps.db, target);
    const expired = run?.stage === "ready" && run.readFor! > stockListSeconds;
    return {
      enabled: true,
      needs: !before.census ? "access" : !before.listed ? "check" : null,
      stage: expired ? "expired" : (run?.stage ?? null),
      reason: run?.reason ?? null,
      list: run?.stage === "ready" && !expired ? await selectable(slabs, target, run.list!, before.listed, rows) : null,
      storageLocationIds: before.storageLocationIds,
      photos: Boolean(deps.requestPhotos),
      unfinished: rows.filter(({ status }) => status === "waiting").length,
      results: rows
        .filter(({ status }) => status !== "waiting")
        .slice(0, shownStockListings)
        .map(({ listingId, listing, status, reason, itemId, draftId }) => ({
          listingId,
          title: listing.title,
          certificate: listing.certificate,
          added: status === "added",
          reason,
          itemId,
          draftId,
        })),
    };
  }

  /** The listings that can still be added now, whatever was added or checked since they were read. */
  async function selectable(
    slabs: ListedSlabPort,
    target: Target,
    list: NonNullable<Awaited<ReturnType<typeof readStockRun>>>["list"] & {},
    listed: ReadonlySet<string | null> | null,
    rows: readonly StockRow[],
  ) {
    const known = new Set(
      (
        await slabs.readKnownSlabs({
          accountId: target.accountId,
          certificationNumbers: list.choices.map(({ certificate }) => certificate),
        })
      ).map(({ gradingCompany, certificationNumber }) => slabIdentity(gradingCompany, certificationNumber)),
    );
    const taken = new Set(rows.filter(({ status }) => status !== "refused").map(({ listingId }) => listingId));
    const open = list.choices.filter(({ listingId }) => !taken.has(listingId));
    const inInventory = ({ company, certificate }: StockChoice) => known.has(slabIdentity(company, certificate));
    const choices = open.filter((choice) => !inInventory(choice) && listed?.has(choice.certificate));
    const because = (reason: "in-inventory" | "unchecked", left: readonly StockChoice[]) =>
      groupSkipped(left.map(({ title }) => ({ reason, title })));
    return {
      proof: list.proof,
      total: choices.length,
      choices: choices.slice(0, shownStockListings),
      skipped: [
        ...because("in-inventory", open.filter(inInventory)),
        ...because(
          "unchecked",
          open.filter((choice) => !inInventory(choice) && !listed?.has(choice.certificate)),
        ),
        ...list.skipped,
      ],
    };
  }

  /** Each listing stands on its own: its result is kept at once, and one that fails stays waiting for the next try. */
  async function addWaiting(
    slabs: ListedSlabPort,
    target: Target,
    listed: ReadonlySet<string | null>,
    context: EventStoreContext,
  ) {
    const until = Date.now() + (deps.addMs ?? addMs);
    for (const row of await readStockRows(deps.db, target)) {
      if (row.status !== "waiting") continue;
      if (Date.now() >= until) return;
      const { listing } = row;
      const source = ["ebay", deps.ebayConnection.environment, listing.listingId].join(":");
      try {
        const itemId = slabs.listedSlabItemId({ accountId: target.accountId, source });
        if (
          listed.has(listing.certificate) &&
          !(await rememberCardToAdd(deps.db, target, { listingId: row.listingId, itemId }))
        )
          throw new EbaySetupError("generation-conflict");
        const result = listed.has(listing.certificate)
          ? await slabs.addListedSlab(
              {
                accountId: target.accountId,
                source,
                catalogItemId: row.catalogItemId,
                selectedOptions: slabOptions(listing.companyId, row.gradeId),
                certificationNumber: listing.certificate,
                storageLocationId: row.storageLocationId,
                priceUsd: listing.priceUsd,
                confirmedAt: row.askedAt,
              },
              context,
            )
          : ({ outcome: "refused", reason: "unchecked" } as const);
        await settleStockRow(
          deps.db,
          target,
          row.listingId,
          result.outcome === "added"
            ? { itemId: result.itemId, draftId: result.listingId }
            : { reason: result.reason, itemId: "itemId" in result ? result.itemId : null },
        );
      } catch (error) {
        console.warn("[channels] a card from an eBay listing was not added to inventory", {
          connectionId: target.connectionId,
          listingId: row.listingId,
          error: error instanceof Error ? error.name : "unknown",
        });
      }
    }
  }

  /** Reads the list that waits longest. Returns how much was done, so the job asks again until it is none. */
  async function processStockLists(): Promise<number> {
    const { environment } = deps.ebayConnection;
    if (!environment) return 0;
    if (Date.now() >= forgetFrom) {
      await forgetStock(deps.db);
      forgetFrom = Date.now() + forgetMs;
    }
    const claim = deps.enabled ? await claimStockRun(deps.db, environment, leaseSeconds) : null;
    if (!claim) return 0;
    try {
      await read(claim);
    } catch (error) {
      if (!(error instanceof StockLeaseLost)) throw error;
    }
    return 1;
  }

  async function read(claim: StockRunClaim) {
    let { reservation, attempts } = claim;
    const late = claim.askedFor > readSeconds;
    try {
      if (late || attempts > maximumAttempts) throw new EbaySetupError("incomplete");
      const before = await deps.ebayConnection.withSellerSetupCredential(claim, async (db, envelope, material) => {
        const { scope, census } = await readEbayMatchState(claim, db, envelope.rowId);
        if (!census) throw new EbaySetupError("read-only");
        const reserved = reservation ?? (await reserve(db, scope.bindingId));
        if (!reservation) await startStockReading(db, claim, reserved);
        return {
          scope,
          reserved,
          grant: { environment: envelope.environment, accessToken: material.accessToken },
        };
      });
      reservation = before.reserved;
      const resume: { legacy: LegacyProgress; single: string[] } | null = claim.checkpoint
        ? JSON.parse(claim.checkpoint)
        : null;
      const single = new Set(resume?.single);
      const listings = await discoverLegacyListings(
        naming(deps.post ?? postEbayJson, (listingId) => single.add(listingId)),
        before.grant,
        AbortSignal.timeout(readMs),
        {
          ...(resume ? { resume: resume.legacy } : {}),
          save: async (legacy) => {
            // The listings are read from the first page again.
            if (!legacy.page) single.clear();
            await saveStockProgress(deps.db, claim, JSON.stringify({ legacy, single: [...single] }), leaseSeconds);
            attempts = 1;
          },
          spend: () => spendListingCensusCall(deps.db, before.reserved),
        },
      );
      await withPgTransaction(deps.db, async (db) => {
        await finishStockList(db, claim, judgeStockListings(before.scope, listings, single));
        await settleListingCensus(db, before.reserved);
      });
    } catch (error) {
      const reason = failure(error);
      if (!reason) throw error;
      await withPgTransaction(deps.db, async (db) => {
        if (reason === "incomplete" && !late && attempts < maximumAttempts) return postponeStockRun(db, claim, 20);
        await failStockRun(db, claim, reason);
        if (reservation) await settleListingCensus(db, reservation);
      });
    }
  }

  async function reserve(db: PgQueryable, bindingId: string) {
    // These reads have their own small daily number, so they never use up the checks a seller asks for. The calls
    // still count toward what all sellers together may ask of eBay.
    const reserved = await reserveListingCensus(db, "stock:" + bindingId, "review", {
      ...(deps.censusLimits ?? censusLimits),
      sellerChecksPerDay: stockReadsPerDay,
    });
    if ("deferred" in reserved)
      throw new CensusRefused(reserved.deferred === "app-daily" ? "app-daily" : "seller-daily");
    return reserved.reservationId;
  }

  return { listingStock, processStockLists };
}
export type EbayListingStockServices = ReturnType<typeof createEbayListingStock>;
