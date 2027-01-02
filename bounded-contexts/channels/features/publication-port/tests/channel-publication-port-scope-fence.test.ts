import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import manifest from "../../../context.json" with { type: "json" };
import packageJson from "../../../package.json" with { type: "json" };
import { collectPublicationCallerEvidence, listTrackedProductionSources, repoRoot } from "./source-evidence";

describe("channel-publication-port-scope-fence", () => {
  it("keeps the publication slice finite while admitting the separate connector-client surface", () => {
    const sliceRoot = path.resolve(import.meta.dirname, "..");
    const relativeFiles = listFiles(sliceRoot);
    expect([...new Set(relativeFiles.map((file) => file.split("/")[0]))].sort()).toEqual(["api", "domain", "tests"]);
    expect(manifest.slices).toEqual([
      "ebay-connection",
      "ebay-orders",
      "ebay-publication",
      "ebay-listing-labels",
      "ebay-listing-stock",
      "ebay-listing-photos",
      "ebay-card-origins",
      "ebay-account-deletion",
      "connector-feed",
      "connections",
      "credentials",
      "connector-client",
      "publication-port",
      "listing-composition",
      "tcgplayer-csv",
      "tcgplayer-orders",
      "live-export-snapshot",
      "order-fulfillment-observations",
      "outbound-sync",
      "connection-health",
      "connection-attention",
      "manual-sync",
      "reconciliation",
      "sale-earnings",
      "account-closure",
    ]);
    expect(manifest.hostPorts).toEqual([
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
    expect(manifest.allowedSupportDirectories).toEqual(["request-support", "runtime-support", "seed-support"]);
    expect(manifest.publicExports).toEqual([
      ".",
      "./client",
      "./context",
      "./server",
      "./test-support",
      "./seed-support/*",
    ]);
    expect(packageJson.exports).toEqual({
      ".": "./index.ts",
      "./client": "./client.ts",
      "./context": "./context.json",
      "./server": "./server.ts",
      "./test-support": "./features/connector-feed/tests/settlement-test-support.ts",
      "./seed-support/*": "./support/seed-support/*.ts",
    });

    const contracts = readFileSync(path.join(sliceRoot, "domain/contracts.ts"), "utf8");
    const registry = readFileSync(path.join(sliceRoot, "api/registry.ts"), "utf8");
    expect(contracts).not.toMatch(/\b(?:register|add|set|remove|clear)\s*\(/);
    expect(registry).toContain(
      "const productionChannelProviderDescriptors: readonly ChannelProviderDescriptor[] = Object.freeze([",
    );
    expect(registry).toContain("...tcgplayerProviderDescriptors");
    expect(registry).not.toMatch(/export\s+(?:const|\{[^}]*\})\s*productionChannelProviderDescriptors/);
    expect(registry).not.toMatch(/\bebay\b/i);
    expect(relativeFiles.some((file) => /(?:ui|integrations|read-model|runtime-support)\//.test(file))).toBe(false);
  });

  it("finds exactly one production construction call and one exported singleton while allowing test fixtures", () => {
    const files = listTrackedProductionSources();
    const productionSource = [...files.values()].join("\n");
    expect(countConstructionCalls(productionSource)).toBe(1);
    expect([...productionSource.matchAll(/export const channelProviderRegistry\b/g)]).toHaveLength(1);
    expect([...productionSource.matchAll(/const productionChannelProviderDescriptors\b/g)]).toHaveLength(1);
    expect(collectPublicationCallerEvidence(files).violations).toEqual([]);

    const secondInstanceMutant = `${productionSource}\nconst secondRegistry = createChannelProviderRegistry([]);\n`;
    expect(countConstructionCalls(secondInstanceMutant)).toBe(2);
  });

  it("keeps forbidden claimed-lifecycle and provider-specific surfaces absent", () => {
    const productionFiles = listTrackedProductionSources();
    const sliceProduction = [...productionFiles]
      .filter(([relativePath]) => relativePath.startsWith("bounded-contexts/channels/features/publication-port/"))
      .map(([, source]) => source)
      .join("\n");
    for (const forbidden of [
      "claimedOperation",
      "resultReport",
      "claimGeneration",
      "leaseId",
      "retryPolicy",
      "healthCheck",
      "providerMessage",
      "registerProvider",
    ]) {
      expect(sliceProduction, forbidden).not.toContain(forbidden);
    }
    expect(sliceProduction).not.toMatch(/\b(?:fetch|playwright|webdriver|oauth|credentialReference)\s*\(/i);
    expect(readFileSync(path.join(repoRoot, "bounded-contexts/channels/index.ts"), "utf8")).toContain(
      "(ports.setupResolver ?? channelProviderRegistry.setupResolver).resolve(input)",
    );
  });
});

function countConstructionCalls(source: string): number {
  const withoutDeclaration = source.replaceAll(/export function createChannelProviderRegistry\s*\(/g, "declaration(");
  return [...withoutDeclaration.matchAll(/\bcreateChannelProviderRegistry\s*\(/g)].length;
}

function listFiles(root: string, directory = root): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(directory, entry.name);
    return entry.isDirectory() ? listFiles(root, absolute) : [path.relative(root, absolute).replaceAll("\\", "/")];
  });
}
