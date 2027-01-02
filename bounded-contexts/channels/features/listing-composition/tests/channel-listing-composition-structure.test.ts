import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import contextManifest from "../../../context.json" with { type: "json" };
import { CHANNEL_STOCK_ALLOCATION_SUBSCRIPTION_VERSION } from "../integrations/reactions";

const contextRoot = path.resolve(import.meta.dirname, "../../..");

describe("channel-subscription-order-fence", () => {
  it("keeps six ordered projection subscriptions below all four reactions", () => {
    const subscriptions = contextManifest.eventSubscriptions.filter(
      (entry) => entry.projectionName !== "channel-fulfillment-item-facts",
    );
    const reactions = contextManifest.eventReactions.filter(
      (entry) => entry.reactionName === "channel-listing-desired-state-reaction",
    );
    expect(subscriptions.map((entry) => entry.sourceContextName)).toEqual([
      "marketplace",
      "catalog",
      "inventory",
      "channels",
      "channels",
      "fulfillment",
    ]);
    expect(new Set(subscriptions.map((entry) => entry.sourceContextName)).size).toBe(5);
    expect(subscriptions.map((entry) => entry.order)).toEqual([10, 20, 30, 40, 50, 55]);
    expect(subscriptions[4]).toMatchObject({
      projectionName: "tcgplayer-csv-projection",
      streamPrefixes: ["channels.tcgplayer-sync-run-"],
    });
    expect(subscriptions[5]).toMatchObject({ projectionName: "channel-tracking-writeback" });
    expect(Math.max(...subscriptions.map((entry) => entry.order))).toBeLessThan(
      Math.min(...reactions.map((entry) => entry.order)),
    );
    expect(reactions.map((entry) => entry.order)).toEqual([60, 61, 62, 63]);
  });

  it("enumerates every producer event once and reacts only after the owning projection", () => {
    const subscriptions = contextManifest.eventSubscriptions.filter(
      (entry) => entry.projectionName !== "channel-fulfillment-item-facts",
    );
    const reactions = contextManifest.eventReactions.filter(
      (entry) => entry.reactionName === "channel-listing-desired-state-reaction",
    );
    expect(
      subscriptions.map((entry) => ("eventTypes" in entry && entry.eventTypes ? entry.eventTypes.length : 0)),
    ).toEqual([11, 8, 9, 17, 0, 2]);
    expect(reactions.map((entry) => entry.eventTypes.length)).toEqual([10, 6, 9, 14]);
    expect(subscriptions.map((entry) => entry.subscriptionVersion)).toEqual([
      1,
      2,
      CHANNEL_STOCK_ALLOCATION_SUBSCRIPTION_VERSION,
      1,
      1,
      1,
    ]);
    expect(reactions.map((entry) => entry.subscriptionVersion)).toEqual([
      1,
      1,
      CHANNEL_STOCK_ALLOCATION_SUBSCRIPTION_VERSION,
      1,
    ]);
    expect(subscriptions.slice(0, 4).every((entry) => "filterToEventTypes" in entry && entry.filterToEventTypes)).toBe(
      true,
    );
    expect(subscriptions[4]).not.toHaveProperty("filterToEventTypes");
    expect(subscriptions[5]).toHaveProperty("filterToEventTypes", true);
    expect(reactions.every((entry) => entry.filterToEventTypes)).toBe(true);
    const certificationFact = "marketplace.listing.certification-number-set";
    const marketplaceFacts = subscriptions[0]?.eventTypes;
    expect(marketplaceFacts).toContain(certificationFact);
    expect(reactions[0]!.eventTypes).toEqual(marketplaceFacts?.filter((eventType) => eventType !== certificationFact));
    for (let index = 1; index < 3; index += 1) {
      const projectionEvents = subscriptions[index]!.eventTypes ?? [];
      const reactionEvents =
        index === 1
          ? projectionEvents.filter(
              (eventType) => !["catalog.category.created", "catalog.category.revised"].includes(eventType),
            )
          : projectionEvents;
      expect(reactions[index]!.eventTypes).toEqual(reactionEvents);
    }
    const channelListingOutcomeEvents = [
      "channels.channel-listing.existing-ended",
      "channels.channel-listing.existing-managed",
      "channels.channel-listing.publication-blocked",
      "channels.channel-listing.publication-recorded",
    ];
    // The buyer shipped-message preference never changes what a listing should look like.
    const nonCompositionConfigurationEvents = ["channels.channel-publication-configuration.shipped-message-replaced"];
    const channelOwnedEventTypes = subscriptions[3]?.eventTypes;
    expect(channelOwnedEventTypes).toBeDefined();
    expect(channelOwnedEventTypes).toEqual(expect.arrayContaining(nonCompositionConfigurationEvents));
    expect(reactions[3]!.eventTypes).toEqual([
      ...(channelOwnedEventTypes ?? []).filter(
        (eventType) =>
          !channelListingOutcomeEvents.includes(eventType) && !nonCompositionConfigurationEvents.includes(eventType),
      ),
      "channels.ebay-listing-check.finished",
      "channels.ebay-listing-scan.completed",
    ]);
    expect(
      reactions[3]!.eventTypes.filter((eventType) => eventType === "channels.channel-listing.desired-state-changed"),
    ).toEqual(["channels.channel-listing.desired-state-changed"]);
    expect(
      new Set(subscriptions.flatMap((entry) => ("eventTypes" in entry && entry.eventTypes ? entry.eventTypes : [])))
        .size,
    ).toBe(47);
  });
});

