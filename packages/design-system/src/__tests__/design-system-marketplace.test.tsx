import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { act, StrictMode, useState } from "react";
import userEvent from "@testing-library/user-event";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import * as designSystem from "../index";
import {
  ActorIdentityCue,
  AccountMenu,
  ActionBar,
  ActionRow,
  ActionStack,
  AppliedFilterChips,
  BulkActionBar,
  BulkActionPanel,
  BulkActionSurface,
  Badge,
  Card,
  Button,
  CheckoutConfirmationPanel,
  CheckoutExpressActions,
  CheckoutFlowShell,
  CheckoutFormSection,
  CheckoutMobileSummaryDisclosure,
  CheckoutReadinessPrompt,
  CheckoutSavedInfoGroup,
  CheckoutSavedInfoRow,
  CheckoutStateNotice,
  CheckoutStickyActionBar,
  CheckoutSummaryPanel,
  Inline,
  KeyValueList,
  AccountReputationSummary,
  VerifiedAccountBadge,
  SecurePaymentCue,
  PriceBreakdown,
  OrderProtectionModule,
  FilterArea,
  FilterBar,
  SearchFilterPanel,
  SearchInput,
  MarketplaceCartLineItem,
  OrderIntentSummary,
  OfferCard,
  PaymentRecoveryPanel,
  ProductOptions,
  Select,
  Textarea,
  TextInput,
  formatProductOptionsAriaLabel,
  productOptionsFromSummary,
  formatMarketplaceNumber,
  chaseTheme,
} from "../index";
import { minWidthQuery } from "../theme/tokens";

