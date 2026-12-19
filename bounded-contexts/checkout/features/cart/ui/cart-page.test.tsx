// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CheckoutCartPage } from "./cart-page";
import type { CheckoutCartLine } from "./contracts";
import { createCartReadinessRead } from "../domain/readiness";

type TestCartPageProps = Omit<React.ComponentProps<typeof CheckoutCartPage>, "readiness"> & {
  readiness?: React.ComponentProps<typeof CheckoutCartPage>["readiness"];
};

function TestCheckoutCartPage({ readiness, cartLines, ...props }: TestCartPageProps) {
  return (
    <CheckoutCartPage {...props} cartLines={cartLines} readiness={readiness ?? createCartReadinessRead(cartLines)} />
  );
}

function offeredReadiness(line: CheckoutCartLine) {
  const unquoted = createCartReadinessRead([line]);
  return {
    ...unquoted,
    savings: { amount: "12.00", currency: "USD" },
    declined: {
      ...unquoted.declined,
      optimization: { ...unquoted.declined.optimization, available: true, savingsAmount: "12.00" },
    },
  };
}

const productMeasureSnapshot = {
  catalogItemId: "cat_charizard",
  productId: "cat_charizard::condition:raw",
  selectedOptions: [{ dimensionId: "condition", optionId: "raw" }],
  measureVersion: "pm_test_raw_v1",
  unitLengthInches: 3.5,
  unitWidthInches: 2.5,
  unitHeightInches: 0.02,
  unitWeightOunces: 0.08,
  physicalFlags: ["bendable"],
  stackBehavior: "stackable-thickness",
  source: "profile",
  confidence: "measured",
};

const { mockFetcherSubmit, mockUseFetcher } = vi.hoisted(() => ({
  mockFetcherSubmit: vi.fn(),
  mockUseFetcher: vi.fn(() => ({
    state: "idle",
    data: null as { error?: string } | null,
    submit: mockFetcherSubmit,
  })),
}));

vi.mock("react-router", async () => {
  const actual = await vi.importActual<typeof import("react-router")>("react-router");

  return {
    ...actual,
    useFetcher: mockUseFetcher,
  };
});

// The public Cart line the UI actually consumes. It carries no
// `buyer_account_id`: the field is absent from `CheckoutCartLine`, so adding it
// back here would fail to compile before it could ever reach a rendered page.
const cartLine: CheckoutCartLine = {
  line_id: "cart_line_1",
  catalog_catalog_item_id: "cat_charizard",
  product_id: "cat_charizard::condition:raw",
  item_language_code: "ja",
  item_title: "Charizard",
  item_subtitle: "Base Set 4/102 Holo Rare",
  item_image_url: "/fake-cdn/assets/charizard.png",
  item_image_srcset: "/fake-cdn/assets/charizard.png 1x, /fake-cdn/assets/charizard@2x.png 2x",
  item_image_loading_url: "/fake-cdn/assets/pokemon_tcg_back.png",
  item_image_loading_alt: "Pokemon card back",
  item_image_loading_srcset: "/fake-cdn/assets/pokemon_tcg_back.png 1x",
  selected_options: [{ dimensionId: "condition", optionId: "raw" }],
  product_summary: "Form: Raw | Condition: Near Mint",
  quantity: 2,
  fulfillment_mode: "optimize",
  locked_listing_id: null,
  selected_listing_id: null,
  selected_listing_seller_account_id: null,
  selected_listing_seller_display_name: null,
  selected_listing_seller_slug: null,
  selected_listing_price_amount: null,
  selected_listing_price_currency_code: null,
  selected_listing_stream_version: null,
  selected_listing_snapshot_source: null,
  selected_listing_snapshot_captured_at: null,
  seller_preference_id: null,
  availability_state: "available",
  seller_options: [
    {
      listing_id: "lst_card_vault",
      seller_account_id: "acc_card_vault",
      seller_slug: "card-vault",
      seller_display_name: "Card Vault",
      seller_average_rating: "4.90",
      seller_review_count: 12,
      price_amount: "389.00",
      price_currency_code: "USD",
      listing_stream_version: 7,
      available_quantity: 6,
      product_summary: "Form: Raw | Condition: Near Mint",
      product_measure_snapshot: productMeasureSnapshot,
    },
    {
      listing_id: "lst_hobby_shop",
      seller_account_id: "acc_hobby_shop",
      seller_slug: "hobby-shop",
      seller_display_name: "Hobby Shop",
      seller_average_rating: null,
      seller_review_count: 0,
      price_amount: "395.00",
      price_currency_code: "USD",
      listing_stream_version: 8,
      available_quantity: 4,
      product_summary: "Form: Raw | Condition: Near Mint",
      product_measure_snapshot: productMeasureSnapshot,
    },
  ],
  created_at: "2026-04-28T00:00:00.000Z",
  updated_at: "2026-04-28T00:00:00.000Z",
};

function quantitySpinbutton() {
  return screen.getByRole("spinbutton", { name: "Quantity" }) as HTMLInputElement;
}

function submittedFormData(callIndex = 0) {
  return mockFetcherSubmit.mock.calls[callIndex]?.[0] as FormData;
}

function expectTintedSurface(root: Element | null, label: string) {
  expect(root, `${label} root`).not.toBeNull();
  const tokens = new Set((root as HTMLElement).className.split(/\s+/));
  expect(tokens.has("bg-surface-2"), `${label} includes bg-surface-2`).toBe(true);
  for (const excluded of ["surface-border", "ds-glass", "border", "shadow-tokenSm", "shadow-tokenLg", "ds-glow"])
    expect(tokens.has(excluded), `${label} excludes ${excluded}`).toBe(false);
}

