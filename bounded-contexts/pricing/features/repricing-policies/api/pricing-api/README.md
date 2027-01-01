# Pricing API

Twenty-seven reads, twenty changes and two requests that only work something out, under
`/api/marketplace`. The reads are a seller's repricing with its
policies, what they would do and what became of the prices, what a seller is recommended, what their
policies and stock come to, and what a product is sold and asked for, which anybody may read. The
changes are a seller's own costs, prices they send as a list, what is to become of their recommendations,
the dry runs of a policy and of the goals it could have, and the policies and their halt. They are for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `pricing`. Both read the same
tables and write the same events and jobs, so requests may be split between them. Nothing here changes a
price: where a seller asks for that, a job is added, and the worker that takes it does it. A dry run changes
none at all.

| Route | Handler |
| --- | --- |
| `GET /account/bulk-reprice` | `bulk.rs` |
| `GET /account/bulk-reprice/jobs/{jobId}` | `bulk.rs` |
| `GET /account/bulk-reprice/template.csv` | `results.rs` |
| `GET /account/bulk-reprice/jobs/{jobId}/results.csv` | `results.rs` |
| `GET /account/bulk-reprice/jobs/{jobId}/events` | `streams.rs` |
| `GET /account/repricing-policies` | `policies.rs` |
| `GET /account/repricing-policies/{policyId}` | `policies.rs` |
| `GET /account/repricing-policies/halt` | `policies.rs` |
| `GET /account/repricing-policies/configuration-requests` | `policies.rs` |
| `GET /account/repricing-policies/attention-summary` | `attention.rs` |
| `GET /account/repricing-policies/budget` | `budget.rs` |
| `GET /account/repricing-policies/{policyId}/activity` | `activity.rs` |
| `GET /account/repricing-policies/categories` | `categories.rs` |
| `GET /account/repricing-policies/authoring-prerequisites` | `authoring.rs` |
| `GET /account/repricing-policies/dry-runs` | `dry_runs.rs` |
| `GET /account/repricing-policies/dry-runs/{dryRunId}` | `dry_runs.rs` |
| `GET /account/repricing-policies/dry-runs/{dryRunId}/traces` | `dry_runs.rs` |
| `GET /account/repricing-policies/dry-runs/{dryRunId}/events` | `streams.rs` |
| `GET /account/pricing-health` | `health.rs` |
| `GET /account/recommendations` | `recommendations.rs` |
| `GET /account/recommendations/{id}` | `recommendations.rs` |
| `GET /account/recommendation-jobs/{jobId}` | `recommendations.rs` |
| `GET /account/recommendation-jobs/{jobId}/events` | `streams.rs` |
| `GET /market-rollups/{catalogItemId}/{productId}/series` | `market.rs` |
| `GET /market-rollups/{catalogItemId}/{productId}/stats` | `market.rs` |
| `GET /public/market-pages` | `market_pages.rs` |
| `GET /public/market-pages/{slug}` | `market_pages.rs` |
| `POST /account/bulk-reprice` | `upload.rs` |
| `POST /account/bulk-reprice/jobs/{jobId}/cancel` | `cancel.rs` |
| `POST /account/repricing-policies/presets/compile` | `drafts.rs` |
| `POST /account/repricing-policies/scope-preview` | `drafts.rs` |
| `POST /account/repricing-policies/dry-runs` | `dry_runs.rs` |
| `POST /account/repricing-policies` | `changes.rs` |
| `POST /account/repricing-policies/halt` | `changes.rs` |
| `POST /account/repricing-policies/{policyId}/revise` | `changes.rs` |
| `POST /account/repricing-policies/{policyId}/shipping-terms` | `changes.rs` |
| `POST /account/repricing-policies/{policyId}/pause` | `changes.rs` |
| `POST /account/repricing-policies/{policyId}/resume` | `changes.rs` |
| `POST /account/repricing-policies/{policyId}/delete` | `changes.rs` |
| `POST /account/pricing-health/{policyId}/compute` | `health.rs` |
| `POST /account/pricing-health/{policyId}/compare` | `health.rs` |
| `POST /account/pricing-health/{policyId}/apply-goal` | `health/apply.rs` |
| `POST /account/recommendations/refresh` | `requests.rs` |
| `POST /account/recommendations/apply` | `requests.rs` |
| `POST /account/recommendations/dismiss` | `requests.rs` |
| `POST /account/recommendations/{id}/publish` | `requests.rs` |
| `POST /account/economics/overrides/set` | `overrides.rs` |
| `POST /account/economics/overrides/clear` | `overrides.rs` |
| `POST /account/economics/overrides/clear-all` | `overrides.rs` |

