// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { SupportReturnEnding } from "../domain/return-ending";
import type { CustomerSupportRequestListItem } from "./contracts";
import { ReturnShippingStatus } from "./return-shipping-status";

afterEach(cleanup);

function request(labelStatus: "ready" | "failed", costPayer: "buyer" | "seller") {
  return {
    order_id: "ord_1",
    returnEnding: null,
    return_shipping: {
      return_shipment_id: "rsh_1",
      status: "ready-to-ship",
      label_status: labelStatus,
      cost_payer: costPayer,
      tracking_identifier: labelStatus === "ready" ? "940011" : null,
      label_document_url: labelStatus === "ready" ? "https://labels.test/1" : null,
      postage_amount_cents: labelStatus === "ready" ? 275 : null,
      postage_currency: "USD",
      failure_reason: labelStatus === "failed" ? "provider-unavailable" : null,
      ship_by_deadline_at: "2026-07-29T00:00:00.000Z",
      return_by_deadline_at: "2026-08-14T00:00:00.000Z",
    },
  } as unknown as CustomerSupportRequestListItem;
}

describe("ReturnShippingStatus", () => {
  it("gives the buyer the label, tracking, and refund deduction", () => {
    render(<ReturnShippingStatus request={request("ready", "buyer")} role="buyer" />);
    expect(screen.getByRole("link", { name: "Open return label" }).getAttribute("href")).toBe("https://labels.test/1");
    expect(screen.getByText("Tracking: 940011")).not.toBeNull();
    expect(screen.getByText("$2.75 will be deducted from the buyer refund.")).not.toBeNull();
  });

  it("does not expose the buyer's label to the seller", () => {
    render(<ReturnShippingStatus request={request("ready", "seller")} role="seller" />);
    expect(screen.queryByRole("link", { name: "Open return label" })).toBeNull();
    expect(screen.getByText("Return postage will be deducted from the seller balance.")).not.toBeNull();
  });

  it.each(["buyer", "seller"] as const)("promises the %s nothing about a label that failed", (role) => {
    render(<ReturnShippingStatus request={request("failed", "seller")} role={role} />);
    expect(screen.getByText("No return label")).not.toBeNull();
    expect(screen.queryByText(/support will provide|deducted/i)).toBeNull();
  });

  const ended = (ending: SupportReturnEnding) => ({ ...request("ready", "seller"), returnEnding: ending });
  const shipByDeadlineAt = "2026-07-29T00:00:00.000Z";
  it.each([
    [
      { kind: "report-again", flowType: "product-damaged", reportBy: null } as const,
      "Report the problem again",
      "/account/support?orderId=ord_1&flow=product-damaged",
    ],
    [
      { kind: "ask-support", flowType: "refund-status" } as const,
      "Ask about your refund",
      "/account/support?orderId=ord_1&flow=refund-status",
    ],
    [
      { kind: "newer-request", supportRequestId: "sup_2", displayReference: "SUP-2" } as const,
      "Open SUP-2",
      "/account/support/sup_2",
    ],
  ])("gives the buyer of an ended return one next step: %j", (nextStep, name, href) => {
    render(<ReturnShippingStatus request={ended({ reason: "no-label", shipByDeadlineAt, nextStep })} role="buyer" />);
    expect(screen.getByText("Return ended")).not.toBeNull();
    expect(screen.getByText("The refund for this return hasn't been sent.")).not.toBeNull();
    expect(screen.getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      [name, href],
    ]);
    expect(screen.queryByText(/deducted|Tracking/)).toBeNull();
  });

  it("tells the seller of an ended return why, with nothing to do", () => {
    render(
      <ReturnShippingStatus request={ended({ reason: "cancelled", shipByDeadlineAt, nextStep: null })} role="seller" />,
    );
    expect(screen.getByText("The return was cancelled.")).not.toBeNull();
    expect(screen.getByText("No action is needed right now.")).not.toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it.each(["cancelled", "expired"])("stops waiting for a label when the return is %s", (status) => {
    const open = request("failed", "seller").return_shipping!;
    const shipping = { ...open, status, label_status: "pending" };
    render(
      <ReturnShippingStatus request={{ ...request("failed", "seller"), return_shipping: shipping }} role="buyer" />,
    );
    expect(screen.getByText("No return label")).not.toBeNull();
    expect(screen.queryByText("Creating label")).toBeNull();
    expect(screen.queryByText(/deducted/i)).toBeNull();
  });
});
