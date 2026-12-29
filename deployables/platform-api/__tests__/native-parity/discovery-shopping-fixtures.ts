import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { accounts, id, insert } from "./callers";
import { ago, day, hour, minute } from "./times";

type Row = Readonly<Record<string, unknown>>;

/** JSON as text inside JSON, which is how some old rows have it. */
const asText = (json: string) => JSON.stringify(json);
/** Written by hand, because JSON.stringify would write the numbers its own way. */
const oddReasons =
  '["price",1.0,1e21,1e-7,-0.0,12345678901234567890,"",null,true,{"a":1},[null,"Tax",2.50]," ","SHIPPING"]';
const statuses =
  '[{"reportingContext":"SHOPPING_ADS","approvedCountries":["US"],"weight":1.0,"large":1e21,"exact":12345678901234567890},null,"old"]';
const issues = [
  null,
  "old",
  5,
  [],
  {},
  { code: " INVALID_PRICE ", severity: " ERROR ", known: "false", resolvedAt: 0, detail: " kept  " },
  {
    code: "not_known_here",
    severity: "WARNING",
    known: true,
    resolution: "merchant_action",
    attribute: "price",
    reportingContext: "SHOPPING_ADS",
    description: "Preis “falsch” 🐉",
    documentation: "docs",
    applicableCountries: ["US", 5, "CA", null],
    firstSeenAt: "2026-06-01",
    lastSeenAt: "2026-06-03T00:00:00Z",
  },
  { code: "not_known_here", severity: "WARNING", resolvedAt: "  " },
  { code: "not_known_here", severity: "WARNING", resolvedAt: "2026-06-04" },
  { code: "\ufeffPolicy_Violation\u00a0", severity: "__proto__" },
  { code: "policy_violation", severity: "constructor" },
];

const row = (n: number, change: Row = {}) => ({
  row_id: `shopping-${n}`,
  listing_id: id("lst", 7_000 + n),
  account_id: accounts.stranger,
  catalog_catalog_item_id: id("cit", 7_000),
  product_id: `product_${n}`,
  merchant_offer_id: `Shopping_Offer%${n}`,
  external_seller_id: "parity-seller",
  canonical_url: `https://shop.example/listings/${n}`,
  target_country: "US",
  content_language: "en",
  payload_hash: `hash-${n}`,
  eligibility_status: "eligible",
  image_eligibility_status: "eligible",
  // Two at a time were changed at once.
  updated_at: ago(day + Math.floor(n / 2) * hour),
  ...change,
});
/** One that Google has, as it is now. */
const sent = (n: number, change: Row = {}) =>
  row(n, {
    sync_status: "submitted",
    last_submitted_payload_hash: `hash-${n}`,
    last_submitted_at: ago(3 * day),
    last_accepted_at: ago(2 * day),
    last_sync_attempted_at: ago(3 * day),
    last_provider_operation: "insert",
    diagnostic_status: "approved",
    last_diagnostic_at: ago(n * hour),
    ...change,
  });

const feedRows: readonly Row[] = [
  // Its title is the listing's, because there is no such item.
  sent(1, { listing_id: id("lst", 20), diagnostic_destination_statuses: statuses }),
  // Never accepted, and sent long ago.
  sent(2, { catalog_catalog_item_id: id("cit", 1), last_accepted_at: null, last_submitted_at: ago(40 * day) }),
  // Sent long ago and accepted since. It has changed.
  sent(3, { last_submitted_at: ago(40 * day), last_accepted_at: ago(10 * day), payload_hash: "newer" }),
  sent(4, {
    eligibility_status: "excluded",
    exclusion_reasons: ["title-policy", "seller-unavailable", "tax_quantity"],
    image_eligibility_status: "excluded",
    image_exclusion_reasons: ["image_too_small"],
    sync_status: "failed",
    last_sync_error_code: "provider_failure",
    last_sync_error_message: "Synthetic “error”",
    last_provider_operation: "delete",
    diagnostic_status: "disapproved",
    diagnostic_issues: issues,
    shipping_policy_url: "https://shop.example/shipping",
    return_policy_url: "https://shop.example/returns",
    return_policy_label: "returns",
  }),
  sent(5, { tombstone_status: "deleted", delete_submitted_at: ago(hour) }),
  sent(6, { tombstone_status: "pending-delete", diagnostic_status: "pending" }),
  row(7, {
    eligibility_status: "excluded",
    payload_hash: null,
    exclusion_reasons: asText(oddReasons),
    image_exclusion_reasons: asText('{"no":"list"}'),
    diagnostic_issues: asText(JSON.stringify(issues)),
    last_sync_error_code: "",
  }),
  row(8, { eligibility_status: "excluded", exclusion_reasons: oddReasons, image_exclusion_reasons: "5" }),
  // A state nobody knows, and one that was never told.
  sent(9, { diagnostic_status: "Approved", diagnostic_destination_statuses: asText(statuses) }),
  sent(10, { diagnostic_status: null, last_diagnostic_at: null, diagnostic_destination_statuses: "{}" }),
  ...[11, 12, 13, 14, 15].map((n) => sent(n, { diagnostic_status: "approved_with_issues" })),
];

/** How many of the rows are of a kind. Ten more are seeded beside the listings, and none was sent. */
export const feeds = {
  total: 25,
  eligible: 21,
  excluded: 4,
  failed: 1,
  disapproved: 1,
  pendingDelete: 2,
  stale: 1,
  nearingRefresh: 1,
  pendingDiagnostics: 2,
  /** Those that Google has. */
  sent: 12,
} as const;

const progress = { phase: "sync", completed: 3, total: 9, currentRowId: "shopping-3", message: "“Drei” 🐉" };
const job = (name: string, status: string, change: Row = {}) => ({
  job_id: `job_${name}`,
  job_kind: "full-sync",
  status,
  progress,
  created_at: ago(3 * hour),
  updated_at: ago(hour),
  // What a job was asked for, and by whom, is not told.
  payload: { requestedForAccountId: accounts.owner },
  event_context: { audit: { forAccountId: accounts.owner } },
  ...change,
});
const jobs: readonly Row[] = [
  job("queued", "queued"),
  job("running", "running", {
    job_kind: "incremental-sync",
    progress: '{"whole":1.0,"small":1e-7,"large":1e21,"exact":12345678901234567890}',
    started_at: ago(2 * hour),
    claim_owner_id: "parity-worker",
    claimed_until: ago(-minute),
    attempt_count: 2,
  }),
  job("completed", "completed", {
    job_kind: "diagnostics-refresh",
    result: { failed: 0, rows: [] },
    started_at: ago(2 * hour),
    completed_at: ago(hour),
  }),
  job("failed", "failed", { error_message: "It “stopped”", started_at: ago(2 * hour), completed_at: ago(hour) }),
  job("text", "completed", { progress: asText('{"whole":1.0}'), result: asText("[1.50, null]") }),
  job("null", "completed", { progress: "null", result: "null" }),
];

export async function seedShopping(db: PgQueryable) {
  for (const values of feedRows) await insert(db, "discovery_google_shopping_feed_rows", values);
  for (const values of jobs) await insert(db, "discovery_google_shopping_sync_jobs", values);
}