The host answers every change. It relays the three `/events`, which tell where a job stands as it goes on,
unless it is told where streams are counted (`PLATFORM_CONTROL_DATABASE_URL`).

A test reads the TypeScript routes and fails when one of them is neither here nor named as relayed.
`PLATFORM_API_NATIVE_EXCEPT` hands a single route back to the TypeScript.
Marketplace and other contexts share the prefix, so a rule matches whole paths only.

`policy.rs` finds the platform policies these reads follow: whether bulk prices are on, for how many
days a listing has to be held at its floor before its seller is told, of how many days the orders say
what shipping costs, how many trades a median needs, how the market of a product is shown, and how
forecasts are graded.

A policy and the halt are told from four parts:

1. `history.rs` replays their streams.
2. `configuration.rs` finds the last request for each and what of it is in force. Until a request is
   installed, the stream says what is in force.
3. `rules.rs` checks an installed policy as the TypeScript does before it tells it, by the rules in
   `authored.rs`. A body for a dry run is read by the same ones.
4. `shipping_terms.rs` and `suggestion.rs` say what each rule of one policy makes of shipping, beside
   what the seller's own orders cost to ship.

A policy and the halt are changed by `writer.rs`, whatever the change is. What each comes to is in
`changes.rs`, and of a goal in `health/apply.rs`.

Pricing Health is told from these parts:

1. `health/goals.rs` has the goals a policy can aim for, with the parameters a caller asks for, and what
   the first listing of the policy says of its Economics.
2. `health/runs.rs` finds the last run of the policy as it is and of each goal, and whether what they
   were made of still holds.
