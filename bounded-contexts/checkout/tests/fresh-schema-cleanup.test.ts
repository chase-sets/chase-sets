import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { checkoutCatalogProjectionSchemaSql } from "../features/cart/integrations/catalog/catalog-schema";
import { checkoutInventorySupplySchemaSql } from "../features/cart/integrations/inventory/inventory-schema";
import {
  checkoutMarketplaceSellerOptionsSchemaMigrations,
  checkoutMarketplaceSellerOptionsSchemaSql,
} from "../features/cart/integrations/marketplace/marketplace-schema";
import {
  checkoutCartClaimsTableSchemaSql,
  checkoutCartSchemaMigrations,
  checkoutCartSchemaSql,
} from "../features/cart/read-model/schema";
import { checkoutSellListSchemaMigrations, checkoutSellListSchemaSql } from "../features/sell-list/read-model/schema";
import { checkoutSchemaMigrations, checkoutSchemaSql } from "../support/runtime-support/schema";
import { checkoutSessionSchemaMigrations, checkoutSessionSchemaSql } from "../features/sessions/read-model/schema";

const checkoutRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(checkoutRoot, "..", "..");

it("keeps the retained-database expiry boot expansion outside the fresh base schema", () => {
  const expansion = "ADD COLUMN IF NOT EXISTS handoff_expires_at timestamptz NULL";
  expect(checkoutSessionSchemaSql).not.toContain(expansion);
  expect(checkoutSchemaSql).toContain(expansion);
  expect(checkoutSchemaSql.indexOf(expansion)).toBeGreaterThan(checkoutSchemaSql.indexOf(checkoutSessionSchemaSql));
});

type ForbiddenPattern = Readonly<{
  label: string;
  pattern: RegExp;
}>;

function collectFiles(root: string): string[] {
  if (!existsSync(root)) {
    return [];
  }

  return readdirSync(root)
    .flatMap((entry) => {
      const absolute = join(root, entry);
      const stats = statSync(absolute);

      if (stats.isDirectory()) {
        return collectFiles(absolute);
      }

      return /\.(ts|tsx)$/.test(entry) && !entry.includes(".test.") ? [absolute] : [];
    })
    .sort();
}

function readText(file: string) {
  return readFileSync(file, "utf8");
}

function repoRelative(file: string) {
  return relative(repoRoot, file).replace(/\\/g, "/");
}

function assertNoPatterns(files: readonly string[], patterns: readonly ForbiddenPattern[]) {
  const failures = files.flatMap((file) => {
    const text = readText(file);
    return patterns
      .filter(({ pattern }) => pattern.test(text))
      .map(({ label }) => `${repoRelative(file)} contains ${label}`);
  });

  expect(failures).toEqual([]);
}

