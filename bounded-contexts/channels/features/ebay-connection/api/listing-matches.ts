import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  withPgTransaction,
  type PostgresEventStore,
  type PgTransactionalPool,
  type PgQueryable,
} from "@chase-sets/event-core-postgres";
import { channelListingEventCodec } from "../../listing-composition/domain/codecs";
import type { ChannelStockAllocationBufferPolicyValue } from "../../listing-composition/domain/allocation";
import type { ChannelExistingOffer } from "../../listing-composition/domain/contracts";
import { matchEbayListings, parseMatchCommand, type ListingCheckpoint, type Scan } from "../domain/listing-matches";
import { censusLimits, type CensusLimits, type LegacyCensus } from "../domain/legacy-listings";
import { describeEbayOffers, missingEbayFacts } from "../domain/offer-details";
import { EbaySetupError } from "../domain/setup-material";
import { lockEbayConnectionBinding } from "../read-model/binding";
import { matchingStock, linkVersion, readScanHead } from "../read-model/listing-matches";
import { lockCurrentSetup } from "../read-model/setup-reconciliation-schedule";
import { readSetupSelection } from "../read-model/setup-selection";
import type { SetupTarget } from "../read-model/setup-reconciliation-connection";
import type { EbayConnectionServices } from "./runtime";
import {
  claimCheck,
  extendCheck,
  finishCheck,
  interruptCheck,
  listingCheck,
  saveProgress,
} from "../read-model/listing-checks";
import { refusedCensus, spendListingCensusCall } from "../read-model/listing-census-budget";
import { endEbayListingSales, startEbayListingSales } from "../../ebay-orders/read-model/store";
import { discoverEbayOffers } from "./listing-discovery";
import { discoverLegacyListings, migrateEbayListings, postEbayJson, type EbayPost } from "./legacy-discovery";
import { failed } from "./provider-answers";
import { readEbaySetupJson, type SetupRead } from "./setup-listing";

/** The seller's current setup and last listing check, read under the seller binding's lock. */
export async function readEbayMatchState(target: SetupTarget, db: PgQueryable, rowId: string, generation: number) {
  const binding = await lockEbayConnectionBinding(db, target.connectionId);
  if (
    !binding ||
    binding.current_connection_id !== target.connectionId ||
    binding.account_id !== target.accountId ||
    binding.credential_reference !== rowId ||
    !binding.subject_fingerprint
  )
    throw new EbaySetupError("credential-not-current");
  const current = await lockCurrentSetup(db, target);
  const setup = await readSetupSelection(db, target.accountId, target.connectionId);
  if (
    !current ||
    current.lifecycleEvent === "channels.connection.paused" ||
    !setup ||
    setup.setupGeneration !== current.selected ||
    setup.connectionId !== target.connectionId
  )
    throw new EbaySetupError("invalid-selection");
  const scope = {
    connectionId: target.connectionId,
    bindingId: binding.binding_id,
    generation,
    setupGeneration: current.selected,
    writable: binding.capabilities.includes("inventoryPublication"),
  };
  const streamId = "channels.ebay-listing-scan-" + binding.binding_id;
  const head = await readScanHead(db, streamId, target.accountId);
  const versionFence = (version?: string) => JSON.stringify([scope, rowId, current.version, version]);
  // Kept outside the scope so earlier proofs stay comparable.
  const census = binding.capabilities.includes("listingCensus");
  return { scope, census, setup, streamId, head, fence: versionFence(head?.stream_version), versionFence };
}

/** Records on the listing's own stream that Chase Sets manages this eBay offer, or that the offer ended. */
export async function recordEbayLink(
  eventStore: PostgresEventStore,
  db: PgQueryable,
  context: EventStoreContext,
  data: ChannelExistingOffer,
  ending: boolean,
) {
  const id = "channels.channel-listing-" + data.channelListingId;
  await eventStore.appendToStreamInTransaction(db, {
    streamId: id,
    expectedVersion: await linkVersion(db, id, ending),
    context,
    wakeSourceContextName: "channels",
    events: [
      channelListingEventCodec.encode({
        type: ending ? "channels.channel-listing.existing-ended" : "channels.channel-listing.existing-managed",
        data,
      }),
    ],
  });
}

