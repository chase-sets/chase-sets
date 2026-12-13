import { readFileSync } from "node:fs";
import type { AuthenticatedApiEnv, ResolvedActor } from "@chase-sets/auth-context";
import { t } from "@chase-sets/localization";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { DiscoveryItemDetailRow } from "../read-model/queries";
import {
  checkSellerOverlayFixtureSelect,
  decodeSellerOverlayOfferEpoch,
  sellerOverlayFixturePlan,
} from "../read-model/seller-overlay-parity.test-support";
import { discoveryItemDetailRoutes } from "./route";
import type { DiscoveryItemDetailServices } from "./runtime";

type Case = {
  name: string;
  permissions: string[] | null;
  exists: boolean;
  query: string;
  selected: string | null;
} & ({ status: 200; offers: boolean; seller: boolean } | { status: number; error: string; key: string });

const fixture = JSON.parse(
  readFileSync(new URL("./seller-overlay-backend/route-fixture.json", import.meta.url), "utf8"),
) as {
  actorAccount: string;
  catalogItemId: string;
  reference: string;
  present: Awaited<ReturnType<DiscoveryItemDetailServices["getSellerOverlay"]>>;
  cases: Case[];
};

describe("Discovery seller overlay migration contract", () => {
  for (const example of fixture.cases) {
    it(example.name, async () => {
      const actor: ResolvedActor | null = example.permissions && {
        sessionId: "ses_fixture",
        tenantId: "tenant_fixture",
        userId: "user_fixture",
        accountId: fixture.actorAccount,
        membershipId: "member_fixture",
        roleKey: "fixture",
        permissions: example.permissions,
      };
      // Only the canonical item ID crosses the read-model seam in this route.
      const item = { catalog_item_id: fixture.catalogItemId } as DiscoveryItemDetailRow;
      const getItemDetail = vi.fn(async () => (example.exists ? item : null));
      const getSellerOverlay = vi.fn(async () => structuredClone(fixture.present));
      const app = new Hono<AuthenticatedApiEnv>();
      app.use("*", async (context, next) => {
        context.set("actor", actor);
        await next();
      });
      app.route(
        "/api/marketplace/items",
        discoveryItemDetailRoutes({
          getItemDetail,
          getSellerOverlay,
          findSimilarItems: async () => null,
          projectors: [],
        }),
      );
      const response = await app.request(`/api/marketplace/items/${fixture.reference}/seller-overlay${example.query}`);
      expect(response.status).toBe(example.status);
      expect(getItemDetail.mock.calls).toEqual(actor ? [[fixture.reference]] : []);
      if ("error" in example) {
        expect(getSellerOverlay).not.toHaveBeenCalled();
        expect(await response.json()).toEqual({ error: { code: example.error, message: t(example.key) } });
        return;
      }
      expect(getSellerOverlay.mock.calls).toEqual([
        [
          {
            accountId: fixture.actorAccount,
            catalogItemId: fixture.catalogItemId,
            selectedListingId: example.selected,
          },
        ],
      ]);
      expect(await response.json()).toEqual({
        accountOfferMatches: example.offers ? fixture.present.accountOfferMatches : [],
        sellerInventoryItems: example.seller ? fixture.present.sellerInventoryItems : [],
        hasListingStockLocation: example.seller && fixture.present.hasListingStockLocation,
        selectedSellerListing: example.seller ? fixture.present.selectedSellerListing : null,
      });
    });
  }
});

describe("seller-overlay disposable fixture boundary", () => {
  it("accepts only the reviewed statement in sequence, bound to the expected account and item", () => {
    const plan = sellerOverlayFixturePlan({
      expectedStatus: 200,
      actor: { accountId: "acct_fixture", permissions: ["listings.view", "offers.view"] },
      catalogItemId: "item_canonical",
      itemReference: "item-retired-slug",
      selectedListingId: null,
    });
    const sql = readFileSync(
      new URL("./seller-overlay-backend/src/sql/account_offer_matches.sql", import.meta.url),
      "utf8",
    );
    const query = { kind: "query", sql, step: 1 };
    expect(plan).toHaveLength(4);
    expect(checkSellerOverlayFixtureSelect(plan, 1, query)).toEqual({
      sql,
      params: ["acct_fixture", "item_canonical"],
      offerRows: true,
    });
    for (const message of [
      { ...query, step: 0 },
      { ...query, step: 2 },
      { ...query, sql: sql + ";" },
    ]) {
      expect(() => checkSellerOverlayFixtureSelect(plan, 1, message)).toThrow("Refused");
    }
    expect(() => checkSellerOverlayFixtureSelect(plan, 0, query)).toThrow("Refused");
    expect(() => checkSellerOverlayFixtureSelect(plan, 4, query)).toThrow("Refused");
  });

  it("admits no guest read and only the reference lookup for denied or missing items", () => {
    const request = { itemReference: "item-retired-slug", selectedListingId: "lst_private" };
    const reference = {
      kind: "query",
      sql: readFileSync(new URL("./seller-overlay-backend/src/sql/item_reference.sql", import.meta.url), "utf8"),
      step: 0,
    };
    const guest = sellerOverlayFixturePlan({ ...request, expectedStatus: 401, actor: null });
    expect(guest).toHaveLength(0);
    expect(() => checkSellerOverlayFixtureSelect(guest, 0, reference)).toThrow("Refused");
    for (const expectedStatus of [403, 404] as const) {
      const plan = sellerOverlayFixturePlan({
        ...request,
        expectedStatus,
        actor: { accountId: "acct_fixture", permissions: [] },
      });
      expect(plan).toHaveLength(1);
      expect(checkSellerOverlayFixtureSelect(plan, 0, reference).params).toEqual([request.itemReference]);
      expect(() => checkSellerOverlayFixtureSelect(plan, 1, reference)).toThrow("Refused");
    }
  });

  it("decodes only the wire transport's int8 text and preserves missingness for the Rust mapper", () => {
    expect(decodeSellerOverlayOfferEpoch({ rank_created_at_ms: "-1" })).toEqual({ rank_created_at_ms: -1 });
    expect(decodeSellerOverlayOfferEpoch({ rank_created_at_ms: null })).toEqual({ rank_created_at_ms: null });
    for (const rank_created_at_ms of [undefined, 1, "1e3", "8640000000000001"]) {
      expect(() => decodeSellerOverlayOfferEpoch({ rank_created_at_ms })).toThrow("Invalid fixture");
    }
  });
});