describe("channel-listing-composition-draft-import", () => {
  it("imports the one real ChannelPublicationDraft declaration and no provider registry", () => {
    const contracts = source("features/listing-composition/domain/contracts.ts");
    const compose = source("features/listing-composition/domain/compose.ts");
    const root = source("index.ts");
    expect(contracts).toContain("ChannelPublicationDraft");
    expect(contracts).toContain('from "../../publication-port/domain/contracts"');
    expect(compose).toContain('from "../../publication-port/domain/contracts"');
    expect(`${contracts}\n${compose}`).not.toMatch(/ChannelProviderRegistry|ChannelProviderDescriptor/);
    expect(root.match(/type ChannelPublicationDraft/g)).toHaveLength(1);
  });
});

describe("channel-listing-composition-export-surface", () => {
  it("publishes the closed producer surface from one Channels root", () => {
    const root = source("index.ts");
    for (const symbol of [
      "deriveChannelSelectedOptionKey",
      "composeChannelListingPublication",
      "parseChannelListingCompositionInput",
    ])
      expect(root, symbol).toContain(symbol);
    const runtime = source("features/listing-composition/api/runtime.ts");
    for (const symbol of [
      "recordChannelListingDesiredState",
      "recordChannelListingPublicationOutcome",
      "readChannelListingProviderProductReferences",
      "readChannelMappingReviewQueue",
    ])
      expect(runtime, symbol).toContain(symbol);
    expect(root).not.toContain("@chase-sets/marketplace");
    expect(root).not.toContain("@chase-sets/catalog");
    expect(root).toContain('import type { RecordExternalChannelSale } from "@chase-sets/inventory/server"');
  });

  it("R12 rejects the fragmented eight-file entry-to-effect trace mutant", () => {
    const reaction = source("features/listing-composition/integrations/reactions.ts");
    const runtime = source("features/listing-composition/api/runtime.ts");
    const application = source("features/listing-composition/api/listing-publication-application.ts");
    expect(reaction).toContain("recordChannelListingDesiredState");
    expect(runtime).toContain("listingPublication.recordDesiredState");
    expect(runtime).not.toMatch(
      /readChannelListingCompositionFacts|parseChannelListingCompositionInput|composeChannelListingPublication|decideChannelListingComposition/,
    );
    for (const step of [
      "readChannelListingCompositionFacts",
      "parseChannelListingCompositionInput",
      "composeChannelListingPublication",
      "decideChannelListingComposition",
      "linkRepository.append",
    ]) {
      expect(application, step).toContain(step);
    }
    expect([reaction, runtime, application]).toHaveLength(3);
  });
});

