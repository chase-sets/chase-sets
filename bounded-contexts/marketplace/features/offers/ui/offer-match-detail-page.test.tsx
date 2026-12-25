// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import type { ComponentProps } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { MarketplaceOfferMatchDetailPage } from "./offer-match-detail-page";
import type { InventoryOfferMatchListItem, OfferMatchDetail } from "./contracts";
import { privatePolicyFields } from "../../offer-policy/tests/fixtures";
import { omitPrivateOfferResponseFields } from "../api/response-shape";

const offer: OfferMatchDetail = {
  offer_id: "off_1",
  buyer_account_id: "acc_buyer",
  buyer_display_name: "Ash Ketchum",
  buyer_average_rating: "4.60",
  buyer_review_count: 7,
  catalog_catalog_item_id: "cat_charizard",
  product_id: "cat_charizard::condition:raw",
  item_title: "Charizard",
  item_subtitle: "Base Set 4/102 Holo Rare",
  selected_options: [{ dimensionId: "condition", optionId: "raw" }],
  product_summary: "Raw / Near Mint",
  price_amount: "20.00",
  price_currency_code: "USD",
  last_stream_version: 2,
  quantity_requested: 1,
  status: "submitted",
  accepted_seller_account_id: null,
  accepted_at: null,
  created_at: "2026-04-28T00:00:00.000Z",
  updated_at: "2026-04-28T00:00:00.000Z",
  fill_source: "listing",
  listing_id: "lst_1",
  listing_price_amount: "22.00",
  listing_price_currency_code: "USD",
  listing_stream_version: 3,
  listing_quantity_cap: 2,
  listing_visible_quantity: 2,
  offer_price_gap_amount: "2.00",
  offer_to_listing_price_bps: 9091,
  seller_available_quantity: 2,
  seller_listing_availability_status: "available",
  can_fulfill: true,
};

afterEach(cleanup);

function RoutedOfferMatchPage(props: ComponentProps<typeof MarketplaceOfferMatchDetailPage>) {
  const router = createMemoryRouter([{ path: "*", element: <MarketplaceOfferMatchDetailPage {...props} /> }]);
  return <RouterProvider router={router} />;
}

describe("MarketplaceOfferMatchDetailPage", () => {
  it("has no Mute action and retains Decline and Add to Sell List", () => {
    const markup = renderToString(<RoutedOfferMatchPage offer={offer} canAccept />);
    expect(markup).not.toMatch(/Mute buyer|mute-offer-buyer/i);
    expect(markup).toContain("decline-offer");
    expect(markup).toContain('value="add-selected-offer"');
  });
  it.each(["unavailable", "held", "refresh_required"] as const)(
    "renders safe %s terms without private DOM or hydration data",
    (managed_status) => {
      const loaderData = omitPrivateOfferResponseFields({
        ...offer,
        ...privatePolicyFields,
        policyId: "private",
        evidence: { marketPrice: "private" },
        managed_status,
      });
      const dom = renderToString(<RoutedOfferMatchPage offer={loaderData} canAccept />);
      const hydration = JSON.stringify(loaderData);
      for (const key of [...Object.keys(privatePolicyFields), "policyId", "marketPrice"]) {
        expect(dom).not.toContain(key);
        expect(hydration).not.toContain(key);
      }
      expect(loaderData.can_fulfill).toBe(false);
      expect(dom).toContain("disabled");
      expect(dom).toContain(
        managed_status === "held" ? "held" : managed_status === "unavailable" ? "unavailable" : "terms are out of date",
      );
    },
  );
  it("renders the offer-match overview as an elevated entity", () => {
    render(<RoutedOfferMatchPage offer={offer} canAccept />);

    expect(screen.getByRole("region", { name: "Checkout" }).textContent).toContain("$20.00");

    const root = screen.getByText("Ash Ketchum").closest(".rounded-tokenLg");
    expect(root).not.toBeNull();
    const tokens = new Set((root as HTMLElement).className.split(/\s+/));
    for (const included of ["ds-glass", "border", "border-muted", "shadow-tokenSm"])
      expect(tokens.has(included), `offer-match overview includes ${included}`).toBe(true);
    for (const excluded of ["bg-surface-2", "ds-glow"])
      expect(tokens.has(excluded), `offer-match overview excludes ${excluded}`).toBe(false);
  });

  it("routes the primary accept action through Checkout Sell List review", () => {
    const markup = renderToString(<RoutedOfferMatchPage offer={offer} canAccept />);

    expect(markup).toContain('action="/account/sell-list"');
    expect(markup).toContain('name="intent" value="add-selected-offer"');
    expect(markup).toContain('name="offerId" value="off_1"');
    expect(markup).toContain('name="buyerDisplayName" value="Ash Ketchum"');
    expect(markup).toContain('name="offerPriceAmount" value="20.00"');
    expect(markup).toContain('name="catalogItemId" value="cat_charizard"');
    expect(markup).toContain('name="productId" value="cat_charizard::condition:raw"');
    expect(markup).not.toContain('name="feeQuoteFingerprint"');
    expect(markup).not.toContain('value="accept-offer"');
  });
});

describe("MarketplaceOfferMatchDetailPage for an inventory Match", () => {
  const inventoryOffer: InventoryOfferMatchListItem = {
    offer_id: "off_inventory",
    buyer_account_id: "acc_buyer",
    buyer_display_name: "Ash Ketchum",
    catalog_catalog_item_id: "cat_charizard",
    product_id: "cat_charizard::condition:raw",
    item_title: "Charizard",
    item_subtitle: null,
    selected_options: [],
    product_summary: null,
    price_amount: "20.00",
    price_currency_code: "USD",
    last_stream_version: 2,
    quantity_requested: 2,
    status: "submitted",
    accepted_seller_account_id: null,
    accepted_at: null,
    created_at: "2026-04-28T00:00:00.000Z",
    updated_at: "2026-04-28T00:00:00.000Z",
    fill_source: "inventory",
    can_fulfill: false,
    inventory_item_id: "inv_1",
    inventory_available_quantity: 3,
  };

  it("links covering stock to the new-Listing form and renders no Accept, Decline or Add to Sell List", () => {
    const markup = renderToString(<RoutedOfferMatchPage offer={inventoryOffer} canAccept />);

    expect(markup).toContain('href="/account/listings/new?inventoryItemId=inv_1&amp;recommendedPrice=20.00"');
    expect(markup).toContain("List it to fill this offer");
    expect(markup).not.toContain("Accept offer match");
    expect(markup).not.toContain("decline-offer");
    expect(markup).not.toContain("add-selected-offer");
  });

  it("shows Not enough stock with no action when stock is short", () => {
    const markup = renderToString(
      <RoutedOfferMatchPage offer={{ ...inventoryOffer, inventory_available_quantity: 1 }} canAccept />,
    );

    expect(markup).toContain("Not enough stock");
    expect(markup).not.toContain("/account/listings/new");
    expect(markup).not.toContain("decline-offer");
    expect(markup).not.toContain("add-selected-offer");
  });
});
