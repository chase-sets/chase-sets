import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import * as designSystem from "../index";
import {
  Badge,
  Card,
  Button,
  CheckoutConfirmationPanel,
  CheckoutFormSection,
  CheckoutReadinessPrompt,
  CheckoutStateNotice,
  CheckoutSummaryPanel,
  PriceBreakdown,
  OrderProtectionModule,
  Textarea,
  TextInput,
  chaseTheme,
} from "../index";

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
    const canonicalCommerceExports = ["PriceBreakdown", "OrderProtectionModule", "MarketplaceEmptyState"];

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

  it("renders checkout summaries, forms, notices and confirmation", () => {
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
      <div>
        {summary}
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
      </div>,
    );

    expect(markup).toContain("Order summary");
    expect(markup).toContain("Acerola&#x27;s Mischief");
    expect(markup).toContain('src="/fake-cdn/assets/acerola.png"');
    expect(markup).toContain("Payment starts after final review.");
    expect(markup).toContain("Sell list summary");
    expect(markup).toContain("Estimated payout");
    expect(markup).toContain("Save $4.20 by changing fulfillment");
    expect(markup).toContain("This happens before checkout starts.");
    expect(markup).toContain("Address needs attention");
    expect(markup).toContain("Order received");
  });

  it("does not reserve visible label spacing for hidden-label form controls", () => {
    const markup = renderToString(<TextInput label="Search marketplace" hideLabel defaultValue="pikachu" />);

    expect(markup).toContain("Search marketplace");
    expect(markup).toContain("grid gap-2");
    expect(markup).not.toContain("space-y-2");
  });

  it("renders protection and price modules", () => {
    const markup = renderToString(
      <div>
        <OrderProtectionModule items={[{ title: "Secure payment", description: "Funds are held safely." }]} />
        <PriceBreakdown lines={[{ label: "Item price", value: "$1,250.00" }]} total="$1,420.78" totalLabel="Total" />
      </div>,
    );

    expect(markup).toContain("Secure payment");
    expect(markup).toContain("$1,420.78");
    expect(markup).not.toContain("No surprise costs at payment.");
  });
});
