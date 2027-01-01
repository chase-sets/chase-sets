import { readFileSync } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { GIT_LISTING_MAX_BUFFER } from "../lib/git-listing.mjs";
import { repoRoot } from "../lib/repo.mjs";
import { validateReadAfterWriteRouteInventory } from "./read-after-write-inventory.mjs";

const registeredCallers = new Map([
  [
    "bounded-contexts/checkout/features/sell-list/api/marketplace-handoff.ts",
    ["priceCurrencyCode: review.fallbackListing.priceCurrencyCode"],
  ],
  [
    "bounded-contexts/inventory/features/import-batches/api/runtime.ts",
    ["priceCurrencyCode: row.listing_price_currency_code"],
  ],
  [
    "bounded-contexts/marketplace/features/listings/api/mcp.ts",
    ["priceCurrencyCode: readRequiredPriceCurrencyCode(args)"],
  ],
  [
    "bounded-contexts/marketplace/features/listings/api/inventory-draft-consumer.ts",
    ["priceAmount: snapshot.priceAmount", "priceCurrencyCode: snapshot.priceCurrencyCode"],
  ],
  [
    "bounded-contexts/marketplace/features/listings/api/route.ts",
    [
      "assertPriceCurrencyInput(body.priceCurrencyCode)",
      "assertPriceCurrencyInput(priceCurrencyCode)",
      "publicationScope: body.publicationScope",
    ],
  ],
  [
    "bounded-contexts/marketplace/features/listings/api/runtime.ts",
    [
      "priceCurrencyCode: params.priceCurrencyCode",
      "priceCurrencyCode: update.priceCurrencyCode",
      "publicationScope: params.publicationScope",
      "assertNativeListingCommand(listing)",
    ],
  ],
  ["bounded-contexts/marketplace/support/runtime-support/seed.ts", ["priceCurrencyCode: listing.priceCurrencyCode"]],
  [
    "bounded-contexts/pricing/features/bulk-reprice-ingestion/api/runtime.ts",
    ["priceCurrencyCode: listing.price_currency_code"],
  ],
  [
    "bounded-contexts/pricing/features/recommendations/api/runtime.ts",
    [
      "if (!row.current_price_currency_code) {",
      "priceCurrencyCode: marketCurrency",
      "listingHasPrice(listing, amount, update.priceCurrencyCode)",
    ],
  ],
  [
    "bounded-contexts/pricing/features/repricing-engine/api/runtime.ts",
    ["listing.priceCurrencyCode === null) continue;", "priceCurrencyCode: listing.priceCurrencyCode"],
  ],
  ["contracts/catalog-seed/representative-commerce-state.ts", ["priceCurrencyCode: string"]],
  ["bounded-contexts/pricing/support/runtime-support/worker-jobs.ts", ["MarketplaceServices", "...body"]],
]);

const registeredOfferCallers = new Map([
  [
    "bounded-contexts/marketplace/features/offers/api/mcp.ts",
    ['priceCurrencyCode: readRequiredString(args, "priceCurrencyCode")'],
  ],
  ["bounded-contexts/marketplace/features/offers/api/route.ts", ["priceCurrencyCode: String(body.priceCurrencyCode"]],
  ["contracts/catalog-seed/representative-commerce-state.ts", ["priceCurrencyCode: string"]],
]);

// The Corten marketplace carries a buy-now listing's price from the item to checkout start: both halves are
// passed on as they were read, and checkout start shows the amount only when it has the currency.
const registeredBuyNowPriceHandoffs = new Map([
  [
    "deployables/corten-pilot/marketplace/src/buying.rs",
    [
      '("priceAmount", listing.price_amount.clone())',
      '("priceCurrencyCode", listing.price_currency_code.clone().unwrap_or_default())',
    ],
  ],
  [
    "deployables/corten-pilot/marketplace/src/checkout_start.rs",
    [
      'Kind::BuyNow => self.some("priceAmount").zip(self.some("priceCurrencyCode"))',
      '"priceAmount": or_null(self.some("priceAmount"))',
      '"priceCurrencyCode": or_null(self.some("priceCurrencyCode"))',
    ],
  ],
  [
    "deployables/corten-pilot/marketplace/src/views/checkout_start_page.rs",
    [
      "match source.price() {\n        Some((amount, currency)) => money(t, amount, currency),",
      "None => MoneyDisplay::Fallback(p.start_price_unknown().to_owned())",
      "let (amount, currency) = source.price()?;",
      "cents % 100), currency))",
    ],
  ],
]);

