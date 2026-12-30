# Discovery API

Twenty reads of items, sets, listings, sellers and categories, of an account's own lists, and of
what goes to Google Shopping, under `/api/marketplace`, for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `discovery`. Both read the same
tables, so requests may be split between them. Nothing here writes or asks another service.

| Route                                       | Handler         |
| ------------------------------------------- | --------------- |
| `GET /listings/{slug}`                      | `market.rs`     |
| `GET /accounts/{slug}`                      | `market.rs`     |
| `GET /sitemap-entity-counts`                | `market.rs`     |
| `GET /sitemap-entities/{kind}/{page}`       | `market.rs`     |
| `GET /categories`                           | `categories.rs` |
| `GET /categories/{slug}`                    | `categories.rs` |
| `GET /sets/{slug}`                          | `search.rs`     |
| `GET /items/suggest`                        | `search.rs`     |
| `GET /items/bulk-cart-preview`              | `search.rs`     |
| `GET /items/card-variants`                  | `printings.rs`  |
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

The read models are crates of their own, beside the TypeScript they follow. This one runs their
statements and gives them their rows. The host relays every other request under `/api/marketplace`:
all writes, the seven other contexts that share the prefix, and these reads of Discovery.

1. `/items` records each search, and may ask the retrieval provider what its words mean. Before
   this host serves it, it has to share the filter counts between requests as the TypeScript API does: one
   count at a time for the same filters, fresh for a minute and answered for up to ten while the next one
   is counted. The items of a page are always read anew.
2. `/google-shopping/sync-jobs/{jobId}/events`, a [stream](../../../../../../deployables/platform-api/native/README.md#streams), unless the host is told where
   streams are counted (`PLATFORM_CONTROL_DATABASE_URL`).
3. `/items/suggest` while `DISCOVERY_SUGGESTION_READER_ORIGIN` is set. The TypeScript API then asks
   the reader at that address.

## Who may read what

1. All but seller details and the two lists are open. No credential is looked at.
2. Seller details are about the signed-in caller's own account. They need `listings.view`, with
   `offers.view` for the offers and `listings.manage` for the stock, and are 403 without either.
   Anyone signed in is told 404 of a missing item before that.
3. The two lists need `accounts.view` and are the session's account's.
4. The four reads under `/google-shopping` need `google-shopping.manage` and are of every seller.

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
   `discovery_saved_list_picker` and `discovery_product_alert_pages`.
4. `discovery_search_catalog_blueprint_dimensions`, `discovery_search_catalog_dimensions`,
   `discovery_search_catalog_dimension_options` and `platform_policy_documents`.
5. `event_projection_blocked_streams`, `event_projection_poison_events`,
   `event_projection_recovery_markers` and `event_subscription_checkpoints`.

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
   is anything else or unset. No provider is asked. The TypeScript API takes any value as `enabled`
   but `disabled`, `off`, `false`, `0` and `kill`, and an unset one too. It needs a provider's key
   besides, which this host does not have: with the key taken away and the setting still `enabled`, it
   compares by category and this by the meaning that is still stored. A failure to read the item or its
   category is 500, and only a found answer may be kept.
8. What a search would put in a cart is told without reading prices, so a price nobody can read does
   not fail it. A condition nobody can read is 500.
9. A 200 of items like another or of printings is `public, max-age=60, stale-while-revalidate=300`.
   Every other answer has the host's own `Cache-Control`.
10. A window of days that ends before the year 1 is 400 `validation_failed` "Invalid time value", and a
    search with a NUL is 400 too, before either API reads anything. Of a request with both, this one
    names the search and the TypeScript API the window.

## Proof

`deployables/platform-api/__tests__/native-discovery-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer. It is run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own.
