// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { t } from "@chase-sets/localization";
import {
  aggregateSellerAttentionQueue,
  buildSellerAttentionItem,
  type SellerAttentionContext,
  type SellerAttentionItem,
  type SellerAttentionQueue,
  type SellerAttentionSource,
  type SellerAttentionSourceId,
} from "@chase-sets/seller-attention-queue";
import type { SellerDeskKpis } from "./contracts";
import { SellerDeskHomePage } from "./seller-desk-home-page";

const CONTEXT: SellerAttentionContext = { accountId: "acct-1", now: "2026-07-14T12:00:00.000Z" };

const KPIS: SellerDeskKpis = {
  activeListings: 5,
  openOrdersToShip: 2,
  nextPayoutAmount: null,
  walletBalanceAmount: "$40.00",
};

function staticSource(id: SellerAttentionSourceId, items: readonly SellerAttentionItem[]): SellerAttentionSource {
  return { id, load: async () => items };
}

function throwingSource(id: SellerAttentionSourceId, reason: string): SellerAttentionSource {
  return {
    id,
    load: async () => {
      throw new Error(reason);
    },
  };
}

async function fullQueue(): Promise<SellerAttentionQueue> {
  return aggregateSellerAttentionQueue(
    [
      staticSource("fulfillment-ship-by", [
        buildSellerAttentionItem({
          source: "fulfillment-ship-by",
          entityId: "ship-1",
          severity: "critical",
          summary: { code: "ship-by-overdue", params: { reference: "SHP-1", dueAt: "2026-07-14T00:00:00.000Z" } },
          observedAt: "2026-07-13T00:00:00.000Z",
          dueAt: "2026-07-14T00:00:00.000Z",
        }),
      ]),
      staticSource("settlement-blocked-payout", [
        buildSellerAttentionItem({
          source: "settlement-blocked-payout",
          entityId: "pay-1",
          severity: "critical",
          summary: { code: "payout-blocked", params: { reference: "PO-1", reason: "verify your bank account" } },
          observedAt: "2026-07-12T00:00:00.000Z",
        }),
      ]),
      staticSource("dispute-response", [
        buildSellerAttentionItem({
          source: "dispute-response",
          entityId: "ord/1",
          severity: "critical",
          summary: { code: "dispute-response", params: {} },
          observedAt: "2026-07-11T00:00:00.000Z",
        }),
      ]),
      staticSource("inventory-resolution", [
        buildSellerAttentionItem({
          source: "inventory-resolution",
          entityId: "imp-1",
          severity: "warning",
          summary: { code: "import-rows-unresolved", params: { reference: "IMP-1", count: 3 } },
          observedAt: "2026-07-11T00:00:00.000Z",
        }),
      ]),
      staticSource("offer-response", [
        buildSellerAttentionItem({
          source: "offer-response",
          entityId: "off-1",
          severity: "warning",
          summary: { code: "offer-awaiting-response", params: { reference: "Charizard" } },
          observedAt: "2026-07-11T00:00:00.000Z",
        }),
      ]),
      staticSource("listing-action", [
        buildSellerAttentionItem({
          source: "listing-action",
          entityId: "lst-1",
          severity: "info",
          summary: { code: "listing-needs-action", params: { reference: "Blastoise", action: "draft" } },
          observedAt: "2026-07-10T00:00:00.000Z",
        }),
      ]),
    ],
    CONTEXT,
  );
}

afterEach(cleanup);

function expectJumpToSales() {
  const section = screen
    .getByRole("heading", { name: t("marketplace.features.sellerDesk.surfaces.title") })
    .closest("section");
  expect(section).not.toBeNull();
  const row = within(section as HTMLElement);
  const destinations = [
    [t("marketplace.features.sellerDesk.surfaces.listings"), "/account/listings"],
    [t("marketplace.features.sellerDesk.surfaces.offers"), "/account/offers/matches"],
    [t("marketplace.features.sellerDesk.surfaces.sales"), "/account/sales"],
    [t("marketplace.features.sellerDesk.surfaces.shipments"), "/account/sales/shipments"],
    [t("marketplace.features.sellerDesk.surfaces.payouts"), "/account/payouts"],
    [t("marketplace.features.sellerDesk.surfaces.inventory"), "/account/inventory"],
  ] as const;
  expect(row.getAllByRole("link")).toEqual(destinations.map(([name]) => row.getByRole("link", { name })));
  for (const [name, href] of destinations) {
    expect(row.getByRole("link", { name }).getAttribute("href")).toBe(href);
  }
  const sales = row.getByRole("link", { name: "Sales" });
  expect(t("marketplace.features.sellerDesk.surfaces.sales")).toBe("Sales");
  for (let ancestor = sales.parentElement; ancestor; ancestor = ancestor.parentElement) {
    expect(ancestor.matches("details, [hidden], [aria-expanded]")).toBe(false);
  }
}

