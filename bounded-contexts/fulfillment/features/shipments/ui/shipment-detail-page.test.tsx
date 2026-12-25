// @vitest-environment jsdom

import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { formatDateTime } from "@chase-sets/localization/core";
import type {
  FulfillmentPostageLabelOperationDiagnostic,
  FulfillmentPostageProviderEventDiagnostic,
  FulfillmentShipmentDetail,
} from "./contracts";
import { FulfillmentShipmentDetailPage } from "./shipment-detail-page";
import type { PostageLabelStatus, ShipmentStatus } from "../domain/common";
import { resolveShipmentActionPlan } from "../domain/shipment-action";

/** The seller's detail read as the Fulfillment API returns it, with the shipment's action plan. */
function withPlan(detail: FulfillmentShipmentDetail): FulfillmentShipmentDetail {
  return {
    ...detail,
    action_plan: resolveShipmentActionPlan({
      status: detail.status as ShipmentStatus,
      labelStatus: detail.label_status as PostageLabelStatus,
      conflicts: detail.conflicts,
    }),
  };
}

const elevationRoleAttribute = ["data", "elevation", "role"].join("-");

function markedRoleCount(markup: string, role: "entity" | "furniture") {
  return markup.match(new RegExp(`${elevationRoleAttribute}="${role}"`, "g"))?.length ?? 0;
}

const destination = {
  name: "Buyer",
  company: null,
  line1: "2 Market St",
  line2: null,
  city: "Chicago",
  state: "IL",
  postalCode: "60601",
  country: "US",
  phone: null,
  email: null,
};

function operation(operationKey: string, operationKind: string): FulfillmentPostageLabelOperationDiagnostic {
  return {
    operation_key: operationKey,
    operation_kind: operationKind,
    provider_name: "USPS",
    provider_mode: "test",
    status: "completed",
    requested_service_level: "USPS_GROUND_ADVANTAGE",
    requested_delivery_confirmation: "signature",
    requested_insurance_amount: null,
    requested_label_size: "4x6",
    requested_mailpiece_class: "parcel",
    requested_weight_ounces: "4",
    address_override_changed_side: null,
    address_override_reason: null,
    policy_version: "operator-postage-v1",
    parcel_required: "true",
    signature_required: "true",
    insurance_required: "false",
    insured_value_amount: null,
    shipping_evidence_tier: "signature-confirmed",
    provider_shipment_id: `provider-${operationKey}`,
    provider_label_id: `label-${operationKey}`,
    tracking_identifier: `tracking-${operationKey}`,
    refund_status: null,
    closed_reason: null,
    error_message: null,
    created_at: "2026-04-02T01:00:00.000Z",
    updated_at: "2026-04-02T01:05:00.000Z",
    completed_at: "2026-04-02T01:05:00.000Z",
  };
}

function providerEvent(providerEventId: string, eventKind: string): FulfillmentPostageProviderEventDiagnostic {
  return {
    provider_event_id: providerEventId,
    provider_name: "USPS",
    provider_mode: "test",
    event_kind: eventKind,
    provider_object_reference: `object-${providerEventId}`,
    tracking_identifier: `tracking-${providerEventId}`,
    status: "processed",
    status_detail: "Accepted",
    processing_result: "applied",
    occurred_at: "2026-04-02T02:00:00.000Z",
    received_at: "2026-04-02T02:01:00.000Z",
  };
}

