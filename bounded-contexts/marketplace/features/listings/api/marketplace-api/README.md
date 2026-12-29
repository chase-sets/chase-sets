# Marketplace API

Twenty-four reads of a seller's listings, of what a product is offered for, of the offers buyers make,
of how a seller does, of the stock not listed yet and of the policy of evidence, under
`/api/marketplace`, for the [native platform
API](../../../../../../deployables/platform-api/native/README.md). The TypeScript routes stay, and
answer until `PLATFORM_API_NATIVE_CONTEXTS` names `marketplace`. Both read the same tables, so requests
may be split between them. Nothing here writes or asks another service.

| Route | Handler |
| --- | --- |
| `GET /account/listings` | `listings.rs` |
| `GET /account/listings/fee-lock-report` | `listings.rs` |
| `GET /account/listings/target-prices` | `targets.rs` |
| `GET /account/listings/{id}` | `listings.rs`, `evidence.rs` |
| `GET /account/listings/{id}/evidence-coverage` | `evidence.rs` |
| `GET /account/listings/{id}/fee-history` | `fees.rs` |
| `GET /account/listings/batch/{batchId}` | `batches.rs` |
| `GET /account/listing-inventory` | `supply.rs` |
| `GET /account/supply-locations/exists` | `supply.rs` |
| `GET /account/listing-availability` | `account.rs` |
| `GET /account/order-capacity` | `account.rs` |
| `GET /account/offers/submitted` | `offers.rs` |
| `GET /account/offers/submitted/{id}` | `offers.rs` |
| `GET /account/offers/public/{id}` | `offers.rs` |
| `GET /account/offers/matches` | `offers.rs` |
| `GET /account/offers/matches/{id}` | `offers.rs` |
| `GET /products/{productId}/market-summary` | `public.rs` |
| `GET /products/{productId}/listings` | `public.rs` |
| `GET /account/seller-metrics` | `metrics.rs` |
| `GET /accounts/{accountId}/behavioral-metrics-chips` | `metrics.rs` |
| `GET /account/unlisted-stock` | `unlisted.rs` |
| `GET /account/unlisted-stock/items` | `unlisted.rs` |
| `GET /listing-evidence-policy` | `evidence_policy.rs` |
| `GET /listing-evidence-policy/selectors` | `evidence_policy.rs` |

The host relays every other request under `/api/marketplace`. `LEFT` in `incumbent_tests.rs` names the
context's reads among them:

1. A listing's photo as a JPEG, which comes from the file store.
2. What a seller would be paid for an offer, and what waits at the seller's desk, which ask other contexts.
3. What became of an attempt, which is read as the writes wrote it, and goes with them.
4. Offer policies, what offers are paid with, reviews, and the policy of how many drafts and photos a
   listing may have.

A read the TypeScript gains fails that test until it is added here or there.

## Who may read what

1. The reads of listings and stock under `/account` need `listings.view` and tell only of the session's
   account. Another account's listing is not found.
2. Anyone may read what a product is offered for. `public.rs` names every member of those answers, and
   copies what is stored as JSON by name and by kind, so nothing else of a listing leaves with them. Only
   active listings with stock left are told and counted, and none of a seller who is away or whose account
   is not active.
3. The addresses of photos in both lists are made from the key a picture is stored under. A picture
   whose key is not the listing's own is left out.
4. The reads of offers need `offers.view`, and those of matches `listings.view` too, because a match tells
   of the seller's own listing or stock. A buyer's own offers are told to that buyer alone, and matches
   only to a seller who could fill them. `/account/offers/public/{id}` tells anyone who may read offers
   of one that is open and whose buyer takes offers up now.
5. Where an offer is sent to is told by none of these, and is not read from the database.
6. A seller's own counts and rates need `listings.view`. A buyer is told no count and no rate, only whether
   a rate is good, and only while the policy in force allows it. The chip for shipping on time is told of
   a seller who has dispatched as many shipments as the policy asks for, and the two others of one with as
   many orders.
7. The policy of evidence, with each of its documents and what its rules can name, is told to operators alone,
   who have `listing-evidence-policy.view`.

A rule is not written twice: what evidence a policy asks for and which photo fills a slot are
`inventory-supply-runner`'s, an edit of photos is `listing-runner`'s, the fingerprint of an attempt is
`listing-command-runner`'s and the address of a photo is `native-public-gallery`'s. Which offers a seller
could fill, and how each is told, are `offer-runner`'s. How a seller's orders are counted, and the policy of
it, are `seller-metrics-runner`'s.

