# Discovery API

Ten reads of items, listings, sellers and categories, and of an account's own lists, under
`/api/marketplace`, for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `discovery`. Both read the same
tables, so requests may be split between them. Nothing here writes or asks another service.

| Route                                 | Handler         |
| ------------------------------------- | --------------- |
| `GET /listings/{slug}`                | `market.rs`     |
| `GET /accounts/{slug}`                | `market.rs`     |
| `GET /sitemap-entity-counts`          | `market.rs`     |
| `GET /sitemap-entities/{kind}/{page}` | `market.rs`     |
| `GET /categories`                     | `categories.rs` |
| `GET /categories/{slug}`              | `categories.rs` |
| `GET /items/{id}`                     | `items.rs`      |
| `GET /items/{id}/seller-overlay`      | `items.rs`      |
| `GET /account/saved-lists/recent`     | `account.rs`    |
| `GET /account/product-alerts`         | `account.rs`    |

The read models are crates of their own, beside the TypeScript they follow. This one runs their
statements and gives them their rows. The host relays every other request under `/api/marketplace`:
all writes, the seven other contexts that share the prefix, and these reads of Discovery.

1. `/items`, `/items/{id}/similar` and `/sets/{slug}` search, and may ask the retrieval provider.
2. `/items/suggest`, `/items/bulk-cart-preview` and `/items/card-variants` are relayed by name,
   because `/items/{id}` would take them.
3. Everything under `/google-shopping` is for operators and goes with its sync jobs.

## Who may read what

1. The first seven are open. No credential is looked at.
2. Seller details are about the signed-in caller's own account. They need `listings.view`, with
   `offers.view` for the offers and `listings.manage` for the stock, and are 403 without either.
   Anyone signed in is told 404 of a missing item before that.
3. The two lists need `accounts.view` and are the session's account's.

## Database access

The host reads `DATABASE_URL_DISCOVERY`, besides what every context needs. In it its login needs
`SELECT` on:

1. `discovery_item_detail_pages`, `discovery_item_detail_product_contents`,
   `discovery_item_detail_sell_list_lines`, `discovery_slug_redirects` and `discovery_categories`.
2. `discovery_market_listings`, `discovery_market_accounts`, `discovery_market_account_reviews`,
   `discovery_market_supply_items`, `discovery_market_supply_locations`,
   `discovery_market_supply_holds`, `discovery_offer_demand_matches` and
   `discovery_buyer_offer_standing`.
3. `discovery_google_shopping_feed_rows`, `discovery_search_catalog_reference_records`,
   `discovery_search_items`, `discovery_saved_list_picker` and `discovery_product_alert_pages`.
4. `event_projection_blocked_streams`, `event_projection_poison_events`,
   `event_projection_recovery_markers` and `event_subscription_checkpoints`.

The item page's statements name five reader views that no environment has. `item_page_relations.sql`
gives each statement what those views stand for, and a test holds it to the views' own text.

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

## Proof

`deployables/platform-api/__tests__/native-discovery-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer. It is run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own.
