// @vitest-environment jsdom

import { NumericValue } from "@chase-sets/design-system";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { listAccountRecommendations, type AccountRecommendationListItem } from "../read-model/queries";
import { PricingRecommendationListPage } from "./recommendation-list-page";

const recommendation = {
  recommendation_id: "rec_1",
  catalog_catalog_item_id: "cat_1",
  seller_account_id: "acc_1",
  action_type: "active-listing-price-update",
  status: "proposed",
  listing_id: "lst_1",
  inventory_item_id: "inv_1",
  catalog_item_title: "Charizard ex",
  catalog_item_language_code: "ja",
  catalog_item_subtitle: "Obsidian Flames",
  catalog_item_status: "active",
  market_price_amount: 20,
  market_currency: "USD",
  market_signal_type: "competition",
  market_observed_at: "2026-05-09T00:00:00.000Z",
  current_price_amount: 23,
  current_price_currency_code: "USD",
  recommended_list_amount: 22,
  recommendation_reason: "Protect margin.",
  quantity_cap: 1,
  applied_listing_id: null,
  last_error: null,
  recommendation_published_at: "2026-05-09T00:01:00.000Z",
  stock_on_hand_quantity: 4,
  stock_reserved_quantity: 1,
  active_listing_count: 3,
  lowest_listing_price_amount: 18,
  active_offer_count: 2,
  highest_offer_price_amount: 19,
  committed_order_quantity: 5,
  delivered_quantity: 4,
  returned_quantity: 1,
  updated_at: "2026-05-09T00:02:00.000Z",
} satisfies AccountRecommendationListItem;

describe("PricingRecommendationListPage", () => {
  it("renders PostgreSQL-shaped recommendation rows in every status", async () => {
    const statuses = ["proposed", "applied", "dismissed", "failed"] as const;
    const statusRows = statuses.map((status) => ({
      ...recommendation,
      recommendation_id: `synthetic-8689-${status}`,
      status,
      market_price_amount: "388.99",
      current_price_amount: "399.99",
      recommended_list_amount: "388.99",
      lowest_listing_price_amount: "0.00",
      highest_offer_price_amount: null,
    }));
    const rows = [
      ...statusRows,
      {
        ...statusRows[2]!,
        recommendation_id: "synthetic-8689-null",
        current_price_amount: null,
        recommended_list_amount: null,
      },
    ];
    const db: PgQueryable = {
      query: vi.fn().mockImplementation(async (sql: string) => ({
        rows: sql.includes("COUNT(*)") ? [{ count: String(rows.length) }] : rows,
      })),
    };
    const result = await listAccountRecommendations(db, { accountId: recommendation.seller_account_id });
    const rendered = parse(renderToString(<PricingRecommendationListPage recommendations={result.items} />));
    for (const label of ["New", "Applied", "Dismissed", "Failed"]) expect(rendered.textContent).toContain(label);
    expect(rendered.textContent).toContain("$388.99");
    expect(rendered.textContent).toContain("Current: $399.99");
    expect(rendered.textContent).toContain("Lowest listing: $0.00");
    expect(rendered.textContent).toContain("Highest: Not set");
    expect(rendered.textContent).toContain("Current: Not set");
    expect(rendered.textContent).not.toContain("Marketplace error");
    const dismissed = parse(
      renderToString(
        <PricingRecommendationListPage recommendations={result.items.filter((row) => row.status === "dismissed")} />,
      ),
    );
    expect(dismissed.textContent).toContain("Dismissed");
    expect(dismissed.textContent).toContain("$388.99");
    expect(dismissed.textContent).toContain("Current: $399.99");
  });

  it("recommendations header links to repricing policies", () => {
    const rendered = parse(
      renderToString(
        <PricingRecommendationListPage
          recommendations={[recommendation]}
          activeJobId={null}
          initialActiveJob={null}
          message={null}
          errorMessage={null}
        />,
      ),
    );
    expect(rendered.querySelector("h1")?.textContent).toBe("Recommendations");
    const link = rendered.querySelector('a[href="/account/desk/repricing"]');
    expect(link?.textContent).toBe("Repricing policies");
    expect(rendered.querySelector("h1")?.textContent).not.toBe(link?.textContent);
  });

  it("offers Bulk reprice only while Pricing has it on", () => {
    for (const available of [true, false]) {
      const rendered = parse(
        renderToString(
          <PricingRecommendationListPage recommendations={[recommendation]} bulkRepriceAvailable={available} />,
        ),
      );
      expect(Boolean(rendered.querySelector('a[href="/account/bulk-reprice"]'))).toBe(available);
    }
  });

  it("renders feed signals and flattens batch-control furniture", () => {
    const html = renderToString(<PricingRecommendationListPage recommendations={[recommendation]} />);

    expect(html).toContain("Refresh");
    expect(html).toContain("Apply selected");
    expect(html).toContain("Dismiss selected");
    expect(html).toContain("Charizard ex");
    expect(html).toContain("Japanese");
    expect(html).toContain("$20.00");
    expect(html).toContain("$22.00");
    expect(html).toContain("Current: $23.00");
    expect(html).toContain("Lowest listing: $18.00");
    expect(html).toContain("Offers: 2; Highest: $19.00");
    expect(html).toContain("Your orders: 4 delivered, 1 returned");
    expect(html).toContain("Change the listing&#x27;s price");
    expect(html).toContain("Based on other listings");
    const rendered = document.createElement("div");
    rendered.innerHTML = html;
    const batchFurniture = rendered.querySelector('[data-testid="recommendation-batch-furniture"]');
    expect(batchFurniture?.closest(".ds-glass")).toBeNull();
    expect(batchFurniture?.closest(".shadow-tokenSm")).toBeNull();
    expect(html).not.toContain("Publish listing");
  });

  it("names what each suggested price is based on, and an item that left the catalog", () => {
    const estimate = renderToString(
      <PricingRecommendationListPage
        recommendations={[{ ...recommendation, market_signal_type: "market-estimate" }]}
      />,
    );
    expect(estimate).toContain("Based on the market price estimate");
    expect(estimate).not.toContain("Based on other listings");
    expect(estimate).not.toContain("Not in the catalog right now");

    const archived = renderToString(
      <PricingRecommendationListPage
        recommendations={[{ ...recommendation, market_signal_type: "offer", catalog_item_status: "archived" }]}
      />,
    );
    expect(archived).toContain("Based on buyer offers");
    expect(archived).toContain("Not in the catalog right now");
    expect(archived).not.toContain("archived");
  });

  it("renders applied and failed states distinctly", () => {
    const html = renderToString(
      <PricingRecommendationListPage
        recommendations={[
          { ...recommendation, status: "applied", recommendation_id: "rec_applied" },
          {
            ...recommendation,
            status: "failed",
            recommendation_id: "rec_failed",
            last_error: "Fee quote changed.",
          },
        ]}
      />,
    );

    expect(html).toContain("Applied");
    expect(html).toContain("Failed");
    expect(html).toContain("Fee quote changed.");
  });

  it("pauses recommendation controls while a command-owned job snapshot is active", () => {
    const html = renderToString(
      <PricingRecommendationListPage
        recommendations={[recommendation]}
        activeJobId="job_1"
        initialActiveJob={{
          jobId: "job_1",
          jobKind: "apply",
          status: "queued",
          progress: {
            phase: "queued",
            completed: 0,
            total: 1,
            message: "Recommendation job queued.",
          },
          result: null,
          errorMessage: null,
          createdAt: "2026-05-09T00:00:00.000Z",
          startedAt: null,
          completedAt: null,
          updatedAt: "2026-05-09T00:00:00.000Z",
        }}
      />,
    );

    expect(html).toContain("Recommendation job queued.");
    expect(html).toContain('value="refresh-recommendations"');
    expect(html).toContain('value="apply-recommendations"');
    expect(html).toContain('value="dismiss-recommendations"');
    expect(html.match(/disabled=""/g)?.length ?? 0).toBeGreaterThanOrEqual(4);
  });
});

