# Pricing repricing round inputs

`postgres::load` is `loadRepricingRoundInputsPage` of `read-model/queries.ts` in
Rust: what the rounds of up to 500 products are planned from, read for one capture
in the caller's transaction. It writes nothing. `api/evaluation-jobs-runner` calls it,
in a lane that no environment lists yet, so the TypeScript still loads every round.

`postgres::load_candidate` does the same for a policy that is not saved, with what
Pricing Health reads of its rounds, and `postgres::candidate_products` gives the next
500 products it would price. `api/dry-run-jobs-runner` calls both.

`postgres::opening_prices` is `priceUnlistedStock` of `api/opening-prices.ts`: what up to
500 items that a seller has not listed yet would be listed at, by the rules of the policy
that would cover each or else by the market. Marketplace's `unlisted-stock-runner` calls it.
`opening.rs` decides a price, and `postgres/opening.rs` reads.

A round has the listings a policy prices, with their stock's cost and their rules,
the competing asks, the market estimate and the recent sales. Where a rule needs them
it also has the Demand Curve served at the capture, the private curve of a seller
whose own connection read the market, the Economics of the listing
(`economics-resolver-native`) and the baskets of its seller, with what the postage of
their own orders cost them. `round-planner-native` plans what this loads.

The caller gives the policies in force, which `postgres::in_force` reads:
`repricingEnginePolicy` (`policy.rs`), and the three that a private curve is built by
(`demandCurvePolicy`, `marketEstimatePolicy` and `providerObservationPolicy`). Its
arithmetic is `market-estimate-runner`'s, which builds the shared curves with it. Where no shared sale names
a product, the SKUs its seller matched in Inventory do, so the host keeps that context
(`contexts::keep`) beside Commercial Terms.

Exact acceptance and a channel connection's Economics stay in TypeScript.

## Policies left out

What one policy cannot be priced for holds up no other. `load` leaves such a policy out
of the product's round and names it in `withheld`, with its seller, its listings of that
product and a code:

- `rules`: the planner does not know one of its rules.
- `demand-curve`: its rules read the product's Demand Curve, which has a point that the
  planner does not know.
- `match`: it may need Economics, and one of its listings cannot be matched to a rule.
- what `economics-resolver-native` refused the Economics of one of its listings for, such
  as `account-terms` while Commercial Terms has no row for its seller.

A policy that is not saved waits for no terms: a seller without a row there has no
Economics, as in the TypeScript. A product's curve that the planner does not know ends
the page (`Error::Handler`), since Pricing Health reads it whether or not a rule does.

Stock that is not listed yet has no such gap in it: while one of its items cannot be
priced as its policy asks, `opening_prices` gives no price at all and says why, with a code
of these or `plan` for a round that has no plan. The caller comes back for the whole page.
A seller whose policy needs Economics waits until Commercial Terms has their account and
can read what they are charged, as the TypeScript has it (`waitsFor`).

A policy prices its listings of one product together, so all of them are left out. None
of them has been evaluated. The caller has to come back for them, and must not record
them as priced.

## Exactness

A Portfolio Plan's id and a basket's version hash what was loaded, so every value
has to be the TypeScript's own.

- Rows reach a round as the JSON PostgreSQL makes of them, read as `JSON.parse`
  reads it.
- `policyRevision`, `createdAt` and the time of the estimate are PostgreSQL's text, in
  the session's `TimeZone`. The role that loads a round needs the incumbent's. The time
  of a sale is ISO text, cut to whole milliseconds.
- The capture is a time of whole milliseconds, as the incumbent's is.
- A private curve raises to powers with `native-js-math`, as V8 does.

## Differences from the TypeScript

- A curve that is never stale (`infinity`) counts as one that says no time, which is
  stale.
- An order with a shipping fact this port does not know is not observed.
- Single policies are left out and named in `withheld`, as above.
- A page waits while Commercial Terms cannot be read, as `economics-resolver-native`
  explains. One that needs no Economics does not ask.

## Evidence and cutover

`cargo test` covers what an order's postage cost and a private curve that the
TypeScript computed, and pins the ported sources by length and hash.
`round-inputs-native-parity.db.test.ts` stores generated pages in one disposable
database, beside rows that each read has to leave out. Both runtimes load each page and
plan its rounds without the policies that this port leaves out, and their inputs and
plans have to be the same. So do the prices of each page's stock were it not listed. It
then breaks rows, tables, Commercial Terms and Inventory
and checks what each side does.
`PRICING_ROUND_INPUTS_DATABASE_PARITY_SEED` and `_PAGES` pick other pages. One that
differs is named by its seed, and that seed with one page replays it.

The target role needs what `economics-resolver-native` lists, and SELECT on
`pricing_market_listing_inputs`, `pricing_repricing_policies`, the view
`pricing_repricing_policy_assignments`, `pricing_catalog_item_inputs`,
`pricing_market_price_estimates`, `pricing_demand_curve_versions`,
`pricing_demand_curve_points`, `pricing_shipping_evidence`,
`pricing_external_weekly_sale_buckets`, `pricing_seller_market_captures`,
`pricing_seller_market_sales`, `pricing_seller_market_asks` and
`pricing_own_sale_observations`. Inventory's role needs SELECT on
`inventory_channel_sku_links`.