const registeredSelectedListingSnapshotProducers = new Map([
  [
    "bounded-contexts/checkout/features/cart/api/mcp.ts",
    [
      "function readSelectedListingSnapshot",
      "source.priceCurrencyCode === null || source.priceCurrencyCode === undefined",
      "source.listingStreamVersion === null || source.listingStreamVersion === undefined",
    ],
  ],
]);

const registeredSelectedListingSnapshotConsumers = new Set([
  "bounded-contexts/checkout/features/cart/api/contracts.ts",
  "bounded-contexts/checkout/features/cart/api/mcp.ts",
  "bounded-contexts/checkout/features/cart/api/route.ts",
  "bounded-contexts/checkout/features/cart/domain/domain.ts",
  "bounded-contexts/checkout/features/cart/read-model/projection.ts",
  "bounded-contexts/checkout/features/cart/read-model/queries.ts",
  "bounded-contexts/checkout/features/cart/read-model/schema.ts",
  "bounded-contexts/checkout/features/cart/ui/contracts.ts",
  "bounded-contexts/public-presence/features/developer-portal/domain/generated/mcp-tool-catalog.ts",
  "deployables/platform-api/__tests__/native-parity/agent-carts.ts",
  "deployables/platform-api/__tests__/native-parity/checkout-cart-changes.ts",
  "deployables/platform-api/__tests__/native-parity/checkout-cart-fixtures.ts",
  "deployables/platform-api/__tests__/native-parity/checkout-entry-fixtures.ts",
  "infrastructure/platform-runtime/mcp-contracts/catalog/checkout.ts",
]);

const versionedConsumerRoots = [
  "bounded-contexts/checkout/",
  "bounded-contexts/discovery/",
  "bounded-contexts/ordering/",
  "bounded-contexts/platform-operations/",
  "bounded-contexts/pricing/",
  "bounded-contexts/settlement/",
];

function source(file) {
  return readFileSync(path.join(repoRoot, ...file.split("/")), "utf8");
}