const shipment: FulfillmentShipmentDetail = {
  shipment_id: "shp_populated",
  order_id: "ord_populated",
  buyer_account_id: "acc_buyer",
  buyer_display_name: "Buyer",
  seller_account_id: "acc_seller",
  seller_display_name: "Seller",
  shipping_option: "standard",
  shipping_destination_snapshot: destination,
  shipping_origin_snapshot: { ...destination, name: "Seller", city: "Austin", state: "TX", postalCode: "78701" },
  shipping_plan_snapshot: null,
  shipping_method: "USPS Ground Advantage",
  carrier_name: "USPS",
  display_reference: "SHP-POPULATE",
  label_reference: "lbl_populated",
  label_document_url: null,
  tracking_identifier: "9400000000000000000000",
  postage_provider_name: "USPS",
  postage_provider_mode: "test",
  postage_provider_shipment_id: "provider_shipment",
  postage_provider_label_id: "provider_label",
  postage_rate_id: "rate_ground",
  postage_service_level: "USPS_GROUND_ADVANTAGE",
  postage_amount_cents: 595,
  postage_currency: "USD",
  label_status: "purchased",
  label_error_code: null,
  label_error_message: null,
  label_refund_status: null,
  label_refund_reference: null,
  status: "dispatched",
  package_status: "dispatched",
  package_count: 1,
  current_exception_type: "carrier-delay",
  current_exception_notes: "Carrier scan is delayed.",
  created_at: "2026-04-02T00:00:00.000Z",
  updated_at: "2026-04-02T03:00:00.000Z",
  packing_started_at: "2026-04-02T00:15:00.000Z",
  package_prepared_at: "2026-04-02T00:30:00.000Z",
  label_attached_at: "2026-04-02T01:05:00.000Z",
  label_voided_at: null,
  cancelled_at: null,
  dispatched_at: "2026-04-02T01:30:00.000Z",
  delivered_at: null,
  returned_at: null,
  exception_raised_at: "2026-04-02T03:00:00.000Z",
  line_count: 3,
  total_quantity: 3,
  conflicts: [],
  lines: [
    {
      line_id: "spl_1",
      order_line_id: "oli_1",
      catalog_catalog_item_id: "cat_1",
      product_id: "cat_1::raw",
      item_title: "Charizard",
      item_subtitle: "Base Set",
      product_summary: "Condition: Near Mint",
      quantity: 1,
      packing_confirmed_quantity: 1,
      packing_confirmed_at: "2026-04-02T00:30:00.000Z",
    },
    {
      line_id: "spl_2",
      order_line_id: "oli_2",
      catalog_catalog_item_id: "cat_2",
      product_id: "cat_2::raw",
      item_title: "Blastoise",
      item_subtitle: "Base Set",
      product_summary: "Condition: Excellent",
      quantity: 1,
      packing_confirmed_quantity: 1,
      packing_confirmed_at: "2026-04-02T00:30:00.000Z",
    },
    {
      line_id: "spl_3",
      order_line_id: "oli_3",
      catalog_catalog_item_id: "cat_3",
      product_id: "cat_3::raw",
      item_title: "Venusaur",
      item_subtitle: "Base Set",
      product_summary: "Condition: Good",
      quantity: 1,
      packing_confirmed_quantity: 1,
      packing_confirmed_at: "2026-04-02T00:30:00.000Z",
    },
  ],
  exceptions: [
    {
      raised_at: "2026-04-02T03:00:00.000Z",
      exception_type: "carrier-delay",
      notes: "Carrier scan is delayed.",
    },
  ],
  address_override_audits: [],
  postage_label_operations: [operation("purchase-1", "purchase"), operation("attach-1", "attach")],
  postage_provider_events: [providerEvent("evt_created", "created"), providerEvent("evt_scan", "tracking-scan")],
};