/**
 * The role class is derived from a bare design-system render, never written
 * here, so this suite cannot drift from the primitive it observes.
 */
const numericValueClassName = renderToStaticMarkup(<NumericValue>0</NumericValue>).match(/class="([^"]*)"/)?.[1] ?? "";
const moneyPattern = /^-?\$[\d,]+\.\d{2}$/;

function parse(html: string): HTMLDivElement {
  const rendered = document.createElement("div");
  rendered.innerHTML = html;
  return rendered;
}

function numericValues(root: ParentNode): HTMLElement[] {
  return [...root.querySelectorAll("span")].filter((span) => span.className === numericValueClassName);
}

function textsOf(elements: readonly HTMLElement[]): string[] {
  return elements.map((element) => element.textContent ?? "").sort();
}

describe("PricingRecommendationListPage mono market-data role carriers", () => {
  it("derives the role class from the design system", () => {
    expect(numericValueClassName).not.toBe("");
  });

  it("roles the market and recommended prices in both table renderings and leaves the sentence copy unroled", () => {
    const rendered = parse(renderToStaticMarkup(<PricingRecommendationListPage recommendations={[recommendation]} />));
    const carriers = numericValues(rendered);

    expect(textsOf(carriers)).toEqual(["$20.00", "$20.00", "$22.00", "$22.00"]);
    for (const carrier of carriers) {
      expect(carrier.tagName).toBe("SPAN");
      expect(carrier.textContent).toMatch(moneyPattern);
      expect(carrier.parentElement?.textContent).toBe(carrier.textContent);
    }
    expect(rendered.textContent).toContain("Current: $23.00");
    expect(rendered.textContent).toContain("Lowest listing: $18.00");
    expect(rendered.textContent).toContain("Offers: 2; Highest: $19.00");
  });

  it("renders the not-set placeholder without a carrier when there is no recommended amount", () => {
    const rendered = parse(
      renderToStaticMarkup(
        <PricingRecommendationListPage recommendations={[{ ...recommendation, recommended_list_amount: null }]} />,
      ),
    );

    expect(rendered.textContent).toContain("Not set");
    expect(textsOf(numericValues(rendered))).toEqual(["$20.00", "$20.00"]);
  });
});
