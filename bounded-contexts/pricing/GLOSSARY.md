# Pricing Domain Glossary

This glossary defines the canonical terminology for the Pricing bounded context.

## Demand Curve

A **Demand Curve** is a Product-Key-scoped version of ordered price percentiles, buyer arrival, supply, and sell-time evidence for one currency, variant, language, and condition. Its points, version, fingerprint, and build instant are immutable. Its freshness horizon advances only when the closer verifies the same inputs for that served version. The same card-wide Condition Ladder rescales all conditions; a missing, superseded, stale, or undenominated curve is not a positive estimate. Historical versions retain null currency and freshness until replaced, never backfilled.

## Buyer Arrival Interval

The **Buyer Arrival Interval** is the effective decayed exposure days divided by decayed sales at or above a curve price. Its exposure starts at the history window, sales cap, or known availability, whichever is latest.

## Store Win Share

**Store Win Share** is `1/(competing sellers + 1)` when Pooled Supply is observed. An unavailable or truncated seller count never implies full share.

## Sell-Time Forecast

The **Sell-Time Forecast** is `ln(2) × Buyer Arrival Interval / Store Win Share`. A forecast beyond the policy horizon carries a hopeless marker, not a forced sale date.

## Condition Ladder

The **Condition Ladder** is a card-wide monotone condition-value scale. It selects a time-controlled Zipf fit when evidence supports it, otherwise sibling market ratios, otherwise neutral scaling; unknown provider conditions do not enter its ordering.

## Pooled Supply

**Pooled Supply** counts distinct capture-local sellers at or below the curve price only after each condition's ask is rescaled by the Condition Ladder. Its status distinguishes observed-empty, truncated, unavailable, and disabled; an ordinal is never a seller identity across captures.

## Pricing Goal

A **Pricing Goal** is a versioned registry entry that solves one seller objective on a Demand Curve; `fixed-percentile`, `target-horizon`, and `profit-per-day` register first, then the portfolio goals `hold-value` and `cash-target`, which resolve one Portfolio Plan across a listing set and decide a lone listing as a one-listing portfolio. It declares named numeric parameters with defaults and inclusive bounds, the curve features it requires, and whether it requires Economics. It reads Economics as facts and never derives a fee or hurdle; its explanation carries values, never copy.

## Goal Lifecycle

**Goal Lifecycle** is the reviewed registration state of a Pricing Goal version: `selectable` can be authored and prices listings; `shadow` is compared only in live rounds and never emits commands; `retired` cannot be authored and exhausts a recorded anchor as `absent`, with reason `goal-retired`. Version 1 starts selectable; later versions start shadow. At most one version per goal id is shadow. Promotion or retirement is a reviewed registration change, not an automatic transition; promotion above version 1 cites the adoption evidence owned by #7708. After promotion, the selected version runs as incumbent and, without a new shadow registration, no comparisons run.

## Shadow Evaluation

A **Shadow Evaluation** compares the whole matched directive on the incumbent round's captured inputs, independently replacing one goal anchor's version per occurrence. The optional v1 listing trace entries are ordered by zero-based `anchorIndex` and identified by `(evaluationId, listingId, anchorIndex)`. The outer goal names the substitution, while the result's anchor may name a fallback goal. Only incompatible parameters skip evaluation; unreached-anchor parity and missing-Economics fallback or terminal outcomes are evaluated results. There are at most five extra pure evaluations per listing, no new reads, and no comparisons in preview or dry runs. Only the incumbent drives commands, budgets, listing counts and Spiral Breaker direction.

## Forecast Kind

A **Forecast Kind** is a registered sell-time forecast model that, given one evaluated price, its goal's read-back, and the Demand Curve version and provider weeks its evaluation read, returns a median sell time and the model that produced it. Every kind's forecast is fixed when the price is evaluated and carried on the `pricing.repricing-policy.evaluated` fact. `curve` is the goal's own read-back under the curve's builder model, `buyer-choice` is the parity app's buyer-choice forecast under its calibration name, and `condition-rate` is the condition's own sale interval over the Store Win Share at the price under its method. Registering a kind is the whole contract for adding one: the ledger records it and grading scores it with no other change.

## Forecast Ledger

The **Forecast Ledger** is the read model of every price whose forecasts are graded, projected once from `pricing.repricing-policy.evaluated`: one incumbent entry per emitted price, or price held within tolerance, that a goal read back, and one shadow entry per priced shadow trace, which is never emitted. Each entry records the listing, price, goal id and version, curve version, the listing's quantity, and the forecasts its evaluation recorded, so a late or replayed projection records the same ones; an evaluation recorded before forecasts were fixed keeps entries with none, which are never graded. An entry is never rewritten.

## Forecast Cohort

A **Forecast Cohort** is the set of a goal version's listings in one role followed for one horizon from their first in-stock entry carrying the forecast under one model, within two horizons before the cohort closes at the start of a UTC day. A listing sold when the trades tape or an Own-Sale Observation records a sale within the horizon, or when it stopped being priced before the horizon less the grace and is out of stock now; one that stopped early while still in stock is censored out.

## Forecast Grade

A **Forecast Grade** scores one Forecast Kind and model at one horizon over its Forecast Cohort: the sold share, the share the forecasts implied, the Brier score beside the base rate's Brier, and fastest-to-slowest deciles. The grading job records each grade as a `pricing.forecast.graded` fact naming its grading rules (the grace, every horizon, and the grading implementation) and keeps it until those rules or the cohort's ledger entries, realized sales or stock change.

## Adoption Gate