describe("FulfillmentShipmentDetailPage", () => {
  it.each(["shp_first", "shp_second & extra"])(
    "prints only %s with one new-tab cue before and after label purchase",
    (shipmentId) => {
      for (const label_status of ["not-purchased", "purchased"]) {
        const container = document.createElement("div");
        container.innerHTML = renderToString(
          <FulfillmentShipmentDetailPage
            role="seller"
            backHref="/account/sales/shipments"
            shipment={withPlan({ ...shipment, shipment_id: shipmentId, label_status })}
          />,
        );
        const links = container.querySelectorAll<HTMLAnchorElement>('a[href*="packing-slips"]');
        expect(links).toHaveLength(1);
        const link = links[0]!;
        const target = new URL(link.href);
        expect(target.pathname).toBe("/account/sales/shipments/packing-slips");
        expect(target.searchParams.getAll("shipmentIds")).toEqual([shipmentId]);
        expect(target.searchParams.getAll("format")).toEqual(["letter"]);
        expect(link.target).toBe("_blank");
        expect(link.getAttribute("aria-label")).toBe("Print packing slip (opens in a new tab)");
        expect(link.querySelectorAll("svg")).toHaveLength(1);
        expect(link.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
        expect(link.querySelector("title")).toBeNull();
      }
    },
  );

  it("does not add seller print controls to the shared buyer detail page", () => {
    const container = document.createElement("div");
    container.innerHTML = renderToString(
      <FulfillmentShipmentDetailPage role="buyer" backHref="/account/shipments" shipment={shipment} />,
    );
    expect(container.querySelector('a[href*="packing-slips"]')).toBeNull();
    expect(container.textContent).not.toContain("Preparing shipment actions");
  });

  it("says each empty state once, as its title", () => {
    const container = document.createElement("div");
    container.innerHTML = renderToString(
      <FulfillmentShipmentDetailPage
        role="seller"
        backHref="/account/sales/shipments"
        shipment={withPlan({ ...shipment, exceptions: [], postage_label_operations: [] })}
      />,
    );
    const text = container.textContent ?? "";
    for (const sentence of ["No problems reported.", "No postage operations recorded."]) {
      expect(text.split(sentence)).toHaveLength(2);
      expect([...container.querySelectorAll("h2")].some((heading) => heading.textContent === sentence)).toBe(true);
    }
  });
  const deliveredAt = "2026-04-09T17:42:00.000Z";
  const deliveredShipment = { ...shipment, status: "delivered", delivered_at: deliveredAt };

  it("shows the buyer the recorded delivery date and time", () => {
    const html = renderToString(
      <FulfillmentShipmentDetailPage role="buyer" backHref="/account/shipments" shipment={deliveredShipment} />,
    );
    expect(html).toContain("Delivered at");
    expect(html).toContain(formatDateTime(deliveredAt));
    expect(html).not.toContain(formatDateTime(shipment.dispatched_at!));
  });

  it("omits delivery time when no delivery instant is recorded", () => {
    const html = renderToString(
      <FulfillmentShipmentDetailPage
        role="buyer"
        backHref="/account/shipments"
        shipment={{ ...deliveredShipment, delivered_at: null }}
      />,
    );
    expect(html).not.toContain("Delivered at");
    expect(html).not.toContain(formatDateTime(deliveredAt));
  });

  it("keeps the same seller shipment render unchanged by the delivery timestamp", () => {
    const renderSeller = (delivered_at: string | null) =>
      renderToString(
        <FulfillmentShipmentDetailPage
          role="seller"
          backHref="/account/sales/shipments"
          shipment={withPlan({ ...deliveredShipment, delivered_at })}
        />,
      );
    expect(renderSeller(deliveredAt)).toBe(renderSeller(null));
  });

  it("renders populated shipment sections with zero marked entity roots", () => {
    const html = renderToString(
      <FulfillmentShipmentDetailPage role="seller" backHref="/account/sales/shipments" shipment={withPlan(shipment)} />,
    );

    expect(markedRoleCount(html, "entity")).toBe(0);
    expect(markedRoleCount(html, "furniture")).toBe(10);
    expect(html).toContain("purchase-1");
    expect(html).toContain("attach-1");
    expect(html).toContain("created / processed");
    expect(html).toContain("tracking-scan / processed");
    expect(html).toContain("Charizard");
    expect(html).toContain("Blastoise");
    expect(html).toContain("Venusaur");
    expect(html).toContain("carrier-delay");
    expect({
      mainHeadings: (html.match(/<h1\b/g) ?? []).length,
      forms: (html.match(/<form\b/g) ?? []).length,
      buttons: (html.match(/<button\b/g) ?? []).length,
    }).toEqual({ mainHeadings: 1, forms: 3, buttons: 3 });
  });

  it("offers cancellation only to a seller with a matching conflict", () => {
    const conflict = {
      order_id: "ord_populated",
      conflict_kind: "cancellation" as const,
      origin: "order-cancelled",
      reason: "buyer-cancelled",
      shipment_status: "packing",
      detected_at: "2026-04-02T00:16:00.000Z",
    };
    const sellerHtml = renderToString(
      <FulfillmentShipmentDetailPage
        role="seller"
        backHref="/account/sales/shipments"
        shipment={withPlan({ ...shipment, status: "packing", conflicts: [conflict] })}
      />,
    );
    expect(sellerHtml).toContain('value="cancel-shipment"');

    const buyerHtml = renderToString(
      <FulfillmentShipmentDetailPage
        role="buyer"
        backHref="/account/shipments"
        shipment={withPlan({ ...shipment, status: "packing", conflicts: [conflict] })}
      />,
    );
    expect(buyerHtml).not.toContain('value="cancel-shipment"');
    const fraudHtml = renderToString(
      <FulfillmentShipmentDetailPage
        role="seller"
        backHref="/account/sales/shipments"
        shipment={withPlan({
          ...shipment,
          status: "packing",
          conflicts: [{ ...conflict, origin: "payment-fraud-warning" }],
        })}
      />,
    );
    expect(fraudHtml).not.toContain('value="cancel-shipment"');
    const destinationOnlyHtml = renderToString(
      <FulfillmentShipmentDetailPage
        role="seller"
        backHref="/account/sales/shipments"
        shipment={withPlan({
          ...shipment,
          status: "packing",
          conflicts: [{ ...conflict, conflict_kind: "destination-correction", origin: "seller-requested" }],
        })}
      />,
    );
    expect(destinationOnlyHtml).not.toContain('value="cancel-shipment"');
  });

  it("draws the seller's actions from the API's action plan, not from the status", () => {
    const render = (detail: FulfillmentShipmentDetail) =>
      renderToString(
        <FulfillmentShipmentDetailPage role="seller" backHref="/account/sales/shipments" shipment={detail} />,
      );

    // A cancelled shipment offers no exception, which the API would refuse.
    expect(render(withPlan({ ...shipment, status: "cancelled" }))).not.toContain('value="raise-exception"');

    // A label-attached shipment without a purchased label offers dispatch but no void.
    const unpurchased = render(withPlan({ ...shipment, status: "label-attached", label_status: "not-purchased" }));
    expect(unpurchased).toContain('value="dispatch-shipment"');
    expect(unpurchased).not.toContain('value="void-label"');

    // Under an order cancellation, voiding the label is the next action and dispatch is gone.
    const cancelled = render(
      withPlan({
        ...shipment,
        status: "label-attached",
        label_status: "purchased",
        conflicts: [
          {
            order_id: "ord_populated",
            conflict_kind: "cancellation",
            origin: "order-cancelled",
            reason: "buyer-cancelled",
            shipment_status: "label-attached",
            detected_at: "2026-04-02T00:16:00.000Z",
          },
        ],
      }),
    );
    expect(cancelled).toContain('value="void-label"');
    expect(cancelled).not.toContain('value="dispatch-shipment"');

    // Without a plan (a read that carries none) the page offers no seller action.
    const planless = render({ ...shipment, status: "label-attached" });
    expect(planless).not.toContain('value="dispatch-shipment"');
    expect(planless).not.toContain('value="raise-exception"');
  });
});
