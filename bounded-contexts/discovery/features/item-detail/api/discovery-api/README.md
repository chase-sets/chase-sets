# Discovery API

Twenty-two reads of items, sets, listings, sellers and categories, of an account's own lists, and of
what goes to Google Shopping, and nine changes, of Product Alerts and of Google Shopping's jobs, under
`/api/marketplace`, for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `discovery`. Both use the same
tables, so requests may be split between them. Only a search asks another service: Voyage, for what its
words mean.

| Route                                       | Handler         |
| ------------------------------------------- | --------------- |
| `GET /listings/{slug}`                      | `market.rs`     |
| `GET /accounts/{slug}`                      | `market.rs`     |
| `GET /sitemap-entity-counts`                | `market.rs`     |
| `GET /sitemap-entities/{kind}/{page}`       | `market.rs`     |
| `GET /categories`                           | `categories.rs` |
| `GET /categories/{slug}`                    | `categories.rs` |
| `GET /sets/{slug}`                          | `search.rs`     |
| `GET /items`                                | `searching.rs`  |
| `GET /items/suggest`                        | `search.rs`     |
| `GET /items/bulk-cart-preview`              | `search.rs`     |
| `GET /items/card-variants`                  | `printings.rs`  |
| `GET /items/cards/sets`                     | `card_sets.rs`  |
| `GET /items/{id}/similar`                   | `similar.rs`    |
| `GET /items/{id}`                           | `items.rs`      |
| `GET /items/{id}/seller-overlay`            | `items.rs`      |
| `GET /account/saved-lists/recent`           | `account.rs`    |
| `GET /account/product-alerts`               | `account.rs`    |
| `GET /google-shopping/feed-rows`            | `shopping.rs`   |
| `GET /google-shopping/maintenance/preview`  | `shopping.rs`   |
| `GET /google-shopping/diagnostics/snapshot` | `shopping.rs`   |
| `GET /google-shopping/sync-jobs/{jobId}`    | `shopping.rs`   |
| `GET /google-shopping/sync-jobs/{jobId}/events` | `shopping.rs` |

| Change                                        | Handler            |
| --------------------------------------------- | ------------------ |
| `POST /account/product-alerts`                | `alerts.rs`        |
| `POST /account/product-alerts/{id}/pause`     | `alerts.rs`        |
| `POST /account/product-alerts/{id}/resume`    | `alerts.rs`        |
| `POST /account/product-alerts/{id}/delete`    | `alerts.rs`        |
| `POST /account/product-alert-intents/{id}/claim` | `guest_alerts.rs` |
| `POST /guest/product-alert-intents`           | `guest_alerts.rs`  |
| `POST /google-shopping/sync-jobs`             | `shopping_jobs.rs` |
| `POST /google-shopping/maintenance/sync-jobs` | `shopping_jobs.rs` |
| `POST /google-shopping/diagnostics/refresh-jobs` | `shopping_jobs.rs` |

The read models are crates of their own, beside the TypeScript they follow. This one runs their
statements and gives them their rows. The host relays every other request under `/api/marketplace`:
the seven other contexts that share the prefix, and these of Discovery.

