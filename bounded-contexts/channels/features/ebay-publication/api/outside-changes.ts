import { createHash } from "node:crypto";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgTransactionalPool, PostgresEventStore } from "@chase-sets/event-core-postgres";
import { isDamagedCredential } from "../../credentials/domain/contracts";
import { recordEbayLink, readEbayMatchState } from "../../ebay-connection/api/listing-matches";
import type { EbayConnectionServices } from "../../ebay-connection/api/runtime";
import type { EbayGrant } from "../../ebay-connection/domain/configuration";
import type { Scan } from "../../ebay-connection/domain/listing-matches";
import { EbayConnectionError } from "../../ebay-connection/domain/oauth";
import { EbaySetupError } from "../../ebay-connection/domain/setup-material";
import { endEbayListingSales } from "../../ebay-orders/read-model/store";
import type { ChannelListingCompositionServices } from "../../listing-composition/api/runtime";
import { OutboundSyncError, type OutboundSyncServices } from "../../outbound-sync/domain/contracts";
import {
  ChannelDriftError,
  type ChannelReconciliationServices,
  type ListingDifferences,
  type SettledListingDifferences,
  type SettleListingDifferences,
} from "../../reconciliation/domain/contracts";
import {
  LISTING_DIFFERENCES_PAGE_SIZE,
  listingDifferenceKey,
  parseListingDifferenceKey,
} from "../../reconciliation/domain/differences";
import { compareEbayListing, ebayListingLooks, lookDigest, type EbayListingValues } from "../domain/outside-changes";
import { readListingCheckState } from "../read-model/new-listings";
import {
  acknowledgeEbayListingEnd,
  answerEbayDifference,
  claimEbayListingLooks,
  findEbayDifference,
  followManagedEbayListings,
  forgetEbayListingFinding,
  keepEbayListingLook,
  lookAgainIn,
  pauseEbayListingLooks,
  readEbayComparison,
  readEbayDifferences,
  readEbayListingLook,
  readEbaySales,
  readEndedEbayListings,
  type EbayListingKey,
  type EbayListingLook,
} from "../read-model/outside-changes";
import { EbayPublicationRefusal, readEbayListingNow } from "./provider";

type Target = Readonly<{ connectionId: string; accountId: string }>;
type Gone = Readonly<{ look: EbayListingLook; relisted: boolean }>;

/** An ended listing has no values to compare; its key carries this in their place. */
const noValues = "0".repeat(64);
const endedKey = (row: EbayListingKey & Readonly<{ listingId: string; endedAt: Date }>) =>
  listingDifferenceKey({
    channelListingId: row.listingId,
    decisionRevision: 0,
    observedFingerprint: lookDigest([row.externalListingId, row.variation, row.endedAt.toISOString()]),
    expectedMaterialFingerprint: noValues,
  });

/**
 * Notices what someone changed on eBay itself and lets the seller decide, as for the listings of other channels.
 * Chase Sets stays the source of price and stock, and never puts a listing that ended back by itself.
 */