The **Adoption Gate** decides whether a goal version above 1 may be selected: its latest closed shadow grade for the policy's adopted Forecast Kind and horizon must be at or below the Brier of its incumbent, the newest earlier version not in shadow, on the same day and model, both under the grading rules in force; until a rule change is regraded the grade is missing. A shadow version reports whether it is promotable; a version registered selectable that fails is refused in the Authoring Prerequisites with its reason. The gate never changes a Goal Lifecycle.

## Goal Decision

A **Goal Decision** is a Pricing Goal's answer on one curve: selected and unconstrained amounts in the curve currency, the equivalent percentile and sell-time forecast read at the selected price, whether Net Proceeds there clear overhead, and the echoed parameters. A goal that cannot solve returns a typed unavailable reason and no price.

## Goal Version

A **Goal Version** is one `(id, version)` registration of a Pricing Goal. Any change to its Golden Decision makes a new version, which registers as `shadow` beside the incumbent; a change that keeps every Golden Decision keeps the version.

## Golden Decision

A **Golden Decision** is a Goal Version's recorded decision at default parameters on each shared fixture curve, kept as reviewed data in the Conformance Kit and checked against an independent expectation when recorded. A test run never rewrites one; a changed decision is a new Goal Version with its own Golden Decision.

## Conformance Kit

The **Conformance Kit** (`tests/conformance/`) is the executable contract every Pricing registry entry passes: goals, guardrail kinds, curve builders and Economics providers. Each run records the production registrations through `recordRegistrations`, or reads them from the enumeration a production module exports beside its own construction of the registry, fails any registration it does not exercise and an empty registry, and is required for every registry by the `pricing-registry-conformance` structure guard. The authoring steps are in `bounded-contexts/pricing/docs/pricing-goal-authoring.md`.

## Portfolio Plan

A **Portfolio Plan** is a portfolio goal's one answer across an explicit listing set: a single target horizon applied to every listing its curve can model, a match status (`matched`, `boundary` or `infeasible`), the target and resolved values, the reachable range, and raised, lowered, held, sparse and capped counts. Values sum one copy per listing after each listing's constraint, so the value a plan reports is the value it lists. A listing without a modeled curve is held at its current price, never guessed; one without a current price stays out of the baseline. Its id hashes the Goal Version, parameters, solver policy and the snapshot of listing prices, constraints and curves, so equal inputs resolve the same plan whatever their order or paging. A repricing round resolves one plan per policy and portfolio goal anchor and records its id on every member listing's trace.

## Horizon Value Curve

The **Horizon Value Curve** is a log-logistic fit of a portfolio's one-copy value against target horizon, between the exact floor and ceiling at the ends of its observed range, with its knee, marginal value per day and gain elasticity. It is a preview-only model; no round prices from it.

## Capital Cycle

A **Capital Cycle** sells at a value after a horizon, pays overhead, recovers the cost basis and waits out the turnaround: signed profit, profit per day, and the daily log return over horizon plus turnaround. One shared kernel computes it for Capital Turn and for the best-cycle search over a Horizon Value Curve.

## Cash Target

A **Cash Target** is the `cash-target` goal's amount and window. It prices a portfolio at the longest horizon whose **Expected Realized Value**, each modeled listing's one-copy price times its chance of a sale within the window at the Sell-Time Forecast read back at that price, meets the amount; when none does, it prices at the most reachable value with a `boundary` status and the reachable range.

## Repricing Preset

A **Repricing Preset** compiles a complete Repricing Policy body from at most two seller knobs and a floor prompt.
Versioned authoring intent binds the exact compiler and semantic body so recognized presets reopen simply, retaining every rule.
Missing or mismatched intent stays custom; advanced semantic edits remove the association without changing authored rules.

## Authoring Prerequisites

**Authoring Prerequisites** are the account-wide facts returned by the Pricing-owned
`authoring-prerequisites` read. `listingCurrencyCodes` is the sorted distinct non-null currency codes
of all the account's listings. `hasCostBasis` is true when at least one listing links to an inventory
item owned by that same account with a non-null acquisition cost amount, including zero. Neither
fact is filtered by policy scope, listing status, assignment or halt. An unavailable read is not absence.
`goalAdoption` is the Adoption Gate over every registered goal version that is not retired.

## Economics

**Economics** is the replayable seller fact set Pricing resolves at one evaluation instant for either the native marketplace or an account-qualified Channel Connection. The native marketplace binds Commercial Terms directly; a Channel Connection binds its Channels-owned identity before provider selection. Both scopes bind currency, Inventory cost evidence, observed capital-cycle evidence, policy defaults, and seller overrides without changing any authoritative source.

## Economics Fact

An **Economics Fact** carries a source value, closed Fact Source, effective value, optional seller override, and the oldest observation instant that materially supports it. Missing money is never represented as zero.

## Fact Source

A **Fact Source** is the closed provenance vocabulary for an Economics Fact: Commercial Terms, Inventory observation, Pricing observation, Pricing policy ownership, or an explicit policy default with a failure-only reason.

## Policy-owned

**Policy-owned** is Fact Source provenance for a healthy Economics assumption that Pricing deliberately governs, rather than a fallback for missing authority. It carries the exact `pricing.economics` policy revision and never a Commercial Terms agreement or failure reason.

## Observed Hold

**Observed Hold** is the median elapsed time from an Inventory-owned known Acquisition Occurrence to an eligible Ordering sale occurrence after one-to-one quantity allocation. Unknown acquisition time contributes no sample.

## Observed Turnaround

**Observed Turnaround** is the median elapsed time from an eligible Ordering sale occurrence to a later known Inventory acquisition after independent one-to-one quantity allocation across the account.

