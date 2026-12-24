// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { Card, Text } from "@chase-sets/design-system";
import { formatDateTime } from "@chase-sets/localization";
import type { AddressSnapshot } from "@chase-sets/primitives/address-snapshot";
import { OrderingOrderDetailPage } from "./order-detail-page";

const destinationFixture = {
  name: "Recipient Only",
  company: "Dock 7",
  line1: "455 Market St",
  line2: "Suite 8",
  city: "Chicago",
  state: "IL",
  postalCode: "60601",
  country: "US",
  phone: "phone-sentinel",
  email: "email-sentinel@example.test",
  verification: {
    status: "verified",
    source: "verification-sentinel",
    checkedAt: "2026-04-02T00:00:00.000Z",
  },
} satisfies AddressSnapshot;

const order = {
  order_id: "ord_1",
  display_reference: "ORD-TESTREF1",
  source_type: "cart-checkout",
  source_reference_id: null,
  buyer_account_id: "acc_buyer",
  buyer_display_name: "Buyer",
  seller_account_id: "acc_seller",
  seller_display_name: "Seller",
  shipping_option: "standard",
  item_subtotal_amount: "20.00",
  shipping_base_amount: "4.99",
  shipping_discount_amount: "0.00",
  shipping_allowance_amount: "4.99",
  shipping_overage_amount: "0.00",
  protection_amount: "0.20",
  protection_allowance_amount: "0.20",
  protection_overage_amount: "0.00",
  shipping_charge_amount: "4.99",
  shipping_allowance_percentage_bps: 500,
  tax_jurisdiction_country: "US",
  tax_jurisdiction_state: "IL",
  tax_rate_bps: 700,
  tax_provider_name: "local-tax-stub",
  tax_provider_quote_reference: null,
  tax_quoted_at: "2026-04-02T00:00:00.000Z",
  sales_tax_amount: "1.75",
  taxable_amount: "24.99",
  total_amount: "26.74",
  marketplace_sales_fee_amount: "2.00",
  seller_net_amount: "18.00",
  seller_item_net_amount: "18.00",
  seller_payout_amount: "22.99",
  terms_schedule_id: null,
  terms_agreement_id: null,
  terms_resolved_at: "2026-04-02T00:00:00.000Z",
  shipping_destination_snapshot: destinationFixture,
  shipping_origin_snapshot: {
    name: "Seller",
    company: null,
    line1: "1 Main St",
    line2: null,
    city: "Austin",
    state: "TX",
    postalCode: "78701",
    country: "US",
    phone: null,
    email: null,
  },
  status: "pending-payment",
  pending_payment_at: null,
  payment_deadline_at: null,
  payment_deadline_policy: null,
  created_at: "2026-04-02T00:00:00.000Z",
  updated_at: "2026-04-02T00:00:00.000Z",
  cancelled_at: null,
  cancellation_reason: null,
  ready_for_fulfillment_at: null,
  self_service_cancellation_available: true,
  cancellation_unavailable_reason: null,
  line_count: 1,
  total_quantity: 1,
  item_titles: ["Charizard"],
  lines: [
    {
      line_id: "line_1",
      listing_id: "lst_1",
      inventory_item_id: "inv_1",
      catalog_catalog_item_id: "cat_1",
      product_id: "cat_1::",
      item_title: "Charizard",
      item_subtitle: null,
      selected_options: [],
      product_summary: "Standard",
      unit_price_amount: "20.00",
      quantity: 1,
      line_total_amount: "20.00",
      marketplace_sales_fee_percentage_bps: 1000,
      marketplace_sales_fee_fixed_amount: "0.00",
      marketplace_sales_fee_cap_amount: null,
      marketplace_sales_fee_unit_amount: "2.00",
      marketplace_sales_fee_total_amount: "2.00",
      seller_net_unit_amount: "18.00",
      seller_net_total_amount: "18.00",
    },
  ],
  inventory_holds: [
    {
      hold_id: "hold_1",
      inventory_item_id: "inv_1",
      seller_account_id: "acc_seller",
      quantity: 1,
      status: "active",
      created_at: "2026-04-02T00:00:00.000Z",
      released_at: null,
    },
  ],
  money_timeline: {
    refunds: [],
    support_cases: [],
    refunded_amount: "0.00",
    currency_code: "USD",
  },
} as const;