export function createEbayOutsideChanges(deps: {
  db: PgTransactionalPool;
  eventStore: PostgresEventStore;
  ebayConnection: Pick<EbayConnectionServices, "environment" | "withSellerSetupCredential">;
  listingComposition: Pick<ChannelListingCompositionServices, "resolveChannelPublishableQuantity">;
  outboundSync: Pick<OutboundSyncServices, "enqueueReconciliationRepair">;
  /** Whether this process compares listings with eBay. */
  enabled: boolean;
  context: (accountId: string) => EventStoreContext;
  transport?: typeof fetch;
}) {
  const { db } = deps;
  const transport: typeof fetch = (...request) => (deps.transport ?? globalThis.fetch)(...request);

  /** Looks at the listings of one seller that are due. Returns how many. */
  async function compareListings(): Promise<number> {
    const { environment } = deps.ebayConnection;
    if (!deps.enabled || !environment) return 0;
    await followManagedEbayListings(db);
    const due = await claimEbayListingLooks(db, environment);
    if (!due[0]) return 0;
    const target = { connectionId: due[0].connectionId, accountId: due[0].accountId };
    const grant = await deps.ebayConnection
      .withSellerSetupCredential(target, async (_db, envelope, material) => ({
        environment: envelope.environment,
        accessToken: material.accessToken,
      }))
      .catch(unusable);
    // What this pass could not look at gets its turn sooner than a listing that was looked at.
    const left = new Set(due);
    const pause = async () => {
      await pauseEbayListingLooks(db, target.connectionId, ebayListingLooks.limitedMs);
      for (const key of left) await lookAgainIn(db, key, ebayListingLooks.limitedMs);
    };
    if (!grant) {
      await pause();
      return due.length;
    }
    const gone: Gone[] = [];
    const failures: unknown[] = [];
    let limited = false;
    const waiting = due.values();
    await Promise.all(
      Array.from({ length: ebayListingLooks.parallel }, async () => {
        for (const key of waiting) {
          if (limited) return;
          await look(grant, key).then(
            (found) => {
              left.delete(key);
              if (found) gone.push(found);
            },
            async (error: unknown) => {
              if (error instanceof EbayPublicationRefusal && error.code === "rate-limited") {
                limited = true;
                return;
              }
              left.delete(key);
              if (!(error instanceof EbayPublicationRefusal)) failures.push(error);
              else if (error.code === "provider-unavailable") await lookAgainIn(db, key, ebayListingLooks.limitedMs);
            },
          );
        }
      }),
    );
    if (gone.length) await recordEnds(target, gone);
    if (limited) await pause();
    if (failures.length) throw failures[0];
    return due.length;
  }

  /** Returns the listing once two looks agree that eBay no longer has it under this number. */
  async function look(grant: EbayGrant, key: EbayListingKey): Promise<Gone | null> {
    const listing = await readEbayListingLook(db, key);
    if (!listing) return null;
    if (listing.busy) {
      await lookAgainIn(db, key, ebayListingLooks.againMs);
      return null;
    }
    const seen = await readEbayListingNow(transport, grant, listing.externalOfferId);
    const sales = await readEbaySales(db, key, seen.sold);
    if (!sales) return null;
    const stock = await deps.listingComposition.resolveChannelPublishableQuantity(listing);
    const { desired } = listing;
    const verdict = compareEbayListing({
      listing: {
        ...listing,
        wanted: desired && {
          hash: desired.desiredStateHash,
          price: desired.payload.kind === "draft" ? desired.payload.draft.price : null,
          quantity: desired.payload.kind === "draft" ? desired.payload.draft.quantity : 0,
        },
      },
      seen,
      sales,
      stock: stock.kind === "resolved" ? stock.publishableQuantity : null,
    });
    const confirmed = await keepEbayListingLook(db, key, verdict, desired?.desiredStateHash ?? null);
    return confirmed && (verdict.kind === "ended" || verdict.kind === "relisted")
      ? { look: listing, relisted: verdict.kind === "relisted" }
      : null;
  }

  /** What a listing check records when a managed listing is gone, without waiting for the seller to start one. */
  async function recordEnds(target: Target, gone: readonly Gone[]) {
    const recorded = await deps.ebayConnection
      .withSellerSetupCredential(target, async (tx, envelope) => {
        const { scope, streamId, head } = await readEbayMatchState(
          target,
          tx,
          envelope.rowId,
          envelope.tokenGeneration,
        );
        const scan = head?.payload;
        // A check that runs now finds out itself, and would be thrown away by a scan written under it.
        if (!scan || (await readListingCheckState(tx, scope.bindingId)) === "checking") return false;
        const context = deps.context(target.accountId);
        const ended: Gone[] = [];
        for (const entry of gone) {
          const { connectionId, externalListingId, externalOfferId, variation } = entry.look;
          const assigned = scan.assigned.find(
            (link) =>
              link.managed &&
              link.connectionId === connectionId &&
              link.externalListingId === externalListingId &&
              link.externalOfferId === externalOfferId &&
              link.variation === variation,
          );
          if (!assigned) continue;
          const { managed: _managed, ...link } = assigned;
          await recordEbayLink(deps.eventStore, tx, context, link, true);
          await endEbayListingSales(tx, link);
          await forgetEbayListingFinding(tx, link);
          ended.push(entry);
        }
        if (!ended.length) return true;
        const offers = new Set(ended.map(({ look: { externalOfferId } }) => externalOfferId));
        // The card is still up under another number, so nothing new is listed for it before the next check.
        const relisted = ended.flatMap(({ look: { inventoryItemId }, relisted: again }) =>
          again ? [inventoryItemId] : [],
        );
        const payload: Scan = {
          ...scan,
          assigned: scan.assigned.filter((link) => !offers.has(link.externalOfferId)),
          heldItems: [...new Set([...scan.heldItems, ...relisted])].sort(),
          // What the seller last reviewed no longer describes eBay, so an answer to it is refused.
          proof: createHash("sha256")
            .update(JSON.stringify([scan.proof, [...offers]]))
            .digest("hex"),
        };
        await deps.eventStore.appendToStreamInTransaction(tx, {
          streamId,
          expectedVersion: Number(head.stream_version),
          context,
          wakeSourceContextName: "channels",
          events: [{ eventType: "channels.ebay-listing-scan.completed", payload }],
        });
        return true;
      })
      .catch(unusable);
    if (!recorded) for (const { look: key } of gone) await lookAgainIn(db, key, ebayListingLooks.againMs);
  }

  /** Null for a connection that is not this seller's eBay. */
  async function readDifferences(target: Target): Promise<ListingDifferences | null> {
    const comparison = await readEbayComparison(db, target);
    if (!comparison) return null;
    const rows = await readEbayDifferences(db, target, LISTING_DIFFERENCES_PAGE_SIZE);
    const ended = await readEndedEbayListings(db, target, LISTING_DIFFERENCES_PAGE_SIZE);
    return {
      providerKey: "ebay",
      comparedAt: comparison.comparedAt?.toISOString() ?? null,
      incomplete: comparison.incomplete,
      total: rows[0]?.total ?? 0,
      otherCount: 0,
      rows: rows.map((row) => ({
        key: listingDifferenceKey({
          channelListingId: row.channelListingId,
          decisionRevision: 0,
          observedFingerprint: row.finding,
          expectedMaterialFingerprint: row.wantedHash,
        }),
        title: row.title,
        detail: row.detail,
        currency: row.observed.price.currency,
        onChannel: side(row.observed),
        inChaseSets: side(row.wanted),
        // eBay counts its own sales, and those are taken off before anything is called different.
        maybeSold: false,
        listingId: row.listingId,
      })),
      ended: {
        total: ended[0]?.total ?? 0,
        rows: ended.map((row) => ({
          key: endedKey(row),
          title: row.title,
          detail: row.detail,
          endedAt: row.endedAt.toISOString(),
        })),
      },
    };
  }

  /** Null for a connection that is not this seller's eBay. */
  async function settleDifferences(
    input: SettleListingDifferences,
    accountId: string,
  ): Promise<SettledListingDifferences | null> {
    const target = { accountId, connectionId: input.connectionId };
    if (!(await readEbayComparison(db, target))) return null;
    if (
      (input.decision !== "keep" && input.decision !== "restore") ||
      input.keys.length < 1 ||
      input.keys.length > LISTING_DIFFERENCES_PAGE_SIZE ||
      new Set(input.keys).size !== input.keys.length
    )
      throw new ChannelDriftError("invalid-command");
    let settled = 0;
    for (const key of input.keys) {
      const difference = parseListingDifferenceKey(key);
      const done =
        difference.expectedMaterialFingerprint === noValues
          ? input.decision === "keep" && (await acknowledgeEnd(target, difference.channelListingId, key))
          : await answer(target, input.decision, {
              channelListingId: difference.channelListingId,
              finding: difference.observedFingerprint,
              wantedHash: difference.expectedMaterialFingerprint,
            });
      if (done) settled += 1;
    }
    return {
      settled,
      changed: input.keys.length - settled,
      ...(input.decision === "restore" && settled ? { sending: true as const } : {}),
    };
  }

  async function acknowledgeEnd(target: Target, listingId: string, key: string) {
    const [row] = await readEndedEbayListings(db, target, 1, [listingId]);
    if (!row || endedKey(row) !== key) return false;
    await acknowledgeEbayListingEnd(db, row);
    return true;
  }

  /** The same answer again does nothing twice. */
  async function answer(
    target: Target,
    decision: "keep" | "restore",
    difference: Parameters<typeof findEbayDifference>[2],
  ) {
    const found = await findEbayDifference(db, target, difference);
    if (!found) return false;
    if (found.answer === decision) return true;
    if (decision === "restore") {
      const listing = await readEbayListingLook(db, found);
      if (!listing?.desired || listing.busy || listing.desired.desiredStateHash !== difference.wantedHash) return false;
      try {
        await deps.outboundSync.enqueueReconciliationRepair({
          ...listing.desired,
          reconciliationRepairId: `ebay-difference-${lookDigest([difference.finding, found.foundAt])}`,
        });
      } catch (error) {
        // Something newer is on its way to eBay.
        if (error instanceof OutboundSyncError && error.code === "stale-fence") return false;
        throw error;
      }
    }
    return answerEbayDifference(db, found, difference.finding, decision);
  }

  return {
    enabled: deps.enabled,
    compareListings,
    readDifferences,
    settleDifferences,
    /** The listing differences of every channel, with eBay's answered here. */
    withEbayDifferences: (reconciliation: ChannelReconciliationServices): ChannelReconciliationServices => ({
      ...reconciliation,
      readListingDifferences: async (input) =>
        (await readDifferences(input)) ?? reconciliation.readListingDifferences(input),
      settleListingDifferences: async (input, context) =>
        (await settleDifferences(input, String(context.audit.forAccountId))) ??
        reconciliation.settleListingDifferences(input, context),
    }),
  };
}
export type EbayOutsideChangeServices = Pick<
  ReturnType<typeof createEbayOutsideChanges>,
  "enabled" | "compareListings"
>;

/** The seller's eBay access or setup cannot be used right now, which a later look may find fixed. */
function unusable(error: unknown): null {
  if (error instanceof EbaySetupError || error instanceof EbayConnectionError || isDamagedCredential(error))
    return null;
  throw error;
}

function side({ price, quantity }: EbayListingValues) {
  return { price: (price.amountMinor / 100).toFixed(2), quantity };
}