describe("fresh checkout read-model schemas", () => {
  it("keeps final checkout columns in base schemas with only explicit active schema evolution", () => {
    const cartAddColumns = [...checkoutCartSchemaSql.matchAll(/ADD COLUMN IF NOT EXISTS ([a-z_]+)/g)].map(
      ([, column]) => column,
    );

    expect(cartAddColumns).toEqual([
      "selected_listing_id",
      "selected_listing_seller_account_id",
      "selected_listing_seller_display_name",
      "selected_listing_seller_slug",
      "selected_listing_price_amount",
      "selected_listing_price_currency_code",
      "selected_listing_stream_version",
      "selected_listing_snapshot_source",
      "selected_listing_snapshot_captured_at",
    ]);
    expect(checkoutSellListSchemaSql).not.toMatch(/ADD COLUMN IF NOT EXISTS/i);
    // Sell-list keeps a pure base schema; column drift on long-lived databases is
    // reconciled through explicit metadata-only migrations (see #4638 pattern), not
    // inline ADD COLUMN in the base SQL.
    expect(checkoutSellListSchemaMigrations).toEqual([
      expect.objectContaining({
        migrationId: "20260907_checkout_sell_list_price_currency",
        statements: [
          expect.stringContaining("ADD COLUMN IF NOT EXISTS offer_price_currency_code text NULL"),
          expect.stringContaining("ADD COLUMN IF NOT EXISTS price_currency_code text NULL"),
        ],
      }),
      expect.objectContaining({
        migrationId: "20260714_checkout_sell_list_line_listing_id",
        statements: [expect.stringContaining("ADD COLUMN IF NOT EXISTS listing_id text NULL")],
      }),
    ]);
    expect(checkoutSellListSchemaMigrations[0]?.statements).toHaveLength(2);
    expect(checkoutSellListSchemaMigrations[1]?.statements).toHaveLength(1);
    expect(checkoutSellListSchemaMigrations.flatMap((migration) => migration.statements).join("\n")).not.toMatch(
      /SET NOT NULL/,
    );
    const sessionAddColumns = [...checkoutSessionSchemaSql.matchAll(/ADD COLUMN IF NOT EXISTS ([a-z_]+)/g)].map(
      ([, column]) => column,
    );
    expect(sessionAddColumns).toEqual(["order_write_commit_positions", "fulfillment_preview_snapshot"]);

    expect(checkoutCartSchemaSql).toContain("item_image_url text NULL");
    expect(checkoutCartSchemaSql).toContain("fulfillment_mode text NOT NULL DEFAULT 'optimize'");
    expect(checkoutCartSchemaSql).toContain("item_language_code text NULL");

    expect(checkoutCatalogProjectionSchemaSql).toContain("language_code text NOT NULL DEFAULT 'en'");
    expect(checkoutCatalogProjectionSchemaSql).toContain(
      `label_i18n jsonb NOT NULL DEFAULT '{"defaultLocale":"en","values":{}}'::jsonb`,
    );

    expect(checkoutSessionSchemaSql).toContain("shipping_address_id text NULL");
    expect(checkoutSessionSchemaSql).toContain("fulfillment_preview_revision text NULL");
    expect(checkoutSessionSchemaSql).toContain("fulfillment_preview_snapshot jsonb NULL");
    expect(checkoutSessionSchemaSql).toContain("cart_readiness_snapshot jsonb NULL");
    expect(checkoutSessionSchemaSql).toContain("submitted_offer_id text NULL");
    expect(checkoutSessionSchemaSql).toContain("order_write_commit_positions jsonb NOT NULL DEFAULT '[]'::jsonb");
    expect(checkoutSessionSchemaSql).toContain("checkout_reservations jsonb NOT NULL DEFAULT '[]'::jsonb");
    expect(checkoutSessionSchemaSql).not.toContain("ADD COLUMN IF NOT EXISTS checkout_reservations");
    expect(checkoutSessionSchemaMigrations).toEqual([
      expect.objectContaining({
        migrationId: "20260707_checkout_session_reservations",
        // A single metadata-only ADD COLUMN ... NOT NULL DEFAULT avoids the ACCESS EXCLUSIVE
        // full-table scan that hung bootstrap under live traffic (#4638).
        statements: [
          expect.stringContaining("ADD COLUMN IF NOT EXISTS checkout_reservations jsonb NOT NULL DEFAULT '[]'::jsonb"),
        ],
      }),
      expect.objectContaining({
        migrationId: "20260708_checkout_session_cancellation",
        statements: [expect.stringContaining("ADD COLUMN IF NOT EXISTS cancelled_at timestamptz NULL")],
      }),
      expect.objectContaining({
        migrationId: "20260711_checkout_session_authenticity_opt_in",
        statements: [expect.stringContaining("ADD COLUMN IF NOT EXISTS authenticity_check_opt_in jsonb NULL")],
      }),
      expect.objectContaining({
        migrationId: "20261016_checkout_session_handoff_expiry",
        statements: [expect.stringContaining("ADD COLUMN IF NOT EXISTS handoff_expires_at timestamptz NULL")],
      }),
    ]);
    expect(checkoutSessionSchemaMigrations[0]?.statements).toHaveLength(1);
    expect(checkoutSessionSchemaMigrations[0]?.statements.join("\n")).not.toMatch(/SET NOT NULL/);
  });

  it("creates the Cart Claim alias from one shared definition on fresh boot and on existing databases", () => {
    // The fresh-boot table and the ledger entry are the same definition, so a
    // database created before Cart Claim cannot keep an older shape.
    expect(checkoutCartSchemaSql).toContain(checkoutCartClaimsTableSchemaSql);
    expect(checkoutCartSchemaSql).toContain(
      "CREATE INDEX IF NOT EXISTS checkout_cart_claims_account_idx\n  ON checkout_cart_claims (account_id, source_owner_key);",
    );
    expect(checkoutCartClaimsTableSchemaSql).toContain("PRIMARY KEY (source_owner_key)");
    const whitespaceSql =
      String.raw`\0009\000A\000B\000C\000D\0020\00A0\1680` +
      String.raw`\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A` +
      String.raw`\2028\2029\202F\205F\3000\FEFF`;
    expect(checkoutCartClaimsTableSchemaSql).toContain(`CHECK (source_owner_key ~ U&'^anon_[^${whitespaceSql}]+$')`);
    expect(checkoutCartClaimsTableSchemaSql).toContain(`CHECK (account_id ~ U&'^acc_[^${whitespaceSql}]+$')`);
    expect(checkoutCartSchemaMigrations).toEqual([
      expect.objectContaining({
        migrationId: "20260907_checkout_selected_listing_price_currency",
        statements: [
          expect.stringContaining("ADD COLUMN IF NOT EXISTS selected_listing_price_currency_code text NULL"),
        ],
      }),
      expect.objectContaining({
        migrationId: "20260903_checkout_cart_claims",
        statements: [
          checkoutCartClaimsTableSchemaSql,
          expect.stringContaining("CREATE INDEX CONCURRENTLY IF NOT EXISTS checkout_cart_claims_account_idx"),
        ],
      }),
    ]);
    expect(checkoutCartSchemaMigrations[0]?.statements).toHaveLength(1);
    expect(checkoutCartSchemaMigrations[1]?.statements).toHaveLength(2);
    // The alias is written on the command path and read back in the same
    // request, so it stays logged rather than joining the unlogged projections.
    expect(checkoutCartClaimsTableSchemaSql).not.toMatch(/CREATE\s+UNLOGGED\s+TABLE/i);
    expect(readText(join(checkoutRoot, "support/runtime-support/unlogged-projection-migrations.ts"))).not.toContain(
      "checkout_cart_claims",
    );
  });

  it("composes the Cart Claim boot SQL and migration into the Checkout module without other drift", () => {
    const manifest = JSON.parse(readText(join(checkoutRoot, "context.json"))) as {
      projectionGroups?: Array<{ projectionName?: string; ownedTables?: string[]; resetStrategy?: string }>;
    };

    expect(checkoutSchemaSql).toContain("CREATE TABLE IF NOT EXISTS checkout_cart_claims");
    expect(checkoutSchemaMigrations).toEqual(expect.arrayContaining([...checkoutCartSchemaMigrations]));
    expect(checkoutSchemaMigrations.filter((migration) => migration.migrationId.includes("cart_claims"))).toHaveLength(
      1,
    );
    // Registered reset ownership: replay rebuilds the alias after a truncate.
    expect(manifest.projectionGroups?.find((group) => group.projectionName === "checkout.cart-projection")).toEqual({
      projectionName: "checkout.cart-projection",
      sourceContextNames: ["checkout"],
      ownedTables: ["checkout_cart_line_pages", "checkout_cart_claims"],
      requiredDuringBootstrap: false,
      resetStrategy: "truncate-owned-tables",
    });
  });

  it("keeps checkout inventory schema evolution before indexes that use evolved columns", () => {
    const locationEvolution = checkoutInventorySupplySchemaSql.indexOf("ALTER TABLE checkout_supply_locations");
    const locationAccountIndex = checkoutInventorySupplySchemaSql.indexOf(
      "CREATE INDEX IF NOT EXISTS checkout_supply_locations_account_idx",
    );
    const itemEvolution = checkoutInventorySupplySchemaSql.indexOf("ALTER TABLE checkout_supply_items");
    const itemAccountIndex = checkoutInventorySupplySchemaSql.indexOf(
      "CREATE INDEX IF NOT EXISTS checkout_supply_items_account_idx",
    );

    expect(locationEvolution).toBeGreaterThanOrEqual(0);
    expect(locationEvolution).toBeLessThan(locationAccountIndex);
    expect(checkoutInventorySupplySchemaSql).toContain("ADD COLUMN IF NOT EXISTS account_id text NULL");
    expect(checkoutInventorySupplySchemaSql).toContain("ADD COLUMN IF NOT EXISTS name text NOT NULL DEFAULT ''");
    expect(checkoutInventorySupplySchemaSql).toContain(
      "ADD COLUMN IF NOT EXISTS ship_from_code text NOT NULL DEFAULT ''",
    );
    expect(itemEvolution).toBeGreaterThanOrEqual(0);
    expect(itemEvolution).toBeLessThan(itemAccountIndex);
  });

  it("keeps seller-option evidence evolution and hot indexes in explicit schema migrations", () => {
    const statements = checkoutMarketplaceSellerOptionsSchemaMigrations.flatMap((migration) => migration.statements);

    expect(checkoutMarketplaceSellerOptionsSchemaSql).not.toContain(
      "checkout_marketplace_seller_options_inventory_item_idx",
    );
    expect(checkoutMarketplaceSellerOptionsSchemaSql).not.toContain(
      "checkout_marketplace_seller_options_catalog_item_idx",
    );
    expect(checkoutMarketplaceSellerOptionsSchemaSql).not.toContain(
      "checkout_marketplace_seller_options_seller_availability_idx",
    );
    expect(statements).toEqual([
      expect.stringContaining("ADD COLUMN IF NOT EXISTS price_currency_code text NULL"),
      expect.stringContaining("ADD COLUMN IF NOT EXISTS evidence_requirements jsonb NULL"),
      expect.stringContaining("ADD COLUMN IF NOT EXISTS evidence jsonb NOT NULL DEFAULT '[]'::jsonb"),
      expect.stringContaining(
        "CREATE INDEX CONCURRENTLY IF NOT EXISTS checkout_marketplace_seller_options_inventory_item_idx",
      ),
      expect.stringContaining(
        "CREATE INDEX CONCURRENTLY IF NOT EXISTS checkout_marketplace_seller_options_catalog_item_idx",
      ),
      expect.stringContaining(
        "CREATE INDEX CONCURRENTLY IF NOT EXISTS checkout_marketplace_seller_options_seller_availability_idx",
      ),
    ]);
    expect(statements[3]).toContain("ON checkout_marketplace_seller_options (inventory_item_id)");
    expect(statements[4]).toContain("ON checkout_marketplace_seller_options (catalog_catalog_item_id)");
    expect(statements[5]).toContain("ON checkout_marketplace_seller_options (seller_account_id, status)");
    expect(statements[5]).toContain("WHERE status IN ('active', 'seller-unavailable')");
  });

  it("uses the fresh Sell List confirmation read model without execution receipts", () => {
    expect(checkoutSellListSchemaSql).toContain("checkout_sell_list_confirmation_pages");
    expect(checkoutSellListSchemaSql).not.toContain("checkout_sell_list_execution_pages");
    expect(checkoutSellListSchemaSql).not.toContain("checkout_sell_list_execution_receipt_pages");
    expect(checkoutSellListSchemaSql).not.toContain("checkout_sell_list_receipt_pages (");
  });

  it("declares Sell List API routes as fresh reads of Sell List pages", () => {
    const manifest = JSON.parse(readText(join(checkoutRoot, "context.json"))) as {
      apiMounts?: Array<{
        mountPath?: string;
        readFreshnessRoutes?: Array<{
          routePath?: string;
          methods?: string[];
          dependencies?: Array<{ readModelTable?: string }>;
        }>;
      }>;
    };
    const marketplaceApi = manifest.apiMounts?.find((mount) => mount.mountPath === "/api/marketplace");

    expect(marketplaceApi?.readFreshnessRoutes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          routePath: "/account/sell-list",
          methods: ["GET", "HEAD"],
          dependencies: [
            { readModelTable: "checkout_sell_list_line_pages" },
            { readModelTable: "checkout_sell_list_confirmation_pages" },
            { readModelTable: "checkout_sell_payout_readiness_pages" },
            { readModelTable: "checkout_sell_offer_pages" },
            { readModelTable: "checkout_marketplace_seller_options" },
            { readModelTable: "checkout_supply_items" },
            { readModelTable: "checkout_supply_locations" },
            { readModelTable: "checkout_seller_accounts" },
            { readModelTable: "checkout_ship_from_addresses" },
          ],
        }),
        expect.objectContaining({
          routePath: "/guest/sell-list",
          methods: ["GET", "HEAD"],
          dependencies: [{ readModelTable: "checkout_sell_list_line_pages" }],
        }),
      ]),
    );
  });

  it("waits only for the projections a Sell List review reads", () => {
    const manifest = JSON.parse(readText(join(checkoutRoot, "context.json"))) as {
      projectionGroups: Array<{ projectionName: string; ownedTables?: string[] }>;
      apiMounts: Array<{
        mountPath: string;
        readFreshnessRoutes?: Array<{ routePath: string; dependencies: Array<{ readModelTable: string }> }>;
      }>;
    };
    const waitsFor = (routePath: string) => {
      const route = manifest.apiMounts
        .find((mount) => mount.mountPath === "/api/marketplace")
        ?.readFreshnessRoutes?.find((candidate) => candidate.routePath === routePath);
      const owners = (route?.dependencies ?? []).map(
        ({ readModelTable }) =>
          manifest.projectionGroups.find((group) => group.ownedTables?.includes(readModelTable))?.projectionName,
      );
      return [...new Set(owners)].sort();
    };

    expect(waitsFor("/account/sell-list/composite-review")).toEqual([
      "checkout-catalog-item-projection",
      "checkout-inventory-supply-projection",
      "checkout-marketplace-listing-options-projection",
      "checkout-seller-accounts-projection",
      "checkout.offer-standing-projection",
      "checkout.sell-list-projection",
    ]);
    expect(waitsFor("/guest/sell-list/composite-review")).toEqual(["checkout.sell-list-projection"]);
  });

  it("keeps the local Checkout Session projection group valid without a manifest subscription", () => {
    const manifest = JSON.parse(readText(join(checkoutRoot, "context.json"))) as {
      eventSubscriptions?: Array<{
        sourceContextName?: string;
        projectionName?: string;
      }>;
      projectionGroups?: Array<{
        projectionName?: string;
        sourceContextNames?: string[];
        ownedTables?: string[];
        requiredDuringBootstrap?: boolean;
        resetStrategy?: string;
      }>;
      apiMounts?: Array<{
        mountPath?: string;
        readFreshnessRoutes?: Array<{
          routePath?: string;
          dependencies?: Array<{ readModelTable?: string }>;
        }>;
      }>;
    };
    const marketplaceApi = manifest.apiMounts?.find((mount) => mount.mountPath === "/api/marketplace");
    const sessionFreshRead = marketplaceApi?.readFreshnessRoutes?.find(
      (route) => route.routePath === "/account/checkout-sessions/:sessionId",
    );

    expect(sessionFreshRead?.dependencies).toEqual([{ readModelTable: "checkout_session_pages" }]);
    expect(
      manifest.eventSubscriptions?.find(
        (subscription) =>
          subscription.sourceContextName === "checkout" &&
          subscription.projectionName === "checkout.session-projection",
      ),
    ).toBeUndefined();
    expect(
      manifest.projectionGroups?.find(
        (projectionGroup) => projectionGroup.projectionName === "checkout.session-projection",
      ),
    ).toEqual({
      projectionName: "checkout.session-projection",
      sourceContextNames: ["checkout"],
      ownedTables: ["checkout_session_pages"],
      requiredDuringBootstrap: false,
      resetStrategy: "truncate-owned-tables",
    });
  });

  it("exposes only fresh buy checkout route paths in customer route composition", () => {
    const manifest = JSON.parse(readText(join(checkoutRoot, "context.json"))) as {
      deployableContributions?: Array<{
        deployable?: string;
        routes?: Array<{ routeId?: string; routePath?: string; fileExport?: string }>;
      }>;
    };
    const marketplaceRoutes =
      manifest.deployableContributions
        ?.filter((contribution) => contribution.deployable === "marketplace-web")
        .flatMap((contribution) => contribution.routes ?? []) ?? [];

    expect(marketplaceRoutes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          routeId: "buy-checkout-readiness",
          routePath: "checkout/buy/readiness",
        }),
        expect.objectContaining({
          routeId: "buy-checkout-session",
          routePath: "checkout/buy/session/:sessionId",
        }),
        expect.objectContaining({
          routeId: "buy-checkout-confirmation",
          routePath: "checkout/buy/session/:sessionId/confirmation",
        }),
        expect.objectContaining({
          routeId: "sell-checkout-session",
          routePath: "checkout/sell/session/:sessionId",
        }),
        expect.objectContaining({
          routeId: "sell-checkout-confirmation",
          routePath: "checkout/sell/session/:sessionId/confirmation",
        }),
      ]),
    );
    expect(marketplaceRoutes.map((route) => route.routeId)).not.toEqual(
      expect.arrayContaining(["checkout-start", "checkout-session", "checkout-concept"]),
    );
    expect(marketplaceRoutes.map((route) => route.routePath)).not.toEqual(
      expect.arrayContaining(["checkout/start", "checkout/:sessionId", "checkout/concept"]),
    );
  });

  it("keeps customer-facing checkout surfaces free of dense old-flow and repair copy", () => {
    const customerFacingFiles = [
      ...collectFiles(join(checkoutRoot, "features", "cart", "ui")),
      ...collectFiles(join(checkoutRoot, "features", "sessions", "ui")),
      ...collectFiles(join(checkoutRoot, "routes")),
      ...collectFiles(join(repoRoot, "bounded-contexts", "discovery", "routes")),
      join(repoRoot, "contracts", "localization", "locales", "en", "checkout.ts"),
    ];
    const forbiddenCustomerCopy: readonly ForbiddenPattern[] = [
      { label: "old buy checkout start route", pattern: /\/checkout\/start|checkout\/start/ },
      { label: "old broad checkout session route", pattern: /\/checkout\/:sessionId|checkout\/:sessionId/ },
      { label: "old checkout copy", pattern: /\bold checkout\b/i },
      { label: "dense checkout fallback copy", pattern: /\bdense checkout fallback\b/i },
      { label: "adapter copy", pattern: /\badapter\b/i },
      { label: "migration or backfill copy", pattern: /\bmigration\/backfill\b|\bmigration\b|\bbackfill\b/i },
      { label: "hidden repair copy", pattern: /\bhidden repair\b/i },
      { label: "provider payload copy", pattern: /\bprovider payload\b/i },
      { label: "proof-mode helper copy", pattern: /\bproof mode\b|\bproof-mode\b|\bproof flow\b/i },
      {
        label: "diagnostic helper copy",
        pattern: /\bdiagnostic helper\b|\braw diagnostic\b|\bprovider diagnostics\b/i,
      },
      { label: "webhook replay helper copy", pattern: /\bwebhook replay\b/i },
      { label: "manual database edit copy", pattern: /\bmanual database edit\b/i },
      { label: "selected seller listing copy", pattern: /\bselected seller listing\b/i },
      { label: "stale read model copy", pattern: /\bstale read model\b/i },
    ];

    assertNoPatterns(customerFacingFiles, forbiddenCustomerCopy);
  });

  it("keeps current-flow docs and runbooks on fresh buy route names", () => {
    const currentFlowDocs = [
      "bounded-contexts/checkout/docs/guest-buy-now-freshness-verification.md",
      "docs/architecture/cookie-backed-continuation-handoff.md",
      "docs/architecture/projection-freshness-slos.md",
      "docs/architecture/projection-freshness-worker-capacity.md",
      "docs/architecture/read-after-write-route-author-checklist.md",
      "docs/runbooks/guest-buy-now-freshness-probe.md",
      "docs/runbooks/projection-freshness-audit.md",
      "docs/runbooks/push-wake-operations.md",
    ].map((file) => join(repoRoot, file));
    const oldRoutePatterns: readonly ForbiddenPattern[] = [
      { label: "old buy checkout start route", pattern: /\/checkout\/start|checkout\/start|`checkout-start`/ },
      {
        label: "old broad checkout session route",
        pattern: /\/checkout\/:sessionId|checkout\/:sessionId|`checkout-session`/,
      },
    ];

    assertNoPatterns(currentFlowDocs, oldRoutePatterns);
  });

  it("does not keep checkout deferred-payment helper localization", () => {
    const localization = readText(join(repoRoot, "contracts", "localization", "locales", "en", "checkout.ts"));

    expect(localization).not.toContain("deferred.checkout.order.proof.required");
  });
});