## Settings

1. `MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL`: where photos are served from. The TypeScript API falls
   back to its own port on a developer's machine, and this host does not.
2. `MARKETPLACE_LISTING_PHOTO_STORAGE_KIND` and `DEPLOYMENT_ENVIRONMENT`: photos kept in files are
   served from this machine only where the environment is `dev` or `local`, by name.
3. `CATALOG_ASSET_PUBLIC_BASE_URL` and `CHASE_SETS_RUNTIME_PROFILE`: in production without a storage
   kind, photos are served from where Catalog's pictures are, unless the profile is `landing`.

Without an address, or with one that is not a hosted name over https, a product's listings are answered
without photos, and a seller's with the addresses they were stored with.

## Database access

The host reads `DATABASE_URL_MARKETPLACE`, besides what every context needs. Its login needs `SELECT`
there on:

1. `marketplace_listing_pages`, `marketplace_account_pages`,
   `marketplace_seller_listing_availability_pages` and `marketplace_seller_order_capacity_pages`.
2. `marketplace_supply_items`, `marketplace_supply_holds`, `marketplace_supply_locations`,
   `marketplace_unlisted_stock_reviews` and `marketplace_unlisted_stock_review_items`.
3. `marketplace_catalog_items`, `marketplace_catalog_item_pictures`, `marketplace_catalog_blueprints`,
   `marketplace_catalog_categories`, `marketplace_catalog_dimensions` and
   `marketplace_catalog_dimension_options`.
4. `marketplace_offer_pages`, `marketplace_offer_seller_declines`,
   `marketplace_buyer_offer_policy_pages`, `marketplace_buyer_offer_policy_memberships` and
   `marketplace_managed_offer_audit`.
5. `marketplace_seller_metrics_summary_pages`, `marketplace_seller_metrics_order_sources`,
   `marketplace_seller_metrics_shipment_sources` and `marketplace_seller_metrics_support_request_sources`.
6. `platform_policy_documents` and `platform_policy_document_history`.
7. `event_projection_blocked_streams`, `event_projection_group_generations`,
   `event_projection_group_revisions`, `event_projection_poison_events`,
   `event_projection_recovery_markers`, `event_store_events`, `event_store_streams`,
   `event_subscription_applications` and `event_subscription_checkpoints`.

## What it refuses and what it keeps

1. A list has 1 to 250 rows, 50 unless asked, and the fee lock report 1 to 500, 100 unless asked. A
   whole number out of range is held within it, and any other is 400 `invalid_query`. So is a limit of 2^53
   or more, which the TypeScript route holds within the range. The list of unlisted stock has 1 to 200 rows
   and refuses any other limit with 400 `invalid-request`, as the TypeScript route does.
2. A listing is folded from its events. A gap, or an event no command writes, is 500. The target prices
   are then refused as a whole, 409, and a batch is told as `ambiguous`.
3. `now` of the evidence coverage is a date and a time to the second with its offset. Any other form is
   400 `invalid_query`. So are a year before 1000 and a fraction of more than nine digits, which the
   TypeScript route takes.
4. The evidence policy is read for each request. The TypeScript API keeps one for up to a second, and
   the last one while the database fails. One that is not in the form every command stores, such as with
   its rules out of order, is 500 here, where the TypeScript API puts it in order, and one such document
   is 500 for the operators' list of them all. So is a policy of a
   seller's metrics with a number stored as text, which the TypeScript API takes for the number.
5. A batch of which one target's events cannot be read is ambiguous for that target, whoever stored them.
6. Target prices are asked for as JSON of at most 512,000 characters. One nested deeper than the reader
   goes, or with half a surrogate pair, is 400 like any other the TypeScript route refuses.
7. A database that fails and a row that cannot be read are 500 and say no reason. The parity spec pins
   where these statuses are not the TypeScript route's. An entry of a listing's stored photos that is no
   photo is left out, and so is an entry of a photo's pictures that is no picture. The rest of the
   listing is told.
8. A read that names the writes it must see waits for the projections in `routes.rs`, which are all
   Marketplace's. So does the TypeScript API when `Chase-Sets-Read-Target-Context` names `marketplace`, as
   the apps do. Where a rule of ours waits for all of them, it waits for another context's when that is
   named, and for those of every context under this prefix when none is.

## Proof

`deployables/platform-api/__tests__/native-marketplace-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer. It is run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own.
