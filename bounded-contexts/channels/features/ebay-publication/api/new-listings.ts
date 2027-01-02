import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable, PgTransactionalPool, PostgresEventStore } from "@chase-sets/event-core-postgres";
import { isDamagedCredential, type ChannelCredentialEnvelope } from "../../credentials/domain/contracts";
import { recordEbayLink, readEbayMatchState } from "../../ebay-connection/api/listing-matches";
import type { EbayConnectionServices } from "../../ebay-connection/api/runtime";
import type { EbayGrant } from "../../ebay-connection/domain/configuration";
import type { Assignment, Scan } from "../../ebay-connection/domain/listing-matches";
import { EbayConnectionError } from "../../ebay-connection/domain/oauth";
import { EbaySetupError } from "../../ebay-connection/domain/setup-material";
import { ebaySku, ebayVariation } from "../../ebay-connection/domain/sku";
import { readSetupProblems } from "../../ebay-connection/read-model/setup-problems";
import { startEbayListingSales } from "../../ebay-orders/read-model/store";
import type { ChannelStockAllocationBufferPolicyValue } from "../../listing-composition/domain/allocation";
import { deriveChannelListingId } from "../../listing-composition/domain/canonical";
import { readSettings } from "../../listing-composition/read-model/queries";
import type { OutboundSyncRuntimeDependencies } from "../../outbound-sync/domain/contracts";
import {
  judgeNewEbayListing,
  missingPhotos,
  newListingProblems,
  type ListedSlab,
  type NewListingFacts,
  type NewListingJudgement,
  type NewListingProblem,
  type NewListingScope,
  type OwnPhoto,
} from "../domain/new-listing";
import {
  awaitSetup,
  claimNewListings,
  countListingsWithoutPhoto,
  dropNewListing,
  postponeConnection,
  postponeNewListing,
  readListedSlabs,
  readListingCheckState,
  readNewListingFacts,
  readNewListingRows,
  refuseNewListing,
  rememberEbaySkus,
  requestNewListings,
  startPublishing,
  type NewListingClaim,
  type NewListingRefusal,
} from "../read-model/new-listings";
import { EbayPublicationRefusal, publishEbayOffer, readEbaySkuOffers, saveEbayDraft } from "./provider";

type Target = Readonly<{ connectionId: string; accountId: string }>;

/** The public photos of a seller's active listings, best first. Listings without any are left out. */
export type SellerListingPhotos = (accountId: string) => Promise<ReadonlyMap<string, readonly OwnPhoto[]>>;

/** What the seller has to do before anything can be listed. */
export type NewListingNeed = "access" | "checking" | "matches" | "review" | "settings" | "setup";

export type NewListingItem = Readonly<{
  listingId: string;
  inventoryItemId: string;
  title: string;
  subtitle: string | null;
  priceMinor: number | null;
  quantity: number | null;
  /** The eBay listing this same slab was in at the seller's last check. */
  onEbay: ListedSlab | null;
}>;
type Group<Item = NewListingItem> = Readonly<{ count: number; items: readonly Item[] }>;
export type NewListingsView = Readonly<{
  needs: NewListingNeed | null;
  ready: Group;
  waiting: Group;
  refused: Group<NewListingItem & Readonly<{ reason: NewListingRefusal; message: string | null }>>;
  problems: readonly (Group & Readonly<{ problem: NewListingProblem }>)[];
  withoutPhoto: number;
}>;

const shownItems = 100;
const nothing = { count: 0, items: [] };
/** Tries before the seller is told eBay does not answer, a little over four hours in. */
const maximumAttempts = 12;
/** How often a listing that waits for a working eBay setup is looked at. */
const setupWaitSeconds = 600;
const parallelListings = 5;
/** New listings start for this long, so what eBay has is recorded well inside the lease. */
const startForMs = 45_000;

type Wanted = "ready" | "refused" | readonly string[];

function parseWanted(value: unknown): Wanted {
  const listings =
    value && typeof value === "object" && Object.keys(value).length === 1 && Reflect.get(value, "listings");
  if (listings === "ready" || listings === "refused") return listings;
  if (
    !Array.isArray(listings) ||
    !listings.length ||
    listings.length > shownItems ||
    !listings.every((id) => typeof id === "string" && id.length > 0 && id.length <= 128)
  )
    throw new EbaySetupError("invalid-selection");
  return listings;
}