describe("channel-listing-composition-scope-fence", () => {
  it("keeps provider calls, transport, retries and foreign writes outside the slice", () => {
    const files = [
      "features/listing-composition/domain/contracts.ts",
      "features/listing-composition/domain/compose.ts",
      "features/listing-composition/api/runtime.ts",
      "features/listing-composition/read-model/queries.ts",
    ]
      .map(source)
      .join("\n");
    expect(files).not.toMatch(/fetch\(|credential|publishListing\(|updatePriceQuantity\(|delistListing\(/);
    expect(files).not.toMatch(
      /INSERT INTO (?:marketplace|catalog|inventory)_|UPDATE (?:marketplace|catalog|inventory)_/,
    );
    expect(contextManifest.allowedContextDependencies).toEqual([
      "@chase-sets/marketplace",
      "@chase-sets/inventory",
      "@chase-sets/auth",
    ]);
    expect(contextManifest.hostPorts).toEqual([
      {
        portName: "connectionConsumers",
        providedBy: "platform-api",
        purpose:
          "Transport routes to registered class-C Connection consumers; canonical Guard History alone determines required receipts.",
      },
      {
        portName: "ebayOAuthConfiguration",
        providedBy: "platform-api",
        purpose:
          "Supply the deployment's eBay OAuth credentials and RuName, Sandbox or Production; absent configuration disables connection.",
      },
      {
        portName: "ebayAccountDeletionConfiguration",
        providedBy: "platform-api",
        purpose:
          "Supply deployment-only eBay account-deletion challenge configuration; absent configuration disables GET.",
      },
      {
        portName: "webhookTelemetry",
        providedBy: "platform-api",
        purpose: "Record bounded provider webhook outcomes without request or configuration values.",
      },
      {
        portName: "storageLocationAuthority",
        providedBy: "platform-api, platform-worker",
        purpose:
          "Resolve account-owned Inventory Storage Location state and committed stream revision for connection activation and resume.",
      },
      {
        portName: "connectorOAuth",
        providedBy: "platform-api",
        purpose: "Use Auth's separate connection-bound connector grant mechanism without resolving agent authority.",
      },
      {
        portName: "connectorPairingRevocation",
        providedBy: "platform-worker",
        purpose: "End a disconnected connection's connector grant in Auth. It cannot issue, read or resolve one.",
      },
      {
        portName: "marketplaceChannelInboundClamp",
        providedBy: "platform-api, platform-worker",
        purpose:
          "Ask Marketplace to pause every active account Listing represented by a genuine Channel Sync Run while inbound coverage is dark.",
      },
      {
        portName: "channelSaleRecorder",
        providedBy: "inventory",
        purpose:
          "Bind Inventory's typed account-scoped external Channel sale recorder for inline missed-sale reconciliation.",
      },
      {
        portName: "channelSaleCanceller",
        providedBy: "platform-worker",
        purpose:
          "Tell Inventory that eBay or TCGplayer cancelled a recorded sale, so its units return to their Listing's quantity; absent, a cancelled order read fails and is retried.",
      },
      {
        portName: "channelSaleHolds",
        providedBy: "platform-worker",
        purpose:
          "Hold stock while only the seller can say which card a TCGplayer order sold, and give it back; absent, an order that could be one of several cards fails and is retried.",
      },
      {
        portName: "channelCredentialKeyring",
        providedBy: "platform-api, platform-worker",
        purpose:
          "Supply the shared parsed Channels credential keyring; absent configuration leaves custody unavailable.",
      },
      {
        portName: "channelSkuReads",
        providedBy: "inventory",
        purpose:
          "Open Inventory's channel SKU links from each Live export, hand due SKUs to the paired connector and record what it read; absent, connectors are never asked to read SKUs.",
      },
      {
        portName: "sellerListingPhotos",
        providedBy: "marketplace",
        purpose:
          "Supply the public photos of a seller's active Marketplace listings for new eBay listings; absent, nothing new can be listed on eBay.",
      },
      {
        portName: "ebayListingLabelsEnabled",
        providedBy: "platform-api, platform-worker",
        purpose:
          "Let sellers give the eBay listings they already have custom labels; absent or false, no label is offered or sent.",
      },
      {
        portName: "ebayListingStockEnabled",
        providedBy: "platform-api, platform-worker",
        purpose:
          "Let sellers add the graded cards in their eBay listings to inventory; absent or false, no listing is read for it and nothing is added.",
      },
      {
        portName: "listedSlabs",
        providedBy: "inventory",
        purpose:
          "Add one inventory item with its draft listing for each eBay listing a seller confirms; absent, sellers are offered nothing to add.",
      },
      {
        portName: "ebayListingPhotosEnabled",
        providedBy: "platform-api, platform-worker",
        purpose:
          "Let sellers bring the photos of their own eBay listings into the draft listings of the same cards; absent or false, no photo is read.",
      },
      {
        portName: "draftListingPhotos",
        providedBy: "marketplace",
        purpose:
          "Read a seller's draft listings, store a photo in one as an upload is stored and save which photo shows which side; absent, sellers see nothing of it.",
      },
      {
        portName: "ebayListingComparisonEnabled",
        providedBy: "platform-worker",
        purpose:
          "Compare the eBay listings sellers manage in Chase Sets with eBay to notice what changed there; absent or false, no listing is looked at.",
      },
      {
        portName: "channelListingRecheckEnabled",
        providedBy: "platform-worker",
        purpose:
          "Compare every managed listing with what Chase Sets wants it to be once a day, so a missed change still goes out; absent or false, no listing is looked at.",
      },
      {
        portName: "liveExportShadowImports",
        providedBy: "inventory",
        purpose:
          "Check each automatic TCGplayer Live export as an Inventory import that is never applied; absent, exports persist as snapshots only.",
      },
      {
        portName: "readInventoryCutoverHold",
        providedBy: "inventory",
        purpose:
          "Hold outbound channel work while an account's switch to Chase Sets waits for the Live export that verifies it.",
      },
      {
        portName: "readSoldStockCosts",
        providedBy: "inventory",
        purpose:
          "Read what the units of each sale cost from Inventory's stock ledger for sale earnings; absent, every cost reads as missing.",
      },
      {
        portName: "readOrderPostage",
        providedBy: "fulfillment",
        purpose:
          "Read what each channel order paid for postage from Fulfillment's labels for sale earnings; absent, every postage reads as missing.",
      },
      {
        portName: "readChaseSetsSales",
        providedBy: "platform-api",
        purpose:
          "Read a seller's own Chase Sets orders for sale earnings from Ordering, Settlement and Inventory; absent, earnings cover connected channels only.",
      },
    ]);
  });
});

function source(relativePath: string): string {
  return readFileSync(path.join(contextRoot, relativePath), "utf8");
}
