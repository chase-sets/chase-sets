import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { addRows, termsTables } from "../../../tests/native-database-parity";
import { sellers } from "./round-rows";

/** What the loader and the Economics it asks for read, the last of which no page fills. */
export const roundTables = [
  "platform_policy_documents",
  "event_subscription_checkpoints",
  "event_store_events",
  "pricing_catalog_item_inputs",
  "pricing_demand_curve_points",
  "pricing_demand_curve_versions",
  "pricing_external_weekly_sale_buckets",
  "pricing_inventory_acquisition_lots",
  "pricing_inventory_item_inputs",
  "pricing_market_listing_inputs",
  "pricing_market_price_estimates",
  "pricing_market_trades",
  "pricing_own_sale_observations",
  "pricing_repricing_policies",
  "pricing_repricing_policy_assignments",
  "pricing_seller_market_asks",
  "pricing_seller_market_captures",
  "pricing_seller_market_sales",
  "pricing_shipping_evidence",
];

/** Every seller a page can have, on one fee schedule. */
export async function storeTerms(terms: PgQueryable): Promise<void> {
  const from = "2025-01-01T00:00:00Z";
  for (const table of termsTables) await terms.query(`DELETE FROM ${table}`);
  await addRows(
    terms,
    "commercial_terms_account_pages",
    sellers.map((account_id) => ({
      account_id,
      name: "Seller",
      display_name: "Seller",
      account_type: "business",
      status: "active",
      updated_at: from,
    })),
  );
  await addRows(terms, "platform_policy_documents", [
    {
      document_id: "ctp_schedule",
      policy_key: "commercial-terms.marketplace-sales-fee-schedule",
      status: "active",
      context_name: "round-parity",
      schema_summary: "",
      value: {
        marketplaceSalesFeePercentageBps: 990,
        marketplaceSalesFeeFixedAmount: "0.00",
        marketplaceSalesFeeCapAmount: "40.00",
        shippingAllowancePercentageBps: 500,
      },
      effective_from: from,
      effective_until: null,
      created_at: from,
      updated_at: from,
      stream_version: 1,
    },
  ]);
}