afterEach(cleanup);

const destinationStatuses = ["pending-reservation", "pending-payment", "ready-for-fulfillment", "cancelled"] as const;

const destinationCases = (["buyer", "seller"] as const).flatMap((role) =>
  destinationStatuses.map((status) => ({ role, status })),
);

const pendingCancellationCases = (["buyer", "seller"] as const).flatMap((role) =>
  (["pending-reservation", "pending-payment"] as const).map((status) => ({ role, status })),
);

const cancellationWindowSentences = [
  "You can cancel this purchase until the seller starts packing.",
  "You can cancel this sale until the seller starts packing.",
  "The seller has started packing. Contact support for help with this purchase.",
  "The seller has started packing. Contact support for help with this sale.",
];

function expectSurfaceChrome(
  root: Element | null,
  label: string,
  included: readonly string[],
  excluded: readonly string[],
) {
  expect(root, `${label} root`).not.toBeNull();
  const tokens = new Set((root as HTMLElement).className.split(/\s+/));
  for (const token of included) expect(tokens.has(token), `${label} includes ${token}`).toBe(true);
  for (const token of excluded) expect(tokens.has(token), `${label} excludes ${token}`).toBe(false);
}

describe("ordering order detail page", () => {
  it.each([
    ["0.01", true],
    ["0.00", false],
    ["-1.00", false],
    ["abc", false],
    ["12abc", false],
    ["1e3", false],
    ["10000000000.00", false],
  ])("shows the money timeline only for a positive refunded amount: %s", (refundedAmount, visible) => {
    const markup = renderToString(
      <OrderingOrderDetailPage
        role="buyer"
        backHref="/account/purchases"
        order={
          {
            ...order,
            money_timeline: {
              ...order.money_timeline,
              refunds: [],
              support_cases: [],
              refunded_amount: refundedAmount,
            },
          } as never
        }
      />,
    );
    expect(markup.includes("Money timeline")).toBe(visible);
  });

  const latestDelivery = "2026-04-09T17:42:00.000Z";
  const packedOrder = {
    ...order,
    status: "ready-for-fulfillment",
    self_service_cancellation_available: false,
    cancellation_unavailable_reason: "fulfillment-started" as const,
  };
  const deliveredSummary = { shipment_count: 2, delivered_count: 2, latest_delivered_at: latestDelivery };

  it("shows recorded completion and latest delivery without packing or cancellation actions", () => {
    render(
      <OrderingOrderDetailPage
        role="buyer"
        backHref="/account/purchases"
        supportHref="/account/support?orderId=ord_1&flow=buyer-cancel-request"
        order={{ ...packedOrder, delivery_summary: deliveredSummary }}
      />,
    );

    expect(screen.getByText("Delivered")).toBeTruthy();
    expect(screen.getByText(formatDateTime(latestDelivery))).toBeTruthy();
    expect(screen.queryByText(/The seller has started packing/)).toBeNull();
    expect(screen.queryByRole("link", { name: "Ask to cancel" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel purchase" })).toBeNull();
  });

  it.each([
    { state: "partial", summary: { ...deliveredSummary, delivered_count: 1 } },
    { state: "zero", summary: { shipment_count: 0, delivered_count: 0, latest_delivered_at: null } },
    { state: "missing", summary: undefined },
  ])("preserves packing and cancellation content for a $state summary", ({ summary }) => {
    render(
      <OrderingOrderDetailPage
        role="buyer"
        backHref="/account/purchases"
        supportHref="/account/support?orderId=ord_1&flow=buyer-cancel-request"
        order={{ ...packedOrder, delivery_summary: summary }}
      />,
    );

    expect(screen.queryByText("Delivered")).toBeNull();
    expect(screen.queryByText(formatDateTime(latestDelivery))).toBeNull();
    expect(screen.getByText(/The seller has started packing/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Ask to cancel" })).toBeTruthy();
    expect(screen.getAllByText("Ready for fulfillment").length).toBeGreaterThan(0);
  });

  it("writes the status, shipping option and hold status in words, never their codes", () => {
    const markup = renderToString(
      <OrderingOrderDetailPage
        role="seller"
        backHref="/account/sales"
        order={{ ...packedOrder, shipping_option: "expedited" } as never}
      />,
    );

    expect(markup).toContain("Ready for fulfillment");
    expect(markup).toContain("Expedited");
    expect(markup).toContain(">Active<");
    expect(markup).not.toContain("ready-for-fulfillment");
    expect(markup).not.toContain(">expedited<");
    expect(markup).not.toContain(">active<");
  });

  it("leaves the seller sale unchanged even when given the same delivered purchase summary", () => {
    const renderSale = (withSummary: boolean) =>
      renderToString(
        <OrderingOrderDetailPage
          role="seller"
          backHref="/account/sales"
          supportHref="/account/support?orderId=ord_1"
          order={{ ...packedOrder, ...(withSummary ? { delivery_summary: deliveredSummary } : {}) }}
        />,
      );
    expect(renderSale(true)).toBe(renderSale(false));
  });

  it.each(destinationCases)(
    "renders one postal-only shipping destination section for $role $status detail",
    ({ role, status }) => {
      expect(order.shipping_destination_snapshot.verification?.source).toBe("verification-sentinel");
      render(
        <OrderingOrderDetailPage
          role={role}
          backHref={role === "buyer" ? "/account/purchases" : "/account/sales"}
          order={{ ...order, status } as never}
        />,
      );

      const sections = screen.getAllByRole("region", { name: "Shipping destination" });
      expect(sections).toHaveLength(1);
      const addresses = sections[0]?.querySelectorAll("address");
      expect(addresses).toHaveLength(1);
      expect(Array.from(addresses![0]?.children ?? []).map((line) => line.textContent)).toEqual([
        "Recipient Only",
        "Dock 7",
        "455 Market St",
        "Suite 8",
        "Chicago, IL 60601",
        "US",
      ]);
      expect(sections[0]?.textContent).not.toContain("phone-sentinel");
      expect(sections[0]?.textContent).not.toContain("email-sentinel@example.test");
      expect(sections[0]?.textContent).not.toContain("verification-sentinel");
    },
  );

  it.each(pendingCancellationCases)(
    "keeps the pending $role $status cancellation action without a cancellation-window sentence",
    ({ role, status }) => {
      render(
        <OrderingOrderDetailPage
          role={role}
          backHref={role === "buyer" ? "/account/purchases" : "/account/sales"}
          order={{ ...order, status, self_service_cancellation_available: true } as never}
        />,
      );

      expect(screen.getByRole("button", { name: `Cancel ${role === "buyer" ? "purchase" : "sale"}` })).toBeTruthy();
      for (const sentence of cancellationWindowSentences) expect(screen.queryByText(sentence)).toBeNull();
    },
  );

  it.each(["buyer", "seller"] as const)(
    "shows the open cancellation window for a ready-for-fulfillment $role",
    (role) => {
      render(
        <OrderingOrderDetailPage
          role={role}
          backHref={role === "buyer" ? "/account/purchases" : "/account/sales"}
          supportHref={`/account/support?flow=${role === "buyer" ? "buyer-cancel-request" : "seller-cannot-fulfill"}`}
          order={
            {
              ...order,
              status: "ready-for-fulfillment",
              self_service_cancellation_available: true,
              cancellation_unavailable_reason: null,
            } as never
          }
        />,
      );

      expect(
        screen.getByText(
          `You can cancel this ${role === "buyer" ? "purchase" : "sale"} until the seller starts packing.`,
        ),
      ).toBeTruthy();
      expect(screen.getByRole("button", { name: `Cancel ${role === "buyer" ? "purchase" : "sale"}` })).toBeTruthy();
    },
  );

  it.each(["buyer", "seller"] as const)(
    "shows the post-packing support path for a ready-for-fulfillment $role",
    (role) => {
      const supportHref = `/account/support?flow=${role === "buyer" ? "buyer-cancel-request" : "seller-cannot-fulfill"}`;
      render(
        <OrderingOrderDetailPage
          role={role}
          backHref={role === "buyer" ? "/account/purchases" : "/account/sales"}
          supportHref={supportHref}
          order={
            {
              ...order,
              status: "ready-for-fulfillment",
              self_service_cancellation_available: false,
              cancellation_unavailable_reason: "fulfillment-started",
            } as never
          }
        />,
      );

      expect(
        screen.getByText(
          `The seller has started packing. Contact support for help with this ${role === "buyer" ? "purchase" : "sale"}.`,
        ),
      ).toBeTruthy();
      expect(screen.getByRole("link", { name: "Ask to cancel" }).getAttribute("href")).toBe(supportHref);
      expect(screen.queryByRole("button", { name: `Cancel ${role === "buyer" ? "purchase" : "sale"}` })).toBeNull();
    },
  );

  it.each([
    ["buyer", "shipment-cancelled", "Ask to cancel", "The shipment for this purchase was cancelled."],
    ["buyer", "fulfillment-pending", "Report a problem", "This purchase can't be cancelled yet"],
    ["seller", "shipment-cancelled", "Ask to cancel", "The shipment for this sale was cancelled."],
    ["seller", "fulfillment-pending", "Report a problem", "This sale can't be cancelled yet"],
  ] as const)("says why a paid order cannot be cancelled here (%s, %s)", (role, reason, link, notice) => {
    render(
      <OrderingOrderDetailPage
        role={role}
        backHref="/account/purchases"
        supportHref="/account/support?orderId=ord_1"
        order={{ ...packedOrder, cancellation_unavailable_reason: reason }}
      />,
    );
    expect(screen.getByText(notice, { exact: false })).toBeTruthy();
    expect(screen.queryByText("started packing", { exact: false })).toBeNull();
    expect(screen.getByRole("link", { name: link })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Cancel (purchase|sale)$/ })).toBeNull();
  });

  it.each(["buyer", "seller"] as const)(
    "suppresses cancellation-window status and actions for a cancelled $role",
    (role) => {
      render(
        <OrderingOrderDetailPage
          role={role}
          backHref={role === "buyer" ? "/account/purchases" : "/account/sales"}
          order={
            {
              ...order,
              status: "cancelled",
              self_service_cancellation_available: false,
              cancellation_unavailable_reason: "already-cancelled",
            } as never
          }
        />,
      );

      for (const sentence of cancellationWindowSentences) expect(screen.queryByText(sentence)).toBeNull();
      expect(screen.queryByRole("button", { name: `Cancel ${role === "buyer" ? "purchase" : "sale"}` })).toBeNull();
    },
  );

  it("pins order summary, order line, and inventory hold to their ratified chrome", () => {
    render(<OrderingOrderDetailPage role="seller" backHref="/account/sales" order={order as never} />);

    expectSurfaceChrome(
      screen.getByText("Support reference").closest(".rounded-tokenLg"),
      "order summary",
      ["surface-border", "ds-glass", "bg-elevated", "shadow-tokenLg", "ds-glow"],
      ["shadow-tokenSm"],
    );
    const linesSection = screen.getByRole("heading", { name: "Lines" }).closest("section");
    expectSurfaceChrome(
      linesSection?.querySelector(".rounded-tokenLg") ?? null,
      "order line",
      ["border", "border-muted", "bg-elevated"],
      ["surface-border", "ds-glass", "shadow-tokenSm", "shadow-tokenLg", "ds-glow"],
    );
    const holdsSection = screen.getByRole("heading", { name: "Inventory Holds" }).closest("section");
    expectSurfaceChrome(
      holdsSection?.querySelector(".rounded-tokenLg") ?? null,
      "inventory hold",
      ["bg-surface-2"],
      ["surface-border", "ds-glass", "border", "shadow-tokenSm", "shadow-tokenLg", "ds-glow"],
    );
  });

  it("renders an injected supplementary section without regressing payment actions", () => {
    const markup = renderToString(
      <OrderingOrderDetailPage
        role="buyer"
        backHref="/account/purchases"
        paymentHref="/account/payments/new?orderIds=ord_1"
        order={order as never}
        supplementarySectionTitle="Review"
        supplementarySection={
          <Card>
            <Text>Leave a review</Text>
          </Card>
        }
      />,
    );

    expect(markup).toContain("Review");
    expect(markup).toContain("Leave a review");
    expect(markup).toContain("Pay now");
    expect(markup).toContain('value="cancel-purchase"');
    expect(markup).toContain("Support reference");
    expect(markup).toContain("ord_1");
    expect(markup).toContain("ORD-TESTREF1");
    expect(markup).not.toContain("View fulfillment");
  });

  it("shows source support references and fulfillment links for committed ordering records", () => {
    const committedOrder = {
      ...order,
      status: "ready-for-fulfillment",
      source_reference_id: "chk_buy_1",
      ready_for_fulfillment_at: "2026-04-02T00:05:00.000Z",
    };

    const markup = renderToString(
      <OrderingOrderDetailPage
        role="buyer"
        backHref="/account/purchases"
        supportHref="/account/support?orderId=ord_1"
        fulfillmentHref="/account/shipments"
        order={committedOrder as never}
      />,
    );

    expect(markup).toContain("Support reference");
    expect(markup).toContain("chk_buy_1");
    expect(markup).toContain("View fulfillment");
    expect(markup).toContain('href="/account/shipments"');
    expect(markup).toContain('href="/account/support?orderId=ord_1"');
    expect(markup).toContain("Report a problem");
    expect(markup).not.toContain("role=buyer");
    expect(markup).not.toContain("Latest seller confirmation");
    expect(markup).not.toContain("pending seller activity");
  });

  it("shows payment deadline guidance for pending-payment orders", () => {
    const markup = renderToString(
      <OrderingOrderDetailPage
        role="buyer"
        backHref="/account/purchases"
        paymentHref="/account/payments/new?orderIds=ord_1"
        order={
          {
            ...order,
            payment_deadline_at: "2026-04-02T01:00:00.000Z",
            payment_deadline_policy: "ordering-payment-deadline-card-v1",
          } as never
        }
      />,
    );

    expect(markup).toContain("Complete payment by deadline");
    expect(markup).toContain("Complete payment by");
  });

  it("scopes the buyer breakdown to buyer-relevant money lines and hides seller economics", () => {
    const markup = renderToString(
      <OrderingOrderDetailPage role="buyer" backHref="/account/purchases" order={order as never} />,
    );

    // Buyer-relevant lines are present.
    expect(markup).toContain("Item subtotal");
    expect(markup).toContain("Shipping");
    expect(markup).toContain("Tax");
    expect(markup).toContain("$20.00");
    expect(markup).toContain("$4.99");
    expect(markup).toContain("$1.75");

    // Seller economics never render for the buyer.
    expect(markup).not.toContain("Marketplace sales fee");
    expect(markup).not.toContain("Seller item net");
    expect(markup).not.toContain("Seller payout");
    expect(markup).toContain("Every order includes Order Protection");
    expect(markup).toContain('href="/help/buying/order-protection"');
    expect(markup).toContain("Read Order Protection terms");
    expect(markup).not.toContain("$0.20");
    expect(markup).not.toContain("$2.00");
    expect(markup).not.toContain("$22.99");

    // Inventory holds are internal operational detail and never render for the buyer.
    expect(markup).not.toContain("Inventory Holds");
    expect(markup).not.toContain("Reserved item");
  });

  it("scopes the seller breakdown to seller economics and keeps inventory holds visible", () => {
    const markup = renderToString(
      <OrderingOrderDetailPage role="seller" backHref="/account/sales" order={order as never} />,
    );

    // Seller economics are present.
    expect(markup).toContain("Marketplace sales fee");
    expect(markup).toContain("Seller item net");
    expect(markup).toContain("Seller payout");
    expect(markup).toContain("Order protection");
    expect(markup).toContain("$0.20");
    expect(markup).toContain("$2.00");
    expect(markup).toContain("$18.00");
    expect(markup).toContain("$22.99");

    // The tax line rendered for the buyer role does not render here (shipping
    // allowance/overage takes its place in the seller's own economics).
    expect(markup).not.toContain("Tax");

    // Sellers keep visibility into inventory holds tied to their fulfillment.
    expect(markup).toContain("Inventory Holds");
    expect(markup).toContain("Reserved item");
  });

  it("shows refund progress and customer-safe issued and failed guidance to the buyer", () => {
    const markup = renderToString(
      <OrderingOrderDetailPage
        role="buyer"
        backHref="/account/purchases"
        order={
          {
            ...order,
            status: "ready-for-fulfillment",
            ready_for_fulfillment_at: "2026-07-14T00:00:00.000Z",
            money_timeline: {
              refunds: [
                {
                  refund_id: "rfd_issued",
                  amount: "8.00",
                  currency_code: "USD",
                  status: "issued",
                  requested_at: "2026-07-15T00:00:00.000Z",
                  issued_at: "2026-07-16T00:00:00.000Z",
                  failed_at: null,
                },
                {
                  refund_id: "rfd_failed",
                  amount: "2.00",
                  currency_code: "USD",
                  status: "failed",
                  requested_at: "2026-07-17T00:00:00.000Z",
                  issued_at: null,
                  failed_at: "2026-07-18T00:00:00.000Z",
                },
              ],
              support_cases: [
                {
                  support_request_id: "sup_01JZ6DKP7S7Z4AZ5N5E6K7M8N9",
                  status: "resolved",
                  resolution_type: "partial-refund",
                  refund_amount: "8.00",
                  active_hold: true,
                  opened_at: "2026-07-15T00:00:00.000Z",
                  resolved_at: "2026-07-16T00:00:00.000Z",
                  released_at: null,
                },
              ],
              refunded_amount: "8.00",
              currency_code: "USD",
            },
          } as never
        }
      />,
    );

    expect(markup).toContain("Money timeline");
    expect(markup).toContain("Paid");
    expect(markup).toContain("Refund requested");
    expect(markup).toContain("Refund issued");
    expect(markup).toContain("typically arrives in 5–10 business days");
    expect(markup).toContain("Refund needs attention");
    expect(markup).toContain("Support is on it");
    expect(markup).not.toContain("processor");
    expect(markup).toContain("SUP-");
  });

  it("shows active proceeds holds and refunded versus retained amounts to the seller", () => {
    const markup = renderToString(
      <OrderingOrderDetailPage
        role="seller"
        backHref="/account/sales"
        order={
          {
            ...order,
            total_amount: "26.74",
            money_timeline: {
              refunds: [],
              support_cases: [
                {
                  support_request_id: "sup_01JZ6DKP7S7Z4AZ5N5E6K7M8N9",
                  status: "resolved",
                  resolution_type: "partial-refund",
                  refund_amount: "8.00",
                  active_hold: true,
                  opened_at: "2026-07-15T00:00:00.000Z",
                  resolved_at: "2026-07-16T00:00:00.000Z",
                  released_at: null,
                },
              ],
              refunded_amount: "8.00",
              currency_code: "USD",
            },
          } as never
        }
      />,
    );

    expect(markup).toContain("Sale proceeds under support review");
    expect(markup).toContain("$22.99");
    expect(markup).toContain("released when the case closes");
    expect(markup).toContain("Refunded");
    expect(markup).toContain("$8.00");
    expect(markup).toContain("Retained");
    expect(markup).toContain("$18.74");
  });

  it("offers sellers self-service cancellation before packing starts", () => {
    const markup = renderToString(
      <OrderingOrderDetailPage
        role="seller"
        backHref="/account/sales"
        order={
          {
            ...order,
            status: "ready-for-fulfillment",
            self_service_cancellation_available: true,
            cancellation_unavailable_reason: null,
          } as never
        }
      />,
    );

    expect(markup).toContain("Cancel sale");
    expect(markup).toContain('name="intent"');
    expect(markup).toContain('value="cancel-sale"');
  });

  it("steers sellers to support once fulfillment has started", () => {
    const markup = renderToString(
      <OrderingOrderDetailPage
        role="seller"
        backHref="/account/sales"
        supportHref="/account/support?orderId=ord_1"
        order={
          {
            ...order,
            status: "ready-for-fulfillment",
            self_service_cancellation_available: false,
            cancellation_unavailable_reason: "fulfillment-started",
          } as never
        }
      />,
    );

    expect(markup).toContain("Ask to cancel");
    expect(markup).not.toContain("Cancel sale");
  });

  it("keeps the buyer render and direct cancel submitter unchanged", () => {
    const markup = renderToString(
      <OrderingOrderDetailPage role="buyer" backHref="/account/purchases" order={order as never} />,
    );

    expect(markup).toMatch(/<button[^>]*value="cancel-purchase"[^>]*type="submit"[^>]*name="intent"/);
    expect(markup).not.toContain("Cancel this sale?");
    expect(markup).not.toContain('value="cancel-sale"');
  });

  it("submits exactly one cancel-sale intent only after seller confirmation", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <OrderingOrderDetailPage
        role="seller"
        backHref="/account/sales"
        order={
          {
            ...order,
            status: "ready-for-fulfillment",
            self_service_cancellation_available: true,
            cancellation_unavailable_reason: null,
          } as never
        }
      />,
    );
    const form = container.querySelector('form[method="post"]');
    expect(form).toBeInstanceOf(HTMLFormElement);
    const submissions: FormData[] = [];
    form?.addEventListener("submit", (event) => {
      event.preventDefault();
      submissions.push(new FormData(event.currentTarget as HTMLFormElement));
    });

    await user.click(screen.getByRole("button", { name: "Cancel sale" }));

    expect(submissions).toHaveLength(0);
    const dialog = screen.getByRole("alertdialog", { name: "Cancel this sale?" });
    expect(within(dialog).getByText(/full refund/)).toBeTruthy();
    expect(within(dialog).getByText(/seller cancellation rate/)).toBeTruthy();

    await user.click(within(dialog).getByRole("button", { name: "Cancel sale" }));

    expect(submissions).toHaveLength(1);
    expect(submissions[0]?.getAll("intent")).toEqual(["cancel-sale"]);
  });

  it("submits exactly one cancel-purchase intent directly for buyers", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <OrderingOrderDetailPage role="buyer" backHref="/account/purchases" order={order as never} />,
    );
    const form = container.querySelector('form[method="post"]');
    const submissions: FormData[] = [];
    form?.addEventListener("submit", (event) => {
      event.preventDefault();
      submissions.push(new FormData(event.currentTarget as HTMLFormElement, (event as SubmitEvent).submitter));
    });

    await user.click(screen.getByRole("button", { name: "Cancel purchase" }));

    expect(submissions).toHaveLength(1);
    expect(submissions[0]?.getAll("intent")).toEqual(["cancel-purchase"]);
    expect(screen.queryByText("Cancel this sale?")).toBeNull();
  });
});