describe("design system marketplace patterns", () => {
  it("does not expose deprecated design-system aliases", () => {
    const retiredAliasNames = [
      ["Drawer"],
      ["Filter", "Drawer"],
      ["Marketplace", "Mobile", "Filter", "Drawer"],
      ["Marketplace", "Filter", "Drawer"],
      ["Marketplace", "Ui", "Filter", "Bottom", "Sheet"],
      ["Commerce", "Drawer"],
      ["Notification", "Center", "Drawer"],
      ["Dropdown", "Menu"],
      ["Ui", "Button"],
      ["Ui", "Button", "Props"],
      ["Ui", "Button", "Size"],
      ["Ui", "Button", "Variant"],
      ["Input"],
      ["Ui", "Select"],
      ["Ui", "Select", "Item"],
      ["Ui", "Select", "Props"],
      ["Ui", "Textarea"],
    ].map((parts) => parts.join(""));

    for (const aliasName of retiredAliasNames) {
      expect(designSystem).not.toHaveProperty(aliasName);
    }

    expect(Object.keys(designSystem).filter((exportName) => /^Ui[A-Z]/.test(exportName))).toEqual([]);
  });

  it("exposes the canonical commerce surface at the package root", () => {
    const canonicalCommerceExports = [
      "VerifiedAccountBadge",
      "AccountReputationSummary",
      "MarketplaceCartLineItem",
      "SearchFilterPanel",
      "PriceBreakdown",
      "OrderProtectionModule",
      "OfferCard",
      "MarketplaceDashboardPanel",
      "formatMarketplaceNumber",
    ];

    for (const exportName of canonicalCommerceExports) {
      expect(designSystem).toHaveProperty(exportName);
    }
  });

  it("drops the unified commerce duplicates from the package root", () => {
    const removedDuplicateExports = ["MarketplaceMetricStrip", "OrderSummary"];

    for (const exportName of removedDuplicateExports) {
      expect(designSystem).not.toHaveProperty(exportName);
    }
  });

  it("layers dropdown and popover panels above modal panels", () => {
    const layers = chaseTheme.zIndex;

    expect(Number(layers.dropdown)).toBeGreaterThan(Number(layers.modal));
    expect(Number(layers.popover)).toBeGreaterThan(Number(layers.modal));
    expect(Number(layers.toast)).toBeGreaterThan(Number(layers.popover));
  });

  it("keeps key-value facts visually local by default", () => {
    const markup = renderToString(
      <KeyValueList
        density="compact"
        items={[
          { key: "Card number", value: "LP-2026-05-31" },
          { key: "Card name", value: "Chase Sets Launch Proof Card" },
        ]}
      />,
    );

    expect(markup).toContain("sm:grid-cols-[minmax(8rem,12rem)_minmax(0,1fr)]");
    expect(markup).toContain("text-left");
    expect(markup).toContain("break-words");
    expect(markup).not.toContain("justify-between");
    expect(markup).not.toContain("text-right");
  });

  it("treats legacy key-value density aliases as comfortable", () => {
    const items = [{ key: "Subtotal", value: "$12.00" }];
    const comfortableMarkup = renderToString(<KeyValueList density="comfortable" items={items} />);
    const defaultAliasMarkup = renderToString(<KeyValueList density="default" items={items} />);
    const regularAliasMarkup = renderToString(<KeyValueList density="regular" items={items} />);

    expect(defaultAliasMarkup).toBe(comfortableMarkup);
    expect(regularAliasMarkup).toBe(comfortableMarkup);
    expect(comfortableMarkup).toContain("pb-3");
  });

  it("preserves explicit split key-value rows for compact summaries", () => {
    const markup = renderToString(<KeyValueList layout="split" items={[{ key: "Subtotal", value: "$12.00" }]} />);

    expect(markup).toContain("justify-between");
    expect(markup).toContain("text-right");
    expect(markup).not.toContain("sm:grid-cols-[minmax(8rem,12rem)_minmax(0,1fr)]");
  });

  it("renders key-value facts as a dense grid when requested", () => {
    const markup = renderToString(
      <KeyValueList
        layout="grid"
        items={[
          { key: "Rarity", value: "Launch Proof" },
          { key: "Language", value: "English" },
        ]}
      />,
    );

    expect(markup).toContain("sm:grid-cols-2");
    expect(markup).toContain("text-left");
    expect(markup).toContain("break-words");
  });

  it("renders primitive components on the server", () => {
    const markup = renderToString(
      <Card>
        <div>
          <h2>Listing tools</h2>
          <Button>Save</Button>
          <Badge tone="success">Ready</Badge>
          <TextInput label="Card" hideLabel defaultValue="Charizard" />
          <Textarea label="Seller note" hideLabel defaultValue="Seller note" />
        </div>
      </Card>,
    );

    expect(markup).toContain("Listing tools");
    expect(markup).toContain("Ready");
    expect(markup).toContain("Charizard");
  });

  it("renders actor identity cues in shell and panel variants", () => {
    const shellMarkup = renderToString(
      <ActorIdentityCue
        title="Signed-In Identity"
        accountLabel="Acting as"
        accountName="Card Vault"
        userLabel="Signed in as"
        userName="Alex Clerk"
        membershipLabel="Membership"
        membershipName="Manager"
      />,
    );
    const panelMarkup = renderToString(
      <ActorIdentityCue
        variant="panel"
        title="Signed-In Identity"
        description="Confirm the account and user before work starts."
        accountLabel="Account"
        accountName="Card Vault"
        accountDetail="Selected account"
        userLabel="User"
        userName="Alex Clerk"
        userDetail="alex@example.com"
        membershipLabel="Membership"
        membershipName="Manager"
        membershipDetail="Active membership"
      />,
    );

    expect(shellMarkup).toContain("Acting as");
    expect(shellMarkup).toContain("Signed in as");
    expect(panelMarkup).toContain("Signed-In Identity");
    expect(panelMarkup).toContain("alex@example.com");
  });

  it("opens account menus with account links and sign out", async () => {
    const user = userEvent.setup();

    render(
      <div>
        <form id="account-menu-sign-out" action="/sign-out" method="post" />
        <AccountMenu
          accountName="Card Vault"
          roleName="Manager"
          userName="Alex Clerk"
          items={[
            { key: "account", label: "Account", href: "/account", icon: "user" },
            { key: "wallet", label: "Wallet", href: "/account/settlement", icon: "wallet" },
          ]}
          signOutFormId="account-menu-sign-out"
          signOutLabel="Sign Out"
        />
      </div>,
    );

    await user.click(screen.getByRole("button", { name: "Account menu" }));

    expect(await screen.findByText("Alex Clerk")).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Account" }).getAttribute("href")).toBe("/account");
    expect(screen.getByRole("menuitem", { name: "Wallet" }).getAttribute("href")).toBe("/account/settlement");
    expect(screen.getByRole("menuitem", { name: "Sign Out" }).getAttribute("form")).toBe("account-menu-sign-out");
  });

  it("opens desktop account menus from native click activation", async () => {
    const onColorModeChange = vi.fn();

    render(
      <div>
        <form id="account-menu-sign-out" action="/sign-out" method="post" />
        <AccountMenu
          accountName="Card Vault"
          roleName="Manager"
          userName="Alex Clerk"
          items={[
            { key: "account", label: "Account", href: "/account", icon: "user" },
            { key: "wallet", label: "Wallet", href: "/account/settlement", icon: "wallet" },
          ]}
          preferences={{ colorMode: "system", onColorModeChange }}
          signOutFormId="account-menu-sign-out"
          signOutLabel="Sign Out"
        />
      </div>,
    );

    const trigger = screen.getByRole("button", { name: "Account menu" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(trigger);

    expect(await screen.findByRole("group", { name: "Color theme" })).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Dark" }));

    expect(onColorModeChange).toHaveBeenCalledWith("dark");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
  });

  it("respects controlled account menu open state", async () => {
    const onOpenChange = vi.fn();

    render(
      <div>
        <form id="account-menu-sign-out" action="/sign-out" method="post" />
        <AccountMenu
          open={false}
          onOpenChange={onOpenChange}
          accountName="Card Vault"
          roleName="Manager"
          userName="Alex Clerk"
          items={[{ key: "account", label: "Account", href: "/account", icon: "user" }]}
          signOutFormId="account-menu-sign-out"
          signOutLabel="Sign Out"
        />
      </div>,
    );

    const trigger = screen.getByRole("button", { name: "Account menu" });
    fireEvent.click(trigger);

    expect(onOpenChange).toHaveBeenCalledWith(true);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("menuitem", { name: "Account" })).toBeNull();
  });

  it.each([
    ["desktop menu", true],
    ["mobile sheet", false],
  ])(
    "hydrates responsive account menus through the %s before exposing theme preferences",
    async (_label, isDesktop) => {
      const user = userEvent.setup();
      const previousMatchMedia = window.matchMedia;
      const onColorModeChange = vi.fn();
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      const menu = (
        <div>
          <form id="account-menu-sign-out" action="/sign-out" method="post" />
          <AccountMenu
            accountName="Card Vault"
            roleName="Manager"
            userName="Alex Clerk"
            items={[
              { key: "account", label: "Account", href: "/account", icon: "user" },
              { key: "wallet", label: "Wallet", href: "/account/settlement", icon: "wallet" },
              { key: "payouts", label: "Payouts", href: "/account/payouts", icon: "wallet" },
              { key: "offers", label: "Submitted Offers", href: "/account/offers/submitted", icon: "tag" },
              { key: "reviews", label: "Reviews", href: "/account/reviews", icon: "star" },
            ]}
            preferences={{ colorMode: "system", onColorModeChange }}
            signOutFormId="account-menu-sign-out"
            signOutLabel="Sign Out"
          />
        </div>
      );
      const container = document.createElement("div");
      let root: Root | undefined;

      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: vi.fn((query: string) => ({
          matches: query === minWidthQuery("md") ? isDesktop : false,
          media: query,
          onchange: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(() => false),
        })),
      });

      container.innerHTML = renderToString(menu);
      document.body.appendChild(container);

      try {
        await act(async () => {
          root = hydrateRoot(container, menu);
        });

        expect(
          consoleError.mock.calls.some((call) =>
            call.some((entry) => {
              const message = String(entry).toLowerCase();

              return message.includes("hydration") || message.includes("react error #418");
            }),
          ),
        ).toBe(false);

        const trigger = within(container).getByRole("button", { name: "Account menu" });
        await waitFor(() => {
          expect(trigger.getAttribute("aria-expanded")).toBe("false");
        });

        await user.click(trigger);

        const colorTheme = await screen.findByRole("group", { name: "Color theme" });
        expect(colorTheme).toBeTruthy();
        await user.click(within(colorTheme).getByRole("radio", { name: "Dark" }));

        expect(onColorModeChange).toHaveBeenCalledWith("dark");
        expect(trigger.getAttribute("aria-expanded")).toBe("true");
      } finally {
        await act(async () => {
          root?.unmount();
        });
        container.remove();
        consoleError.mockRestore();

        if (previousMatchMedia) {
          Object.defineProperty(window, "matchMedia", {
            configurable: true,
            writable: true,
            value: previousMatchMedia,
          });
        } else {
          Reflect.deleteProperty(window, "matchMedia");
        }
      }
    },
  );

  it("renders linked account reputation summaries", () => {
    render(
      <div>
        <AccountReputationSummary
          accountName="Card Vault"
          href="/accounts/card-vault#feedback"
          averageRating="4.95"
          reviewCount={18}
          ratingLabel="Card Vault reputation"
        />
        <AccountReputationSummary accountName="New Account" />
      </div>,
    );

    const accountLink = screen.getByRole("link", { name: "Card Vault" });
    expect(accountLink.getAttribute("href")).toBe("/accounts/card-vault#feedback");
    expect(accountLink.parentElement?.className).toContain("flex-col");
    expect(screen.getByText("5.0")).toBeTruthy();
    expect(screen.getByText("(18)")).toBeTruthy();
    expect(screen.getByText("New")).toBeTruthy();
    expect(screen.queryByText("View feedback")).toBeNull();
  });

  it("enforces one-primary-per-surface through the action-hierarchy helpers", () => {
    // The single-primary contract is enforceable, not just conventional: a guard
    // that scans any rendered surface for the contract attribute fails if more
    // than one primary action is present.
    function expectAtMostOnePrimary(markup: string) {
      const counts = [...markup.matchAll(/data-primary-action-count="(\d+)"/g)].map((match) => Number(match[1]));
      for (const count of counts) {
        expect(count).toBeLessThanOrEqual(1);
      }
    }

    const validRow = renderToString(
      <ActionRow primary={<Button>Check out</Button>} secondary={<Button tone="secondary">Keep shopping</Button>} />,
    );
    expect(validRow).toContain('data-primary-action-count="1"');
    expectAtMostOnePrimary(validRow);

    const validStack = renderToString(
      <ActionStack primary={<Button>Pay now</Button>} secondary={<Button tone="secondary">Back to cart</Button>} />,
    );
    expect(validStack).toContain('data-primary-action-count="1"');
    expectAtMostOnePrimary(validStack);

    // The guard catches a hand-rolled surface that stamps more than one primary.
    const twoPrimaries = renderToString(
      <div data-primary-action-count="2">
        <Button>Pay now</Button>
        <Button>Confirm</Button>
      </div>,
    );
    expect(() => expectAtMostOnePrimary(twoPrimaries)).toThrow();
  });

  it("renders named trust components with visible text and icons", () => {
    const markup = renderToString(
      <div>
        <VerifiedAccountBadge label="Verified account" />
        <SecurePaymentCue label="Secure payment" />
      </div>,
    );

    expect(markup).toContain("Verified account");
    expect(markup).toContain("Secure payment");
    expect(markup).toContain("max-w-full");
    expect(markup).toContain("break-words");
    expect(markup).toContain("<svg");
  });

  it("renders role-neutral account reputation summaries for transaction accounts", () => {
    const markup = renderToString(
      <div>
        <div>
          <AccountReputationSummary
            accountName="Chase Sets"
            averageRating={5}
            reviewCount={1}
            ratingLabel="Account reputation"
          />
          <Badge tone="success">Account</Badge>
        </div>
        <OfferCard
          title="Offer pending"
          amount="$48.00"
          accountTrust={
            <AccountReputationSummary
              accountName="Ash Ketchum"
              averageRating={4.8}
              reviewCount={12}
              ratingLabel="Ordering account reputation"
            />
          }
        />
      </div>,
    );

    expect(markup).toContain("Account");
    expect(markup).toContain("Ordering account");
    expect(markup).not.toContain("View feedback");
    expect(markup).toContain("Ash Ketchum");
  });

  it("keeps unsafe marketplace numbers out of rendered copy", () => {
    expect(formatMarketplaceNumber(Number.NaN, "Unavailable")).toBe("Unavailable");
    expect(formatMarketplaceNumber(undefined, "Not listed")).toBe("Not listed");
    expect(formatMarketplaceNumber("12", "Unavailable")).toBe("12");
  });

  it("renders selected product details as option-only text with dimension-aware accessibility", () => {
    render(
      <ProductOptions
        options={[
          { dimensionLabel: "Form", optionLabel: "Raw" },
          { dimensionLabel: "Condition", optionLabel: "Near Mint" },
        ]}
      />,
    );

    expect(screen.getByText("Raw")).toBeTruthy();
    expect(screen.getByText("Near Mint")).toBeTruthy();
    expect(screen.getByLabelText("Product options: Form Raw, Condition Near Mint")).toBeTruthy();
    expect(screen.queryByText("Form: Raw")).toBeNull();
    expect(screen.queryByText("Raw / Near Mint")).toBeNull();
  });

  it("maps persisted product summaries into explicit option-only display values", () => {
    const options = productOptionsFromSummary("Form: Graded | Grading Company: PSA | Grade: 10 Gem Mint");

    expect(formatProductOptionsAriaLabel(options)).toBe(
      "Product options: Form Graded, Grading Company PSA, Grade 10 Gem Mint",
    );

    render(<ProductOptions options={options} />);

    expect(screen.getByText("Graded")).toBeTruthy();
    expect(screen.getByText("PSA")).toBeTruthy();
    expect(screen.getByText("10 Gem Mint")).toBeTruthy();
    expect(screen.queryByText("Form: Graded")).toBeNull();
  });

  it("can render empty product options with fallback copy", () => {
    render(<ProductOptions options={[]} emptyLabel="All listings" variant="chips" />);

    expect(screen.getByText("All listings")).toBeTruthy();
  });

  it("renders responsive marketplace cart lines with media, product, quantity, and actions", () => {
    const markup = renderToString(
      <MarketplaceCartLineItem
        imageSrc="/fake-cdn/assets/charizard.png"
        imageAlt="Charizard product"
        title="Charizard"
        subtitle="Base Set 4/102 Holo Rare"
        productLabel="Product"
        productSummary={
          <ProductOptions
            options={[
              { dimensionLabel: "Form", optionLabel: "Raw" },
              { dimensionLabel: "Condition", optionLabel: "Near Mint" },
            ]}
          />
        }
        quantityControl={
          <label>
            Quantity
            <input name="quantity" defaultValue="5" />
          </label>
        }
        actions={<Button>Update quantity</Button>}
      />,
    );

    expect(markup).toContain("data-marketplace-cart-line");
    expect(markup).toContain('src="/fake-cdn/assets/charizard.png"');
    expect(markup).toContain("Raw");
    expect(markup).toContain("Quantity");
    expect(markup).toContain("Update quantity");
    expect(markup).toContain("line-clamp-2");
    expect(markup).toContain("grid-cols-2 md:grid-cols-1");
    expect(markup).not.toContain("min-[420px]");
  });

  it("renders checkout order intent before payment starts", () => {
    const markup = renderToString(
      <OrderIntentSummary
        title="Charizard Base Set"
        subtitle="Near Mint"
        price="$390.00"
        quantity="1"
        seller="Verified Card Shop"
        availability="Available"
        fulfillment="Ships from IL"
        protection="Order protection included"
        paymentStatus="Not charged yet"
      />,
    );

    expect(markup).toContain("Charizard Base Set");
    expect(markup).toContain("Verified Card Shop");
    expect(markup).toContain("Not charged yet");
  });

  it("renders Shopify-simple checkout shell primitives", () => {
    const items = [
      {
        id: "line_1",
        title: "Acerola's Mischief",
        subtitle: "Raw - Damaged",
        facts: ["Card Vault", "Ships Jun 16-19"],
        quantity: "1",
        price: "$25.99",
        image: { src: "/fake-cdn/assets/acerola.png", alt: "Acerola's Mischief card" },
      },
    ];
    const totals = [
      { label: "Subtotal", value: "$25.99" },
      { label: "Shipping", value: "$0.20" },
      { label: "Credit", value: "-$0.00", muted: true },
    ];
    const summary = (
      <CheckoutSummaryPanel
        title="Order summary"
        subtitle="1 item"
        status="Ready"
        statusTone="success"
        items={items}
        totals={totals}
        totalLabel="Total"
        total="$27.29"
        currency="USD"
        reassurance="Payment starts after final review."
        actions={<Button>Pay now</Button>}
      />
    );
    const markup = renderToString(
      <CheckoutFlowShell
        summaryLabel="Desktop checkout summary"
        mobileSummary={
          <CheckoutMobileSummaryDisclosure label="Order summary" collapsedSummary="1 item" total="$27.29">
            {summary}
          </CheckoutMobileSummaryDisclosure>
        }
        desktopSummary={summary}
        stickyAction={
          <CheckoutStickyActionBar
            totalLabel="Total"
            total="$27.29"
            context="1 item"
            primaryAction={<Button>Pay now</Button>}
            secondaryAction={<Button tone="secondary">Back</Button>}
          />
        }
        main={
          <div>
            <CheckoutExpressActions
              label="Express checkout"
              actions={
                <>
                  <Button>Shop Pay</Button>
                  <Button tone="secondary">Google Pay</Button>
                </>
              }
            />
            <CheckoutSavedInfoGroup title="Saved checkout details">
              <CheckoutSavedInfoRow
                icon="home"
                label="Ship to"
                value="Todd Skelton"
                supportingText="Wichita, KS"
                action={<Button tone="ghost">Edit</Button>}
              />
              <CheckoutSavedInfoRow icon="creditCard" label="Payment" value="Mastercard ... 2738" status="Ready" />
              <CheckoutSavedInfoRow icon="wallet" label="Payout" value="Bank account ready" status="Ready" />
            </CheckoutSavedInfoGroup>
            <CheckoutSummaryPanel
              title="Sell list summary"
              subtitle="2 cards"
              status="Payout ready"
              statusTone="success"
              items={[
                {
                  id: "sell_line_1",
                  title: "Pikachu Jungle",
                  subtitle: "Lightly Played",
                  facts: ["Quantity 1", "Condition review before payout"],
                  price: "$18.40",
                },
              ]}
              totals={[{ label: "Estimated offer", value: "$18.40" }]}
              totalLabel="Estimated payout"
              total="$18.40"
            />
            <CheckoutFormSection title="Delivery" description="Enter where this should ship.">
              <TextInput label="Address" defaultValue="3354 Brush Creek Court" />
            </CheckoutFormSection>
            <CheckoutReadinessPrompt
              tone="warning"
              title="Save $4.20 by changing fulfillment"
              description="This happens before checkout starts."
              facts={[{ label: "Current allocation", value: "Valid" }]}
              action={<Button>Use savings</Button>}
              secondaryAction={<Button tone="secondary">Keep current</Button>}
            />
            <CheckoutStateNotice
              tone="danger"
              title="Address needs attention"
              description="Update the postal code before payment."
            />
            <CheckoutConfirmationPanel
              title="Order received"
              description="A receipt was sent."
              referenceLabel="Order"
              referenceValue="ORD-1001"
              totalLabel="Total"
              total="$27.29"
              nextSteps={[
                { title: "History", description: "Order is in account history.", icon: "book" },
                { title: "Support", description: "Use ORD-1001 for help.", icon: "help" },
              ]}
              actions={<Button>View order</Button>}
            />
          </div>
        }
      />,
    );

    expect(markup).toContain("Desktop checkout summary");
    expect(markup).toContain("Order summary");
    expect(markup).toContain("Acerola&#x27;s Mischief");
    expect(markup).toContain('src="/fake-cdn/assets/acerola.png"');
    expect(markup).toContain("Payment starts after final review.");
    expect(markup).toContain("Saved checkout details");
    expect(markup).toContain("Sell list summary");
    expect(markup).toContain("Estimated payout");
    expect(markup).toContain("Bank account ready");
    expect(markup).toContain("Save $4.20 by changing fulfillment");
    expect(markup).toContain("This happens before checkout starts.");
    expect(markup).toContain("Address needs attention");
    expect(markup).toContain("Order received");
    expect(markup).toContain('data-primary-action-count="1"');
  });

  it("bottom-aligns filter fields in data-heavy admin filter bars", () => {
    const markup = renderToString(
      <FilterArea
        filters={[
          <TextInput key="search" label="Search" defaultValue="Pikachu" />,
          <Select key="status" label="Status" items={[{ label: "Observed", value: "observed" }]} />,
          <TextInput key="provider" label="Provider" defaultValue="tcgdex" />,
        ]}
        activeFilterCount={3}
        overflowTriggerLabel="More filters"
        sticky={false}
      />,
    );

    expect(markup).toContain("lg:grid-cols-[minmax(0,1fr)_auto] lg:items-end");
    expect(markup).toContain("flex min-w-0 flex-1 flex-wrap items-end gap-3");
    expect(markup).toContain("min-w-[12rem] max-w-full");
    expect(markup).toContain("More filters (3 active)");
    expect(markup).not.toContain("Promote all matching");
  });

  it("uses standard widths for direct filter bar controls", () => {
    const markup = renderToString(
      <FilterBar sticky={false}>
        <Select label="Provider" items={[{ label: "All Providers", value: "all" }]} />
        <Select label="Language" items={[{ label: "All Languages", value: "all" }]} />
        <Select label="Expansion" items={[{ label: "All Expansions", value: "all" }]} />
      </FilterBar>,
    );

    expect(markup).toContain("md:[&amp;&gt;*]:w-48");
    expect(markup).toContain("md:[&amp;&gt;*]:min-w-[12rem]");
  });

  it("renders admin commands in action bars", () => {
    const markup = renderToString(
      <ActionBar>
        <Inline>
          <Button tone="secondary">Promote all matching</Button>
          <TextInput label="Reject reason" defaultValue="" />
          <Button tone="danger">Reject matching</Button>
        </Inline>
      </ActionBar>,
    );

    expect(markup).toContain("modern-surface flex min-w-0 flex-wrap items-end");
    expect(markup).toContain("Promote all matching");
    expect(markup).toContain("Reject reason");
    expect(markup).toContain("Reject matching");
  });

  it("uses shell-owned header geometry for sticky filter and action surfaces", () => {
    const markup = renderToString(
      <>
        <FilterBar />
        <FilterArea sticky />
        <ActionBar sticky>Review changes</ActionBar>
      </>,
    );

    expect(markup.match(/top-\[var\(--shell-header-height,4rem\)\]/g)).toHaveLength(3);
    expect(markup).not.toContain("top-16");

    const explicitOffsetMarkup = renderToString(
      <ActionBar sticky stickyOffset="5rem">
        Review changes
      </ActionBar>,
    );

    expect(explicitOffsetMarkup).toContain('style="top:5rem;');
    expect(explicitOffsetMarkup).not.toContain("top-[var(--shell-header-height,4rem)]");
  });

  it("bottom-aligns controls and buttons in admin bulk action bars", () => {
    const markup = renderToString(
      <BulkActionBar
        count={169}
        formatSelectedLabel={(count) => `${count} matching Catalog Items`}
        primaryActions={
          <>
            <Select label="Bulk Edit" items={[{ label: "Assign Blueprint", value: "assignBlueprint" }]} />
            <TextInput label="Blueprint ID" defaultValue="bpr_card" />
            <Button tone="secondary">Preview matching</Button>
          </>
        }
      />,
    );

    expect(markup).toContain("169 matching Catalog Items");
    expect(markup).toContain("flex flex-wrap items-end gap-2");
    expect(markup).toContain("Preview matching");
  });

  it("renders bulk action bars with a clear action hierarchy", () => {
    const markup = renderToString(
      <BulkActionBar
        count={25}
        formatSelectedLabel={(count) => `${count} Catalog Items selected`}
        primaryActions={<Button>Preview Publish</Button>}
        secondaryActions={<Button tone="secondary">Clear Selection</Button>}
        overflowActions={[
          { key: "archive", label: "Archive" },
          { key: "remove-drafts", label: "Remove Drafts", destructive: true },
        ]}
      />,
    );

    expect(markup).toContain("25 Catalog Items selected");
    expect(markup).toContain('data-bulk-action-region="primary"');
    expect(markup).toContain("Preview Publish");
    expect(markup).toContain('data-bulk-action-region="secondary"');
    expect(markup).toContain("Clear Selection");
    expect(markup).toContain('data-bulk-action-region="overflow"');
    expect(markup).toContain("More actions");
    expect(markup).toContain(
      "bottom-[calc(var(--shell-bottom-nav-height,0px)+var(--space-4)+env(safe-area-inset-bottom))]",
    );
  });

  it("uses shell-owned bottom navigation geometry for checkout actions", () => {
    const markup = renderToString(
      <CheckoutStickyActionBar totalLabel="Total" total="$27.29" primaryAction={<Button>Pay now</Button>} />,
    );

    expect(markup).toContain(
      "bottom-[calc(var(--shell-bottom-nav-height,0px)+var(--space-3)+env(safe-area-inset-bottom))]",
    );
    expect(markup).not.toContain("5.5rem");
  });

  it("prevents more than one bottom bulk action bar in a bulk action surface", () => {
    expect(() =>
      renderToString(
        <BulkActionSurface>
          <BulkActionBar count={12} primaryActions={<Button>Preview publish</Button>} />
          <BulkActionBar count={12} primaryActions={<Button>Preview edit</Button>} />
        </BulkActionSurface>,
      ),
    ).toThrow("BulkActionSurface can render only one BulkActionBar");
  });

  it.each([false, true])("BulkActionSurface clear/reselect retains descendant selection (StrictMode=%s)", (strict) => {
    const parentRender = vi.fn();
    function Selection() {
      const [selected, setSelected] = useState<string | null>(null);
      const [revision, setRevision] = useState(0);
      return (
        <>
          <button onClick={() => setSelected("A")}>Select A</button>
          <button onClick={() => setSelected("B")}>Select B</button>
          <button onClick={() => setSelected(null)}>Clear selection</button>
          <button onClick={() => setRevision((value) => value + 1)}>Rerender child {revision}</button>
          {selected ? (
            <BulkActionBar role="status" count={1} formatSelectedLabel={() => `Selected ${selected}`} />
          ) : null}
        </>
      );
    }
    function RetainedSurface() {
      parentRender();
      return (
        <BulkActionSurface>
          <Selection />
        </BulkActionSurface>
      );
    }
    render(
      strict ? (
        <StrictMode>
          <RetainedSurface />
        </StrictMode>
      ) : (
        <RetainedSurface />
      ),
    );
    const initialParentRenders = parentRender.mock.calls.length;
    expect(screen.queryByText(/^Selected /)).toBeNull();
    for (const selected of ["A", "B", "A", "B"]) {
      fireEvent.click(screen.getByRole("button", { name: `Select ${selected}` }));
      expect(screen.getAllByRole("status")).toHaveLength(1);
      expect(screen.getByText(`Selected ${selected}`)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: /Rerender child/ }));
      expect(screen.getAllByRole("status")).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));
      expect(screen.queryByText(/^Selected /)).toBeNull();
    }
    expect(parentRender).toHaveBeenCalledTimes(initialParentRenders);
  });

  it.each([false, true])("BulkActionSurface rejects a second committed bar (CSS-hidden=%s)", (hidden) => {
    function Bars() {
      const [second, setSecond] = useState(false);
      return (
        <>
          <button onClick={() => setSecond(true)}>Add second bar</button>
          <BulkActionBar count={1} />
          {second ? (
            <div style={hidden ? { display: "none" } : undefined}>
              <BulkActionBar count={2} />
            </div>
          ) : null}
        </>
      );
    }
    render(
      <BulkActionSurface>
        <Bars />
      </BulkActionSurface>,
    );
    expect(screen.getByText("1 item selected")).toBeTruthy();
    expect(() => fireEvent.click(screen.getByRole("button", { name: "Add second bar" }))).toThrow(
      "BulkActionSurface can render only one BulkActionBar",
    );
  });

  it("BulkActionSurface rejects CSS-hidden but mounted duplicate bulk bars on the server", () => {
    expect(() =>
      renderToString(
        <BulkActionSurface>
          <BulkActionBar count={1} />
          <div style={{ display: "none" }}>
            <BulkActionBar count={2} />
          </div>
        </BulkActionSurface>,
      ),
    ).toThrow("BulkActionSurface can render only one BulkActionBar");
  });

  it("BulkActionSurface keeps separate surfaces independent", () => {
    const surfaces = (
      <>
        <BulkActionSurface>
          <BulkActionBar count={1} />
        </BulkActionSurface>
        <BulkActionSurface>
          <BulkActionBar count={2} />
        </BulkActionSurface>
      </>
    );
    expect(renderToString(surfaces)).toContain("1 item selected");
    expect(renderToString(surfaces)).toContain("2 items selected");
    render(<StrictMode>{surfaces}</StrictMode>);
    expect(screen.getByText("1 item selected")).toBeTruthy();
    expect(screen.getByText("2 items selected")).toBeTruthy();
  });

  it("BulkActionSurface releases hydrated and replaced bulk bars", async () => {
    function Selection() {
      const [selected, setSelected] = useState<string | null>("A");
      return (
        <>
          <button onClick={() => setSelected(null)}>Clear selection</button>
          <button onClick={() => setSelected("B")}>Select B</button>
          {selected ? (
            <BulkActionBar key={selected} role="status" count={1} formatSelectedLabel={() => `Selected ${selected}`} />
          ) : null}
        </>
      );
    }
    const surface = (
      <StrictMode>
        <BulkActionSurface>
          <Selection />
        </BulkActionSurface>
      </StrictMode>
    );
    const container = document.createElement("div");
    container.innerHTML = renderToString(surface);
    document.body.appendChild(container);
    const recoverableError = vi.fn();
    let root: Root | undefined;
    try {
      await act(async () => {
        root = hydrateRoot(container, surface, { onRecoverableError: recoverableError });
      });
      const view = within(container);
      expect(view.getByRole("status").textContent).toBe("Selected A");
      fireEvent.click(view.getByRole("button", { name: "Select B" }));
      expect(view.getAllByRole("status")).toHaveLength(1);
      expect(view.getByRole("status").textContent).toBe("Selected B");
      fireEvent.click(view.getByRole("button", { name: "Clear selection" }));
      expect(view.queryByRole("status")).toBeNull();
      fireEvent.click(view.getByRole("button", { name: "Select B" }));
      expect(view.getAllByRole("status")).toHaveLength(1);
      expect(view.getByRole("status").textContent).toBe("Selected B");
      expect(recoverableError).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        root?.unmount();
      });
      container.remove();
    }
  });

  it("moves large bulk action sets into a reusable side panel", async () => {
    const user = userEvent.setup();

    render(
      <BulkActionSurface>
        <BulkActionBar
          count={364}
          formatSelectedLabel={(count) => `${count} matching Catalog Items`}
          primaryActions={
            <BulkActionPanel
              title="Bulk actions"
              triggerLabel="Configure action"
              footer={<Button>Preview matching items</Button>}
            >
              <Select label="Action" items={[{ label: "Assign Blueprint", value: "assignBlueprint" }]} />
              <TextInput label="Blueprint ID or slug" defaultValue="bpr_card" />
            </BulkActionPanel>
          }
          secondaryActions={<Button tone="secondary">Preview retire</Button>}
        />
      </BulkActionSurface>,
    );

    expect(screen.getByText("364 matching Catalog Items")).toBeTruthy();
    expect(screen.queryByLabelText("Blueprint ID or slug")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Configure action" }));

    expect(await screen.findByText("Bulk actions")).toBeTruthy();
    expect(screen.getByLabelText("Action")).toBeTruthy();
    expect(screen.getByLabelText("Blueprint ID or slug")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Preview matching items" })).toBeTruthy();
  });

  it("moves overflow filters into an accessible filter panel", async () => {
    const user = userEvent.setup();

    render(
      <FilterArea
        filters={[
          <TextInput key="search" label="Search" defaultValue="Pikachu" />,
          <Select key="status" label="Status" items={[{ label: "Draft", value: "draft" }]} />,
          <TextInput key="source" label="Source" defaultValue="tcgplayer" />,
          <TextInput key="tag" label="Tag" defaultValue="vintage" />,
        ]}
        activeFilterCount={3}
        panelTitle="Catalog filters"
        overflowTriggerLabel="More filters"
      />,
    );

    expect(screen.getByLabelText("Search")).toBeTruthy();
    expect(screen.queryByLabelText("Source")).toBeNull();

    await user.click(screen.getByRole("button", { name: "More filters (3 active)" }));

    expect(await screen.findByRole("dialog", { name: "Catalog filters" })).toBeTruthy();
    expect(screen.getByLabelText("Source")).toBeTruthy();
    expect(screen.getByLabelText("Tag")).toBeTruthy();
  });

  it("does not reserve visible label spacing for hidden-label form controls", () => {
    const markup = renderToString(<SearchInput label="Search marketplace" hideLabel defaultValue="pikachu" />);

    expect(markup).toContain("Search marketplace");
    expect(markup).toContain("grid gap-2");
    expect(markup).not.toContain("space-y-2");
  });

  it("renders payment recovery contracts", () => {
    const markup = renderToString(
      <>
        <PaymentRecoveryPanel
          statusLabel="Link unavailable"
          title="Payment link expired"
          description="The link is no longer valid."
          chargeStatus="No payment was charged."
          nextStep="Return to cart."
          primaryAction={<Button>Return to cart</Button>}
        />
      </>,
    );

    expect(markup).toContain("No payment was charged.");
  });

  it("renders trust, seller, protection, and price modules", () => {
    const markup = renderToString(
      <div>
        <VerifiedAccountBadge label="Verified account" />
        <OrderProtectionModule items={[{ title: "Secure payment", description: "Funds are held safely." }]} />
        <PriceBreakdown lines={[{ label: "Item price", value: "$1,250.00" }]} total="$1,420.78" totalLabel="Total" />
      </div>,
    );

    expect(markup).toContain("Verified account");
    expect(markup).toContain("Secure payment");
    expect(markup).toContain("$1,420.78");
    expect(markup).not.toContain("No surprise costs at payment.");
  });

  it("renders search filters with selected chips", () => {
    render(
      <div>
        <SearchFilterPanel
          searchLabel="Search marketplace"
          filterLabel="Filters"
          clearLabel="Clear all"
          placeholder="Search listings"
          resultCount="12 results"
          appliedFilters={["Verified accounts"]}
        />
        <AppliedFilterChips
          filters={[{ id: "verified", label: "Verified accounts" }]}
          clearAction={<Button tone="ghost">Clear all</Button>}
        />
        <AppliedFilterChips
          filters={[{ id: "ships", label: "Ships today", onRemove: vi.fn() }]}
          removeLabel={(label) => `Remove ${String(label)}`}
        />
      </div>,
    );

    expect(screen.getByLabelText("Search marketplace")).toBeTruthy();
    expect(screen.getByLabelText("Remove Ships today")).toBeTruthy();
    expect(screen.getAllByText("Verified accounts").length).toBeGreaterThan(1);
  });
});