1. `/google-shopping/sync-jobs/{jobId}/events`, a [stream](../../../../../../deployables/platform-api/native/README.md#streams), unless the host is told where
   streams are counted (`PLATFORM_CONTROL_DATABASE_URL`).
2. `/items` while this process has no `VOYAGE_API_KEY` and searches by meaning are on. The TypeScript API
   may have the key, and would find more.
3. `/items/suggest` while `DISCOVERY_SUGGESTION_READER_ORIGIN` is set. The TypeScript API then asks
   the reader at that address.

## How a search is answered

1. By a set's code and a card's number, by its words, by the words that are left once those that name a
   condition, a grade or a language are filters, by words spelled a little differently, and last by its
   meaning. `search-paging` holds that order and the statements, and `search-request` the request and the
   answer.
2. Voyage is asked only for a search by relevance whose words found fewer than three items, and not for
   one that goes on from a cursor. Nor is it asked where the search names something exact, such as a
   card's number, where it is marked `interpreted`, or where other words or another spelling have already
   found more. It is asked once, without another try. An answer that takes longer than
   `DISCOVERY_QUERY_EMBEDDING_TIMEOUT_MS` (800 ms), a refusal, or a vector that is none leaves what the
   words found, with 200. The same words are asked for once at a time, and what they mean is kept for 15
   minutes, for the 1,000 searches made last. A process asks for at most 60 a minute and 8 at once, for all callers
   together. A search past that does not wait and tells what the words found. The settings of that limit,
   `CHASE_SETS_RATE_LIMIT_DISCOVERY_SEARCH_QUERY_EMBEDDING_*`, have to be given to this host as to the
   TypeScript API, and each host counts for itself. The key and the words go to Voyage and to no log.
3. The filter counts are shared between requests: one count at a time for the same filters, fresh for a
   minute and answered for up to ten while the next one is counted. Four are counted at once, and one that
   finds no place, or no connection, within ten seconds is 500, because it runs beside the requests that wait
   for it. So is one that takes more than 25 seconds. The items are always read anew. Each
   process keeps its own counts and vectors, so two may tell counts that are ten minutes apart. A count has
   several slow statements. Together the counts leave one of this database's connections to every other
   read, where the host may open two or more (`DATABASE_POOL_MAX`). A statement that waits for its turn
   there uses up the count's 25 seconds.
4. That somebody with a session searches is one event in a stream of its own for each session. An agent's
   search and a visitor's are not kept, and no search fails because its event could not be.
5. A search is counted and timed under the names the TypeScript API uses, without its words. One whose
   caller leaves is not counted here.

## What agents are told

`agents.rs` makes what an agent that shops reads of the catalog, for the host's mount
[`agent-commerce`](../../../../../../deployables/platform-api/native/README.md#what-agents-that-shop-read), which
knows who asks. It follows `support/ucp-support/catalog.ts`.

1. A search is that of `GET /items`, with the same places at Voyage and the same kept counts. It may name several
   categories, tells 20 items at most, and keeps no event. An item without a page or a price is left out, and then
   the total is too.
2. Prices are whole numbers of a currency's smallest unit. Listings in one currency are told: the one that was
   asked for if there are any, or else the one most listings are in. A price the currency cannot express is not
   told, and a warning says that some were left out.
3. A bound is applied only in the currency of the listings that are told, and a warning says when it was not. A
   search is held to it by the index, and one item by its listings.
4. `agents/currencies.json` holds the currencies the TypeScript API knows with their decimals. After an update of Node
   run `support/ucp-support/native-currencies.test.ts` with `--update=all`. In CI a difference fails.
5. A link or a picture is told only where it is at the origin the caller used, over HTTPS, or at one of
   `CATALOG_ASSET_PUBLIC_BASE_URL` and `MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL`.
6. A checkout an agent begins asks for one Listing: whose card it is of and how many there still are. It has to be active,
   with a price, and its seller active and selling.
7. `agents/tools.rs` holds what the host's mount
   [`agent-tools`](../../../../../../deployables/platform-api/native/README.md#what-agents-find) offers of this context at
   `/mcp`: the search, an item and a feed of products for everybody, and for operators a job of Google Shopping, its
   rows, and three syncs that only look at what they would send.

## Who may do what

1. The reads of items, sets, listings, sellers and categories are open, but for seller details. For an
   open one no credential is looked at, except for `/items`: whose session it is decides whether the
   search is kept, and a credential that cannot be looked up is 500.
2. Seller details are about the signed-in caller's own account. They need `listings.view`, with
   `offers.view` for the offers and `listings.manage` for the stock, and are 403 without either.
   Anyone signed in is told 404 of a missing item before that.
3. The two lists, and every change of an alert, need `accounts.view` and are of the session's account.
4. All under `/google-shopping` needs `google-shopping.manage` and is of every seller.
5. A guest needs no credential, and a name in `X-Discovery-Anonymous-Product-Alert-Id`: `anon_` and
   something after it. `anon_` alone names nobody. Requests from one address are limited to 30 in ten minutes,
   unless the policy of rate limits says otherwise. The address is the first one of `X-Forwarded-For`, or
   that of `CF-Connecting-IP` or `X-Real-IP`. Each process counts for itself.

## What a change stores

1. An alert is a stream, `discovery.product-alert-{id}`, and each change of it is one event. What is
   already so stores nothing. The page of an alert follows from its events, and an alert can be changed
   once its page is there.
2. An alert that is set with an `attemptId` has an id made of the account, the attempt and what was asked
   for. Sent again, to either host, it is answered with the alert that is there, as it is by then.
3. The options, the product and its words are the Catalog's, held to what the request names. The words
   of a request are not kept.
4. What a guest asks for is a row that is kept for 30 days. Asked for again, the same row is kept for 30
   days more. One guest has at most 20 that wait. The saves of one guest wait for each other in both APIs,
   under one advisory lock and for two seconds at most.
5. The account a guest signs in to claims that row. It then names the account and a new alert, and the
   alert is set after it. When that does not happen, the row stays claimed, and the same account asking
   again, at either host, sets the alert under the same name or finds it set. What the Catalog no longer
   has is refused before, and the guest keeps the row.
6. A job of Google Shopping is a row, with its first event and a notice to whoever follows it, in one
   transaction. A worker does the rest. Maintenance adds a job only when something is due.

## Database access

The host reads `DATABASE_URL_DISCOVERY`, besides what every context needs. In it its login needs
`SELECT` on:

1. `discovery_item_detail_pages`, `discovery_item_detail_product_contents`,
   `discovery_item_detail_sell_list_lines`, `discovery_slug_redirects` and `discovery_categories`.
2. `discovery_market_listings`, `discovery_market_accounts`, `discovery_market_account_reviews`,
   `discovery_market_supply_items`, `discovery_market_supply_locations`,
   `discovery_market_supply_holds`, `discovery_offer_demand_matches` and
   `discovery_buyer_offer_standing`.
3. `discovery_google_shopping_feed_rows`, `discovery_google_shopping_sync_jobs`, `discovery_google_shopping_sync_job_events`,
   `discovery_search_catalog_reference_records`, `discovery_search_items`,
   `discovery_saved_list_picker`, `discovery_product_alert_pages` and
   `discovery_search_item_identity_terms`.
4. `discovery_search_catalog_blueprint_dimensions`, `discovery_search_catalog_dimensions`,
   `discovery_search_catalog_dimension_options` and `platform_policy_documents`.
5. `event_projection_blocked_streams`, `event_projection_poison_events`,
   `event_projection_recovery_markers` and `event_subscription_checkpoints`.

To make changes, and to keep that somebody searched, it needs besides:

1. `SELECT`, `INSERT` and `UPDATE` on `event_store_streams` and
   `discovery_anonymous_product_alert_intents`.
2. `SELECT` and `INSERT` on `event_store_events` and `discovery_google_shopping_sync_job_events`.
3. `INSERT` on `discovery_google_shopping_sync_jobs`.
4. `USAGE` on the sequence `event_store_events_global_position_seq`.

A search needs the event store's tables and the sequence. Without them it is still answered, and that it
was made is lost without a word in the log.

The item page's statements name five reader views that no environment has. `item_page_relations.sql`
gives each statement what those views stand for, and a test holds it to the views' own text.
`similar_items_relation.sql` does the same for the statements behind items like another.

## What it refuses and what it keeps

1. A seller's reviews come 1 to 100 at a time, 10 unless asked, and a number out of range is held
   within it. One that is not whole is 400 `invalid_query`, but only where there is such a seller.
2. A sitemap page of 2^63 rows or more is 400 `invalid_request`, as one that is no number is. The
   parity spec pins where these statuses are not the TypeScript route's.
3. A category without items is not told of. An alert keeps the options that name both halves.
4. A database that fails and a row that cannot be read are 500.
5. A read that names the writes it must see waits for the projections in `routes.rs`, which are all
   Discovery's. The TypeScript API waits for the same ones, unless
   `Chase-Sets-Read-Target-Context` names another context: then it waits for that context's.
6. The words that stand for others are the policy `discovery.query-vocabulary`, read for each request
   that needs them. One in force that cannot be read is 500. The TypeScript API may keep the policy
   for a second, and keeps its last one while the database cannot be asked.
7. Items like another are compared by the meaning stored of them where `DISCOVERY_SEARCH_EMBEDDINGS`
   is `enabled`, which the chart passes on, and by their category where that finds none or the setting
   is anything else or unset. No provider is asked for them. The TypeScript API takes any value as `enabled`
   but `disabled`, `off`, `false`, `0` and `kill`, and an unset one too. It needs a provider's key
   besides: with the key taken away and the setting still `enabled`, it compares by category and this by the
   meaning that is still stored. A failure to read the item or its
   category is 500, and only a found answer may be kept.
8. What a search would put in a cart is told without reading prices, so a price nobody can read does
   not fail it. A condition nobody can read is 500.
9. A 200 of items like another or of printings is `public, max-age=60, stale-while-revalidate=300`.
   Every other answer has the host's own `Cache-Control`.
10. A window of days that ends before the year 1 is 400 `validation_failed` "Invalid time value", and a
    search with a NUL is 400 too, before either API reads anything. Of a request with both, this one
    names the search and the TypeScript API the window.
11. A change says what is wrong with it as 400 `validation_failed`, and one of an alert that another change
    came before as 409 `conflict`. A value that can be no text or no number is 500, and so is a request to
    Google Shopping that is `null`.

## Proof

`deployables/platform-api/__tests__/native-discovery-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer, and then everything stored. It also makes changes at
once at both hosts, and kills this one before a change is stored and as it is. A server on the same machine
stands in for Voyage, and answers late, wrongly or not at all. It is run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own.