3. `health/advice.rs` says what to do next.
4. `health/grades.rs` tells how well the forecasts of its goals have held.
5. `health/what_if.rs` prices the whole stock for longer waits and higher hurdles. The mathematics are
   the [round planner's](../../../repricing-engine/domain/round-planner-native/README.md), and the
   Economics those of the [resolver](../../../economics/api/economics-resolver-native/README.md).

The [seller desk](../../../../../marketplace/features/seller-desk/api/seller-desk-api/README.md) of
Marketplace asks `attention.rs` for the same summary. It is told of a halt from the halt's own events,
and the route from the row that a projection keeps.

## Who may read what

1. Everything about repricing needs `pricing.view`, and an upload needs `listings.manage`. Whether
   bulk prices are on is told to every caller with a session or a grant.
2. All of it is of the caller's account. Another account's upload or policy is not found.
3. While bulk prices are off, all of their addresses are 404, whoever asks.
4. Recommendations, what became of a request about them, and Pricing Health need `pricing.view`, and are
   of the caller's account.
5. Market rollups and public market pages are told to everybody, and no answer holds an account.
6. Every change needs `pricing.manage`, as do the two requests that only work something out. An upload
   and its end need `listings.manage` instead. All of it is of the caller's account. Another account's
   recommendation, upload or policy is not found.

Agents read the recommendations of one card at `/mcp` (`src/agents.rs`): with the tool `pricing.recommend-price`, or at
`chase-sets://pricing/catalog-items/{catalogItemId}/recommendations`, which tells the first ten. With
`pricing.explain-signals` (`src/signals.rs`) they read what those were made of: the seller's stock and orders, and how
many listings and offers all sellers and buyers have for the card. A lowest or highest price is told only where all of
them have one currency. The [host](../../../../../../deployables/platform-api/native/README.md#what-agents-find) decides who
may, and answers all three only while the list of an account's recommendations is native.

## Database access

The host reads `DATABASE_URL_PRICING`, besides what every context needs. Its login needs `SELECT` on:

1. `platform_policy_documents`.
2. `pricing_bulk_reprice_jobs`, `pricing_bulk_reprice_rows`, `pricing_bulk_reprice_job_inputs` and
   `pricing_bulk_reprice_job_events`.
3. `pricing_repricing_policies`, `pricing_repricing_halts`, `pricing_repricing_listing_outcomes`,
   `pricing_repricing_policy_listing_pauses`, `pricing_repricing_daily_change_budgets` and
   `pricing_repricing_policy_assignments`, a view.
4. `pricing_repricing_configuration_heads`, `pricing_repricing_configuration_requests` and
   `event_store_events`, for what a policy and the halt are.
5. `pricing_market_listing_inputs`, `pricing_market_trades` and `pricing_shipping_evidence`, for what
   shipping cost and what a shipping threshold brought.
6. `pricing_catalog_category_inputs`, `pricing_catalog_item_inputs` and
   `pricing_inventory_item_inputs`, for what a policy can be made of.
7. `pricing_repricing_dry_runs`, `pricing_repricing_dry_run_jobs`,
   `pricing_repricing_dry_run_job_events` and `pricing_repricing_dry_run_traces`.
8. `pricing_recommendation_feed`, a view, with `pricing_recommendation_pages`,
   `pricing_recommendation_jobs` and `pricing_recommendation_job_events`.
9. `pricing_daily_product_rollups`, `pricing_market_state_snapshots`,
   `pricing_product_market_aggregates` and `pricing_inventory_hold_inputs`, for the market of a product.
10. `pricing_forecast_grades`, `pricing_demand_curve_versions`, `pricing_demand_curve_points` and
   `pricing_inventory_acquisition_lots`, for Pricing Health.
11. `event_projection_blocked_streams`, `event_projection_poison_events`,
   `event_projection_recovery_markers` and `event_subscription_checkpoints`.
12. `pricing_buyer_offer_inputs`, `pricing_order_signal_lines` and `pricing_fulfillment_signal_lines`, for what agents
    read of a card.

For the changes its login needs besides:

1. `INSERT` on `event_store_events`, `SELECT`, `INSERT` and `UPDATE` on `event_store_streams`, and `USAGE`
   on `event_store_events_global_position_seq`.
2. `SELECT` and `INSERT` on `pricing_recommendation_jobs`, `pricing_recommendation_job_events` and
   `pricing_recommendation_work_units`.
3. `SELECT` and `INSERT` on `pricing_repricing_dry_runs`, `pricing_repricing_dry_run_jobs` and
   `pricing_repricing_dry_run_job_events`.
4. `SELECT`, `INSERT` and `UPDATE` on `pricing_bulk_reprice_jobs`, `pricing_bulk_reprice_rows` and
   `pricing_bulk_reprice_create_rate_limit_buckets`, `SELECT` and `INSERT` on
   `pricing_bulk_reprice_job_events`, and `SELECT`, `INSERT` and `DELETE` on
   `pricing_bulk_reprice_job_inputs`.
5. `UPDATE` on `pricing_repricing_dry_runs`, `SELECT`, `INSERT` and `UPDATE` on
   `pricing_repricing_configuration_heads`, `pricing_repricing_configuration_requests` and
   `pricing_repricing_standing`, and what
   [closing a configuration](../../../../../../infrastructure/event-core-postgres/native-owner-writes/README.md#database-access)
   needs in the database of the change.

It also reads four databases of other contexts:

1. `DATABASE_URL_MARKETPLACE`, where its login needs `SELECT` on `marketplace_listing_pages`: the names
   of the listings in an activity are Marketplace's own. A change of a policy or of the halt also writes
   there: it closes what Marketplace may have been told to rely on, for which its login needs what closing a
   configuration needs in a database that decides on it.
2. `DATABASE_URL_CATALOG`, where its login needs `SELECT` on `catalog_categories`: what is above a
   category is Catalog's own.
3. `DATABASE_URL_COMMERCIAL_TERMS`, where its login needs `SELECT` on `commercial_terms_account_pages` and
   `platform_policy_documents`: what a seller is charged is Commercial Terms' own.
4. `DATABASE_URL_AUTHENTICITY`, where its login needs `SELECT` on `event_store_events` and `USAGE` on
   `event_store_events_global_position_seq`: the waits look there for the events of a change that Pricing
   handles. They look the same way into Inventory, Ordering, Fulfillment, Payments, Settlement and Channels, whose
   databases the host has only where it answers those contexts, or others that read them.

## What it refuses and what it keeps

1. `attention-summary` is of the whole account. A request with any query is 400 `validation_failed`.
2. `budget` takes one day of the calendar as `YYYY-MM-DD`, or today in UTC. Any other text is 400
   `validation_failed`. A day without a change is told as 0.
3. `activity` takes `filter`, `after` and `limit`, which is 1 to 50 and 25 when left out. Anything else in
   the query, or a filter it does not know, is 400 `validation_failed`. A policy that is not the
   caller's is 404 before its query is looked at.
4. Each listing of an activity is `found`, with its names, or `missing` when Marketplace has none for it.
   When Marketplace cannot be asked, every one is `unavailable`, the rest of the answer is whole, and the
   host logs `pricing.repricing-activity.listing-names-read-failed`.
5. The counts of an upload that has ended follow its rows, so they include a result that came after its
   end. Once nothing is left to find out, the warning it ended with gives way to
   "Every price now has a result."
6. Without bulk prices the answer is `{"error":{"code":"not_found"}}`. The TypeScript route answers the
   text `404 Not Found`.
7. A platform policy is read for each request. The TypeScript keeps what it read for a second, and goes
   on with it when the next read fails; here that request is 500.
8. A platform policy in force that cannot be read is 500, whichever of its fields is wrong, but for the
   one that 12 names. So is an upload whose progress is no object, which the TypeScript route tells
   without it. Nothing writes either.
9. What was asked of a policy or of the halt is read in one statement, which sees one moment. The
   TypeScript reads it in several under the lock its writer takes, so it may wait for a writer; this
   does not.
10. A request whose history has a gap, whose text is not what was accepted, or whose installed state is
    not what was prepared is 500, and so is the stream of a policy with an event nobody knows. A list is
    refused whole. In the stream of the halt, every event but one that engages it releases it. The
    TypeScript does the same in each. One policy is also 500 when a rule in its stream is none the domain
    writes.
11. A policy is listed by its row and told by its stream. One whose stream is empty or another
    account's is left out of the list, and is 404 by its id. A deleted one is told by its id alone.
12. When a seller's orders cannot be read, or the platform policy for their days cannot, a policy is
    told without them and the host logs `pricing.shipping-evidence.read-failed`. An order with a fact
    this port does not know counts as one that is not known well enough.
13. No two categories of a list have the same label. When Catalog cannot be asked, or has not answered
    after two seconds, every category keeps its bare name with `path` null, and the host logs
    `pricing.repricing-categories.ancestry-read-failed`.
14. `authoring-prerequisites` is of the whole account. A request with any query is 400
    `validation_failed`. The TypeScript route also refuses a value without a name, as in `?=1`; here
    that is no query.
15. Every goal is in its first version, which can be chosen without a grade, so
    `authoring-prerequisites` reads no grade and no platform policy. The TypeScript route reads the
    policy for grades all the same, and is 500 when it cannot. A test fails once a goal has another
    version.
16. `dry-runs` and `traces` take `limit`, which is 1 to 100, and 25 and 100 when left out. `traces` also
    takes `outcome` and `after`. A limit or an outcome it does not know is 400 `validation_failed`; other
    names in the query are passed over.
17. A dry run whose job has failed is told as failed. One without a job of its seller is not found.
18. `recommendations` takes `limit`, held between 1 and 250 and 50 when left out, and `offset`. Where
    either is no whole number the answer is 400 `invalid_query`; the TypeScript route is 500 there.
19. The series of a product takes a currency, two days and `daily`, `weekly` or `monthly`. What it cannot
    read is 400 `invalid_request`, and a day the calendar does not have is 500, as in the TypeScript. A
    median of fewer trades than the platform policy asks for is null.
20. A public page is found by the address of its card or by the card's id, and only while the card is
    published and has an address. It tells of the product that is traded most, or else listed most.
21. The list of public pages takes `limit`, up to 50,000 and 5,000 when left out or no number above 0. A
    part of a page is 400 `invalid_query`; the TypeScript route is 500 there.
22. The market reads carry the `Cache-Control` of the TypeScript routes. For how long a shared cache may
    keep a public page is the platform policy's.
23. A read that names the writes it must see waits for the projections in `routes.rs`. Every address one
    step below the policies waits for the policies alone, and every other read for all of them. The
    TypeScript API waits for the same ones, unless
    `Chase-Sets-Read-Target-Context` names another context: then it waits for that context's.
24. `pricing-health` takes `policyId` and `goals`, a JSON list of goals with parameters. Any other name in
    the query is 400 `validation_failed`. So are goals that cannot be followed, with a message for each in
    `details`. A number in `goals` that no double holds, or half of a surrogate pair, is no JSON here and
    is 400 without `details`.
25. Without a `policyId` it is of the seller's one active policy. With several, or none, it only lists them.
26. When curves cannot be read, `whatIf` is `unavailable`, the rest of the answer is whole, and the host
    logs `pricing.pricing-health.what-if-failed`. When Commercial Terms cannot be read, Economics are
    `unavailable` and it logs `pricing.economics.terms-read-failed`.
27. The results of an upload are read 500 rows at a time, each page once the one before it is on its way, so
    a row whose result comes meanwhile is told as it is when its page is read. The TypeScript reads all of
    them at once. When a page cannot be read the connection ends before the end of the file, which no caller
    takes for all of it; the first page is read before the answer begins, and then it is 500. A row that an
    older release left without a result is told from the upload.
28. A stream of a job is of one the caller could read, and what it tells is what a read of the job does. How
    streams are counted and when one ends is the
    [host's](../../../../../../deployables/platform-api/native/README.md#streams). All streams of an account
    are counted together. After a `Last-Event-ID` above 2,147,483,647, which no event has, a stream waits until
    its job is over. The TypeScript cannot read the events then and ends the stream.

## What a change does

1. A cost is kept in one stream for each seller, place they sell at and currency. A request names the
   version it was made for. One made for another version, or overtaken as it is stored, is 409
   `economics-override-version-conflict`, so a request that is sent again is never stored twice.
2. A request about a cost that says less, more or anything else than it may is 400
   `invalid-economics-override-request`, a body that is no JSON included. The version is looked at before the
   value. A time before the last change of the stream is 500, as in the TypeScript.
3. `clear-all` stores one event for each of the twelve costs, at once.
4. `refresh`, `apply` and `dismiss` add one job with its first event and wake whoever follows it. They have no
   key, so a request that is sent again adds another job. The worker looks at each recommendation again and
   handles it once.
5. The job, its event and, to dismiss, a piece of work for each recommendation are stored together or not at
   all.
6. `apply` and `dismiss` take 250 recommendations at most, each counted once, and refuse none at all. `apply`
   needs the price the seller saw for each. Every refusal is 400 `validation_failed` with a message.
7. `publish` stores what is recommended, for which it needs a recorded market price. Two at a time are both
   stored, or one is 400 because it was overtaken.
8. `dry-runs` keeps a body as the policy made of it would have it: amounts, ids and reasons without the
   spaces around them, ids once and in order, and nothing a policy does not know. How its seller made it, with
   a preset or a goal, is kept only while the body is what that comes to. What no policy can be is 400
   `validation_failed` with the first reason in `details`, and a body of another shape is 400 without one.
9. A dry run can name the policy it would take the place of. When the list of policies has none by that id for
   the seller, the answer is 404.
10. `compute` asks for a dry run of an active policy as its stream has it, and reads no body. `compare` asks
    for one with each goal there is, for a policy with one rule for all. A goal it is given has the parameters
    given for it, and any other its own. What is no request is 400, then a policy that cannot be compared is 404, and then goals that cannot be followed
    are 400 with a message for each.
11. A run, its job and the job's first event are stored together or not at all, and whoever follows the job is
    woken. The runs of `compare` are stored one after another. Neither has a key, so a request that is sent
    again asks for the runs again.
12. When the database cannot be asked, or a history cannot be read, a change is 500. The TypeScript routes for
    recommendations and for `dry-runs` answer 400 there.
13. A change waits for no projection.
14. An upload is read from JSON, as rows or as the text of a file, or from a form with a file or a text. Every
    line is numbered as it was sent, and one that cannot be a price is kept with the reason. What cannot be
    read, has no rows or has more than the platform policy allows is 400 `validation_failed`.
15. An upload with an `Idempotency-Key` has one job for its account and key. Sent again with the same rows, at
    either server, it is answered with that job as it stands now, and with other rows it is 409
    `attempt_conflict`. Without a key each is an upload of its own.
16. An account has one upload that goes on. Another is 400 until that one has ended, and leaves nothing behind.
17. An account that sends more uploads than the platform policy allows is 429 `rate_limited` with
    `Retry-After`. Every upload counts, also one that is refused.
18. Cancelling ends the job and gives each row without a result one, together or not at all. A row is failed
    where its price was certainly never sent, and otherwise unconfirmed: a price may be on its way. The worker
    then adds what it learns. Cancelling again answers the same, and an upload that ended by itself is 400.
19. An upload of more than 10 MiB, or one that does not say how large it is, is left to the TypeScript API before
    it counts. The limit grows with the memory of the host, up to the 34 MiB a page can send. A part of a form in base64 is 400, and half of a
    surrogate pair in JSON makes it no JSON, which is an upload without rows.
20. A preset comes to the body of a policy, which nobody stores. What the editor cannot send is 400
    `validation_failed`.
21. `scope-preview` counts the listings a scope has and those its policy would price, and names the policies
    that price the others or would lose theirs. All of it is read in one statement. A policy it would take the
    place of is looked at before the scope, and is 404 when it is not the caller's.

A change of a policy, of the halt or by a goal is made in steps, and either server can take the next one:

1. What is asked is kept with the events it comes to, and from then on nobody decides on a price of the
   account by what was in force.
2. Marketplace, where it decides on such prices, says that it knows. A price that is being decided on is given
   up first, or stays as it was decided.
3. The events are stored and the request is in force. Prices are decided on again once nothing of the account
   waits.

What that means for its caller:

1. A change with an `Idempotency-Key` is one request of the account. Sent again, at either server, it goes on
   where it stood and tells how it stands. The same key for anything else is 409 `concurrency_conflict`, as is
   an empty key or one of more than 200 characters. Without a key each is a request of its own.
2. While Marketplace has not answered within 5 seconds, or cannot be asked, the change is 202 with
   `accepted-pending`. Nothing goes on by itself: whoever sends it again finishes it.
3. A later request for the same policy, or for the halt, takes the place of one that waits. That one is 409
   with `superseded-by-revision` from then on.
4. A change that is so already is in force without an event. One of a deleted policy is 400, but for deleting
   it again.
5. A policy is made of a dry run that is done, was not used up and is of the body it says. Anything else is 409
   `dry_run_required`. Asking for its policy uses a run up.
6. Terms of shipping are for the revision they name, which is the one their seller was told, and 409 for any
   other. A change without an event moves it too. A goal is for the version of the policy's events instead.
7. A goal is of a run of the policy as it is. Each reason against it is 409 `goal_apply_refused` with the
   `reason`. While the halt is engaged none is taken up, and one that waits goes on waiting.
8. What no event can hold is 400 with the reason in `details`, before anything is kept: more than 64 KiB, or a
   text with a character that PostgreSQL does not take. Its key stays free and a dry run is not used up. Half of
   a surrogate pair makes the body no JSON here, which is 400 without the reason.
9. When somebody else holds the policy for 5 seconds the answer is 409 `conflict`, and nothing was kept.
10. A request that waits and that no event can hold is taken away by the next change of its account, whatever
    that is of. A policy goes on as it is, and one that was to be made is forgotten, with its run used up. If
    that fails, the log says `pricing.repricing-configuration.clear-failed`, and the next change tries again.

## Proof

`deployables/platform-api/__tests__/native-pricing-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer. `native-agent-pricing-parity.test.ts` does so for what agents
read, and compares what is kept of each call. It is run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own.
