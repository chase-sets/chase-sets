# Marketplace API

Thirteen reads of a seller's listings and of what a product is offered for, under `/api/marketplace`,
for the [native platform API](../../../../../../deployables/platform-api/native/README.md). The
TypeScript routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `marketplace`. Both read
the same tables, so requests may be split between them. Nothing here writes or asks another service.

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
| `GET /products/{productId}/market-summary` | `public.rs` |
| `GET /products/{productId}/listings` | `public.rs` |

The host relays every other request under `/api/marketplace`. `LEFT` in `incumbent_tests.rs` names the
context's reads among them: a listing's photo as a JPEG, which comes from the file store, and those of
offers, reviews, policies, metrics and the seller's desk. A read the TypeScript gains fails that test
until it is added here or there.

## Who may read what

1. The reads under `/account` need `listings.view` and tell only of the session's account. Another
   account's listing is not found.
2. Anyone may read what a product is offered for. `public.rs` names every member of those answers, and
   copies what is stored as JSON by name and by kind, so nothing else of a listing leaves with them. Only
   active listings with stock left are told and counted, and none of a seller who is away or whose account
   is not active.
3. The addresses of photos in both lists are made from the key a picture is stored under. A picture
   whose key is not the listing's own is left out.

A rule is not written twice: what evidence a policy asks for and which photo fills a slot are
`inventory-supply-runner`'s, an edit of photos is `listing-runner`'s, the fingerprint of an attempt is
`listing-command-runner`'s and the address of a photo is `native-public-gallery`'s.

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
2. `marketplace_supply_items`, `marketplace_supply_holds` and `marketplace_supply_locations`.
3. `marketplace_catalog_items` and `marketplace_catalog_item_pictures`.
4. `platform_policy_documents` and `platform_policy_document_history`.
5. `event_projection_blocked_streams`, `event_projection_group_generations`,
   `event_projection_group_revisions`, `event_projection_poison_events`,
   `event_projection_recovery_markers`, `event_store_events`, `event_subscription_applications` and
   `event_subscription_checkpoints`.

## What it refuses and what it keeps

1. A list has 1 to 250 rows, 50 unless asked, and the fee lock report 1 to 500, 100 unless asked. A
   whole number out of range is held within it, and any other is 400 `invalid_query`. So is a limit of
   2^53 or more, which the TypeScript route holds within the range.
2. A listing is folded from its events. A gap, or an event no command writes, is 500. The target prices
   are then refused as a whole, 409, and a batch is told as `ambiguous`.
3. `now` of the evidence coverage is a date and a time to the second with its offset. Any other form is
   400 `invalid_query`. So are a year before 1000 and a fraction of more than nine digits, which the
   TypeScript route takes.
4. The evidence policy is read for each request. The TypeScript API keeps one for up to a second, and
   the last one while the database fails. One that is not in the form every command stores, such as with
   its rules out of order, is 500 here, where the TypeScript API puts it in order.
5. A batch of which one target's events cannot be read is ambiguous for that target, whoever stored them.
6. Target prices are asked for as JSON of at most 512,000 characters. One nested deeper than the reader
   goes, or with half a surrogate pair, is 400 like any other the TypeScript route refuses.
7. A database that fails and a row that cannot be read are 500 and say no reason. The parity spec pins
   where these statuses are not the TypeScript route's. An entry of a listing's stored photos that is no
   photo is left out. So is an entry of a photo's pictures that is no picture, wherever pictures are
   given the addresses they are served from. The rest of the listing is told.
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
