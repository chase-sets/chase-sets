import { createHash } from "node:crypto";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { ebaySetupDeclaration, type EbayGrant } from "../../ebay-connection/domain/configuration";
import type { EbayConnectionServices } from "../../ebay-connection/api/runtime";
import type { ChannelListingCompositionServices } from "../../listing-composition/api/runtime";
import type { OutboundSyncServices } from "../../outbound-sync/domain/contracts";
import type {
  ChannelProviderDescriptor,
  ChannelPublicationResult,
  DelistListingInput,
  UpdatePriceQuantityInput,
} from "../../publication-port/domain/contracts";
import { readExpectedReconciliationListings } from "../../reconciliation/read-model/source";
import { ebayQuantityToShow } from "../domain/stock";
import {
  carryEbaySoldCounts,
  clearEbayStockCheck,
  readDueEbayStockChecks,
  readManagedEbayListing,
  readStoppedEbayListings,
  recordEbaySoldCount,
  type ManagedEbayListing,
} from "../read-model/store";
import { changeEbayOffer, EbayPublicationRefusal, endEbayOffer, readEbayOffer, type LiveEbayOffer } from "./provider";

type Target = Readonly<{ connectionId: string; channelListingId: string }>;

/** eBay's reason for a refused change. The operation itself keeps only one of our own codes. */
function logRefusal(
  target: Pick<UpdatePriceQuantityInput | DelistListingInput, "operationId" | "connectionId" | "channelListingId">,
  error: unknown,
) {
  if (!(error instanceof EbayPublicationRefusal && error.answer)) return;
  const { operationId, connectionId, channelListingId } = target;
  console.warn(
    "[channels] eBay refused a change to a listing",
    JSON.stringify({ operationId, connectionId, channelListingId, code: error.code, ...error.answer }),
  );
}

/** How often one attempt sets a quantity while the listing keeps selling. */
const maximumRounds = 3;