export function createEbayListingMatches(deps: {
  db: PgTransactionalPool;
  eventStore: PostgresEventStore;
  ebayConnection: Pick<EbayConnectionServices, "withSellerSetupCredential">;
  read?: SetupRead;
  post?: EbayPost;
  resolveBuffer?: (db: PgQueryable) => Promise<ChannelStockAllocationBufferPolicyValue>;
  censusLimits?: CensusLimits;
}) {
  async function listingMatches(target: SetupTarget, command?: { value: unknown; context: EventStoreContext }) {
    const action = command ? parseMatchCommand(command.value) : null;
    if (command && command.context.audit.forAccountId !== target.accountId)
      throw new EbaySetupError("invalid-selection");
    return deps.ebayConnection.withSellerSetupCredential(target, async (db, envelope) => {
      const before = await readEbayMatchState(target, db, envelope.rowId, envelope.tokenGeneration);
      if (action && !before.scope.writable && action.intent !== "scan") throw new EbaySetupError("read-only");
      if (action && action.intent !== "scan" && action.proof !== before.head?.payload.proof)
        throw new EbaySetupError("generation-conflict");
      const limits = before.census ? (deps.censusLimits ?? censusLimits) : null;
      const receipt = await listingCheck(
        db,
        target,
        before.scope.bindingId,
        before.fence,
        command && action
          ? { action, context: { tenantId: command.context.tenantId, audit: command.context.audit } }
          : undefined,
        limits,
      );
      const summary = () => {
        const prior = before.head?.payload;
        const current =
          prior?.connectionId === target.connectionId && prior.setupGeneration === before.scope.setupGeneration;
        return {
          summary: true,
          linked: current ? prior.assigned.length : 0,
          needsAccess: !before.scope.writable,
          held:
            !current ||
            prior.unidentified ||
            prior.heldItems.length > 0 ||
            prior.heldProducts.length > 0 ||
            prior.legacy !== "complete" ||
            prior.assigned.some((link) => !link.managed),
        };
      };
      // The screen offers a move only while one would be accepted, and says from when it is.
      const offered = async (screen: Exclude<typeof receipt, null | { deferred: unknown }>) =>
        limits && "legacy" in screen && screen.legacy.adoptable > 0
          ? { ...screen, moveRefused: await refusedCensus(db, before.scope.bindingId, "adopt", limits) }
          : screen;
      // Out of census calls: nothing starts and the last results stay on screen with the reason.
      if (receipt && "deferred" in receipt) {
        const last = await listingCheck(db, target, before.scope.bindingId, before.fence);
        return {
          ...(last && !("deferred" in last) ? await offered(last) : summary()),
          deferred: receipt.deferred,
          deferredAt: receipt.deferredAt,
          managementAvailable: receipt.managementAvailable === true,
        };
      }
      return receipt ? offered(receipt) : summary();
    });
  }

  async function processListingCheck() {
    const job = await claimCheck(deps.db);
    if (!job) return 0;
    const target = { connectionId: job.connectionId, accountId: job.accountId };
    const { action, context } = job.request;
    // A publication may have been composed while the connection was held.
    // Even when the scan head is unchanged, wake the connection after commit.
    const reconcile = (db: PgQueryable) =>
      deps.eventStore.appendToStreamInTransaction(db, {
        streamId: "channels.ebay-listing-check-" + job.lease,
        expectedVersion: "no_stream",
        context,
        wakeSourceContextName: "channels",
        events: [{ eventType: "channels.ebay-listing-check.finished", payload: { connectionId: target.connectionId } }],
      });
    try {
      // A worker went on to ask eBay for this move and stopped before it could say what eBay answered.
      if (job.request.moving) throw new EbaySetupError("adoption-uncertain");
      if (job.restarts >= 3) throw new EbaySetupError("inventory-changing");
      if (job.remainingMs <= 0) throw new EbaySetupError("check-timeout");
      if (job.attempts > 3) throw new EbaySetupError("incomplete");
      const before = await deps.ebayConnection.withSellerSetupCredential(target, async (db, envelope, material) => {
        const state = await readEbayMatchState(target, db, envelope.rowId, envelope.tokenGeneration);
        if (
          state.fence !== job.fence ||
          state.scope.bindingId !== job.bindingId ||
          context.audit.forAccountId !== target.accountId
        )
          throw new EbaySetupError("generation-conflict");
        return { ...state, grant: { environment: envelope.environment, accessToken: material.accessToken } };
      });
      const skus: Record<string, string> = {};
      const signal = AbortSignal.timeout(Math.min(60000, job.remainingMs));
      let latest: ListingCheckpoint | undefined = job.checkpoint ? JSON.parse(job.checkpoint) : undefined;
      const save = async (checkpoint: ListingCheckpoint) => {
        latest = checkpoint;
        await saveProgress(deps.db, job, checkpoint);
      };
      const read = await discoverEbayOffers(deps.read ?? readEbaySetupJson, before.grant, signal, {
        resume: latest,
        save,
        prior: before.head?.payload.assigned ?? [],
        previousSkus: job.skus,
        skus,
      });
      // eBay's quantities were read before this moment, so orders from here on are not in them.
      const quantitiesReadBy = new Date();
      // The census resumes only with the inventory census it was saved beside.
      // Each request spends one call of the reservation taken when the check started.
      const reservation = job.censusReservation;
      const readCensus = async (): Promise<LegacyCensus> => {
        if (!before.census) return { status: "needs-access" };
        try {
          return {
            status: "complete",
            listings: await discoverLegacyListings(deps.post ?? postEbayJson, before.grant, signal, {
              resume: latest?.legacy,
              save: (legacy) => save({ ...latest!, legacy }),
              spend: async () => reservation !== null && (await spendListingCensusCall(deps.db, reservation)),
            }),
          };
        } catch (error) {
          // Neither leaves anything to move: matching stock stays held.
          if (error instanceof EbaySetupError && error.code === "legacy-unreadable") return { status: "unreadable" };
          if (error instanceof EbaySetupError && error.code === "census-deferred") return { status: "deferred" };
          throw error;
        }
      };
      const census = await readCensus();
      const offers = describeEbayOffers(read, census, target.connectionId, before.head?.payload.assigned ?? []);
      const missing = missingEbayFacts(offers);
      if (missing)
        console.warn("[channels] facts of a seller's eBay listings are missing", { ...missing, search: census.status });
      const identities = [
        ...offers,
        ...(census.status === "complete"
          ? census.listings.flatMap((listing) =>
              listing.items.flatMap((item) =>
                item.product || item.variation || item.certificate
                  ? [{ product: item.product, variation: item.variation ?? "", certificate: item.certificate }]
                  : [],
              ),
            )
          : []),
      ];
      const pending = await deps.ebayConnection.withSellerSetupCredential(target, async (db, envelope) => {
        const { scope, setup, streamId, head, fence, versionFence } = await readEbayMatchState(
          target,
          db,
          envelope.rowId,
          envelope.tokenGeneration,
        );
        if (fence !== job.fence) throw new EbaySetupError("generation-conflict");
        const stock = await matchingStock(db, target.accountId, setup, identities, await deps.resolveBuffer?.(db));
        const { approved, ended, adopt, screen, scan } = matchEbayListings(
          scope,
          offers,
          stock,
          head?.payload ?? null,
          action,
          census,
        );
        if (!scope.writable) {
          await finishCheck(db, job, fence, screen, null);
          await reconcile(db);
          return null;
        }
        for (const { managed: _, ...link } of ended) {
          await recordEbayLink(deps.eventStore, db, context, link, true);
          await endEbayListingSales(db, link);
        }
        for (const link of approved) {
          await recordEbayLink(deps.eventStore, db, context, link, false);
          await startEbayListingSales(
            db,
            {
              ...link,
              accountId: target.accountId,
              countedFrom: job.startedAt,
              salesFrom: quantitiesReadBy,
              soldBefore: offers.find((offer) => offer.offerId === link.externalOfferId)?.sold ?? 0,
            },
            quantitiesReadBy.toISOString(),
          );
        }
        const committed = (payload?: Scan) => JSON.stringify([payload?.proof, payload?.legacy, payload?.adopted ?? []]);
        // A move is recorded before it is sent: its answer may never come, and without this a listing
        // eBay did move could not be linked.
        const asked = adopt.length
          ? { ...scan, adopted: [...new Set([...(scan.adopted ?? []), ...adopt])].sort() }
          : scan;
        const changed = committed(head?.payload) !== committed(asked);
        if (changed)
          await deps.eventStore.appendToStreamInTransaction(db, {
            streamId,
            expectedVersion: head ? Number(head.stream_version) : "no_stream",
            context,
            wakeSourceContextName: "channels",
            events: [{ eventType: "channels.ebay-listing-scan.completed", payload: asked }],
          });
        const savedSkus = Object.fromEntries(
          scan.assigned.map((link) => [link.variation, skus[link.variation] ?? job.skus[link.variation]]),
        );
        const version = changed ? Number(head?.stream_version ?? 0) + 1 : Number(head?.stream_version);
        if (adopt.length) {
          // The move happens after this commit, so keep the lease for it.
          await extendCheck(db, job, versionFence(String(version)));
          return { adopt, screen, scan, version, savedSkus };
        }
        await finishCheck(db, job, changed ? versionFence(String(version)) : fence, screen, savedSkus);
        if (!changed) await reconcile(db);
        return null;
      });
      if (!pending) return 1;
      // A provider write: never inside a transaction and never repeated here.
      const outcome = await migrateEbayListings(
        deps.post ?? postEbayJson,
        before.grant,
        pending.adopt,
        AbortSignal.timeout(30000),
      );
      const recorded = deps.ebayConnection.withSellerSetupCredential(target, async (db, envelope) => {
        // The move already happened: record it even if the grant refreshed
        // meanwhile. The version check still refuses a concurrent scan.
        const { streamId, fence, versionFence } = await readEbayMatchState(
          target,
          db,
          envelope.rowId,
          envelope.tokenGeneration,
        );
        let finalFence = fence;
        if (outcome.refused.length) {
          // eBay did not move these, so the scan stops saying they were asked for.
          await deps.eventStore.appendToStreamInTransaction(db, {
            streamId,
            expectedVersion: pending.version,
            context,
            wakeSourceContextName: "channels",
            events: [
              {
                eventType: "channels.ebay-listing-scan.completed",
                payload: {
                  ...pending.scan,
                  adopted: [...new Set([...(pending.scan.adopted ?? []), ...outcome.moved])].sort(),
                },
              },
            ],
          });
          finalFence = versionFence(String(pending.version + 1));
        }
        const titles = new Map(
          census.status === "complete" ? census.listings.map((listing) => [listing.listingId, listing.title]) : [],
        );
        await finishCheck(
          db,
          job,
          finalFence,
          {
            ...pending.screen,
            adoption: {
              moved: outcome.moved.length,
              refused: outcome.refused.map((refusal) => ({
                title: titles.get(refusal.listingId) ?? null,
                errorId: refusal.errorId,
              })),
            },
          },
          pending.savedSkus,
        );
        if (!outcome.refused.length) await reconcile(db);
      });
      // eBay may have moved listings that could not be recorded: say so
      // rather than reporting the confirmation as not applied.
      await recorded.catch((error: unknown) => {
        console.warn("[channels] a move eBay answered could not be recorded", failed(error));
        throw new EbaySetupError("adoption-uncertain");
      });
    } catch (error) {
      await withPgTransaction(deps.db, async (db) => {
        const finished = await interruptCheck(db, job, error instanceof EbaySetupError ? error.code : "incomplete");
        if (finished) await reconcile(db);
      });
    }
    return 1;
  }
  return { listingMatches, processListingCheck };
}
