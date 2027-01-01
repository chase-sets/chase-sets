// Reviewed exceptions for scripts/check-structure/business-literal-guard.mjs.
//
// The hardcoded-values audit's debt sweep confirmed zero remaining
// *duplicated* business literals in the milestone's money/deadline/rate-limit
// findings: every clearance window, payout bound, processing/authenticity
// fee, support deadline, rate limit, and listing-gate threshold the audit
// named now resolves through `infrastructure/platform-policy/define-policy.ts`
// (see docs/architecture/platform-policy-conventions.md). This allowlist
// therefore does NOT grandfather any of those values back in.
//
// Every entry below is a *reviewed, out-of-scope* exception the guard would
// otherwise flag, in one of three shapes:
//
//   1. An operational (non-business) window or comparison that predates this
//      milestone and was never a platform-policy candidate -- a single
//      reporting query's own FILTER-clause window, not a value duplicated
//      across functions. (The m107 fraud/velocity heuristic thresholds that
//      used to live in this bucket were migrated onto `definePolicy` by
//      the platform-operations trust-and-safety policy -- see
//      `bounded-contexts/platform-operations/features/risk-alerts/domain/risk-alert-threshold-policy.ts`.)
//   2. A page-size / result-count constant that only coincidentally matches
//      the curated `_LIMIT` suffix.
//   3. A pre-existing business-shaped threshold outside the audit's Tier
//      ledger, tracked here as a named future-migration candidate rather than
//      silently ignored.
//
// Entry shape: { file, pattern?, reason, owner, ref }.
//   - `file` is repo-root-relative.
//   - `pattern`, when present, must appear in the matched violation snippet;
//     omit it only to suppress an entire file (use sparingly -- prefer a
//     snippet pattern so unrelated new literals in the same file still fail).
//   - `reason` must explain why the literal is NOT a duplicated business
//     value needing platform-policy, not just "pre-existing".
//   - `ref` points at the issue/PR that reviewed the exception.
//
// The guard ratchets: when an entry's file gets a platform-policy migration
// slice, delete the entry in the same PR.
export const businessLiteralAllowlist = [
  // Fixed security lifetimes are not administrator-configurable business policy.
  {
    file: "bounded-contexts/catalog/features/operator-session/api/grants.ts",
    pattern: "interval '30 days'",
    reason:
      "#8471 Q1 fixes mint and successful-PUT idle expiry at DB t + 30 days; an administrator must not configure the lifetime of their own credential.",
    owner: "catalog",
    ref: "#8471",
  },
  {
    file: "bounded-contexts/settlement/features/payouts/read-model/queries.ts",
    pattern: "INTERVAL '7 days'",
    reason:
      "Payout risk-summary lookback window (getAccountPayoutRiskSummary): a single reporting query's FILTER clauses, not a value duplicated across functions -- the historical bug pattern this guard exists to catch.",
    owner: "settlement",
    ref: "#4293",
  },
  {
    file: "bounded-contexts/marketplace/features/offers/api/runtime.ts",
    pattern: "MARKETPLACE_OFFER_BULK_LIFECYCLE_LIMIT",
    reason:
      "Request-size bound for one bulk Offer Pause/Resume/Withdraw call (1 to 250 IDs, matching the 250-row Submitted Offers page), not a money/deadline/rate business value -- a page-size-shaped constant that only coincidentally matches the curated _LIMIT suffix.",
    owner: "marketplace",
    ref: "#8691",
  },
  {
    file: "bounded-contexts/marketplace/features/offers/api/runtime.ts",
    pattern: "MARKETPLACE_ACCEPTANCE_BATCH_OFFER_LIMIT",
    reason:
      "Request-size bound on the list of Offers a Sell List line names with its first acceptance. The list only sizes the request for order places; the seller's own open order limit decides whether the sale fits.",
    owner: "marketplace",
    ref: "#14358",
  },
  {
    file: "bounded-contexts/discovery/features/search/domain/relevance-evaluation.ts",
    pattern: "RELEVANCE_RESULT_LIMIT",
    reason:
      "Search-relevance result-count cap, not a money/deadline/rate business value -- a page-size-shaped constant that only coincidentally matches the curated _LIMIT suffix.",
    owner: "discovery",
    ref: "#4293",
  },
  {
    file: "bounded-contexts/inventory/features/channel-sku-links/read-model/store.ts",
    pattern: "interval '1 day'",
    reason:
      "Expiry of an abandoned TCGplayer listings review look (one reviewer's paging progress), in a single read/delete predicate: session-state retention with no money, customer deadline or transaction gate, which no operator tunes. A wrong value only makes a reviewer page again; a compiled constant, not a duplicated business value.",
    owner: "inventory",
    ref: "#12490",
  },
  {
    file: "bounded-contexts/inventory/features/channel-sku-links/read-model/store.ts",
    pattern: "interval '100 years'",
    reason:
      "Puts SKUs in stock ahead of sold-out ones in the order they are read, in the one function that opens them. It only has to be longer than any SKU waits: nothing lasts or expires by it, and no money, deadline or limit follows from it, so there is nothing for an operator to tune.",
    owner: "inventory",
    ref: "#15296",
  },
  {
    file: "bounded-contexts/channels/features/ebay-orders/read-model/schema.ts",
    pattern: "interval '180 days'",
    reason:
      "How long Channels keeps a settled eBay order line after its sale, in one retention sweep. Inventory holds the sale itself, the line only has to outlast the 90 days in which a changed order is still read again, and the privacy policy states this period, so an operator must not tune it apart from that text.",
    owner: "channels",
    ref: "#9324",
  },
  {
    file: "bounded-contexts/channels/features/ebay-listing-labels/read-model/store.ts",
    pattern: "interval '90 days'",
    reason:
      "How long Channels keeps what became of a custom label after the seller asked for it, in one retention sweep. No listing, stock or money changes when it passes: the listing keeps its label on eBay and the next listing check reads it from there.",
    owner: "channels",
    ref: "#14261",
  },
  {
    file: "bounded-contexts/channels/features/ebay-listing-stock/read-model/store.ts",
    pattern: "interval '90 days'",
    reason:
      "How long Channels keeps what became of an eBay listing the seller confirmed for inventory, in one retention sweep. No item, listing or money changes when it passes: Inventory keeps the item, its certificate keeps the listing from being added again while the item is in stock, and after that the listing still comes to the same item.",
    owner: "channels",
    ref: "#14261",
  },
  {
    file: "bounded-contexts/channels/features/ebay-listing-photos/read-model/store.ts",
    pattern: "interval '90 days'",
    reason:
      "How long Channels keeps what became of the photos a seller asked for, in one retention sweep. No photo, listing or money changes when it passes: the photos stay in the draft listing, and a photo the draft already has is recognized by its content when the seller asks again.",
    owner: "channels",
    ref: "#14635",
  },
  {
    file: "bounded-contexts/channels/features/ebay-publication/read-model/new-listings.ts",
    pattern: "interval '90 days'",
    reason:
      "How long Channels keeps eBay's refusal of a listing nobody came back to, in one retention sweep. No listing, stock or money changes when it passes: the card shows as ready again and can be sent at any time.",
    owner: "channels",
    ref: "#7321",
  },
  {
    file: "bounded-contexts/fulfillment/features/channel-fulfillment/read-model/pick-orders.ts",
    pattern: "interval '14 days'",
    reason:
      "How far back the label page looks for batches bought but not marked shipped. It only bounds a reminder's search: no label, record or shipment changes when it passes, and the batch stays open from its own page.",
    owner: "fulfillment",
    ref: "#7799",
  },
  {
    file: "bounded-contexts/fulfillment/features/shipments/read-model/postage-operation-authority.ts",
    pattern: "interval '6 hours'",
    reason:
      "How often the worker comes back to a channel label it cannot settle by itself: a refund the carrier has not decided, and a label purchase still unfinished a day after it began. It only paces the worker's own follow-up: carriers take days to decide, and no deadline, amount or state changes when it passes.",
    owner: "fulfillment",
    ref: "#7799",
  },
  {
    file: "bounded-contexts/fulfillment/features/shipments/read-model/postage-operation-authority.ts",
    pattern: "interval '1 day'",
    reason:
      "How long the worker comes back to an unfinished channel label purchase every five minutes before slowing to every six hours. It only paces the worker's own follow-up: the purchase is still followed after it, and no hold, charge, deadline or state changes when it passes.",
    owner: "fulfillment",
    ref: "#13808",
  },
  {
    file: "bounded-contexts/fulfillment/features/channel-fulfillment/read-model/return-labels.ts",
    pattern: "interval '6 hours'",
    reason:
      "How often the worker comes back to a return label purchase still unfinished a day after it began, the same pace as an order's own label. It only paces the worker's own follow-up: no hold, charge, deadline or state changes when it passes.",
    owner: "fulfillment",
    ref: "#13726",
  },
  {
    file: "bounded-contexts/fulfillment/features/channel-fulfillment/read-model/return-labels.ts",
    pattern: "interval '1 day'",
    reason:
      "How long the worker comes back to an unfinished return label purchase every five minutes before slowing to every six hours, the same pace as an order's own label. It only paces the worker's own follow-up: the purchase is still followed after it, and no hold, charge, deadline or state changes when it passes.",
    owner: "fulfillment",
    ref: "#13726",
  },
  {
    file: "bounded-contexts/pricing/features/repricing-engine/api/activity.ts",
    pattern: "interval '1 day'",
    reason:
      "How recent a listing's last repricing check must be for the Seller Desk to count it among those its policy could not price. It is one count's own window: it keeps sold listings from being reported for good, and no price, listing or deadline changes when it passes.",
    owner: "pricing",
    ref: "#13632",
  },
  {
    file: "bounded-contexts/catalog/features/product-measures/read-model/sweeps.ts",
    pattern: "interval '1 hour'",
    reason:
      "How long the worker waits before it checks a Blueprint's items again after some of them failed. It only paces the worker's own retry: no measure, price or deadline changes when it passes, and changed rules start a new check at once.",
    owner: "catalog",
    ref: "#14236",
  },
];