## Daily Return Hurdle

The **Daily Return Hurdle** is Pricing's finite per-day return target derived from positive covered cost, positive Net Proceeds, Observed Hold, and Observed Turnaround. When any precondition is unavailable, a numeric policy default remains explicit in provenance.

## Net Proceeds

**Net Proceeds** is a price less its unit overhead from the Economics fee terms: the platform fee, whose cap covers its relative and fixed parts together as Commercial Terms charges it, and seller handling, whose cap covers only its relative part. It is signed, so a loss stays visible: goal solving takes the least loss when no price clears overhead, and the Daily Return Hurdle requires it to be positive. The Economics order quote's `netProceedsAmount` is floored at zero and is not this signed value.

## Price Signal

A **Price Signal** is an observed market input used to estimate fair value for a resolved product.

Examples:

- Active listings
- Accepted offers
- Completed orders

## Market Capture

A **Market Capture** is one immutable, provider-keyed attempt to record secondary sales, weekly-history, and listing-depth evidence for a mapped Product after every selected Price Signal in the pass has committed. Its header preserves the two policy instants, endpoint presence, coverage, and rejection outcome without retaining a provider response body.

## Provider Sale Observation

A **Provider Sale Observation** is a capture-scoped group of provider-returned sale tuples. Its occurrence count is exact only within that returned capture; overlapping captures consolidate by maximum observed tuple multiplicity and are never added as if the provider supplied stable sale identity.

## Weekly Sale Bucket

A **Weekly Sale Bucket** is a provider-reported SKU history bucket keyed by the provider's UTC bucket start. It retains nullable Product mapping, capture provenance, and a source watermark; it is evidence, not an inferred calendar-completeness claim.

## Listing Snapshot

A **Listing Snapshot** is the latest provider listing summary for one UTC day, Product condition, variant, and language: distinct transient seller groups and the two cheapest delivered asks, with its capture and coverage provenance.

## Listing Ask Depth

**Listing Ask Depth** is the immutable capture-local joint of anonymous seller ordinal, provider condition, and cheapest delivered ask. It supports raw depth and requires consumers to scale asks by condition before deduplicating seller ordinals.

## Anonymous Capture Seller Ordinal

An **Anonymous Capture Seller Ordinal** is a sequential, non-identifying grouping label allocated while reducing one Market Capture. It is derived from no durable hash or stable ordering, is meaningless outside that capture, and must never be joined across captures.

## Market Price Snapshot

A **Market Price Snapshot** is the recorded fair-value output for a resolved product over a defined time window, tied to the source signals used to calculate it.

## Own-Sale Observation

An **Own-Sale Observation** is Pricing's seller-scoped record of one Inventory external-channel or offline sale event. It preserves requested and applied quantities plus the event's available denomination facts without proration or currency invention; item and Product resolution may remain absent when the Inventory input was unavailable. Own-Sale Observations are seller evidence for pricing workflows and never enter the published Market-Value Estimate. Offline observations remain undenominated and are therefore inert for currency-keyed price reads while remaining available to count-and-quantity consumers.

## Market Price

**Market Price** is the wire noun for Pricing's published current fair-value estimate for one resolved Product. `MarketPriceEstimated` (`pricing.market-price.estimated`) publishes that derived answer -- one event-sourced stream per product, carrying the estimate amount, its Confidence Band, input counts, the previous published amount (so downstream tolerance filtering needs no read), and a freshness horizon; a Market Price Snapshot remains a recorded market-state input rather than the estimate itself.

## Market-Following Offer Target

A **Market-Following Offer Target** is Pricing's proposed unit item amount for a buyer Offer from the exact Product's fresh published Market Price. Pricing floors the market cents adjusted by the authorized nonpositive basis points, then clamps to the buyer's maximum unit item amount; a sub-cent result is held. Preview and attempted application use the same evaluator with their own evaluation instant and published estimate version. Quantity does not alter the unit target, and an ordinary Offer does not lapse because a target is held.

## Market-Value Estimate

