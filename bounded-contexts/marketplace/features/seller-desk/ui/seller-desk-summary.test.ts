import { describe, expect, it } from "vitest";
import { buildSellerAttentionItem } from "@chase-sets/seller-attention-queue";
import {
  attentionActionLabel,
  attentionSourceLabel,
  resolveAttentionSummary,
  severityLabel,
  severityTone,
} from "./seller-desk-summary";

describe("severity mapping", () => {
  it("maps severities to badge tones", () => {
    expect(severityTone("critical")).toBe("danger");
    expect(severityTone("warning")).toBe("warning");
    expect(severityTone("info")).toBe("info");
  });

  it("labels each severity", () => {
    expect(severityLabel("critical")).toBe("Urgent");
    expect(severityLabel("warning")).toBe("Soon");
    expect(severityLabel("info")).toBe("When you can");
  });
});

describe("resolveAttentionSummary", () => {
  it("labels connector liveness without exposing its reason code", () => {
    const item = buildSellerAttentionItem({
      source: "channel-action",
      entityId: "synthetic-liveness",
      severity: "warning",
      summary: { code: "channel-action-open", params: { reasonCount: 1, topReason: "connector-liveness" } },
      observedAt: "2026-10-07T12:01:00.000Z",
    });
    expect(resolveAttentionSummary(item)).toBe("Connection problems to check: 1. First: Connector not responding.");
    expect(attentionSourceLabel(item.source)).toBe("Sales channels");
    expect(attentionActionLabel(item)).toBe("Open sales channel");
  });
  it.each([
    [1, 0, "Order issues needing attention: 1."],
    [100, 1, "Order issues needing attention: more than 100."],
  ])("renders order-only count %s with overflow %s and no health text", (orderCount, orderOverflow, expected) => {
    const item = buildSellerAttentionItem({
      source: "channel-action",
      entityId: "synthetic-orders-connection",
      severity: "warning",
      summary: { code: "channel-action-open", params: { orderCount, orderOverflow } },
      observedAt: "2026-10-08T00:00:00.000Z",
    });
    expect(resolveAttentionSummary(item)).toBe(expected);
  });

  it("renders mixed health, drift, manual and order work as separate sentences without order details", () => {
    const item = buildSellerAttentionItem({
      source: "channel-action",
      entityId: "synthetic-mixed-connection",
      severity: "warning",
      summary: {
        code: "channel-action-open",
        params: {
          connectionId: "synthetic-mixed-connection",
          reasonCount: 1,
          topReason: "polling",
          affectedListingCount: 3,
          hasMore: 0,
          manualReason: "ready",
          orderCount: 2,
          orderOverflow: 0,
          externalOrderReference: "synthetic-private-order",
          orderReason: "tcgplayer-order-unmapped",
        },
      },
      observedAt: "2026-10-08T00:00:00.000Z",
    });
    expect(resolveAttentionSummary(item)).toBe(
      "Connection problems to check: 1. First: Channel polling. Listings that don't match Chase Sets: 3. " +
        "A manual sync is ready to download. Order issues needing attention: 2.",
    );
  });

  it.each([0, 1])("renders bounded drift count and overflow %s without hiding health or manual work", (hasMore) => {
    const drift = resolveAttentionSummary(
      buildSellerAttentionItem({
        source: "channel-action",
        entityId: "connection-1",
        severity: "warning",
        summary: { code: "channel-action-open", params: { reasonCount: 0, affectedListingCount: 100, hasMore } },
        observedAt: "2026-09-14T00:00:00.000Z",
      }),
    );
    expect(drift).toBe(`Listings that don't match Chase Sets: ${hasMore ? "more than " : ""}100.`);
    const item = buildSellerAttentionItem({
      source: "channel-action",
      entityId: "connection-1",
      severity: "warning",
      summary: {
        code: "channel-action-open",
        params: {
          reasonCount: 1,
          topReason: "drift",
          affectedListingCount: 100,
          hasMore,
          manualReason: "ready",
          connectionId: "connection-1",
        },
      },
      observedAt: "2026-09-14T00:00:00.000Z",
    });
    const summary = resolveAttentionSummary(item);
    expect(summary).toContain(
      hasMore ? "Listings that don't match Chase Sets: more than 100." : "Listings that don't match Chase Sets: 100.",
    );
    expect(summary).toContain("Connection problems to check: 1.");
    expect(summary).toContain(
      resolveAttentionSummary(
        buildSellerAttentionItem({
          ...item,
          entityId: "connection-1",
          summary: { code: "channel-ready", params: { connectionId: "connection-1" } },
        }),
      ),
    );
  });
  it("interpolates the ship-by summary from its code and params", () => {
    const item = buildSellerAttentionItem({
      source: "fulfillment-ship-by",
      entityId: "ship-1",
      severity: "critical",
      summary: { code: "ship-by-overdue", params: { reference: "SHP-1", dueAt: "2026-07-14T00:00:00.000Z" } },
      observedAt: "2026-07-13T00:00:00.000Z",
      dueAt: "2026-07-14T00:00:00.000Z",
    });
    expect(resolveAttentionSummary(item)).toBe("Shipment SHP-1 is past its ship-by deadline");
  });

  it("interpolates the blocked-payout reason", () => {
    const item = buildSellerAttentionItem({
      source: "settlement-blocked-payout",
      entityId: "pay-1",
      severity: "critical",
      summary: { code: "payout-blocked", params: { reference: "PO-1", reason: "verify your bank account" } },
      observedAt: "2026-07-13T00:00:00.000Z",
    });
    expect(resolveAttentionSummary(item)).toBe("Payout PO-1 is blocked: verify your bank account");
  });

  it("interpolates the import unresolved count", () => {
    const item = buildSellerAttentionItem({
      source: "inventory-resolution",
      entityId: "imp-1",
      severity: "warning",
      summary: { code: "import-rows-unresolved", params: { reference: "IMP-1", count: 4 } },
      observedAt: "2026-07-13T00:00:00.000Z",
    });
    expect(resolveAttentionSummary(item)).toBe("Import rows to resolve: 4");
  });

  it.each([
    ["repricing-halt-engaged", {}, "All repricing is stopped. No policy changes your prices until you start it again."],
    [
      "repricing-floor-binding",
      { count: 2341 },
      "Listings held at their lowest price longer than your alert limit: 2,341",
    ],
    [
      "repricing-paused-for-missing-input",
      { count: 12 },
      "Listings paused from repricing because required information is missing: 12",
    ],
    [
      "repricing-notify-requested",
      { count: 1500 },
      "Listings your repricing policy could not price in the last day, so their prices did not change: 1,500",
    ],
    [
      "repricing-budget-exhausted",
      { count: 4 },
      "A repricing policy reached today's change limit. Listings waiting for tomorrow: 4",
    ],
    [
      "repricing-frozen",
      { count: 3 },
      "Repricing is briefly frozen for one product and restarts on its own. Listings affected: 3",
    ],
  ] as const)("renders the Pricing-owned %s summary with a grouped count", (code, params, expected) => {
    const item = buildSellerAttentionItem({
      source: "pricing-repricing",
      entityId: code,
      severity: "warning",
      summary: { code, params },
      observedAt: "2026-09-26T12:00:00.000Z",
    });
    expect(resolveAttentionSummary(item)).toBe(expected);
  });

  it.each([
    ["channel-packages-to-ship", 3, "Labeled packages to mark shipped: 3"],
    ["channel-orders-ready", 1204, "TCGplayer and eBay orders ready to ship: 1,204"],
    ["channel-orders-blocked", 1, "TCGplayer and eBay orders to fix before they can ship: 1"],
  ])("renders the %s count of a seller's sales-channel orders", (code, count, expected) => {
    const item = buildSellerAttentionItem({
      source: "fulfillment-channel-orders",
      entityId: code,
      severity: "warning",
      summary: { code, params: { count } },
      observedAt: "2026-12-23T12:00:00.000Z",
    });
    expect(resolveAttentionSummary(item)).toBe(expected);
  });

  it.each([
    ["fulfillment.command-center.needs-packing", {}, "Shipment SHP-1 is ready to pack"],
    ["fulfillment.command-center.needs-label", {}, "Shipment SHP-1 needs a shipping label"],
    ["fulfillment.command-center.ready-to-dispatch", {}, "Shipment SHP-1 is labeled and ready to send"],
    ["fulfillment.command-center.exceptions", {}, "Shipment SHP-1 has a problem to fix"],
    ["listing-needs-action", { action: "draft" }, "Your draft listing for SHP-1 isn't for sale yet"],
    ["listing-needs-action", { action: "paused" }, "Your listing for SHP-1 is paused"],
    ["listing-needs-action", { action: "expired" }, "Your listing for SHP-1 needs attention"],
  ])("says what %s %o asks for", (code, params, expected) => {
    const item = buildSellerAttentionItem({
      source: "listing-action",
      entityId: "synthetic",
      severity: "info",
      summary: { code, params: { reference: "SHP-1", ...params } },
      observedAt: "2026-12-23T12:00:00.000Z",
    });
    expect(resolveAttentionSummary(item)).toBe(expected);
  });

  it("falls back to a neutral label for an unknown code", () => {
    const item = buildSellerAttentionItem({
      source: "listing-action",
      entityId: "lst-1",
      severity: "info",
      summary: { code: "some-future-code", params: {} },
      observedAt: "2026-07-13T00:00:00.000Z",
    });
    expect(resolveAttentionSummary(item)).toBe("An item needs your attention");
  });

  it("renders the Channels-owned recovery reason from the Channels catalog", () => {
    const item = buildSellerAttentionItem({
      source: "channel-action",
      entityId: "connection-tcg",
      severity: "warning",
      summary: { code: "channel-recovery", params: { connectionId: "connection-tcg" } },
      observedAt: "2026-09-10T12:00:00.000Z",
    });
    expect(resolveAttentionSummary(item)).toBe("Some listings still need pausing for your manual sync");
  });
});