function sourceDerivedCallers() {
  const tracked = execFileSync("git", ["ls-files", "*.ts", "*.tsx"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: GIT_LISTING_MAX_BUFFER,
  })
    .split(/\r?\n/)
    .filter(Boolean)
    .filter((file) => !/\.test\.[cm]?[jt]sx?$/.test(file));
  const authoringCall =
    /\.(?:createListing|createListingFromInventorySnapshot|createBatchDraftListingFromInventorySnapshot|createAnonymousListingDraftIntent|updateListingPrice|applyBulkListingPriceUpdates)\s*\(/;
  return tracked.filter((file) => authoringCall.test(source(file)) && source(file).includes("priceAmount"));
}

function sourceDerivedOfferCallers() {
  return productionTypescriptFiles().filter((file) => {
    const text = source(file);
    return /\.(?:submitOffer|updateOfferPrice)\s*\(/.test(text) && text.includes("priceAmount");
  });
}

function productionTypescriptFiles() {
  return execFileSync("git", ["ls-files", "*.ts", "*.tsx"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: GIT_LISTING_MAX_BUFFER,
  })
    .split(/\r?\n/)
    .filter(Boolean)
    .filter((file) => !/\.test\.[cm]?[jt]sx?$/.test(file));
}

function sourceDerivedVersionedPairConsumers() {
  const eventName = /marketplace\.(?:listing\.(?:created|price-updated)|offer\.(?:submitted|price-updated|accepted))/;
  return productionTypescriptFiles().filter((file) => {
    if (!versionedConsumerRoots.some((root) => file.startsWith(root))) return false;
    const text = source(file);
    return eventName.test(text) && /priceAmount|price_amount/.test(text);
  });
}

function sourceDerivedBuyNowPriceProducers() {
  const pilot = execFileSync("git", ["ls-files", "deployables/corten-pilot/marketplace/src/*.rs"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: GIT_LISTING_MAX_BUFFER,
  })
    .split(/\r?\n/)
    .filter((file) => file && !file.endsWith("/tests.rs"));
  return pilot.filter((file) => {
    const text = source(file);
    return /\(\s*"source",\s*"buy-now"/.test(text) && text.includes('"priceAmount"');
  });
}

function sourceDerivedSelectedListingSnapshotProducers() {
  return productionTypescriptFiles().filter((file) =>
    /function\s+(?:selectedListingSnapshotFromListing|readSelectedListingSnapshot)\s*\(/.test(source(file)),
  );
}

function sourceDerivedSelectedListingSnapshotConsumers() {
  return productionTypescriptFiles().filter((file) => {
    const text = source(file);
    return (
      /selectedListingSnapshot|selected_listing_snapshot/.test(text) &&
      /priceAmount|selected_listing_price_amount/.test(text)
    );
  });
}

describe("marketplace-listing-price-pair-caller-closure", () => {
  it("HOST-STATIC-01 detects removal of the Listing create snapshot-return classification", async () => {
    const root = "bounded-contexts/marketplace";
    const manifest = JSON.parse(source(`${root}/context.json`));
    const id = "marketplace.listing-api-command-snapshots";
    const row = manifest.mutationConsistencyInventory.find((entry) => entry.id === id);
    const surface = "api-route:bounded-contexts/marketplace/features/listings/api/route.ts:POST /listings";
    expect(row).toMatchObject({
      strategy: "snapshot-return",
      proof: {
        authoritativeResponse: expect.stringContaining("committed Listing aggregate state"),
        tests: expect.arrayContaining([
          "bounded-contexts/marketplace/features/listings/api/route.test.ts",
          "bounded-contexts/marketplace/features/listings/api/runtime.test.ts",
        ]),
      },
    });
    expect(row.surfaces).toContain(surface);
    for (const removed of [false, true]) {
      const candidate = {
        ...manifest,
        mutationConsistencyInventory: manifest.mutationConsistencyInventory.filter(
          (entry) => !removed || entry.id !== id,
        ),
      };
      const result = await validateReadAfterWriteRouteInventory({
        repoRoot,
        contextManifests: new Map([
          [root, { root, rootAbs: path.join(repoRoot, root), packageName: manifest.packageName, manifest: candidate }],
        ]),
        reportOutputPath: "artifacts/10403-listing-create-inventory.md",
      });
      const discovered = result.mutationSurfaces.find((entry) => entry.id === surface);
      expect(discovered).toBeDefined();
      expect(
        result.violations.some(
          (violation) => violation.startsWith(discovered.location + ":") && /unclassified/i.test(violation),
        ),
      ).toBe(removed);
    }
  });

  it("registers every source-derived production authoring caller", () => {
    const unregistered = sourceDerivedCallers().filter((file) => !registeredCallers.has(file));
    expect(unregistered).toEqual([]);
  });

  it("detects removal of any creation caller from the currency-pair inventory", () => {
    const callers = sourceDerivedCallers();
    for (const removed of callers) {
      const registered = new Map(registeredCallers);
      registered.delete(removed);
      expect(callers.filter((file) => !registered.has(file))).toContain(removed);
    }
  });

  it.each([...registeredCallers.entries()])("keeps explicit currency evidence in %s", (file, evidence) => {
    const text = source(file);
    for (const fragment of evidence) expect(text).toContain(fragment);
    expect(text).not.toMatch(/priceCurrencyCode\s*[:=][^\r\n]*(?:\?\?|\|\|)\s*["']USD["']/);
  });

  it("registers every source-derived production Offer authoring caller", () => {
    const unregistered = sourceDerivedOfferCallers().filter((file) => !registeredOfferCallers.has(file));
    expect(unregistered).toEqual([]);
  });

  it.each([...registeredOfferCallers.entries()])("keeps buyer-authored currency evidence in %s", (file, evidence) => {
    const text = source(file);
    for (const fragment of evidence) expect(text).toContain(fragment);
    expect(text).not.toMatch(/priceCurrencyCode\s*[:=][^\r\n]*(?:\?\?|\|\|)\s*["']USD["']/);
  });

  it("currency-pair-consumer-closure keeps every source-derived event consumer versioned and paired", () => {
    const consumers = sourceDerivedVersionedPairConsumers();
    expect(consumers.length).toBeGreaterThan(0);
    for (const file of consumers) {
      const text = source(file);
      expect(text, `${file} must retain currency beside the amount`).toMatch(/priceCurrencyCode|price_currency_code/);
      expect(text, `${file} must retain the source version beside the pair`).toMatch(
        /streamVersion|stream_version|sourceVersion|source_version|last_stream_version/,
      );
    }
  });

  it("registers every source-derived buy-now price handoff producer", () => {
    const producers = sourceDerivedBuyNowPriceProducers();
    expect(producers).not.toEqual([]);
    const unregistered = producers.filter((file) => !registeredBuyNowPriceHandoffs.has(file));
    expect(unregistered).toEqual([]);
  });

  it.each([...registeredBuyNowPriceHandoffs.entries()])(
    "keeps the complete Listing price pair in transitive buy-now handoff %s",
    (file, evidence) => {
      const text = source(file);
      for (const fragment of evidence) expect(text).toContain(fragment);
      expect(text).not.toMatch(/(?:priceCurrencyCode|price_currency_code|currency)[^\r\n]*"USD"/);
    },
  );

  it("registers every source-derived selected-Listing snapshot producer", () => {
    const unregistered = sourceDerivedSelectedListingSnapshotProducers().filter(
      (file) => !registeredSelectedListingSnapshotProducers.has(file),
    );
    expect(unregistered).toEqual([]);
  });

  it.each([...registeredSelectedListingSnapshotProducers.entries()])(
    "keeps the complete Listing price pair in selected-Listing snapshot producer %s",
    (file, evidence) => {
      const text = source(file);
      for (const fragment of evidence) expect(text).toContain(fragment);
    },
  );

  it("currency-pair-consumer-closure registers every selected-Listing snapshot surface", () => {
    expect(sourceDerivedSelectedListingSnapshotConsumers().sort()).toEqual(
      [...registeredSelectedListingSnapshotConsumers].sort(),
    );
  });

  it.each([...registeredSelectedListingSnapshotConsumers])(
    "keeps selected-Listing amount, currency, and source version together in %s",
    (file) => {
      const text = source(file);
      expect(text).toMatch(/priceAmount|selected_listing_price_amount/);
      expect(text).toMatch(/priceCurrencyCode|price_currency_code/);
      expect(text).toMatch(/listingStreamVersion|listing_stream_version/);
    },
  );

  it("keeps the pair and source version on the selected-Listing input Checkout's cart route reads", () => {
    const text = source("bounded-contexts/checkout/features/cart/api/route.ts");
    const parser = text.match(/function parseSelectedListingSnapshot\(value: unknown\) \{([\s\S]*?)\n\}/)?.[1];
    expect(parser).toContain("priceAmount: optionalBodyString(source.priceAmount),");
    expect(parser).toContain("priceCurrencyCode: optionalBodyString(source.priceCurrencyCode),");
    expect(parser).toContain("Number(source.listingStreamVersion),");
  });

  it("keeps both closed Checkout MCP selected-Listing schemas pair-and-version complete", () => {
    const text = source("infrastructure/platform-runtime/mcp-contracts/catalog/checkout.ts");
    expect(text.match(/priceCurrencyCode: stringProperty\("Listing price ISO 4217 currency code\."\)/g)).toHaveLength(
      2,
    );
    expect(
      text.match(/listingStreamVersion: integerProperty\("Listing stream version that authored the price pair\."\)/g),
    ).toHaveLength(2);
  });
});