/** Keeps the price and quantity of the eBay listings a seller manages here the same as in Chase Sets. */
export function createEbayPublicationRuntime(deps: {
  db: PgTransactionalPool;
  ebayConnection: Pick<EbayConnectionServices, "environment" | "withSellerSetupCredential">;
  listingComposition: Pick<ChannelListingCompositionServices, "resolveChannelPublishableQuantity">;
  outboundSync: Pick<OutboundSyncServices, "clearOutboundOperationLane" | "enqueueReconciliationRepair">;
  transport?: typeof fetch;
}) {
  const { environment } = deps.ebayConnection;
  const transport: typeof fetch = (...request) => (deps.transport ?? globalThis.fetch)(...request);

  /**
   * Every attempt reads the listing before changing it and sends only what differs, so any attempt
   * that did not clearly finish can be repeated.
   */
  async function change(
    target: Target & Readonly<{ operationId: string }>,
    apply: (listing: ManagedEbayListing, grant: EbayGrant) => Promise<void>,
  ): Promise<ChannelPublicationResult> {
    try {
      const listing = await readManagedEbayListing(deps.db, target);
      if (!listing) throw new EbayPublicationRefusal("not-found");
      const grant = await deps.ebayConnection.withSellerSetupCredential(listing, async (_db, envelope, material) => ({
        environment: envelope.environment,
        accessToken: material.accessToken,
      }));
      await apply(listing, grant);
      return {
        kind: "succeeded",
        externalListingId: listing.externalListingId,
        externalOfferId: listing.externalOfferId,
      };
    } catch (error) {
      logRefusal(target, error);
      return { kind: "rejected", code: error instanceof EbayPublicationRefusal ? error.code : "provider-unavailable" };
    }
  }

  /** Stock that can be offered on eBay without selling a unit twice. */
  async function quantityFor(listing: ManagedEbayListing, offer: LiveEbayOffer, wanted: number) {
    // Orders first, so one recorded in between is held back once too often. One recorded just before
    // may still be missing from the stock count; its stock change then sends the listing again.
    const sales = await recordEbaySoldCount(deps.db, listing, offer.sold);
    if (!sales) throw new EbayPublicationRefusal("not-found");
    const stock = await deps.listingComposition.resolveChannelPublishableQuantity(listing);
    if (stock.kind !== "resolved") throw new EbayPublicationRefusal("provider-unavailable");
    return ebayQuantityToShow({
      wanted: Math.min(wanted, stock.publishableQuantity),
      available: offer.available,
      ...sales,
    });
  }

  function assertSameListing(
    listing: ManagedEbayListing,
    offer: LiveEbayOffer,
  ): asserts offer is LiveEbayOffer & {
    sku: string;
  } {
    if (
      offer.listingId !== listing.externalListingId ||
      offer.sku === null ||
      createHash("sha256").update(offer.sku).digest("hex") !== listing.variation ||
      !offer.managedKind ||
      offer.onHold
    )
      throw new EbayPublicationRefusal("conflict");
  }

  const descriptors: readonly ChannelProviderDescriptor[] = environment
    ? [
        {
          identity: { providerKey: "ebay", environment },
          setup: ebaySetupDeclaration(environment),
          publication: {
            execution: "inline",
            // New listings are created on the seller's request in new-listings.ts; none is ever composed.
            publishListing: async () => ({ kind: "rejected", code: "validation" }),
            updatePriceQuantity: (input) =>
              change(input, async (listing, grant) => {
                let seen = await readEbayOffer(transport, grant, listing.externalOfferId);
                for (let round = 1; round <= maximumRounds; round += 1) {
                  const offer = seen;
                  if (!offer.live) throw new EbayPublicationRefusal("not-found");
                  assertSameListing(listing, offer);
                  const quantity = await quantityFor(listing, offer, input.quantity);
                  const samePrice =
                    offer.price?.currency === input.price.currency &&
                    offer.price.amountMinor === input.price.amountMinor;
                  const sameQuantity = quantity === offer.available;
                  if (samePrice && sameQuantity) return;
                  await changeEbayOffer(
                    transport,
                    grant,
                    { sku: offer.sku, offerId: listing.externalOfferId },
                    { ...(sameQuantity ? {} : { quantity }), ...(samePrice ? {} : { price: input.price }) },
                  );
                  if (sameQuantity) return;
                  // A unit sold between the reading and the change was just offered again.
                  seen = await readEbayOffer(transport, grant, listing.externalOfferId);
                  if (seen.sold === offer.sold) return;
                }
                throw new EbayPublicationRefusal("provider-unavailable");
              }),
            delistListing: (input) =>
              change(input, async (listing, grant) => {
                const gone = (error: unknown) => {
                  if (error instanceof EbayPublicationRefusal && error.code === "not-found") return null;
                  throw error;
                };
                const offer = await readEbayOffer(transport, grant, listing.externalOfferId).catch(gone);
                if (!offer?.live) return;
                assertSameListing(listing, offer);
                if (offer.available === 0) return;
                try {
                  // At zero the listing keeps its number, watchers and reviews until stock returns.
                  await changeEbayOffer(
                    transport,
                    grant,
                    { sku: offer.sku, offerId: listing.externalOfferId },
                    { quantity: 0 },
                  );
                } catch (error) {
                  if (!(error instanceof EbayPublicationRefusal && error.code === "validation")) throw error;
                  logRefusal(input, error);
                  await endEbayOffer(transport, grant, listing.externalOfferId).catch(gone);
                }
              }),
            // eBay's listings and orders are read by their own jobs.
            fetchChannelState: async () => ({ kind: "bounded-unknown", reason: "source-error" }),
            fetchSales: async () => ({ kind: "bounded-unknown", reason: "source-error" }),
          },
        },
      ]
    : [];

  async function sendAgain(target: Target, reason: string) {
    const { items } = await readExpectedReconciliationListings(deps.db, {
      connectionId: target.connectionId,
      channelListingId: target.channelListingId,
      limit: 1,
    });
    if (items[0])
      await deps.outboundSync.enqueueReconciliationRepair({
        ...items[0].desired,
        reconciliationRepairId: `ebay-${reason}`,
      });
  }

  return {
    descriptors,
    /**
     * Sends listings again without the seller having to notice: ones whose last change failed, and
     * ones held back for a sale that has since been accounted for.
     */
    async resumeListings() {
      if (!environment) return 0;
      const failures: unknown[] = [];
      let resumed = 0;
      const each = async (work: () => Promise<void>) => {
        await work().then(
          () => (resumed += 1),
          (error: unknown) => failures.push(error),
        );
      };
      await carryEbaySoldCounts(deps.db).catch((error: unknown) => failures.push(error));
      for (const listing of await readStoppedEbayListings(deps.db, environment))
        await each(async () => {
          if (!listing.pending) await sendAgain(listing, `retry-${listing.revision}`);
          await deps.outboundSync.clearOutboundOperationLane({
            connectionId: listing.connectionId,
            channelListingId: listing.channelListingId,
            expectedRevision: listing.revision,
          });
        });
      for (const check of await readDueEbayStockChecks(deps.db, environment))
        await each(async () => {
          if (check.send) await sendAgain(check, `check-${check.dueAt}`);
          await clearEbayStockCheck(deps.db, check);
        });
      if (failures.length) throw failures[0];
      return resumed;
    },
  };
}
export type EbayPublicationServices = ReturnType<typeof createEbayPublicationRuntime>;