describe("labels", () => {
  it("channel-action-shared-facades keeps both mixed summaries and the manual-present action", () => {
    const health = buildSellerAttentionItem({
      source: "channel-action",
      entityId: "connection-tcg",
      severity: "critical",
      summary: { code: "channel-action-open", params: { reasonCount: 1, topReason: "polling" } },
      observedAt: "2026-09-13T00:00:00Z",
    });
    const mixed = {
      ...health,
      summary: {
        ...health.summary,
        params: { ...health.summary.params, manualReason: "recovery", connectionId: "connection-tcg" },
      },
    };
    expect(resolveAttentionSummary(health)).toBe("Connection problems to check: 1. First: Channel polling.");
    expect(resolveAttentionSummary(mixed)).toBe(
      "Connection problems to check: 1. First: Channel polling. Some listings still need pausing for your manual sync.",
    );
    expect(attentionActionLabel(health)).toBe("Open sales channel");
    expect(attentionActionLabel(mixed)).toBe("Open manual sync");
    expect(mixed.deepLink).toEqual(health.deepLink);
  });
  it("names the deep-link action per source", () => {
    const item = (source: Parameters<typeof buildSellerAttentionItem>[0]["source"]) =>
      buildSellerAttentionItem({
        source,
        entityId: "synthetic",
        severity: "info",
        summary: { code: "channel-ready", params: {} },
        observedAt: "2026-09-10T12:00:00Z",
      });
    expect(attentionActionLabel(item("fulfillment-ship-by"))).toBe("Open shipment");
    expect(attentionActionLabel(item("fulfillment-channel-orders"))).toBe("Open shipping");
    expect(attentionActionLabel(item("offer-response"))).toBe("Review offer");
    expect(attentionActionLabel(item("inventory-resolution"))).toBe("Resolve import");
    expect(attentionActionLabel(item("channel-action"))).toBe("Open manual sync");
    expect(attentionActionLabel(item("pricing-repricing"))).toBe("Review repricing");
  });

  it("names the source for the degraded marker", () => {
    expect(attentionSourceLabel("settlement-blocked-payout")).toBe("Blocked payouts");
    expect(attentionSourceLabel("channel-action")).toBe("Sales channels");
    expect(attentionSourceLabel("fulfillment-channel-orders")).toBe("TCGplayer and eBay orders");
    expect(attentionSourceLabel("pricing-repricing")).toBe("Repricing");
  });
});