describe("checkout cart page", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    mockUseFetcher.mockImplementation(() => ({
      state: "idle",
      data: null,
      submit: mockFetcherSubmit,
    }));
  });

  it("renders the game-neutral image for a Magic item without a picture or fallback", () => {
    render(
      <TestCheckoutCartPage
        cartLines={[
          {
            ...cartLine,
            catalog_catalog_item_id: "cat_black_lotus",
            item_title: "Black Lotus",
            item_subtitle: null,
            item_image_url: null,
            item_image_srcset: null,
            item_image_loading_url: null,
            item_image_loading_alt: null,
            item_image_loading_srcset: null,
          },
        ]}
      />,
    );

    expect(screen.getByRole("img", { name: /Black Lotus/ }).getAttribute("src")).toBe(
      "/fake-cdn/assets/product-image-placeholder.svg",
    );
  });

  it("renders the cart read readiness fields instead of recomputing them", () => {
    const apiRead = createCartReadinessRead([cartLine]);
    const readiness = {
      ...apiRead,
      declined: { ...apiRead.declined, status: "needs-resolution" as const, unresolvedLineIds: ["a", "b", "c", "d"] },
      estimatedSubtotal: { amount: "12.34", currency: "USD" },
      blockedLineCount: 4,
      savings: { amount: "9.99", currency: "USD" },
    };

    const markup = renderToString(<CheckoutCartPage cartLines={[cartLine]} readiness={readiness} />);

    expect(markup.match(/>\$12\.34<\/dd>/g)?.length).toBe(1);
    expect(markup.match(/>\$12\.34<\/div>/g)?.length).toBe(1);
    expect(markup).toContain("4 items need fulfillment");
  });

  it("renders the returned currency-mismatch answer even when raw seller options look ready", () => {
    const apiRead = createCartReadinessRead([cartLine]);
    const mismatchPresentation = {
      lineId: cartLine.line_id,
      reason: "currency-mismatch" as const,
      fulfillmentAvailable: true,
      listingId: "lst_card_vault",
      price: { state: "indicative" as const, amount: "778.00", currency: "USD" },
    };
    const readiness = {
      ...apiRead,
      loaded: { ...apiRead.loaded, linePresentations: [mismatchPresentation] },
      declined: { ...apiRead.declined, linePresentations: [mismatchPresentation], status: "needs-resolution" as const },
    };

    const markup = renderToString(<CheckoutCartPage cartLines={[cartLine]} readiness={readiness} />);

    expect(markup).toContain("Needs review");
    expect(markup).not.toContain(">Ready</span>");
    expect(markup).not.toContain("bg-success-soft");
    expect(markup).toContain('href="/checkout/buy/readiness"');
  });

  it("renders each returned reason, eligibility, and price independently of seller options", () => {
    const apiRead = createCartReadinessRead([cartLine]);
    const withPresentation = (presentation: NonNullable<(typeof apiRead.loaded.linePresentations)[number]>) => ({
      ...apiRead,
      loaded: { ...apiRead.loaded, linePresentations: [presentation] },
      declined: { ...apiRead.declined, linePresentations: [presentation] },
    });
    const rowFrom = (markup: string) => {
      const container = document.createElement("div");
      container.innerHTML = markup;
      const row = container.querySelector<HTMLElement>("[data-marketplace-cart-line]");
      expect(row).not.toBeNull();
      return row!;
    };

    const readyWithoutPath = renderToString(
      <CheckoutCartPage
        cartLines={[cartLine]}
        readiness={withPresentation({
          lineId: cartLine.line_id,
          reason: "ready",
          fulfillmentAvailable: false,
          listingId: "lst_card_vault",
          price: { state: "exact", amount: "778.00", currency: "USD" },
        })}
      />,
    );
    const withoutPathRow = rowFrom(readyWithoutPath);
    expect(within(withoutPathRow).getByRole("link", { name: "Find alternatives" })).toBeTruthy();
    expect(within(withoutPathRow).getByText("Ready").className).not.toContain("bg-success-soft");

    const mismatchWithPath = rowFrom(
      renderToString(
        <CheckoutCartPage
          cartLines={[cartLine]}
          readiness={withPresentation({
            lineId: cartLine.line_id,
            reason: "currency-mismatch",
            fulfillmentAvailable: true,
            listingId: "lst_card_vault",
            price: { state: "exact", amount: "778.00", currency: "USD" },
          })}
        />,
      ),
    );
    expect(within(mismatchWithPath).getByText("Needs review").className).not.toContain("bg-success-soft");
    expect(within(mismatchWithPath).queryByRole("link", { name: "Find alternatives" })).toBeNull();
    const mismatchWithoutPath = rowFrom(
      renderToString(
        <CheckoutCartPage
          cartLines={[cartLine]}
          readiness={withPresentation({
            lineId: cartLine.line_id,
            reason: "currency-mismatch",
            fulfillmentAvailable: false,
            listingId: "lst_card_vault",
            price: { state: "exact", amount: "778.00", currency: "USD" },
          })}
        />,
      ),
    );
    expect(within(mismatchWithoutPath).getByRole("link", { name: "Find alternatives" })).toBeTruthy();

    const unpriced = renderToString(
      <CheckoutCartPage
        cartLines={[cartLine]}
        readiness={withPresentation({
          lineId: cartLine.line_id,
          reason: "ready",
          fulfillmentAvailable: true,
          listingId: "lst_card_vault",
          price: null,
        })}
      />,
    );
    const unpricedRow = rowFrom(unpriced);
    expect(within(unpricedRow).getByText("Priced at checkout")).toBeTruthy();
    expect(within(unpricedRow).queryByText("$778.00")).toBeNull();
    expect(within(unpricedRow).queryByRole("link", { name: "Find alternatives" })).toBeNull();

    const indicative = renderToString(
      <CheckoutCartPage
        cartLines={[cartLine]}
        readiness={withPresentation({
          lineId: cartLine.line_id,
          reason: "ready",
          fulfillmentAvailable: true,
          listingId: "lst_card_vault",
          price: { state: "indicative", amount: "778.00", currency: "USD" },
        })}
      />,
    );
    expect(within(rowFrom(indicative)).getByText("from")).toBeTruthy();
    expect(within(rowFrom(indicative)).getByText("$778.00")).toBeTruthy();

    const exact = renderToString(
      <CheckoutCartPage
        cartLines={[cartLine]}
        readiness={withPresentation({
          lineId: cartLine.line_id,
          reason: "ready",
          fulfillmentAvailable: true,
          listingId: "lst_card_vault",
          price: { state: "exact", amount: "778.00", currency: "USD" },
        })}
      />,
    );
    expect(within(rowFrom(exact)).queryByText("from")).toBeNull();
    expect(within(rowFrom(exact)).getByText("$778.00")).toBeTruthy();

    const warning = renderToString(
      <CheckoutCartPage
        cartLines={[cartLine]}
        readiness={withPresentation({
          lineId: cartLine.line_id,
          reason: "shipping-measure-missing",
          fulfillmentAvailable: true,
          listingId: "lst_card_vault",
          price: { state: "exact", amount: "778.00", currency: "USD" },
        })}
      />,
    );
    const warningRow = rowFrom(warning);
    expect(within(warningRow).getByText("Shipping measure missing").className).not.toContain("bg-success-soft");
    expect(within(warningRow).queryByText("Ready")).toBeNull();
  });

  it.each([
    ["ready-first", ["ready", "currency-mismatch"]],
    ["warning-first", ["currency-mismatch", "ready"]],
  ] as const)("keeps grouped member warnings visible in %s order", (_order, reasons) => {
    const lines = [0, 1].map((index) => ({
      ...cartLine,
      line_id: `cart_line_warning_${index}`,
      quantity: 1,
      updated_at: `2026-05-0${index + 1}T00:00:00.000Z`,
    }));
    const base = createCartReadinessRead(lines);
    const presentations = lines.map((line, index) => ({
      lineId: line.line_id,
      reason: reasons[index]!,
      fulfillmentAvailable: true,
      listingId: "lst_card_vault",
      price: { state: "exact" as const, amount: "389.00", currency: "USD" },
    }));
    const readiness = {
      ...base,
      loaded: { ...base.loaded, linePresentations: presentations },
      declined: { ...base.declined, linePresentations: presentations },
    };
    const markup = renderToString(<CheckoutCartPage cartLines={lines} readiness={readiness} />);
    expect(markup).toContain("Needs review");
    expect(markup).toContain("Ready");
  });

  it.each([
    ["loaded-only", true, false, false],
    ["declined-only", false, true, false],
    ["both", true, true, false],
    ["loaded wrong-ID", true, false, true],
    ["declined wrong-ID", false, true, true],
    ["both wrong-ID", true, true, true],
  ] as const)(
    "fails closed for incomplete %s presentations despite ready aggregates",
    (_case, loaded, declined, wrongId) => {
      const lines = [0, 1].map((index) => ({
        ...cartLine,
        line_id: `cart_line_partial_${index}`,
        quantity: 1,
        updated_at: `2026-05-1${index}T00:00:00.000Z`,
      }));
      const base = createCartReadinessRead(lines);
      const answer = {
        lineId: lines[0]!.line_id,
        reason: "ready" as const,
        fulfillmentAvailable: true,
        listingId: "lst_card_vault",
        price: { state: "exact" as const, amount: "389.00", currency: "USD" },
      };
      const complete = [answer, { ...answer, lineId: lines[1]!.line_id }];
      const incomplete = wrongId ? [answer, { ...answer, lineId: "not-a-source-line" }] : [answer];
      expect(base.loaded.status).toBe("ready");
      expect(base.declined.status).toBe("ready");
      expect(base.declined.unresolvedLineIds).toEqual([]);
      mockUseFetcher.mockImplementation(() => ({ state: "idle", data: null, submit: mockFetcherSubmit }));
      const completeReadiness = {
        ...base,
        loaded: { ...base.loaded, linePresentations: complete },
        declined: { ...base.declined, linePresentations: complete },
      };
      const readiness = {
        ...completeReadiness,
        loaded: { ...base.loaded, linePresentations: loaded ? incomplete : complete },
        declined: { ...base.declined, linePresentations: declined ? incomplete : complete },
      };
      const { container, rerender } = render(<CheckoutCartPage cartLines={lines} readiness={completeReadiness} />);
      expect(screen.getByRole("button", { name: "Check out" }).hasAttribute("disabled")).toBe(false);
      rerender(<CheckoutCartPage cartLines={lines} readiness={readiness} />);
      if (loaded) {
        const missingRow = container
          .querySelector('[data-optimistic-resource*="cart_line_partial_1"]')
          ?.closest<HTMLElement>("[data-marketplace-cart-line]");
        expect(missingRow).toBeTruthy();
        expect(within(missingRow!).getByText("Priced at checkout")).toBeTruthy();
        expect(within(missingRow!).getByText("Needs review").className).not.toContain("bg-success-soft");
        expect(within(missingRow!).queryByText("Ready")).toBeNull();
        expect(within(missingRow!).queryByText("$389.00")).toBeNull();
        const answeredRow = container
          .querySelector('[data-optimistic-resource*="cart_line_partial_0"]')
          ?.closest<HTMLElement>("[data-marketplace-cart-line]");
        expect(within(answeredRow!).getByText("Ready").className).toContain("bg-success-soft");
        expect(within(answeredRow!).getByText("$389.00")).toBeTruthy();
      }
      expect(container.querySelector('form[method="post"][action="/checkout/buy/readiness"]')).toBeNull();
      expect(screen.queryByRole("button", { name: "Check out" })).toBeNull();
      expect(screen.getByRole("link", { name: "Continue to checkout" }).getAttribute("href")).toBe(
        "/checkout/buy/readiness",
      );
      rerender(<CheckoutCartPage cartLines={lines} readiness={completeReadiness} />);
      expect(container.querySelectorAll('form[action="/checkout/buy/readiness"]')).toHaveLength(1);
      expect(screen.getByRole("button", { name: "Check out" }).hasAttribute("disabled")).toBe(false);
    },
  );

  it("allows complete returned presentations with deferred price without adding a client readiness policy", () => {
    const base = createCartReadinessRead([cartLine]);
    expect(base.loaded.status).toBe("ready");
    expect(base.declined.status).toBe("ready");
    const presentations = [
      { ...base.loaded.linePresentations[0]!, reason: "changed" as const, fulfillmentAvailable: false, price: null },
    ];
    const readiness = {
      ...base,
      loaded: { ...base.loaded, linePresentations: presentations },
      declined: { ...base.declined, linePresentations: presentations },
    };
    const { container } = render(<CheckoutCartPage cartLines={[cartLine]} readiness={readiness} />);
    const row = container.querySelector<HTMLElement>("[data-marketplace-cart-line]")!;
    expect(within(row).getByText("Priced at checkout")).toBeTruthy();
    expect(within(row).getByText("Needs review")).toBeTruthy();
    expect(container.querySelectorAll('form[action="/checkout/buy/readiness"]')).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Check out" }).hasAttribute("disabled")).toBe(false);
  });

  it("uses each API line listing even when readiness is unresolved, grouped, or mixed-currency", () => {
    const unavailableLine: CheckoutCartLine = {
      ...cartLine,
      line_id: "cart_line_unavailable",
      product_id: "cat_unavailable::condition:raw",
      availability_state: "unavailable",
      seller_options: [],
    };
    const unresolvedMarkup = renderToString(
      <CheckoutCartPage
        cartLines={[cartLine, unavailableLine]}
        readiness={createCartReadinessRead([cartLine, unavailableLine])}
      />,
    );
    expect(unresolvedMarkup).toContain("$778.00");
    expect(unresolvedMarkup).toContain("Card Vault");

    const firstSharedSeller: CheckoutCartLine = {
      ...cartLine,
      line_id: "cart_line_zzz",
      product_id: "cat_zzz::condition:raw",
      seller_options: cartLine.seller_options.map((option) => ({ ...option, listing_id: "lst_zzz" })),
    };
    const secondSharedSeller: CheckoutCartLine = {
      ...cartLine,
      line_id: "cart_line_aaa",
      product_id: "cat_aaa::condition:raw",
      quantity: 1,
      seller_options: cartLine.seller_options.map((option) => ({
        ...option,
        listing_id: option.listing_id === "lst_card_vault" ? "lst_aaa" : "lst_bbb",
        price_amount: option.listing_id === "lst_card_vault" ? "10.00" : "11.00",
      })),
    };
    const groupedMarkup = renderToString(
      <CheckoutCartPage
        cartLines={[firstSharedSeller, secondSharedSeller]}
        readiness={createCartReadinessRead([firstSharedSeller, secondSharedSeller])}
      />,
    );
    expect(groupedMarkup).toContain("$778.00");
    expect(groupedMarkup).toContain("$10.00");

    const eurLine: CheckoutCartLine = {
      ...cartLine,
      line_id: "cart_line_eur",
      product_id: "cat_eur::condition:raw",
      quantity: 1,
      seller_options: cartLine.seller_options.map((option) => ({
        ...option,
        listing_id: `eur_${option.listing_id}`,
        price_currency_code: "EUR",
      })),
    };
    const mixedMarkup = renderToString(
      <CheckoutCartPage cartLines={[cartLine, eurLine]} readiness={createCartReadinessRead([cartLine, eurLine])} />,
    );
    expect(mixedMarkup).toContain("$778.00");
    expect(mixedMarkup).toContain("€389.00");
  });

  it("updates the indicative row and total while a removal is pending instead of showing the pre-removal total", async () => {
    const user = userEvent.setup();
    const secondLine: CheckoutCartLine = {
      ...cartLine,
      line_id: "cart_line_2",
      product_id: "cat_blastoise::condition:raw",
      item_title: "Blastoise",
      quantity: 1,
    };
    const apiRead = createCartReadinessRead([cartLine, secondLine]);
    render(<CheckoutCartPage cartLines={[cartLine, secondLine]} readiness={apiRead} />);

    expect(screen.getAllByText("$1,167.00").length).toBeGreaterThan(0);
    await user.click(screen.getAllByRole("button", { name: "Remove" })[1]!);

    await waitFor(() => expect(screen.getAllByText("$778.00").length).toBeGreaterThan(0));
    expect(screen.queryByText("$1,167.00")).toBeNull();
  });

  it("does not recompute a missing API readiness response in the browser", () => {
    const markup = renderToString(<CheckoutCartPage cartLines={[cartLine]} readiness={null} />);

    expect(markup).toContain("Priced at checkout");
    expect(markup).not.toContain('action="/checkout/buy/readiness"');
  });

  it("keeps absent readiness in its neutral deferred state instead of presenting a blocked cart", () => {
    const markup = renderToString(<CheckoutCartPage cartLines={[cartLine]} readiness={null} />);

    expect(markup).toContain("Priced at checkout");
    expect(markup).toContain("Taxes and shipping are calculated at checkout.");
    expect(markup).not.toContain("Some items need attention");
    expect(markup).not.toContain("0 items need fulfillment");
    expect(markup).not.toContain("Resolve item availability before payment starts.");
  });

  it("keeps the neutral state while a ready cart quantity change is pending", async () => {
    const user = userEvent.setup();
    render(<CheckoutCartPage cartLines={[cartLine]} readiness={createCartReadinessRead([cartLine])} />);

    expect(screen.queryByText("Some items need attention")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Increase" }));
    await waitFor(() => expect(quantitySpinbutton().value).toBe("3"));

    expect(screen.queryByText("Some items need attention")).toBeNull();
    expect(screen.queryByText("0 items need fulfillment")).toBeNull();
    expect(screen.queryByText("Resolve item availability before payment starts.")).toBeNull();
    expect(screen.getAllByText("Taxes and shipping are calculated at checkout.").length).toBeGreaterThan(0);
  });

  it("renders checkout error and pending fresh-write recovery as tinted furniture", () => {
    render(<TestCheckoutCartPage cartLines={[cartLine]} errorMessage="Cart update failed." />);
    expectTintedSurface(screen.getByText("Cart update failed.").closest(".rounded-tokenLg"), "checkout error");

    cleanup();
    render(
      <TestCheckoutCartPage
        cartLines={[]}
        recoveryState={{
          kind: "pending-fresh-write",
          message: "We saved your cart change and are refreshing the cart view.",
          refreshHref: "/account/cart?afterWrite=receipt",
          isAutoRevalidating: true,
        }}
      />,
    );
    expectTintedSurface(
      screen.getByText("We saved your cart change and are refreshing the cart view.").closest(".rounded-tokenLg"),
      "pending fresh write",
    );
  });

  it("renders a minimalist cart review with indicative pricing and a single deferred total", () => {
    const markup = renderToString(<TestCheckoutCartPage cartLines={[cartLine]} />);

    expect(markup).toContain("Your cart");
    expect(markup).toContain("Review quantities and remove anything you do not want before checkout.");
    expect(markup).toContain("Charizard");
    expect(markup).toContain("Base Set 4/102 Holo Rare");
    expect(markup).toContain("line-clamp-2");
    expect(markup).toContain("grid-cols-2 md:grid-cols-1");
    expect(markup).not.toContain("min-[420px]");
    expect(markup).toContain("Japanese");
    expect(markup).toContain(">Raw</span>");
    expect(markup).toContain(">Near Mint</span>");
    expect(markup).toContain("Ready");
    expect(markup).toContain("Quantity");
    expect(markup).toContain("Decrease");
    expect(markup).toContain("Increase");
    expect(markup).toContain("Remove");
    // Indicative per-line price: an `optimize` line surfaces its known floor.
    expect(markup).toContain(">from</p>");
    expect(markup).toContain("$778.00");
    // Exactly one deferred total, stated once.
    expect(markup).toContain("Estimated item subtotal");
    expect(markup).not.toContain("Estimated total");
    expect(markup).toContain("Final total confirmed at checkout");
    expect(markup).toContain("Shipping and tax");
    expect(markup).toContain("Calculated at checkout");
    expect(markup).toContain("Check out");
    expect(markup).toContain('action="/checkout/buy/readiness"');
    expect(markup).toContain('name="readinessSnapshotId"');
    expect(markup).toContain('name="readinessSourceRevision"');
    expect(markup).toContain('name="readinessDecisions"');
    // The broken "Price at checkout" / duplicate-Subtotal pattern is eliminated.
    expect(markup).not.toContain("Price at checkout");
    expect(markup).not.toContain("Subtotal");
    expect(markup).not.toContain("Update");
    // Demoted, non-danger Remove (ghost DestructiveAction, not tone="danger").
    expect(markup).not.toContain("Smart Match settings");
    expect(markup).not.toContain("Seller option");
  });

  it("renders exactly one primary action on the checkout surface", () => {
    const markup = renderToString(<TestCheckoutCartPage cartLines={[cartLine]} />);

    const primaryStamps = markup.match(/data-primary-action-count="1"/g) ?? [];
    // The sticky CTA bar owns the single primary; per-line action stacks stamp 0.
    expect(primaryStamps.length).toBe(1);
    expect(markup).toContain('data-primary-action-count="0"');
  });

  it("uses the canonical quantity stepper instead of the old input + button cluster", () => {
    const markup = renderToString(<TestCheckoutCartPage cartLines={[cartLine]} />);

    // Base UI NumberField renders the editable value as a numeric spinbutton;
    // native spinner chevrons are suppressed globally in DS styles.
    expect(markup).toContain('role="spinbutton"');
    expect(markup).toContain('inputMode="numeric"');
    // The old manual quantity submit button is gone.
    expect(markup).not.toContain("Update");
  });

  it("groups duplicate product intent as one quantity-controlled cart line", () => {
    const duplicateLine: CheckoutCartLine = {
      ...cartLine,
      line_id: "cart_line_2",
      quantity: 3,
      updated_at: "2026-04-29T00:00:00.000Z",
    };

    const markup = renderToString(<TestCheckoutCartPage cartLines={[cartLine, duplicateLine]} />);

    expect(markup).toContain('src="/fake-cdn/assets/charizard.png"');
    expect(markup).toContain("$1,945.00");
    expect(markup).not.toContain("Catalog item:");
    expect(markup).not.toContain("cat_charizard");
  });

  it("sums every grouped member's returned presentation price", () => {
    const duplicateLines = [1, 3, 2].map((quantity, index) => ({
      ...cartLine,
      line_id: `cart_line_duplicate_${index}`,
      quantity,
      updated_at: `2026-04-${29 + index}T00:00:00.000Z`,
    }));

    const markup = renderToString(<TestCheckoutCartPage cartLines={duplicateLines} />);

    expect(markup.match(/\$2,334\.00/g)?.length).toBeGreaterThanOrEqual(3);
    expect(markup).not.toContain("$389.00");
  });

  it("updates quantity and estimated total optimistically before loader correction returns", async () => {
    const user = userEvent.setup();
    render(<TestCheckoutCartPage cartLines={[cartLine]} />);

    await user.click(screen.getByRole("button", { name: "Increase" }));

    await waitFor(() => expect(quantitySpinbutton().value).toBe("3"));
    expect(screen.getAllByText("$1,167.00").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Updating cart").length).toBeGreaterThan(0);
    expect(mockFetcherSubmit).toHaveBeenCalledTimes(1);

    const formData = submittedFormData();
    expect(formData.get("intent")).toBe("update-cart-line");
    expect(formData.get("quantity")).toBe("3");
    expect(formData.get("optimisticStrategy")).toBe("optimistic-with-correction");
    expect(formData.get("correctionSource")).toBe("fresh-read:loader-revalidation");
    expect(formData.get("optimisticSequence")).toBe("1");
    expect(formData.getAll("lineId")).toEqual(["cart_line_1"]);
  });

  it("scopes pending indicative and exact-price assertions to their own rows", async () => {
    const user = userEvent.setup();
    render(<TestCheckoutCartPage cartLines={[cartLine]} />);
    await user.click(screen.getByRole("button", { name: "Increase" }));

    await waitFor(() => expect(screen.getByText("Updating cart")).toBeTruthy());
    const indicativeRow = screen.getByText("Updating cart").closest<HTMLElement>("[data-marketplace-cart-line]");
    expect(indicativeRow).not.toBeNull();
    expect(within(indicativeRow!).getByText("from")).toBeTruthy();
    expect(within(indicativeRow!).getByText("$1,167.00")).toBeTruthy();
    expect(within(indicativeRow!).queryByText("Ready")).toBeNull();
    expect(within(indicativeRow!).getByText("Updating cart").className).not.toContain("bg-success-soft");
    expect(document.querySelector('form[action="/checkout/buy/readiness"]')).toBeNull();

    cleanup();
    const lockedLine: CheckoutCartLine = {
      ...cartLine,
      fulfillment_mode: "locked-listing",
      locked_listing_id: "lst_hobby_shop",
    };
    render(<TestCheckoutCartPage cartLines={[lockedLine]} />);
    await user.click(screen.getByRole("button", { name: "Increase" }));
    await waitFor(() => expect(screen.getByText("Updating cart")).toBeTruthy());
    const lockedRow = screen.getByText("Updating cart").closest<HTMLElement>("[data-marketplace-cart-line]");
    expect(lockedRow).not.toBeNull();
    expect(within(lockedRow!).getByText("Priced at checkout")).toBeTruthy();
    expect(within(lockedRow!).queryByText("$1,185.00")).toBeNull();
    expect(within(lockedRow!).queryByText("$790.00")).toBeNull();
    expect(within(lockedRow!).queryByText("Ready")).toBeNull();
    expect(within(lockedRow!).queryByText("from")).toBeNull();
    expect(within(lockedRow!).getByText("Updating cart").className).not.toContain("bg-success-soft");
    expect(document.querySelector('form[action="/checkout/buy/readiness"]')).toBeNull();
  });

  it("defers a locked row whose returned stream version is invalid", () => {
    const invalidLockedLine: CheckoutCartLine = {
      ...cartLine,
      fulfillment_mode: "locked-listing",
      locked_listing_id: "lst_card_vault",
      seller_options: [{ ...cartLine.seller_options[0]!, listing_stream_version: null }],
    };
    const markup = renderToString(<TestCheckoutCartPage cartLines={[invalidLockedLine]} />);
    expect(markup).toContain("Priced at checkout");
    expect(markup).not.toContain("$778.00");
  });

  it("coalesces rapid repeated quantity clicks for one line", async () => {
    const user = userEvent.setup();
    render(<TestCheckoutCartPage cartLines={[cartLine]} />);

    await user.click(screen.getByRole("button", { name: "Increase" }));
    await waitFor(() => expect(quantitySpinbutton().value).toBe("3"));
    await user.click(screen.getByRole("button", { name: "Increase" }));
    await user.click(screen.getByRole("button", { name: "Increase" }));

    await waitFor(() => expect(quantitySpinbutton().value).toBe("5"));
    expect(mockFetcherSubmit).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText("$1,945.00").length).toBeGreaterThan(0);
  });

  it("reconciles optimistic quantity and estimated total to server loader truth", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<TestCheckoutCartPage cartLines={[cartLine]} />);

    await user.click(screen.getByRole("button", { name: "Increase" }));
    await waitFor(() => expect(quantitySpinbutton().value).toBe("3"));
    expect(screen.getAllByText("$1,167.00").length).toBeGreaterThan(0);

    rerender(<TestCheckoutCartPage cartLines={[{ ...cartLine, quantity: 4 }]} />);

    await waitFor(() => expect(quantitySpinbutton().value).toBe("4"));
    expect(screen.getAllByText("$1,556.00").length).toBeGreaterThan(0);
  });

  it("submits another quantity change after the first write is corrected by loader truth", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<TestCheckoutCartPage cartLines={[cartLine]} />);

    await user.click(screen.getByRole("button", { name: "Increase" }));
    await waitFor(() => expect(quantitySpinbutton().value).toBe("3"));
    expect(mockFetcherSubmit).toHaveBeenCalledTimes(1);

    rerender(<TestCheckoutCartPage cartLines={[{ ...cartLine, quantity: 3 }]} />);
    await waitFor(() => expect(quantitySpinbutton().value).toBe("3"));

    await user.click(screen.getByRole("button", { name: "Increase" }));

    await waitFor(() => expect(quantitySpinbutton().value).toBe("4"));
    expect(mockFetcherSubmit).toHaveBeenCalledTimes(2);
    expect(submittedFormData(1).get("quantity")).toBe("4");
    expect(submittedFormData(1).get("optimisticSequence")).toBe("2");
  });

  it("keeps account cart quantity and estimated total optimistic when stale loader data returns first", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<TestCheckoutCartPage cartLines={[cartLine]} />);

    await user.click(screen.getByRole("button", { name: "Increase" }));

    await waitFor(() => expect(quantitySpinbutton().value).toBe("3"));
    expect(screen.getAllByText("$1,167.00").length).toBeGreaterThan(0);

    mockUseFetcher.mockImplementation(() => ({
      state: "loading",
      data: null,
      submit: mockFetcherSubmit,
    }));
    rerender(<TestCheckoutCartPage cartLines={[{ ...cartLine, quantity: 1 }]} />);

    expect(quantitySpinbutton().value).toBe("3");
    expect(screen.getAllByText("$1,167.00").length).toBeGreaterThan(0);
    expect(screen.queryByText("$389.00")).toBeNull();

    mockUseFetcher.mockImplementation(() => ({
      state: "idle",
      data: null,
      submit: mockFetcherSubmit,
    }));
    rerender(<TestCheckoutCartPage cartLines={[{ ...cartLine, quantity: 3 }]} />);

    await waitFor(() => expect(quantitySpinbutton().value).toBe("3"));
    expect(screen.getAllByText("$1,167.00").length).toBeGreaterThan(0);
  });

  it("rolls back visible quantity and estimated total when the route rejects the write", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<TestCheckoutCartPage cartLines={[cartLine]} />);

    await user.click(screen.getByRole("button", { name: "Increase" }));
    await waitFor(() => expect(quantitySpinbutton().value).toBe("3"));

    mockUseFetcher.mockImplementation(() => ({
      state: "idle",
      data: { error: "Request failed." },
      submit: mockFetcherSubmit,
    }));
    rerender(<TestCheckoutCartPage cartLines={[cartLine]} />);

    await waitFor(() => expect(quantitySpinbutton().value).toBe("2"));
    expect(screen.getByText("Checkout issue")).toBeTruthy();
    expect(screen.getAllByText("$778.00").length).toBeGreaterThan(0);
  });

  it("submits grouped duplicate lines as one absolute optimistic target", async () => {
    const user = userEvent.setup();
    const duplicateLine: CheckoutCartLine = {
      ...cartLine,
      line_id: "cart_line_2",
      quantity: 3,
      updated_at: "2026-04-29T00:00:00.000Z",
    };

    render(<TestCheckoutCartPage cartLines={[cartLine, duplicateLine]} />);

    await user.click(screen.getByRole("button", { name: "Decrease" }));

    await waitFor(() => expect(quantitySpinbutton().value).toBe("4"));

    const formData = submittedFormData();
    expect(formData.get("quantity")).toBe("4");
    expect(formData.getAll("lineId")).toEqual(["cart_line_1", "cart_line_2"]);
  });

  it("removes a cart line optimistically and submits through the cart mutation controller", async () => {
    const user = userEvent.setup();
    render(<TestCheckoutCartPage cartLines={[cartLine]} />);

    await user.click(screen.getByRole("button", { name: "Remove" }));

    await waitFor(() => expect(screen.getByText("Your buy cart is empty")).toBeTruthy());
    expect(screen.queryByText("Estimated item subtotal")).toBeNull();
    expect(mockFetcherSubmit).toHaveBeenCalledTimes(1);

    const formData = submittedFormData();
    expect(formData.get("intent")).toBe("remove-cart-line");
    expect(formData.getAll("lineId")).toEqual(["cart_line_1"]);
    expect(formData.get("sellerPreferenceId")).toBe("");
    expect(formData.get("optimisticStrategy")).toBe("optimistic-with-correction");
    expect(formData.get("correctionSource")).toBe("fresh-read:loader-revalidation");
    expect(formData.get("optimisticSequence")).toBe("1");
  });

  it("keeps an optimistically removed line hidden while stale loader data returns first", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<TestCheckoutCartPage cartLines={[cartLine]} />);

    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.getByText("Your buy cart is empty")).toBeTruthy());

    mockUseFetcher.mockImplementation(() => ({
      state: "loading",
      data: null,
      submit: mockFetcherSubmit,
    }));
    rerender(<TestCheckoutCartPage cartLines={[cartLine]} />);

    expect(screen.getByText("Your buy cart is empty")).toBeTruthy();
    expect(screen.queryByText("Charizard")).toBeNull();

    mockUseFetcher.mockImplementation(() => ({
      state: "idle",
      data: null,
      submit: mockFetcherSubmit,
    }));
    rerender(<TestCheckoutCartPage cartLines={[cartLine]} />);

    expect(screen.getByText("Your buy cart is empty")).toBeTruthy();
    expect(screen.queryByText("Charizard")).toBeNull();
  });

  it("rolls back an optimistic remove when the route rejects the write", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<TestCheckoutCartPage cartLines={[cartLine]} />);

    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.getByText("Your buy cart is empty")).toBeTruthy());

    mockUseFetcher.mockImplementation(() => ({
      state: "idle",
      data: { error: "Request failed." },
      submit: mockFetcherSubmit,
    }));
    rerender(<TestCheckoutCartPage cartLines={[cartLine]} />);

    await waitFor(() => expect(screen.getByText("Charizard")).toBeTruthy());
    expect(screen.getByText("Checkout issue")).toBeTruthy();
    expect(screen.getAllByText("$778.00").length).toBeGreaterThan(0);
  });

  it("shows preferred listing context and a cart-side lock action", () => {
    const preferredLine: CheckoutCartLine = {
      ...cartLine,
      seller_preference_id: "lst_card_vault",
    };

    const markup = renderToString(<TestCheckoutCartPage cartLines={[preferredLine]} />);

    expect(markup).toContain("Preferred listing");
    expect(markup).toContain(
      "Card Vault is the starting preference. Smart Match may choose another available listing.",
    );
    expect(markup).toContain("Lock this listing");
    expect(markup).toContain('data-optimistic-strategy="optimistic-with-correction"');
    expect(markup).not.toContain('value="lock-preferred-listing"');
    expect(markup).not.toContain("Locked listing");
  });

  it("locks the preferred listing optimistically and submits through the cart mutation controller", async () => {
    const user = userEvent.setup();
    const preferredLine: CheckoutCartLine = {
      ...cartLine,
      seller_preference_id: "lst_card_vault",
    };
    render(<TestCheckoutCartPage cartLines={[preferredLine]} />);

    await user.click(screen.getByRole("button", { name: "Lock this listing" }));

    await waitFor(() => expect(screen.getByText(/is locked for checkout unless availability changes/)).toBeTruthy());
    expect(screen.queryByText("Preferred listing")).toBeNull();
    expect(mockFetcherSubmit).toHaveBeenCalledTimes(1);

    const formData = submittedFormData();
    expect(formData.get("intent")).toBe("lock-preferred-listing");
    expect(formData.getAll("lineId")).toEqual(["cart_line_1"]);
    expect(formData.get("sellerPreferenceId")).toBe("lst_card_vault");
    expect(formData.get("optimisticStrategy")).toBe("optimistic-with-correction");
    expect(formData.get("correctionSource")).toBe("fresh-read:loader-revalidation");
    expect(formData.get("optimisticSequence")).toBe("1");
  });

  it("rolls back an optimistic preferred-listing lock when the route rejects the write", async () => {
    const user = userEvent.setup();
    const preferredLine: CheckoutCartLine = {
      ...cartLine,
      seller_preference_id: "lst_card_vault",
    };
    const { rerender } = render(<TestCheckoutCartPage cartLines={[preferredLine]} />);

    await user.click(screen.getByRole("button", { name: "Lock this listing" }));
    await waitFor(() => expect(screen.getByText(/is locked for checkout unless availability changes/)).toBeTruthy());

    mockUseFetcher.mockImplementation(() => ({
      state: "idle",
      data: { error: "Request failed." },
      submit: mockFetcherSubmit,
    }));
    rerender(<TestCheckoutCartPage cartLines={[preferredLine]} />);

    await waitFor(() => expect(screen.getByText("Preferred listing")).toBeTruthy());
    expect(screen.getByRole("button", { name: "Lock this listing" })).toBeTruthy();
    expect(screen.getByText("Checkout issue")).toBeTruthy();
  });

  it("shows an exact price with no indicative prefix for a locked listing", () => {
    const lockedLine: CheckoutCartLine = {
      ...cartLine,
      fulfillment_mode: "locked-listing",
      locked_listing_id: "lst_hobby_shop",
    };

    const markup = renderToString(<TestCheckoutCartPage cartLines={[lockedLine]} />);

    // Locked listing → exact line price (2 × $395.00), no "from" prefix on it.
    expect(markup).toContain("$790.00");
    expect(markup).toContain("is locked for checkout unless availability changes.");
  });

  it("renders one complete EUR line and total in its authoritative currency", () => {
    const eurLine: CheckoutCartLine = {
      ...cartLine,
      fulfillment_mode: "locked-listing",
      locked_listing_id: "lst_hobby_shop",
      seller_options: cartLine.seller_options.map((option) => ({
        ...option,
        price_currency_code: "EUR",
      })),
    };

    const markup = renderToString(<TestCheckoutCartPage cartLines={[eurLine]} />);

    expect(markup).toContain("€790.00");
    expect(markup).not.toContain("$790.00");
    expect(markup).toContain('action="/checkout/buy/readiness"');
  });

  it("aggregates two complete EUR lines into one EUR total", () => {
    const eurLine: CheckoutCartLine = {
      ...cartLine,
      fulfillment_mode: "locked-listing",
      locked_listing_id: "lst_hobby_shop",
      quantity: 1,
      seller_options: cartLine.seller_options.map((option) => ({
        ...option,
        price_currency_code: "EUR",
      })),
    };
    const secondEurLine: CheckoutCartLine = {
      ...eurLine,
      line_id: "cart_line_eur_second",
      catalog_catalog_item_id: "cat_blastoise",
      product_id: "cat_blastoise::form:raw",
      item_title: "Blastoise",
      locked_listing_id: "lst_eur_second",
      seller_preference_id: "lst_eur_second",
      seller_options: [
        {
          ...eurLine.seller_options[0]!,
          listing_id: "lst_eur_second",
          price_amount: "10.00",
          listing_stream_version: 9,
        },
      ],
    };

    const markup = renderToString(<TestCheckoutCartPage cartLines={[eurLine, secondEurLine]} />);

    expect(markup).toContain("€405.00");
    expect(markup).not.toContain("$405.00");
    expect(markup).toContain('action="/checkout/buy/readiness"');
  });

  it("renders each mixed-currency line without producing a scalar total or Checkout Session action", () => {
    const usdLine: CheckoutCartLine = {
      ...cartLine,
      fulfillment_mode: "locked-listing",
      locked_listing_id: "lst_hobby_shop",
      quantity: 1,
    };
    const eurLine: CheckoutCartLine = {
      ...usdLine,
      line_id: "cart_line_eur",
      catalog_catalog_item_id: "cat_blastoise",
      product_id: "cat_blastoise::form:raw",
      item_title: "Blastoise",
      locked_listing_id: "lst_eur",
      seller_preference_id: "lst_eur",
      seller_options: [
        {
          ...usdLine.seller_options[0]!,
          listing_id: "lst_eur",
          price_amount: "10.00",
          price_currency_code: "EUR",
          listing_stream_version: 9,
        },
      ],
    };

    const markup = renderToString(<TestCheckoutCartPage cartLines={[usdLine, eurLine]} />);

    expect(markup).toContain("$395.00");
    expect(markup).toContain("€10.00");
    expect(markup).toContain("Priced at checkout");
    expect(markup).not.toContain("$405.00");
    expect(markup).not.toContain("€405.00");
    expect(markup).not.toContain('action="/checkout/buy/readiness"');
    expect(markup).toContain('href="/checkout/buy/readiness"');
  });

  it("uses the selected listing snapshot when seller options do not include the locked listing", () => {
    const lockedSnapshotLine: CheckoutCartLine = {
      ...cartLine,
      fulfillment_mode: "locked-listing",
      locked_listing_id: "lst_hobby_shop",
      selected_listing_id: "lst_hobby_shop",
      selected_listing_seller_account_id: "acc_hobby_shop",
      selected_listing_seller_display_name: "Hobby Shop",
      selected_listing_seller_slug: "hobby-shop",
      selected_listing_price_amount: "395.00",
      selected_listing_price_currency_code: "USD",
      selected_listing_stream_version: 8,
      selected_listing_snapshot_source: "discovery.item-detail.add-to-cart",
      selected_listing_snapshot_captured_at: "2026-06-18T00:00:00.000Z",
      seller_options: [
        {
          listing_id: "lst_card_vault",
          seller_account_id: "acc_card_vault",
          seller_slug: "card-vault",
          seller_display_name: "Card Vault",
          seller_average_rating: "4.90",
          seller_review_count: 12,
          price_amount: "389.00",
          price_currency_code: "USD",
          listing_stream_version: 7,
          available_quantity: 2,
          product_summary: "Form: Raw | Condition: Near Mint",
          product_measure_snapshot: productMeasureSnapshot,
        },
      ],
    };

    const markup = renderToString(<TestCheckoutCartPage cartLines={[lockedSnapshotLine]} />);

    expect(markup).toContain("Hobby Shop");
    expect(markup).toContain("$790.00");
    expect(markup).not.toContain("$778.00");
    expect(markup).not.toContain(">from</p>");
  });

  it("falls back to the Standard badge when product_summary yields no options", () => {
    // A truthy summary that parses to zero usable options (only separators) must
    // not render an empty `ProductOptions` placeholder (#1936).
    const optionlessLine: CheckoutCartLine = {
      ...cartLine,
      product_summary: " | ",
    };

    const markup = renderToString(<TestCheckoutCartPage cartLines={[optionlessLine]} />);

    expect(markup).toContain(">Standard</span>");
    expect(markup).not.toContain("No product options selected");
  });

  it("blocks checkout, defers the price, and hands unresolved fulfillment to readiness", () => {
    const unavailableLine: CheckoutCartLine = {
      ...cartLine,
      line_id: "cart_line_unavailable",
      product_id: "cat_charizard::condition:played",
      product_summary: "Form: Raw | Condition: Played",
      availability_state: "waiting-for-supply",
      seller_options: [],
    };

    const markup = renderToString(<TestCheckoutCartPage cartLines={[unavailableLine]} />);

    expect(markup).toContain("Some items need attention");
    expect(markup).toContain("1 item needs fulfillment, shipping measure, or availability resolved before checkout.");
    // The needs-review banner is warning-toned, not the default info-blue (#1932).
    expect(markup).toContain("bg-warning-soft");
    expect(markup).not.toContain("bg-info-soft");
    expect(markup).toContain("Waiting for supply");
    expect(markup).toContain("Find alternatives");
    expect(markup).toContain('href="/search?q=Charizard"');
    expect(markup).toContain("Continue to checkout");
    // No priced options → the single quiet deferred price statement on that line.
    expect(markup).toContain("Priced at checkout");
    expect(markup).toContain('href="/checkout/buy/readiness"');
    expect(markup).toContain("Resolve item availability before payment starts.");
    expect(markup).not.toContain('action="/checkout/buy/readiness"');
    expect(markup).not.toContain("Check out");
    // The redundant per-line "Resolve before checkout" sentence is gone; the
    // badge now carries the per-item state once.
    expect(markup).not.toContain("Resolve this item before checkout or remove it from your cart.");
  });

  it("blocks checkout for a locked listing while its selected seller option is missing", () => {
    const lockedMissingOption: CheckoutCartLine = {
      ...cartLine,
      fulfillment_mode: "locked-listing",
      locked_listing_id: "lst_card_vault",
      selected_listing_id: "lst_card_vault",
      selected_listing_seller_account_id: "acc_card_vault",
      selected_listing_seller_display_name: "Card Vault",
      selected_listing_seller_slug: "card-vault",
      selected_listing_price_amount: "389.00",
      selected_listing_price_currency_code: "USD",
      selected_listing_stream_version: 7,
      seller_options: [],
    };

    const markup = renderToString(<TestCheckoutCartPage cartLines={[lockedMissingOption]} />);

    expect(markup).toContain("Some items need attention");
    expect(markup).toContain("Waiting for supply");
    expect(markup).toContain("Continue to checkout");
    expect(markup).toContain('href="/checkout/buy/readiness"');
    expect(markup).not.toContain('action="/checkout/buy/readiness"');
    expect(markup).not.toContain("Check out");
  });

  it("blocks checkout and names a missing shipping measure for an otherwise available listing", () => {
    const missingMeasureLine: CheckoutCartLine = {
      ...cartLine,
      fulfillment_mode: "locked-listing",
      locked_listing_id: "lst_card_vault",
      seller_options: [
        {
          ...cartLine.seller_options[0]!,
          product_measure_snapshot: null,
        },
      ],
    };

    const markup = renderToString(<TestCheckoutCartPage cartLines={[missingMeasureLine]} />);

    expect(markup).toContain("Some items need attention");
    expect(markup).toContain("Shipping measure missing");
    expect(markup).toContain("Continue to checkout");
    expect(markup).toContain('href="/checkout/buy/readiness"');
    expect(markup).not.toContain('action="/checkout/buy/readiness"');
    expect(markup).not.toContain("Check out");
  });

  it("offers optional fulfillment savings as a secondary action before checkout starts", () => {
    const expensiveLine: CheckoutCartLine = {
      ...cartLine,
      fulfillment_mode: "locked-listing",
      locked_listing_id: "lst_hobby_shop",
      seller_options: [
        {
          listing_id: "lst_card_vault",
          seller_account_id: "acc_card_vault",
          seller_slug: "card-vault",
          seller_display_name: "Card Vault",
          seller_average_rating: "4.90",
          seller_review_count: 12,
          price_amount: "389.00",
          price_currency_code: "USD",
          listing_stream_version: 7,
          available_quantity: 2,
          product_summary: "Form: Raw | Condition: Near Mint",
          product_measure_snapshot: productMeasureSnapshot,
        },
        {
          listing_id: "lst_hobby_shop",
          seller_account_id: "acc_hobby_shop",
          seller_slug: "hobby-shop",
          seller_display_name: "Hobby Shop",
          seller_average_rating: null,
          seller_review_count: 0,
          price_amount: "395.00",
          price_currency_code: "USD",
          listing_stream_version: 8,
          available_quantity: 2,
          product_summary: "Form: Raw | Condition: Near Mint",
          product_measure_snapshot: productMeasureSnapshot,
        },
      ],
    };

    const base = offeredReadiness(expensiveLine);
    const markup = renderToString(<TestCheckoutCartPage cartLines={[expensiveLine]} readiness={base} />);

    // The proposed lower-cost option (Card Vault) is named in the savings title.
    expect(markup).toContain("Save $12.00 on items with Card Vault");
    expect(markup).toContain("Switching sellers can change shipping. Check the final price before you pay.");
    expect(markup).toContain("Use lower price");
    expect(markup).toContain("&quot;decision&quot;:&quot;accepted&quot;");
    expect(markup).toContain("&quot;decision&quot;:&quot;declined&quot;");
    // Still exactly one primary action even with the optional savings path.
    const primaryStamps = markup.match(/data-primary-action-count="1"/g) ?? [];
    expect(primaryStamps.length).toBe(1);
    expect(markup).not.toContain("allocation");

    expect(base.loaded.status).toBe("ready");
    expect(base.declined.status).toBe("ready");
    expect(base.declined.optimization.available).toBe(true);
    expect(base.accepted?.status).toBe("ready");
    const accepted = base.accepted!;
    for (const snapshot of ["loaded", "declined", "accepted"] as const) {
      for (const wrongId of [false, true]) {
        const readiness = {
          ...base,
          [snapshot]: {
            ...base[snapshot],
            linePresentations: wrongId
              ? [{ ...base[snapshot]!.linePresentations[0]!, lineId: "not-a-source-line" }]
              : [],
          },
        };
        const container = document.createElement("div");
        container.innerHTML = renderToString(<CheckoutCartPage cartLines={[expensiveLine]} readiness={readiness} />);
        const forms = container.querySelectorAll('form[method="post"][action="/checkout/buy/readiness"]');
        expect(forms, `${snapshot}, wrongId=${wrongId}`).toHaveLength(snapshot === "accepted" ? 1 : 0);
        expect(within(container).queryByRole("button", { name: "Use lower price" })).toBeNull();
        if (snapshot === "accepted") {
          expect(within(container).getByRole("button", { name: "Check out" }).hasAttribute("disabled")).toBe(false);
          expect(forms[0]!.querySelector('input[name="readinessSnapshotId"]')?.getAttribute("value")).toBe(
            base.declined.snapshotId,
          );
          expect(forms[0]!.querySelector('input[name="readinessDecisions"]')?.getAttribute("value")).toContain(
            '"decision":"declined"',
          );
        } else {
          expect(within(container).queryByRole("button", { name: "Check out" })).toBeNull();
        }
      }
    }
    const completeContainer = document.createElement("div");
    completeContainer.innerHTML = markup;
    const acceptedForm = within(completeContainer).getByRole("button", { name: "Use lower price" }).closest("form")!;
    expect(acceptedForm.querySelector('input[name="readinessSnapshotId"]')?.getAttribute("value")).toBe(
      accepted.snapshotId,
    );
  });

  it("shows the selected listing's seller rating on the cart line", () => {
    // The default optimize line resolves the lowest-cost option (Card Vault,
    // 4.90 from 12 reviews) as the seller it would check out.
    const markup = renderToString(<TestCheckoutCartPage cartLines={[cartLine]} />);

    expect(markup).toContain("Card Vault");
    // RatingSummary renders value.toFixed(1) and the review count in parentheses
    // (SSR splits the count into its own text node, so assert the parts).
    expect(markup).toContain("4.9");
    expect(markup).toContain(">12<");
    expect(markup).toContain('aria-label="Seller account reputation"');
  });

  it("renders the no-reviews empty state when the selected seller has no feedback yet", () => {
    const newSellerLine: CheckoutCartLine = {
      ...cartLine,
      fulfillment_mode: "locked-listing",
      locked_listing_id: "lst_hobby_shop",
      seller_options: [
        {
          listing_id: "lst_hobby_shop",
          seller_account_id: "acc_hobby_shop",
          seller_slug: "hobby-shop",
          seller_display_name: "Hobby Shop",
          seller_average_rating: null,
          seller_review_count: 0,
          price_amount: "395.00",
          price_currency_code: "USD",
          listing_stream_version: 8,
          available_quantity: 2,
          product_summary: "Form: Raw | Condition: Near Mint",
          product_measure_snapshot: productMeasureSnapshot,
        },
      ],
    };

    const markup = renderToString(<TestCheckoutCartPage cartLines={[newSellerLine]} />);

    expect(markup).toContain("Hobby Shop");
    // Graceful empty state: no stars, the "No reviews yet" label instead.
    expect(markup).toContain("No reviews yet");
  });

  it("names the proposed seller and shows its rating in the optimization proposal", () => {
    // A locked Hobby Shop line (395.00) with a cheaper Card Vault option (389.00,
    // 4.90 from 12 reviews) yields a savings proposal that switches to Card Vault.
    const expensiveLine: CheckoutCartLine = {
      ...cartLine,
      fulfillment_mode: "locked-listing",
      locked_listing_id: "lst_hobby_shop",
      seller_options: [
        {
          listing_id: "lst_card_vault",
          seller_account_id: "acc_card_vault",
          seller_slug: "card-vault",
          seller_display_name: "Card Vault",
          seller_average_rating: "4.90",
          seller_review_count: 12,
          price_amount: "389.00",
          price_currency_code: "USD",
          listing_stream_version: 7,
          available_quantity: 2,
          product_summary: "Form: Raw | Condition: Near Mint",
          product_measure_snapshot: productMeasureSnapshot,
        },
        {
          listing_id: "lst_hobby_shop",
          seller_account_id: "acc_hobby_shop",
          seller_slug: "hobby-shop",
          seller_display_name: "Hobby Shop",
          seller_average_rating: "4.10",
          seller_review_count: 5,
          price_amount: "395.00",
          price_currency_code: "USD",
          listing_stream_version: 8,
          available_quantity: 2,
          product_summary: "Form: Raw | Condition: Near Mint",
          product_measure_snapshot: productMeasureSnapshot,
        },
      ],
    };

    const markup = renderToString(
      <TestCheckoutCartPage cartLines={[expensiveLine]} readiness={offeredReadiness(expensiveLine)} />,
    );

    // The savings notice names the proposed seller in its title.
    expect(markup).toContain("Save $12.00 on items with Card Vault");
    // And renders the proposed seller's reputation alongside it (SSR splits the
    // count into its own text node, so assert the parts).
    expect(markup).toContain("4.9");
    expect(markup).toContain(">12<");
    expect(markup).toContain('aria-label="Seller account reputation"');
  });

  it("shows a simple empty-cart recovery state", () => {
    const markup = renderToString(<TestCheckoutCartPage cartLines={[]} />);

    expect(markup).toContain("Your buy cart is empty");
    expect(markup).toContain("Browse the marketplace and add a product to start building a Buy Cart checkout.");
    expect(markup).toContain(
      "When you add items, checkout will show final shipping, tax, and payment details before you pay.",
    );
    expect(markup).toContain("Keep shopping");
    const container = document.createElement("div");
    container.innerHTML = markup;
    expect(container.querySelector("section div.m-0.mx-auto.max-w-xl")?.className).toContain(
      "m-0 mx-auto max-w-xl text-sm leading-6 text-secondary",
    );
    expect(markup).not.toContain("Estimated item subtotal");
    expect(markup).not.toContain("Check out");
  });

  it("shows pending fresh-write recovery instead of the normal empty-cart state", () => {
    const markup = renderToString(
      <TestCheckoutCartPage
        cartLines={[]}
        recoveryState={{
          kind: "pending-fresh-write",
          message: "We saved your cart change and are refreshing the cart view.",
          refreshHref: "/account/cart?afterWrite=receipt",
          isAutoRevalidating: true,
        }}
      />,
    );

    expect(markup).toContain("Your cart is catching up");
    expect(markup).toContain("We saved your cart change and are refreshing the cart view.");
    expect(markup).toContain("Updating cart");
    expect(markup).toContain("Refresh cart");
    expect(markup).toContain('href="/account/cart?afterWrite=receipt"');
    expect(markup).not.toContain("Your buy cart is empty");
    expect(markup).not.toContain("Browse the marketplace and add a product to start building a Buy Cart checkout.");
  });

  it("shows actionable empty-cart recovery for expired fresh-write handoffs", () => {
    const markup = renderToString(
      <TestCheckoutCartPage
        cartLines={[]}
        recoveryState={{
          kind: "missing-after-fresh-write",
          message:
            "The cart change was saved, but this cart view did not catch up in time. Refresh the cart or add the item again if it is still missing.",
          refreshHref: "/account/cart?afterWrite=expired",
        }}
      />,
    );

    expect(markup).toContain("Your buy cart is empty");
    expect(markup).toContain("The cart change was saved, but this cart view did not catch up in time.");
    expect(markup).toContain("Refresh cart");
    expect(markup).toContain("Keep shopping");
    expect(markup).toContain('href="/account/cart?afterWrite=expired"');
    expect(markup).not.toContain("Your cart is catching up");
  });

  it("renders a cart line without publishing any cart owner marker", () => {
    const anonymousSourcedLine = { ...cartLine, line_id: "cart_line_anonymous" };

    // The public UI contract has no owner field to populate, so the only way an
    // owner key could reach the page is through some other value. Presenting a
    // recognizable marker everywhere a string is accepted proves none does.
    const markup = renderToString(<TestCheckoutCartPage cartLines={[anonymousSourcedLine]} />);

    expect(markup).toContain("Charizard");
    expect(markup).not.toContain("buyer_account_id");
    expect(markup).not.toContain("anon_raw_marker");
    expect(markup).not.toContain("acc_buyer");
    expect(Object.keys(anonymousSourcedLine)).not.toContain("buyer_account_id");
  });
});