describe("SellerDeskHomePage", () => {
  it("shows the blocked-capacity correction and a direct Listing link as one attention item", async () => {
    const item = buildSellerAttentionItem({
      source: "listing-action",
      entityId: "lst_capacity",
      severity: "info",
      summary: {
        code: "listing-needs-action",
        params: { reference: "Lugia", action: "inventory-capacity:evidence-incomplete" },
      },
      observedAt: CONTEXT.now,
    });
    const queue = await aggregateSellerAttentionQueue([staticSource("listing-action", [item])], CONTEXT);
    render(<SellerDeskHomePage queue={queue} kpis={KPIS} />);
    expect(screen.getByText(/Lugia is back in stock, but its listing is still paused/)).toBeTruthy();
    expect(screen.getByText(/Finish its evidence checklist, then publish it/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open listing" }).getAttribute("href")).toBe(
      "/account/listings/lst_capacity",
    );
    expect(document.querySelectorAll('[data-seller-desk-item="listing-action:lst_capacity"]')).toHaveLength(1);
  });
  it("shows one mixed channel-action row, both summaries, and the shared connection destination", async () => {
    const item = buildSellerAttentionItem({
      source: "channel-action",
      entityId: "synthetic-connection",
      severity: "critical",
      summary: {
        code: "channel-action-open",
        params: {
          reasonCount: 1,
          topReason: "polling",
          manualReason: "recovery",
          connectionId: "synthetic-connection",
        },
      },
      observedAt: "2026-09-13T00:00:00Z",
    });
    const queue = await aggregateSellerAttentionQueue([staticSource("channel-action", [item])], CONTEXT);
    render(<SellerDeskHomePage queue={queue} kpis={KPIS} />);
    expect(document.querySelectorAll('[data-seller-desk-item="channel-action:synthetic-connection"]')).toHaveLength(1);
    expect(
      screen.getByText(/Connection problems to check: 1.*Some listings still need pausing for your manual sync/),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open manual sync" }).getAttribute("href")).toBe(
      "/account/channels/synthetic-connection",
    );
  });
  it("renders the three needs-you items a seller expects, critical first, each one click away", async () => {
    const queue = await fullQueue();
    render(<SellerDeskHomePage queue={queue} kpis={KPIS} />);

    expectJumpToSales();
    // All three headline signals are present.
    expect(screen.getByText("Import rows to resolve: 3")).toBeTruthy();
    expect(screen.getByText("Shipment SHP-1 is past its ship-by deadline")).toBeTruthy();
    expect(screen.getByText("Payout PO-1 is blocked: verify your bank account")).toBeTruthy();

    // Ordered by the blueprint policy: ship-by, blocked payout, dispute, import, offer, listing.
    const rows = document.querySelectorAll("[data-seller-desk-item]");
    expect([...rows].map((row) => row.getAttribute("data-seller-desk-item"))).toEqual([
      "fulfillment-ship-by:ship-1",
      "settlement-blocked-payout:pay-1",
      "dispute-response:ord/1",
      "inventory-resolution:imp-1",
      "offer-response:off-1",
      "listing-action:lst-1",
    ]);

    for (const row of rows) {
      const tokens = new Set((row as HTMLElement).className.split(/\s+/));
      for (const included of ["border", "border-muted", "bg-surface"])
        expect(tokens.has(included), `SellerDeskQueueRow includes ${included}`).toBe(true);
      for (const excluded of [
        "ds-glass",
        "shadow-tokenSm",
        "shadow-tokenLg",
        "ds-glow",
        "hover:border-accent",
        "hover:shadow-tokenMd",
      ])
        expect(tokens.has(excluded), `SellerDeskQueueRow excludes ${excluded}`).toBe(false);
    }

    // Each row deep-links straight into the owning surface.
    const shipRow = document.querySelector('[data-seller-desk-item="fulfillment-ship-by:ship-1"]');
    expect(
      within(shipRow as HTMLElement)
        .getByRole("link")
        .getAttribute("href"),
    ).toBe("/account/sales/shipments/ship-1");
    const disputeRow = document.querySelector('[data-seller-desk-item="dispute-response:ord/1"]');
    expect(
      within(disputeRow as HTMLElement)
        .getByRole("link", { name: "Respond to dispute" })
        .getAttribute("href"),
    ).toBe("/account/sales/ord%2F1");
    const listingRow = document.querySelector('[data-seller-desk-item="listing-action:lst-1"]');
    expect(
      within(listingRow as HTMLElement)
        .getByRole("link")
        .getAttribute("href"),
    ).toBe("/account/listings/lst-1");
    const importRow = document.querySelector('[data-seller-desk-item="inventory-resolution:imp-1"]');
    expect(
      within(importRow as HTMLElement)
        .getByRole("link")
        .getAttribute("href"),
    ).toContain("drawer=resolution-drawer");
  });

  it("renders the KPI band, degrading a metric that could not be computed", async () => {
    const queue = await fullQueue();
    render(<SellerDeskHomePage queue={queue} kpis={KPIS} />);

    expect(screen.getByText("Active listings")).toBeTruthy();
    expect(screen.getByText("5")).toBeTruthy();
    expect(screen.getByText("2")).toBeTruthy();
    expect(screen.getByText("$40.00")).toBeTruthy();
    // The next-payout tile has no value wired yet and degrades to "Unavailable".
    expect(screen.getByText("Unavailable")).toBeTruthy();
  });

  it("shows a calm empty state with pointers when nothing needs the seller", async () => {
    const queue = await aggregateSellerAttentionQueue([], CONTEXT);
    render(<SellerDeskHomePage queue={queue} kpis={KPIS} />);

    expect(screen.getByText("Nothing needs you")).toBeTruthy();
    expectJumpToSales();
    expect(screen.getByRole("link", { name: "Create a listing" }).getAttribute("href")).toBe("/account/listings/new");
    expect(document.querySelector("[data-seller-desk-queue]")).toBeNull();
  });

  it("marks a source unavailable without blanking the queue", async () => {
    const queue = await aggregateSellerAttentionQueue(
      [
        throwingSource("settlement-blocked-payout", "settlement unavailable"),
        staticSource("listing-action", [
          buildSellerAttentionItem({
            source: "listing-action",
            entityId: "lst-1",
            severity: "info",
            summary: { code: "listing-needs-action", params: { reference: "Blastoise", action: "draft" } },
            observedAt: "2026-07-10T00:00:00.000Z",
          }),
        ]),
      ],
      CONTEXT,
    );

    render(<SellerDeskHomePage queue={queue} kpis={KPIS} />);

    const banner = document.querySelector("[data-seller-desk-degraded]");
    expectJumpToSales();
    expect(banner).not.toBeNull();
    expect(within(banner as HTMLElement).getByText("Blocked payouts")).toBeTruthy();
    // The source's own reason is internal and never reaches the seller.
    expect(banner?.textContent).not.toContain("settlement unavailable");
    // The healthy listing signal still renders.
    expect(screen.getByText("Your draft listing for Blastoise isn't for sale yet")).toBeTruthy();
  });

  it("never reads an unchecked queue as a clear one", async () => {
    const down = throwingSource("settlement-blocked-payout", "settlement unavailable");
    const failed = await aggregateSellerAttentionQueue([down], CONTEXT);
    render(<SellerDeskHomePage queue={failed} kpis={KPIS} />);
    expect(screen.getByText("We couldn't load your queue")).toBeTruthy();
    expect(screen.queryByText("Nothing needs you")).toBeNull();
    expect(screen.queryByText("0 to handle")).toBeNull();
    cleanup();

    const partial = await aggregateSellerAttentionQueue([down, staticSource("offer-response", [])], CONTEXT);
    render(<SellerDeskHomePage queue={partial} kpis={KPIS} />);
    expect(screen.getByText("Nothing needs you in what we could check")).toBeTruthy();
    expect(screen.queryByText("Nothing needs you")).toBeNull();
  });

  it("lists both orders awaiting shipment and never shows a source's internal reason", async () => {
    const shipment = (entityId: string, reference: string, dueAt: string) =>
      buildSellerAttentionItem({
        source: "fulfillment-ship-by",
        entityId,
        severity: "warning",
        summary: { code: "ship-by-soon", params: { reference, dueAt } },
        observedAt: "2026-07-13T00:00:00.000Z",
        dueAt,
      });
    const queue = await aggregateSellerAttentionQueue(
      [
        staticSource("fulfillment-ship-by", [
          shipment("shp-1", "SHP-1", "2026-07-15T00:00:00.000Z"),
          shipment("shp-2", "SHP-2", "2026-07-15T06:00:00.000Z"),
        ]),
      ],
      CONTEXT,
    );

    const { container } = render(<SellerDeskHomePage queue={queue} kpis={KPIS} />);

    expect(
      Array.from(container.querySelectorAll("[data-seller-desk-item]")).map((row) =>
        row.getAttribute("data-seller-desk-item"),
      ),
    ).toEqual(["fulfillment-ship-by:shp-1", "fulfillment-ship-by:shp-2"]);
    expect(container.querySelector("[data-seller-desk-degraded]")).toBeNull();
    expect(container.textContent).not.toContain("non-conforming");
  });
});