type Work = Readonly<{ inventoryItemId: string; judgement: NewListingJudgement }>;

type Sent = Readonly<{
  listingId: string;
  inventoryItemId: string;
  offerId: string;
  externalListingId: string;
  publishingAt: Date;
  context: EventStoreContext;
}>;

/** Lists on eBay what a seller has here and eBay does not, once the seller asks for it. */
export function createEbayNewListings(deps: {
  db: PgTransactionalPool;
  eventStore: PostgresEventStore;
  ebayConnection: Pick<EbayConnectionServices, "environment" | "withSellerSetupCredential">;
  readHold: OutboundSyncRuntimeDependencies["readAdditionalOutboundHold"];
  resolveBuffer: (db: PgQueryable) => Promise<ChannelStockAllocationBufferPolicyValue>;
  readPhotos?: SellerListingPhotos;
  transport?: typeof fetch;
}) {
  const transport: typeof fetch = (...request) => (deps.transport ?? globalThis.fetch)(...request);

  async function readState(target: Target, db: PgQueryable, envelope: ChannelCredentialEnvelope) {
    const state = await readEbayMatchState(target, db, envelope.rowId);
    const check = await readListingCheckState(db, state.scope.bindingId);
    const last = state.head?.payload;
    // Links are only ever added to a finished check of the setup in use now.
    const scan =
      last?.connectionId === target.connectionId &&
      last.setupGeneration === state.scope.setupGeneration &&
      (check === null || check === "complete")
        ? last
        : null;
    const settings = await readSettings(db, target.connectionId);
    const listed = await readListedSlabs(db, state.scope.bindingId);
    const missing: NewListingNeed | null = !state.scope.writable
      ? "access"
      : check === "checking"
        ? "checking"
        : !scan || !listed
          ? "matches"
          : scan.unidentified
            ? "review"
            : scan.legacy !== "complete"
              ? "matches"
              : !settings
                ? "settings"
                : null;
    const setupProblems = await readSetupProblems(db, target, state.scope.setupGeneration);
    // A listing that may already be up still has to be looked for, so a broken setup keeps its scope.
    const needs: NewListingNeed | null =
      missing ?? (setupProblems.some(({ item }) => item !== "location") ? "setup" : null);
    const listing: NewListingScope | null =
      missing === null
        ? {
            connection: {
              ...target,
              providerKey: "ebay",
              environment: envelope.environment,
              connectionStatus: "active",
              publicationScopeState: { kind: "current" },
            },
            settings: settings!,
            setup: state.setup,
            setupProblems,
            scan: scan!,
            listed: listed!,
          }
        : null;
    return { ...state, scan, needs, listing };
  }

  async function newListings(
    target: Target,
    command?: { value: unknown; context: EventStoreContext },
  ): Promise<NewListingsView> {
    const wanted = command ? parseWanted(command.value) : null;
    if (command && command.context.audit.forAccountId !== target.accountId)
      throw new EbaySetupError("invalid-selection");
    // Another context's data, read before this one holds a connection.
    const photos = (await deps.readPhotos?.(target.accountId)) ?? new Map<string, readonly OwnPhoto[]>();
    return deps.ebayConnection.withSellerSetupCredential(target, async (db, envelope) => {
      const { needs, listing } = await readState(target, db, envelope);
      if (!listing || needs) {
        if (wanted) throw new EbaySetupError(needs === "access" ? "read-only" : "generation-conflict");
        // What the seller asked for stays asked for, whatever has to happen first.
        const asked = (await readNewListingRows(db, target)).filter((row) => row.waiting);
        const facts = await readNewListingFacts(
          db,
          target,
          asked.map((row) => row.listingId),
          await deps.resolveBuffer(db),
        );
        const waiting = group(facts.map((fact) => present(fact, { kind: "unavailable" })));
        return { needs, ready: nothing, waiting, refused: nothing, problems: [], withoutPhoto: 0 };
      }
      let rows = new Map((await readNewListingRows(db, target)).map((row) => [row.listingId, row]));
      const facts = await readNewListingFacts(
        db,
        target,
        [...new Set([...photos.keys(), ...rows.keys()])],
        await deps.resolveBuffer(db),
      );
      const judged = facts.map((fact) => {
        const { listingId } = fact.listing;
        const own = photos.get(listingId);
        const judged: NewListingJudgement = own ? judgeNewEbayListing(listing, fact) : { kind: "unavailable" };
        const judgement: NewListingJudgement =
          judged.kind === "ready" && missingPhotos(fact, own!).length
            ? { kind: "problem", problem: "photos" }
            : judged;
        return { listingId, item: present(fact, judgement), judgement };
      });
      const ready = judged.filter(({ judgement }) => judgement.kind === "ready");
      if (wanted) {
        const asked = ready.filter(({ listingId }) => {
          const row = rows.get(listingId);
          if (typeof wanted !== "string") return wanted.includes(listingId);
          return wanted === "ready" ? !row : row?.waiting === false;
        });
        if (!asked.length) throw new EbaySetupError("generation-conflict");
        const { tenantId, audit } = command!.context;
        await requestNewListings(
          db,
          target,
          asked.map(({ listingId }) => ({ listingId, photos: photos.get(listingId)!.map(({ url }) => url) })),
          { tenantId, audit },
        );
        rows = new Map((await readNewListingRows(db, target)).map((row) => [row.listingId, row]));
      }
      const waiting = judged.filter(({ listingId }) => rows.get(listingId)?.waiting);
      const settled = judged.filter(({ listingId }) => !rows.get(listingId)?.waiting);
      return {
        needs,
        ready: group(ready.filter(({ listingId }) => !rows.has(listingId)).map(({ item }) => item)),
        waiting: group(waiting.filter(({ judgement }) => !needsSetup(judgement)).map(({ item }) => item)),
        refused: group(
          settled.flatMap(({ listingId, item, judgement }) => {
            const row = rows.get(listingId);
            return row?.reason && judgement.kind === "ready"
              ? [{ ...item, reason: row.reason, message: row.message }]
              : [];
          }),
        ),
        problems: newListingProblems.flatMap((problem) => {
          // One the seller already asked for waits for its location too, so it is named there.
          const items = (problem === "setup" ? judged : settled).flatMap(({ item, judgement }) =>
            judgement.kind === "problem" && judgement.problem === problem ? [item] : [],
          );
          return items.length ? [{ problem, ...group(items) }] : [];
        }),
        withoutPhoto: await countListingsWithoutPhoto(
          db,
          target,
          [...photos.keys()],
          listing.scan.assigned.map((link) => link.inventoryItemId),
        ),
      };
    });
  }

  /** What these listings should say on eBay right now, or nothing while eBay may not be changed. */
  async function readWork(
    claim: NewListingClaim,
    listingIds: readonly string[],
    db: PgQueryable,
    envelope: ChannelCredentialEnvelope,
  ): Promise<ReadonlyMap<string, Work> | null> {
    const { listing } = await readState(claim, db, envelope);
    const hold = await deps.readHold(
      {
        connectionId: claim.connectionId,
        providerIdentity: { providerKey: "ebay", environment: envelope.environment },
      },
      db,
    );
    if (!listing || hold.held) return null;
    const facts = await readNewListingFacts(db, claim, listingIds, await deps.resolveBuffer(db));
    return new Map(
      facts.map((fact) => [
        fact.listing.listingId,
        { inventoryItemId: fact.inventoryItemId, judgement: judgeNewEbayListing(listing, fact) },
      ]),
    );
  }

  /** Sends one seller's waiting listings to eBay. Returns how many were looked at. */
  async function processNewListings(): Promise<number> {
    const { environment } = deps.ebayConnection;
    if (!environment) return 0;
    const claim = await claimNewListings(deps.db, environment, { rows: 100, leaseSeconds: 300 });
    if (!claim) return 0;
    const work = await deps.ebayConnection
      .withSellerSetupCredential(claim, async (db, envelope, material) => {
        const facts = await readWork(
          claim,
          claim.listings.map(({ listingId }) => listingId),
          db,
          envelope,
        );
        return facts && { grant: { environment: envelope.environment, accessToken: material.accessToken }, facts };
      })
      .catch(unusable);
    if (!work) {
      await postponeConnection(deps.db, claim, 120);
      return claim.listings.length;
    }

    const sent: Sent[] = [];
    const started = new Set<string>();
    const startUntil = Date.now() + startForMs;
    const waiting = claim.listings.values();
    const lanes = await Promise.allSettled(
      Array.from({ length: parallelListings }, async () => {
        for (const listing of waiting) {
          const fact = work.facts.get(listing.listingId);
          if (!fact) await dropNewListing(deps.db, claim, listing.listingId);
          // One copy has one SKU on eBay, so a second listing of it waits for the first.
          else if (Date.now() > startUntil || started.has(fact.inventoryItemId))
            await postponeNewListing(deps.db, claim, listing.listingId, 0, true);
          else {
            started.add(fact.inventoryItemId);
            const offer = await send(claim, listing, work.grant, fact);
            if (offer) sent.push(offer);
          }
        }
      }),
    );
    if (sent.length) await record(claim, sent);
    const failed = lanes.find((lane) => lane.status === "rejected");
    if (failed) throw failed.reason;
    return claim.listings.length;
  }

  async function send(
    claim: NewListingClaim,
    row: NewListingClaim["listings"][number],
    grant: EbayGrant,
    work: Work,
  ): Promise<Sent | null> {
    const { listingId, context } = row;
    const { inventoryItemId, judgement } = work;
    const refuse = (reason: NewListingRefusal, message: string | null = null) =>
      refuseNewListing(deps.db, claim, listingId, { reason, message });
    // eBay may have published the listing without its answer arriving.
    let unknown = row.publishingAt !== null;
    // The seller asked for it and only their eBay setup is in the way, so it stays asked for.
    const waitForSetup = () => awaitSetup(deps.db, claim, listingId, setupWaitSeconds);
    if (!unknown && needsSetup(judgement)) {
      await waitForSetup();
      return null;
    }
    // Until the last try, such a listing may be up without eBay showing it to us yet.
    const unsettled = unknown && row.attempts < maximumAttempts;
    try {
      const offers = await readEbaySkuOffers(transport, grant, ebaySku(inventoryItemId));
      const live = offers.filter((offer) => offer.published);
      if (live.length) {
        const [offer] = live;
        if (live.length === 1 && row.publishingAt && offer!.managedKind && offer!.listingId)
          return {
            listingId,
            inventoryItemId,
            offerId: offer!.offerId,
            externalListingId: offer!.listingId,
            publishingAt: row.publishingAt,
            context,
          };
        await refuse("already-listed");
        return null;
      }
      // Forgetting it, or making another offer, could leave a listing nobody keeps up to date.
      if (unsettled && (judgement.kind !== "ready" || !offers.some((offer) => offer.managedKind)))
        throw new EbayPublicationRefusal("provider-unavailable");
      unknown = false;
      if (judgement.kind !== "ready") {
        // The seller sees why on the same page, or nothing when it sold meanwhile.
        if (needsSetup(judgement)) await waitForSetup();
        else await dropNewListing(deps.db, claim, listingId);
        return null;
      }
      if (row.attempts > maximumAttempts) {
        await refuse("unanswered");
        return null;
      }
      const offerId = await saveEbayDraft(
        transport,
        grant,
        judgement.listing,
        row.photos,
        offers.find((offer) => offer.managedKind)?.offerId ?? null,
      );
      // The card may have sold, changed price or been matched since it was read.
      const publishingAt = await deps.ebayConnection
        .withSellerSetupCredential(claim, async (db, envelope) => {
          const now = (await readWork(claim, [listingId], db, envelope))?.get(listingId);
          return isDeepStrictEqual(now, work) ? startPublishing(db, claim, listingId) : null;
        })
        .catch(unusable);
      if (!publishingAt) {
        // Looked at again from the start, which also settles why it changed.
        await postponeNewListing(deps.db, claim, listingId, 0);
        return null;
      }
      unknown = true;
      const externalListingId = await publishEbayOffer(transport, grant, offerId);
      return { listingId, inventoryItemId, offerId, externalListingId, publishingAt, context };
    } catch (error) {
      if (!(error instanceof EbayPublicationRefusal)) throw error;
      const refused = error.code !== "provider-unavailable" && error.code !== "rate-limited";
      if (refused && !unsettled) await refuse("refused", error.detail);
      else if (!unknown && row.attempts >= maximumAttempts) await refuse("unanswered");
      else await postponeNewListing(deps.db, claim, listingId, Math.min(30 * 2 ** row.attempts, 1800));
      return null;
    }
  }

  /** Makes the new eBay listings ones Chase Sets keeps up to date and counts sales of. */
  async function record(claim: NewListingClaim, sent: readonly Sent[]) {
    const recorded = await deps.ebayConnection
      .withSellerSetupCredential(claim, async (db, envelope) => {
        const { scope, scan, streamId, head } = await readState(claim, db, envelope);
        // Also while a check runs, which would otherwise finish on links it has not seen.
        if (!scan) return false;
        const now = new Date().toISOString();
        const added: Assignment[] = [];
        for (const { listingId, inventoryItemId, offerId, externalListingId, publishingAt, context } of sent) {
          const link = {
            connectionId: claim.connectionId,
            bindingId: scope.bindingId,
            channelListingId: deriveChannelListingId(claim.connectionId, listingId),
            listingId,
            inventoryItemId,
            externalListingId,
            externalOfferId: offerId,
            variation: ebayVariation(ebaySku(inventoryItemId)),
          };
          const known = scan.assigned.find(
            (assigned) => assigned.inventoryItemId === inventoryItemId || assigned.listingId === listingId,
          );
          const same = known?.externalOfferId === offerId && known.listingId === listingId;
          if (!(same && known.managed && known.connectionId === claim.connectionId)) {
            const linked =
              (!known || same) &&
              (await recordEbayLink(deps.eventStore, db, context, link, false).then(
                () => true,
                (error: unknown) => {
                  if (error instanceof EbaySetupError) return false;
                  throw error;
                },
              ));
            if (!linked) {
              await refuseNewListing(db, claim, listingId, { reason: "already-listed", message: null });
              continue;
            }
            await startEbayListingSales(
              db,
              {
                ...link,
                accountId: claim.accountId,
                countedFrom: publishingAt,
                salesFrom: publishingAt,
                soldBefore: 0,
              },
              now,
            );
            added.push({ ...link, managed: true });
          }
          await dropNewListing(db, claim, listingId);
        }
        if (!added.length) return true;
        const offers = new Set(added.map((link) => link.externalOfferId));
        const payload: Scan = {
          ...scan,
          assigned: [...scan.assigned.filter((link) => !offers.has(link.externalOfferId)), ...added],
          // What the seller last reviewed no longer describes eBay, so an answer to it is refused.
          proof: createHash("sha256")
            .update(JSON.stringify([scan.proof, [...offers]]))
            .digest("hex"),
        };
        await deps.eventStore.appendToStreamInTransaction(db, {
          streamId,
          expectedVersion: Number(head!.stream_version),
          context: sent[0]!.context,
          wakeSourceContextName: "channels",
          events: [{ eventType: "channels.ebay-listing-scan.completed", payload }],
        });
        await rememberEbaySkus(
          db,
          scope.bindingId,
          Object.fromEntries(added.map((link) => [link.variation, ebaySku(link.inventoryItemId)])),
        );
        return true;
      })
      .catch(unusable);
    if (!recorded) for (const { listingId } of sent) await postponeNewListing(deps.db, claim, listingId, 60, true);
  }

  return { newListings, processNewListings };
}
export type EbayNewListingServices = ReturnType<typeof createEbayNewListings>;

function needsSetup(judgement: NewListingJudgement) {
  return judgement.kind === "problem" && judgement.problem === "setup";
}

/** The seller's eBay access or setup cannot be used right now, which a later try may find fixed. */
function unusable(error: unknown): null {
  if (error instanceof EbaySetupError || error instanceof EbayConnectionError || isDamagedCredential(error))
    return null;
  throw error;
}

function present({ listing, inventoryItemId }: NewListingFacts, judgement: NewListingJudgement): NewListingItem {
  const { itemTitle, itemSubtitle } = listing.identity;
  const ready = judgement.kind === "ready" ? judgement.listing : null;
  return {
    listingId: listing.listingId,
    inventoryItemId,
    title: itemTitle.kind === "present" ? itemTitle.value : listing.listingId,
    subtitle: itemSubtitle.kind === "present" ? itemSubtitle.value : null,
    priceMinor: ready?.price.amountMinor ?? null,
    quantity: ready?.quantity ?? null,
    onEbay: (judgement.kind === "problem" && judgement.listed) || null,
  };
}

function group<Item>(items: readonly Item[]): Group<Item> {
  return { count: items.length, items: items.slice(0, shownItems) };
}