A **Market-Value Estimate** is the derived fair-value answer for one resolved Product, blended from participant-hygienic Comparable Sales: platform verified trades weighted highest, platform unverified trades next, external comps by the Market-Estimate Policy's source weights, all time-decayed through the weighted-percentile algorithm ported from `getSuggestedPriceFromLatestSales`. Repeat platform trades for one buyer→seller pair collapse to the latest print, and a Market Participant's aggregate weight is capped before the blend. Below the policy's minimum-input gate -- distinct Market Participants plus unique external comps AND effective sample size after decay, source weighting, and the participant cap -- there is NO estimate. Every input price is winsorized around the platform-trade core's weighted median (the policy's outlier price ratio), so one extreme comparable can never drag the estimate or its Confidence Band off the core. The estimate is published as the Market Price fact and recomputed by the scheduled `pricing.market-estimates-closer` job (`features/market-estimates/`). See [ADR 0026: Market-Price Methodology](../../docs/adr/0026-market-price-methodology.md) for the two-concept delineation and the full blend/guard stack.

## Comparable Sale

A **Comparable Sale** is one completed-transaction or provider comp input selected as relevant to a product's Market-Value Estimate: the latest non-excluded Trades Tape trade (verified or unverified) per buyer→seller pair inside the lookback window, or the latest external price signal per provider SKU reference when that latest signal is current per the signal store's own lifecycle (status and stale-after horizon). Earlier same-pair prints, excluded trades, and stale or superseded signals count toward nothing -- neither the blend nor the minimum-input gate.

## Market Participant

A **Market Participant** is the buyer account behind a platform Comparable Sale. Pair deduplication keys on the buyer→seller account pair; the Participant Weight Cap and distinct-participant gates key on the buyer alone. Settlement-owned linkage facts remove same-cluster counterparty trades from the Trades Tape input first, so linked proxy self-dealing contributes neither a Market Participant nor participant weight.

## Participant Weight Cap

The **Participant Weight Cap** limits one Market Participant's aggregate time-decayed, source-weighted contribution to the Market-Value Estimate. The launch cap is 30% of the post-cap blend total: for retained participant weight `w` and all other blend weight `W_others`, `w <= 0.3 * (w + W_others)`, implemented as `w = min(w_raw, (0.3 / 0.7) * W_others)`. A participant's legitimate trades with different sellers remain inputs but cannot compound without limit. External comps have no Market Participant and are exempt from capping while remaining part of `W_others`.

## Distinct-Participant Gate

The **Distinct-Participant Gate** makes the Market-Value Estimate's minimum-input and Confidence Band ladder count distinct Market Participants rather than platform prints. Each already-deduplicated external comp remains one independent evidence input. Three prints from one buyer therefore do not publish an estimate; three buyers can.

## Confidence Band

A **Confidence Band** is the published uncertainty range around a Market-Value Estimate -- the policy-configured low/high weighted percentiles of the same blended input set, always containing the estimate amount -- so surfaces show ranges, not false precision.

## Market-Estimate Policy

The **Market-Estimate Policy** is Pricing's m110 platform-policy declaration of every blended Market-Value Estimate algorithm parameter: decay half-life, comparable-sale lookback window, estimate and band percentiles, source weights (platform verified >= platform unverified >= external comps), the distinct-participant minimum-input gate, the Participant Weight Cap, the effective-sample-size gate, the winsorizing outlier price ratio, confidence participant counts, and the published estimate's freshness horizon. Declared with a compiled fallback (`features/market-estimates/domain/estimate-policy.ts`); a revision changes estimation behavior without a deploy -- and takes effect on the next closer pass, same day (a freshness or lookback revision republishes immediately).

## Liquidity Estimate

A **Liquidity Estimate** is the modeled expectation of how quickly or reliably a resolved product can transact.

## Repricing Listing Outcome

A **Repricing Listing Outcome** is the current listing-level result derived from retained evaluation
facts and their compaction summary. Evaluation instant and evaluation ID determine order;
`global_position` locates digest input, not current state. `floor_binding_since` is the start of the
trailing uninterrupted floor-binding run. The compaction boundary records the last folded fact and
the open run start. Compaction retains the greatest fact and never duplicates its payload in the summary.

## Repricing Management Policy

The **Repricing Management Policy** is the platform `pricing.repricing-management` document governing
seller attention. `floorBindingAlertDays` is an integer from 1 through 90, launching at 7 days and
defaulting to that value when the stored key is absent.
`digestSettleMinutes` is an integer from 1 through 120, launching at 10 minutes;
`digestLagWarnHours` is an integer from 1 through 48, launching at 6 hours.
Both digest keys default independently when absent from a stored revision.

## Repricing Activity

**Repricing Activity** is the seller's evaluated-policy and listing-outcome history, including changes,
clamps, missing-input pauses, tolerance decisions, budget limits and Spiral Breaker trips.

## Repricing Attention Source

The **Repricing Attention Source** (`pricing-repricing`) is Pricing's contribution to the Seller Desk
attention queue. It maps the account's repricing attention summary into queue items for an engaged
Repricing Halt, aged floor binding, missing-input pauses, today's budget-exhausted outcomes and
Spiral Breaker freezes. Every count comes from that summary; the halt item reads the Repricing Halt
aggregate, as the Desk halt switch does. Items deep-link to the Desk policy list.

## Repricing Activity Digest

A **Repricing Activity Digest** is one seller's count-only summary for a captured Digest Window.
It is requested once after the evaluation projection has reached every member, never as a partial summary.

## Pricing Health

**Pricing Health** is the Seller Desk page for one explicitly selected active
Repricing Policy (or the account's sole active policy). Its **Pricing Health
Verdict** is the newest completed Health Summary matching that policy's current
body hash. It keeps capture time, missing evidence and currencies explicit.
Forecast Grades beside it describe platform-wide incumbent goal-version cohorts,
not seller performance; numeric grade values require the Forecast Ledger policy's
disclosure minimum (30 listings at launch).

## Pricing Health Summary

A **Pricing Health Summary** is the durable, capture-time seller report for a
completed repricing dry run. It evaluates the whole candidate population using
the run's captured prices, served Demand Curves and Economics facts, and keeps
every money statistic partitioned by currency. Older runs have no summary and
return `health: null`; health is never recomputed from a trace page.

## Value at Risk

**Value at Risk** is the effective listed value whose modeled median sell time
is slow or hopeless under the Demand Curve policy revision that built it. A
missing policy revision is reported as risk unknown, never classified by a
current default.

## Capital Turn

**Capital Turn** is the signed daily logarithmic return over the weighted median
wait plus Economics turnaround cycle. **Profit/day** is signed net proceeds
less unit cost over that same cycle. Both are unavailable when their required
population or positive cycle is absent. `no-modeled-listings` means M is empty;
`no-economics` means E is empty. `inventory-item-missing` identifies a modeled
listing that cannot request Economics because it has no Inventory item.
Stored Capital Turn is a fractional daily log return; display multiplies it by
100 for %/day. A curve stamped `fallback` has no resolvable document revision
and remains risk unknown rather than inheriting the current launch policy.

## Digest Window

A **Digest Window** is an immutable UTC-day capture of eligible evaluated events under a gap-safe
event-store fence. A late commit joins the next captured window, rather than changing a previous digest.
Windows emit oldest first and retain the greatest floor below which no evaluated event remains unassigned.

## Digest Window Member

A **Digest Window Member** assigns one evaluation event's exact global position to one Digest Window.
Its event position joins to listing outcome facts; evaluation time does not determine membership.

## Digest Baseline

A **Digest Baseline** is the single activation row, dated the previous UTC day and already emitted.
Its gap-safe floor excludes pre-activation events. Concurrent first passes cannot create a second baseline.

## Repricing Policy

A **Repricing Policy** is a seller-owned, event-sourced aggregate declaring the standing strategy that
turns pricing inputs into price changes for a scope of the seller's listings: an ordered, first-match-wins
pipeline of Repricing Rules, a change budget (max changes per day), and lifecycle state (active, paused, or
deleted). It is a domain aggregate the seller authors and revises through commands, distinct in kind from
the platform-tier `definePolicy` machinery used for operational bounds elsewhere in the system -- see this
context's README "Core Aggregates and Process Managers" note.

## Repricing Rule

A **Repricing Rule** is one ordered entry in a Repricing Policy's pipeline: a set of conditions (category,
graded/raw, quantity, listing age, cost-basis presence, competing-listing count, schedule window) paired
with a directive (Repricing Anchor Chain, offset, Floor Price, Ceiling Price, Repricing Tolerance, price
rounding, per-rule max move, and terminal behavior). Rules are evaluated first-match-wins; the pipeline's
last rule is always the unconditional default.

## Repricing Halt

A **Repricing Halt** is the seller's audited account-wide stop for policy repricing. It starts released,
can be engaged or released, and repeats emit no event. Engaging removes assignments before selection
and fails the precondition for already planned rounds. Release restores eligibility on the next signal
or daily drift sweep; it never resumes a policy the seller individually paused.

## Scope Preview

A **Scope Preview** counts the seller's listings matching a candidate Repricing Scope before precedence,
the listings it would govern, and the existing policies that shadow it (`shadowedBy`) or lose assignments
to it (`takenFrom`). It shares the candidate assignment predicate with Repricing Dry Runs.

## Repricing Anchor Chain

A **Repricing Anchor Chain** is the ordered list of Repricing Anchors a Repricing Rule's directive tries in
sequence -- market-estimate, lowest-competing-ask, comp-percentile, last-sold or curve-objective -- so a rule
degrades gracefully when its first-choice signal is unavailable, ending in a seller-chosen terminal behavior (hold,
pause, fallback-price, price-at-floor, or notify-only) if every anchor in the chain is exhausted. Each exhausted
anchor records its input state; a curve-objective member may also record why it could not solve
(`economics-unavailable`, `goal-retired`, or `curve-feature-missing:<feature>`), and a last-sold member that it had
`too-few-sales`.

## Last-Sold Anchor

A **Last-Sold Anchor** is the middle price of the three newest sales of the exact product in the listing's currency, each to a different buyer and all within the engine's last-sold window, so one unusual sale cannot set a price. Sales and purchases by the listing's own seller, excluded trades and sales without a recorded currency never count. With fewer than three it is absent and the chain goes on, unless a sale was left out for its currency, which fails closed. Its trace holds the three amounts and dates, and no account or order.

## TCGplayer Evidence Floor

A **TCGplayer Evidence Floor** is a post-max-move guardrail for a price that comes from a seller's own TCGplayer evidence. It raises a target to a share of TCGplayer's market price less some cents (`percentOfMarket`, `centsLess`), but never above the lowest recent sale or the second-cheapest ask of another seller in the listing's own condition, so a card that really goes for less can follow. The market price is the one in the seller's newest complete Live export, for the exact matched SKU of a raw listing in US dollars, and counts for 24 hours. Without it the guardrail is inert. It may move a price by more than the rule's largest change. A rule that has it reads only the seller's own Demand Curve, never the shared one. No price ever starts from that market price.

## Sale Costs

**Sale Costs** (`saleCosts`) are what a rule's author says a sale costs, as a percent of the price and an amount per card. For that rule's goals they replace every fee and handling cost from Commercial Terms and the seller's overhead; the Daily Return Hurdle stays. A seller who prices for TCGplayer enters TCGplayer's fee there.

## Curve-Objective Anchor

A **Curve-Objective Anchor** selects a versioned Pricing Goal and its numeric parameters in a Repricing Anchor Chain. Authoring validates the goal and records filled defaults. Evaluation solves the goal on the product's Demand Curve served at the capture instant, with Economics resolved only when the goal requires it: no curve, a retired goal, or a goal that cannot solve leaves it absent, and an expired curve leaves it stale; a missing or different curve or Economics currency fails closed. Its trace names the goal, goal version and curve version, with the forecast read back at the final price.

## Repricing Guardrail

A **Repricing Guardrail** is an ordered, seller-authored constraint on a Repricing Rule's target. A **Guardrail Kind** registers a version, parameter validation, a pre-offset, pre-max-move or post-max-move slot, and a pure hold, clamp, or inert result. Existing fixed floor, ceiling, tolerance, rounding, max move and terminal fields remain fixed, not registered kinds.

## Market-Evidence Floor

A **Market-Evidence Floor** is a post-max-move guardrail: 50 through 100 percent of the fresh, currency-equal Market-Value Estimate, rounded upward to a cent. A lower Second Ask or Curve Low releases that bound; it never lowers a target already above the bound. Unavailable estimates are inert.

## Second Ask

The **Second Ask** is the second-lowest outlier-filtered (through the same ask filter as the hard-ask anchor), currency-equal other-seller hard ask. One eligible ask supplies no Second Ask; the seller's own asks and derived asks are excluded.

## Curve Low

The **Curve Low** is the lowest price on a present, currency-equal Demand Curve. Stale, absent, currency-incomplete or currency-mismatched curves supply no Curve Low.

## Hopeless-Forecast Hold

A **Hopeless-Forecast Hold** is a pre-offset guardrail that keeps the current price only when a Curve-Objective Anchor resolved and the fastest forecast point on its present, currency-equal Demand Curve carries the per-point hopeless marker.

## Any-Mode Anchor

An **Any-Mode Anchor** is a seller's opt-in `lowest-competing-ask` anchor with `strata: "any"`. It considers both hard and policy-derived competing asks, excluding the seller's own listings, incompatible currencies, and outliers through the same ask filter. Absent `strata` remains hard-only; `comp-percentile` remains hard-only. Its trace reports `any-ask` and the contributing listing count, never competing listing identities or pricing modes.

## Anchor Band

An **Anchor Band** is the required seller-authored lower bound for an Any-Mode Anchor: `band: { ground: "market-estimate", minPercentOfGround }`, with a finite percentage from 50 through 100. The anchor is the greater of the lowest eligible ask and that percentage of the current, currency-compatible Market-Value Estimate, rounded upward to a cent. `band-binding` means this lower bound lifted the anchor, before the rule's offset and price clamps. Absent, stale, or currency-incompatible ground exhausts the anchor as `absent` and continues the chain. Bands are not allowed on hard or other anchors; there is no upper band or platform-policy dial.

## Spiral Breaker

A **Spiral Breaker** automatically freezes policy repricing for one Product across all sellers after consecutive
rounds move in the same net direction. Direction is the sign of the sum of target minus current price over changed
listing traces, not a vote by listing or seller. Opposite direction starts a new count at one; no net change clears
the count. A trip clears the count and retains `spiralBreaker.frozenUntil` in each `RepricingPolicyEvaluated` fact,
plus `spiral-breaker` and `frozenUntil` on every listing trace. Claimed work encountering a freeze records
`spiral-breaker-frozen`. Expiry releases the Product automatically; no seller release or escalation is involved.
Launch policy is three rounds and 120 minutes, bounded to 2-10 rounds and 60-1440 minutes.

## Repricing Scope

A **Repricing Scope** is the set of listings a Repricing Policy governs: all of the seller's listings, a
catalog-category filter, or an explicit listing set, with optional per-listing opt-out. When a seller's
Repricing Policies have overlapping scopes, the most specific scope wins (explicit listing set beats
catalog-category filter beats all-listings).

## Repricing Policy Assignment

A **Repricing Policy Assignment** is the resolved answer, per listing, to "which active Repricing Policy
governs this listing" after Repricing Scope precedence and opt-out are applied -- the repricing evaluation
engine's work queue input.

## Price Recommendation

A **Price Recommendation** is the suggested listing or offer strategy generated by Pricing.

## Bulk Reprice Job

A **Bulk Reprice Job** is a durable, per-account job that diffs an uploaded CSV or JSON batch of
`(sellerSku or listingId, newPrice)` rows against current listing prices and applies only the changed rows
through Marketplace's chunked bulk price-update path. It is the on-ramp of the m113 repricing-at-scale
initiative -- an explicitly removable feature (`features/bulk-reprice-ingestion/`), not the destination;
Repricing Policy is the destination.

## Historical Price Trend

A **Historical Price Trend** is an analysis view over prior Market Price Snapshots used for trend analysis and forecasting.

## Trades Tape

The **Trades Tape** is the normalized, ordered history of completed marketplace trades used as pricing evidence: one row per order line that reaches a sale, backfilled in full by projection replay over Ordering, Payments, and Fulfillment events. Each entry carries the sale channel, the payment (`sold_at`) and delivery (`settled_at`) timestamps, a verified-sale marker, and an exclusion flag with reason. Refunded and cancelled exclusions come from order/shipment facts; the verified marker is set by an authenticity case's "passed" verdict on the trade's order.

Settlement Payout Review Hold placement marks trades on either side `fraud-flagged` when their orders were recorded as created at or before the placement. Hold release does not restore them. A Payments Stripe early-fraud warning excludes trades for the flagged order. Identity's `manual-payout-review` badge assignments are replayed only as frozen history.

Ordering still hard-blocks literal same-account trades; `self-dealing` is the broader pair-scoped proxy-self-dealing reason written when both counterparties belong to the same active Settlement account-linkage cluster. One-sided trades remain included. A clear restores only `self-dealing` rows whose pair is no longer covered by any active cluster; terminal `refunded`, `cancelled`, and `fraud-flagged` reasons always win. Retroactive exclusion and restoration enqueue affected sold-day tuples for bounded asynchronous rollup re-derivation. See [ADR 0026: Market-Price Methodology](../../docs/adr/0026-market-price-methodology.md) for the full exclusion-reason precedence table.

Each trade's currency is denominated only by Payments' capture fact for its order; without that fact the currency remains unknown, never inferred from a listing or account.

## Stat-Hygiene Policy

The **Stat-Hygiene Policy** is Pricing's m110 platform-policy declaration of the Trades Tape's manipulation-resistance dials: the minimum trade sample before a median displays, the short/long convenience lookback windows, the outlier-trimming percentile applied to each tail of a recomputable rollup median's input window, and the daily closer job's trailing re-derive window. Declared as a runtime-configurable policy with a compiled fallback (#4304), its display gate and always-current 30/90-day aggregates resolve live through Pricing's mounted platform-policy runtime (#4310). Each Daily Product Rollup instead records the immutable policy revision event effective and recorded by that UTC period's close; every later re-derivation loads that exact history snapshot, so a live revision cannot reinterpret an older period and a projection rebuild converges across revision boundaries. Linkage-flagged trades are removed before the included window is formed; the trim then uses continuous percentile boundaries, excluding values below the lower percentile and above the matching upper percentile only when the window contains at least one trade per trimmed tail (`trade count × percentile / 100 >= 1`). That formula is the thin-window enablement gate, not a floor-count of rows to remove. It never changes first/last/min/max, volume, counts, Market Price Snapshots, or Market-Value Estimates. See [ADR 0026: Market-Price Methodology](../../docs/adr/0026-market-price-methodology.md) for the trim-semantics ruling this policy implements.

## Market Analytics Display Policy

The **Market Analytics Display Policy** is Pricing's m110 platform-policy declaration of the market-rollups query API's presentation dials, as distinct from the Stat-Hygiene Policy's computation dials: whether verified-sale chart markers render, the Public Market Page's charted history window, and its JSON API's shared (CDN) cache lifetime. Declared with a compiled fallback (#4310); the item-detail market panel and Public Market Page share one Stat-Hygiene Policy minimum-sample gate rather than a per-surface override -- see the policy's own file header for why.

## Daily Product Rollup

A **Daily Product Rollup** is the computed snapshot of a resolved product's Trades Tape activity for one UTC calendar day per currency: first/last/min/max/median trade price, unit volume, trade count, verified-trade count, and the immutable Stat-Hygiene Policy revision that shaped its median, with excluded and undenominated trades omitted. It is derived entirely from already-recorded trades and is never an estimate -- see Market Price Snapshot and Market-Value Estimate for the distinct estimate concepts. Days with too few trades still carry their counts; only the median is suppressed for display below the minimum-sample threshold.

## Platform Daily Rollup

A **Platform Daily Rollup** is the computed snapshot of platform-wide Trades Tape activity for one UTC calendar day, summed across every product: Gross Merchandise Value, trade count, unit volume, order count, and verified-trade count, with excluded trades omitted. Its GMV remains undenominated (parked); unlike the per-currency Daily Product Rollup, it does not split by denomination. It is the sole source pricing publishes for platform-operations' GMV/liquidity ops dashboards (#4309) -- there is no second GMV computation path.

## Gross Merchandise Value

**Gross Merchandise Value** (GMV) is the total dollar value of completed, non-excluded trades over a period -- unit price times quantity, summed -- computed from the Trades Tape and its Platform Daily Rollup. It is a gross figure (before platform fees), distinct from any net settlement amount recorded downstream.

## Market-State Snapshot

A **Market-State Snapshot** is the recorded end-of-day supply/demand state for a resolved product: active listing count and lowest ask, open offer count and highest bid, and the Spread between them, captured from the already-projected listing/offer state. See [ADR 0026: Market-Price Methodology](../../docs/adr/0026-market-price-methodology.md) for the snapshot bid hygiene rules and the ask-side rationale.

## Product Market Aggregate

A **Product Market Aggregate** is the denormalized, always-current summary for a resolved product per currency -- last-sold trade, 30/90-day median price and volume, and Sell-Through Rate -- maintained for cheap surface reads without querying the Trades Tape or Daily Product Rollups directly.

## Spread

**Spread** is the recorded distance between a resolved product's lowest active ask and highest open bid, captured on its Market-State Snapshot.

## Sell-Through Rate

**Sell-Through Rate** is the ratio of a resolved product's sold quantity to its available quantity (sold plus still-listed) over a trailing pricing window, recorded on its Product Market Aggregate.

## Public Market Page

A **Public Market Page** is the unauthenticated, SEO-indexable page published per catalog item at `/market/{slug}` on public-web: a public-safe view over that catalog item's Daily Product Rollup series, Product Market Aggregate, and Market-State Snapshot for its most-traded resolved product. It never carries account identifiers or individual buyer/seller attribution -- see Trades Tape, whose per-trade counterparty detail never reaches this surface. Noindex-gated behind public-web's sitewide indexing flag until the launch decision.

## Planned Market Analytics And Repricing

These planned terms pre-register upcoming market, analytics, and repricing language. They are not shipped behavior until Pricing adds the corresponding projections, policies, commands, and UI.

### Price Observation

A **Price Observation** is a planned Pricing input captured from a marketplace, provider, or commerce fact before it becomes a Price Signal.

### Active Ask

An **Active Ask** is a planned current listing-price input used to evaluate seller-side market position.

### Demand Bid

A **Demand Bid** is a planned offer-price input used to evaluate buyer-side demand.

### Market Depth

**Market Depth** is the planned estimate of available supply and demand across price levels.

### Liquidity Score

A **Liquidity Score** is the planned normalized expression of a Liquidity Estimate.

### Price Volatility

**Price Volatility** is the planned measure of how much Market Price Snapshots change over time.

### Market Segment

A **Market Segment** is the planned product, condition, channel, or time grouping used for pricing analysis.

### Price Index

A **Price Index** is the planned normalized trend line for a Market Segment.

### Price Benchmark

A **Price Benchmark** is the planned reference price used to compare listings, offers, or recommendations.

### Repricing Dry Run

A **Repricing Dry Run** durably evaluates a seller's candidate policy body through the same Product round
planner as preview and live repricing, without Marketplace commands or domain events. It retains per-listing
traces, an SQL-computed summary, completion time, and a SHA-256 hash of the canonical scope, exclusions,
ordered rules, and daily change budget. Recording a run does not activate, consume, or enforce a policy.

### Candidate Assignment

A **Candidate Assignment** is the set of a seller's listings a proposed policy body would govern at the query
instant. The assignment view's scope and exclusion predicate also owns candidate matching: more-specific
active policies win, as do equally specific policies updated at or after that instant. A replacement removes
the replaced policy from the competition. Candidate evaluation never reveals competing listing identities
or pricing modes.

### Repricing Run

A **Repricing Run** is one simultaneous, Product-scoped evaluation round triggered by a changed Market Price,
a competing-ask change, or the daily drift sweep. Every assigned listing in the round reads the same captured
input snapshot; outputs never feed back into another listing inside that round. Each policy batch publishes a
`RepricingPolicyEvaluated` fact with its trigger, rule/anchor/clamp trace, changed count, and skip reasons.

### Repricing Candidate

A **Repricing Candidate** is the planned listing, offer, or inventory item considered for a Price Recommendation.

### Repricing Recommendation

A **Repricing Recommendation** is the planned suggested price change produced by a Repricing Run.

### Repricing Guardrail

A **Repricing Guardrail** is the set of schema-level protections a Repricing Rule's directive enforces so no
evaluated price can violate account constraints: its Floor Price (a hard invariant), optional Ceiling Price,
Repricing Tolerance band, per-rule max-move percent, and the policy-level daily change budget.

### Repricing Anchor

A **Repricing Anchor** is one reference-price source a Repricing Rule's directive may try, in order, via its
Repricing Anchor Chain: `market-estimate`, `lowest-competing-ask`, `comp-percentile`, or `last-sold`.

### Repricing Tolerance

A **Repricing Tolerance** is a Repricing Rule directive's allowed difference between a listing's current price
and its fully rounded-and-clamped Terminal Price (percent of the current price or an absolute amount). A target
inside or exactly on that band is `within-tolerance`: the engine records the evaluation and emits no price command.

### Terminal Price

A **Terminal Price** is the final bounded price the repricing evaluation engine produces after applying a
Repricing Rule's directive in a fixed stage order: Repricing Anchor Chain resolution, pre-offset Repricing
Guardrails, offset, rounding, max move, post-max-move Repricing Guardrails, Floor Price, then Ceiling Price.
Guardrail kinds run in authored order within their slot; a guardrail hold ends evaluation with no Terminal Price.
It becomes a Marketplace price-update command only when it falls outside Repricing Tolerance and the daily
change budget admits it.

### Floor Price

A **Floor Price** is a Repricing Rule directive's hard-invariant minimum: an absolute amount, or a
cost-basis-plus-margin amount (from Inventory's acquisition cost fact) that always carries a seller-authored
absolute fallback for when that fact is missing. The evaluated price never crosses it.

### Ceiling Price

A **Ceiling Price** is a Repricing Rule directive's optional maximum: an absolute amount or a percent above
its resolved anchor.

### Target Margin

**Target Margin** is the margin percent a Floor Price's cost-basis-plus-margin mode applies on top of
Inventory's acquisition cost fact.

### Margin Band

A **Margin Band** is the planned acceptable range around Target Margin for margin-aware repricing beyond a
single floor -- not yet shipped.

### Markdown

A **Markdown** is the planned intentional price reduction used to improve sell-through or inventory freshness.

### Price Experiment

A **Price Experiment** is the planned controlled pricing test for a product, segment, or account inventory group.

### Pricing Alert

A **Pricing Alert** is the planned notification-worthy pricing condition produced by Pricing.

### Competitive Position

**Competitive Position** is the planned comparison between an account's price and relevant Price Benchmarks.

### Market Movement

**Market Movement** is the planned material change in pricing inputs over a defined window.

## Configuration Request Receipt

A **Configuration Request Receipt** identifies one immutable `requestedRevision` and
idempotency key for a policy or halt command. `accepted-pending` means the request
is durable but not installed. `applied` means the configuration epoch and its
policy or halt events were installed atomically; it carries the installed state
and `installedRevision`. `superseded-by-revision` is terminal and names the
`replacingRevision`. Retrying an idempotency key returns that request's durable
outcome, never the latest request's outcome. Reusing it for a different command
conflicts.

**Installed Revision and Value** are the last applied policy or halt, separate
from the latest requested revision and receipt. Reads bind `installedState` to
`installedRevision` from the retained applied receipt. Pending release never disengages
an installed halt. Pending creation never creates an active policy. Closure
receipts, not time or projection catch-up, permit installation. HTTP 200/201
requires `applied`; pending is HTTP 202 and supersession is a typed HTTP 409.
The contract is `features/repricing-policies/domain/configuration-receipt.ts`.

## Pricing Evaluation Authority

The Pricing-owned port that prepares an **Evaluated Decision** for one exact
Marketplace Listing target acceptance. It binds the installed seller standing,
base Listing revision, evaluated Product, channel and price pair to the original
Marketplace request and its database-time window. An evaluation fact, dry run or
projection is not authority.

An **Evaluated Decision** retains the captured inputs and original-terminal
binding alongside one share of the existing account/UTC-day change budget.
Neither a pending configuration value nor a competitor update can substitute
authority into an existing decision. Only the original Marketplace terminal
can commit or release the preparation; an unknown terminal keeps the charge
reserved. The accepted channel price is a derived leaf, not a market anchor.
