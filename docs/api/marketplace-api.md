# Headless Marketplace API

The headless marketplace API is the REST surface used by `marketplace-web` and external clients. Most account commerce, order, payment, fulfillment, and review flows are mounted at `/api/marketplace`. Identity, inventory, notifications, and settlement keep their canonical context-owned base paths (`/api/identity`, `/api/inventory`, `/api/notifications`, and `/api/settlement`) because those contexts already own the behavior and route clients.

Every account can participate on both sides of the marketplace. API names should use account language for identity, setup, inventory, listings, wallet, and settings; buyer/seller language is reserved for transaction roles and role-specific projections such as purchases, sales, buyer-paid refunds, seller net, and account-confirmed sales fee snapshots. Selling enablement such as terms acceptance, payout readiness, tax setup, or provider onboarding is an account capability, not a separate seller account identity.

The canonical machine-readable contract is [`marketplace.openapi.json`](./marketplace.openapi.json). This OpenAPI document is hand-authored and must be updated with every route-contract change. Keep endpoint coverage in the OpenAPI contract and generated route manifests rather than maintaining a separate manual parity matrix.

## Authentication

Clients authenticate with a session token, sent as the browser session cookie or as a bearer token:

```http
Cookie: chase_sets_session=...
Authorization: Bearer ...
```

An access token that an account granted to a linked agent (`ucp_at_...`) is accepted as a bearer token too, within the scopes it was granted. It acts only for the account and person that linked it, whatever their role. No endpoint accepts an Identity API key (`key_...`) for signing in yet.

Account-scoped endpoints resolve tenant, user, account, and permissions from the authenticated actor. Do not send `accountId` as an authority field in request bodies; bodies may include account IDs only when the owning business action explicitly models another participant.

## Headers

- `traceparent`: optional W3C trace context propagated into request telemetry and stored event trace metadata.
- `tracestate`: optional W3C vendor trace state.
- `Chase-Sets-Read-After-Write`: short-lived source-context commit receipt used on read-model-backed `GET` and `HEAD` requests after a client follows a write redirect.
- `Chase-Sets-Read-Target-Context`: server-set target context hint used by platform request clients on shared API mount paths.

## Browser Query Metadata

- `afterWrite`: short-lived browser-route query token encoded from `Chase-Sets-Commit-Receipt`.
- `postWriteHandoff`: optional semantic query metadata paired with `afterWrite`. It describes the expected visible outcome of the successful command, such as `collection-non-empty` for an account-cart add-line handoff. It is not a header and is valid only while the paired `afterWrite` receipt is valid.

`postWriteHandoff` is for browser routes that can otherwise hide a successful command behind a stale `200` empty collection, stale unchanged resource, or `404`. Durable job/status flows should keep returning durable status resources, job snapshots, polling links, or SSE progress instead of being forced into browser handoffs.

## Responses

List endpoints return:

```json
{ "items": [], "total": 0, "count": 0 }
```

Command endpoints return:

```json
{ "id": "resource_id", "version": 1, "status": "accepted" }
```

Write responses may also include consistency headers:

- `Chase-Sets-Consistency: eventual`
- `Chase-Sets-Commit-Position: <global event position>`
- `Chase-Sets-Commit-Receipt: <encoded source-context receipt>` when committed events were recorded
- `Chase-Sets-Commit-Event-Ids: <comma-separated event ids>` when the compact value fits in response headers

Browser routes that redirect to a read-model-backed page after a write carry the source-context receipt as a short-lived `afterWrite` query token. When a normal-looking stale response could hide the command result, the same URL may also carry `postWriteHandoff` query metadata with safe structural fields: `kind`, `expectation`, and optional `surface`. Server-side route fetches must use `@chase-sets/platform-runtime/http` forwarding helpers so the freshness token is sent as `Chase-Sets-Read-After-Write`; request clients on shared API mounts must also pass `readTargetContextName` so `Chase-Sets-Read-Target-Context` is set. `postWriteHandoff` stays on the browser URL for route-local evaluation and must not be forwarded as a new header. Stale auth-only forwarding helpers are retired and should not be reintroduced. Mounted APIs wait for relevant projection checkpoints before loading the read model. Route authors should declare `readFreshnessRoutes` on the owning API mount for post-write read-model routes so the gate waits on exact projection dependencies instead of every projection in the target context. Detail loaders may still use bounded `404` retries as a compatibility fallback. Clients must not treat every `404` as retryable; only a valid, unexpired fresh-write token means the resource may still be waiting for projections.

Routes should use `classifyFreshWriteReadError` from `@chase-sets/http/responses` before deciding whether read-model `404`, `projection_freshness_timeout`, or an opaque bounded gateway/service timeout is temporary. Missing, malformed, far-future, or expired `afterWrite` values are not retryable. Slightly future-dated tokens are accepted within the platform clock-skew allowance so slow redirects and server clock drift do not become false not-found failures. Checkout maps valid fresh-write `404`, `503 projection_freshness_timeout`, and bounded `502`/`503`/`504` checkout-entry transport responses to a temporary checkout preparation state; expired Checkout handoffs use safe buyer-task copy with payment-not-started reassurance instead of generic session-not-found copy. Non-Checkout detail routes should use the same contract with context-owned copy: for example, Marketplace listing detail can show a temporary listing preparation state immediately after publication, while an old listing URL without a valid receipt remains a normal not-found or access response.

Route authors adding `navigateAfterWrite`, `loadAfterWrite`, or lower-level helpers such as `appendFreshWriteToken`, `appendFreshWriteTokenFromSources`, `appendPostWriteHandoff`, `loadFreshlyWrittenResource`, `readPostWriteHandoff`, `readPostWriteHandoffState`, or `evaluatePostWriteHandoff` must also update the owning context's `readAfterWriteRouteInventory` metadata. `pnpm run check:structure` fails when a helper use is missing from the inventory, when a critical route lacks exact `readFreshnessRoutes` dependencies, or when an exception is missing owner, reason, and renewal date.

Use the [Post-Write Consistency Policy](../architecture/post-write-consistency.md) before choosing a mutation strategy. For ordinary `fresh-read` routes, source actions should use `navigateAfterWrite`, destination loaders should use `loadAfterWrite`, and route recovery boundaries should distinguish bounded projection lag from readiness/source blockers. If the stale response risk is semantic rather than only `404`/timeout, also follow [Semantic Post-Write Handoffs](../architecture/semantic-post-write-handoffs.md). Use the [Advanced Read-After-Write Route Author Checklist](../architecture/read-after-write-route-author-checklist.md) for bespoke manifest fields, supported exception statuses, cookie-backed continuation requirements, and local checks that keep shared-mount projection waits narrow and predictable.

Command responses do not imply downstream projections have drained. Clients that need read-your-writes behavior should choose one of the documented strategies: keep response metadata attached and redirect with `afterWrite`, apply optimistic UI with bounded correction, render a command-owned snapshot, or use realtime only as a bounded correction channel with reload/refetch fallback.

Errors use one envelope:

```json
{
  "error": {
    "code": "validation_failed",
    "message": "Price amount is required.",
    "details": [{ "field": "priceAmount", "message": "Required." }]
  }
}
```

Standard error codes are `authentication_required`, `authorization_forbidden`, `validation_failed`, `not_found`, `conflict`, `projection_freshness_timeout`, `provider_failed`, and `internal_error`.

`projection_freshness_timeout` returns HTTP `503` when a read-after-write receipt is fresh but the required projection checkpoints do not catch up before the bounded wait. Clients should retry the read with the same `afterWrite` token while it is still fresh or surface a temporary refresh state. Reloads, back/forward navigation, and delayed navigation may reuse the same token only while it is still valid. Clients must not mint a replacement token after timeout; the original token age is the termination rule that prevents infinite recovery loops. The token must remain limited to commit receipt metadata: observation time, source context names, source global positions, and event ids. Do not add account ids, email addresses, session ids, item details, payment state, or other customer data.

Fee-confirmed listing and offer actions may also return `fee_quote_stale` with a `currentQuote` object. Clients should show the returned quote and retry with its `feeQuoteFingerprint`. Payment creation may return `fee_quote_stale` with `marketplace_checkout_fee` when the confirmed Marketplace Checkout Fee fingerprint is stale.

## Permissions

- Catalog browsing and public reputation reads are anonymous unless a route needs account-specific state.
- Cart, checkout, purchases, and payment checkout recovery use `orders.view` or `orders.manage`.
- Listings use `listings.view` or `listings.manage`.
- Offers use `offers.view` or `offers.manage`; offer match acceptance also requires listing access.
- Inventory intake and stock actions use `inventory.view` or `inventory.manage`.
- Shipment operations for sales use `orders.view` plus listing permissions where enforced by the owning route.
- Payout and wallet workflows use `payouts.view`, `payouts.setup`, `payouts.request`, `payouts.reconcile`, or `payouts.manage`.
- Notification center feed and settings workflows use `accounts.view`.
- Account team, invitations, and API keys use the identity permissions projected into Auth, including `memberships.*` and `security.manage`.

## Critical Workflows

Marketplace item search accepts URL-backed Discovery filters. Dynamic filters use stable Catalog identifiers: `field.<field_id>` for descriptive Field values, `reference.<reference_type_key>` for Reference Records such as Pokemon Trading Card Product Line, Series, and Expansion, and `dimension.<dimension_id>` for Product-defining Options. Repeating the same filter key applies OR within that facet group; different facet groups combine as AND.

Browse to Buy Cart:

1. `GET /api/marketplace/items`
2. `GET /api/marketplace/items/{id}`
3. `GET /api/marketplace/products/{productId}/market-summary`
4. `POST /api/marketplace/account/cart`

The cart, checkout, Sell List, offer and seller listing reads return an item's title and subtitle without its printing. `GET /api/marketplace/items/card-variants?catalogItemIds={id},{id}` returns the `card_variant` of 1 to 250 items; an item that is not a card, or that Discovery does not show, is left out. It is the printing Catalog has now, so do not use it to say what an order was placed for.

`GET /api/marketplace/items/cards/sets?catalogItemIds={id},{id}&title={title}` tells which of the cards a search found is the one a listing's title means. `items` has the language, set name, set codes, size and release year of 1 to 50 public items, with what Catalog does not know left as null; the size is the count printed after a card's number. `title_sets` has the sets whose whole name the title has. The title may be left out.

Buy Cart to checkout:

1. `GET /api/marketplace/account/cart`
2. `POST /api/marketplace/account/checkout-sessions`
3. `POST /api/marketplace/account/checkout-sessions/{sessionId}/shipping-option`
4. `GET /api/marketplace/account/checkout/status`
5. `POST /api/marketplace/account/checkout-sessions/{sessionId}/confirm`
6. `GET /api/marketplace/account/payments/{id}`

An offer's checkout session (`sourceType` `offer-intent`) always ships standard: starting it with another shipping option, or selecting one in step 3 or step 5, is refused.

When the orders already have another active payment, step 5 answers `400 active_payment_exists_for_order_set` and starts no other. The answer does not name that payment. Sending step 5 again with another payment method is refused in the same way while it stays active.

Cancel checkout: before step 5 creates orders, the session owner can `POST /api/marketplace/account/checkout-sessions/{sessionId}/cancel` to release every held item; a repeat answers `already-cancelled` and releases nothing. After orders exist the route answers `409 checkout_session_not_cancellable`, and the holds are released by cancelling the purchase.

Offer Match to Sell List review:

1. `GET /api/marketplace/account/offers/matches`
2. `GET /api/marketplace/account/offers/matches/{id}`
3. `POST /api/marketplace/account/sell-list`
4. `GET /api/marketplace/account/sell-list`
5. `POST /api/marketplace/account/sell-list/{lineId}/remove`

Checkout owns durable Sell List review state for selected offers and product-level Smart Match offer lines. Marketplace owns the Offer and Listing lifecycle; Offer Matches should source selected offers into Checkout Sell List instead of owning the review plan.

Listing publication:

1. `POST /api/inventory/items/listing-stock/ensure`
2. `GET /api/marketplace/account/listing-availability`
3. `POST /api/marketplace/account/listing-availability/disable`
4. `POST /api/marketplace/account/listing-availability/enable`
5. `POST /api/marketplace/account/listings/preview`
6. `POST /api/marketplace/account/listings`
7. `POST /api/marketplace/account/listings/{id}/publish`
8. `GET /api/marketplace/account/listings/fee-lock-report`
9. `GET /api/marketplace/account/listings/{id}/fee-history`

For a graded draft, `POST /api/marketplace/account/listings/{id}/certification-number` accepts `certificationNumber` and an `idempotencyKey` (and an optional `requestHash`). It requires `listings.manage` and validates against the active Listing Evidence Policy. It returns `certification-number-set` with the Listing id and version. Invalid values return `400 listing_certification_number_invalid`; ungraded or previously published Listings refuse the command. Publishing a graded draft without a number returns `409 listing_certification_number_required`. Publishing, accepting an Offer and setting the number return `409 listing_item_details_loading` when a photo rule can't be judged because the item's details are still loading; nothing was stored, so try again in a few minutes. Creating a Listing from graded stock without a number saves the draft without one, except a channel-only Listing, which is refused. A number on the stock that breaks a format refuses the create with `400 listing_certification_number_invalid`. Certification entry is HTTP-only; it has no MCP tool.

Advanced inventory workflows may still call `GET /api/inventory/items` and `GET /api/marketplace/account/listing-inventory` before binding a Listing to a specific existing Inventory Item. `GET /api/inventory/items?search={words}` returns the items where every word appears in the title, subtitle, number, printing or the seller's own SKU. Letter case and accents don't matter; the first 100 characters and 8 different words count.

Counting stock in:

1. `GET /api/inventory/stock-intake/cards?catalogItemIds={id},{id}`
2. `POST /api/inventory/stock-intake/cost-preview`
3. `POST /api/inventory/stock-intake`

The read takes up to 100 Catalog Items and returns every ungraded way to count each one in, such as its conditions, with the `selectedOptions` to send back and the copies already held. `choices` is empty when a card needs more than one choice; create that item with `POST /api/inventory/items`.

The write takes one `storageLocationId`, 1 to 100 `lines` of `catalogItemId`, `selectedOptions` and `quantity`, and optionally one `acquisitionCostAmount` per copy with its `acquisitionCostCurrencyCode`. It requires `inventory.manage` and an `Inventory-Mutation-Attempt` header, like other Inventory writes. Copies are added to stock already held at that location. The request succeeds or fails as a whole: a refused line returns `400 stock_intake_line_refused` with `line.index` and `line.catalogItemId`, and nothing is added. Graded cards are created one at a time so each keeps its certification number. The MCP tools are `inventory.list-intake-cards`, `inventory.preview-stock-cost` and `inventory.add-stock`.

Instead of a cost per copy, the write takes one `cost` for all the lines:

- `{"kind":"actual","totalAmount":"25.00","currencyCode":"USD"}` shares a total between the lines, and the shares add up to it to the cent. It is shared by market value when every line has one, and otherwise, or when market values cannot be read, evenly between all copies. `estimated` also takes a total.
- `{"kind":"market-rate-v2","rateBps":7000,"deductionCents":0}` records 70% of each card's market value as an estimate. Send both numbers. A deduction larger than a card's share makes its estimate zero. The cost of a card without a market value stays unknown.

A new item keeps what its dearest copy cost as its `acquisitionCostAmount`, which repricing floors use. It stays `null` when the share of a total or the estimate is zero. Adding copies to an existing item records their cost on the receipt and leaves the item's own cost as it was, as with a cost per copy. A line whose copies cost more than 9999999999.99 in total is refused.

Send the same `lines` and `cost` to the cost preview first. It adds nothing, needs `inventory.manage`, and returns each line's `marketUnitAmount`, its total and what each copy costs. A `marketUnitAmount` is the current Market Price in US dollars, or `null` when the card has none that is up to date. Send each one back with its line in the write. The write never looks prices up, so the cost recorded is the one that was shown, even when prices have moved since. A rate needs a `marketUnitAmount` on every line, `null` included.

Listing photos are decoded one at a time in each API process. When too many uploads are waiting, creating a Listing with photos, adding or replacing a photo, and downloading a photo as JPEG return `503 listing_photos_busy` with `Retry-After`. Nothing was stored; send the same request again.

An upload that has waited and worked for 40 seconds starts no further photo and returns `503 listing_photos_too_slow`. The Listing is not created or changed, and the photos already stored are removed. Send fewer photos per request.

High-dollar Listing publication can fail with `validation_failed` when Marketplace requires Listing Photo evidence or account trust before activation. Draft creation remains allowed; only buyer-visible publication is blocked until the Listing and account-risk policy clears.

Comparing what each channel leaves a seller:

1. `GET /api/marketplace/account/same-earnings` returns the default rules and the published TCGplayer and eBay fees with the day they were read.
2. `POST /api/marketplace/account/same-earnings/preview` with `reference` and `rules`, as the defaults have them, works out the prices that leave the seller the same on Chase Sets, TCGplayer and eBay. It saves nothing and changes no price. Totals cover the 10,000 dearest Listings at most; `listingsLeftOut` counts the rest.

Putting unlisted stock on sale:

1. `GET /api/marketplace/account/unlisted-stock` returns how many Inventory Items are not for sale and the account's review of them, or `review: null` before the first one.
2. `POST /api/marketplace/account/unlisted-stock` with `{}` starts a review: a worker prices every unlisted item with the seller's own pricing rules, or the market price when they have none. Read the review until `status` is `ready`. Posting again works the prices out again, unless the review is still being priced or listed. Prices the seller set, and items they left out, stay as they are.
3. `GET /api/marketplace/account/unlisted-stock/items?view=ready&limit=50&offset=0` pages through one group of items: `ready`, `needs-price`, `left-out`, `cannot-list`, `listed` or `not-listed`. `limit` is at most 200.
4. `POST /api/marketplace/account/unlisted-stock/prices` sets the seller's own prices, for example `{"revision":4,"prices":[{"inventoryItemId":"inv_1","priceAmount":"4.99"}]}`. Send 1 to 100 items. All of them are saved or none. A null `priceAmount` leaves the item out.
5. `POST /api/marketplace/account/unlisted-stock/confirm` with `{"revision":5}` puts every `ready` item on sale at the prices of that revision. A worker creates and publishes the Listings; read the review until `status` is `completed`. Repeating the confirmation makes no second Listing.

The reads require `listings.view` and the commands `listings.manage`. `revision` comes from the last read. `409 review-changed` means it is out of date, `409 prices-expired` that the prices are more than a day old and need another review, and `409 nothing-ready` that no item has a price. An item that is already for sale, has a draft Listing or has no available stock is not part of a review.

Listing command recovery:

1. With `listings.manage`, post the command to `POST /api/marketplace/account/listings/batch/prepare`. For example, use `{"intent":"bulk-pause-listings","idempotencyKey":"seller_form_attempt_0001","listingId":null,"listingIds":["lst_1","lst_2"],"fields":{}}`. Use `listingId` for a single Listing. For seller settings, send `listingId: null` and `listingIds: []`. Send the command's raw form fields in `fields`. Marketplace computes the request hashes and returns `{"reference":{"batchId":...,"mutationKind":...,"bulk":...}}` without executing the command.
2. Keep the reference before sending the command. Read `GET /api/marketplace/account/listings/batch/{batchId}?family={mutationKind}&bulk={bulk}` with `listings.view` to get the phase, each target's outcome, `retryTargetIds`, and a re-entry hint when the original command can be re-entered. This is a read, not a retry; unavailable or unbound history never grants retry eligibility.
3. For bulk pause or withdraw, post the reference alone to `POST /api/marketplace/account/listings/batch/retry` with `listings.manage`. Marketplace rechecks owner history and sends only targets still eligible. For a single command, use the reference's `batchId` as the command idempotency key. Pass the original reference as `retained` when preparing a re-entered command; changed requests cannot replace the vector.

Agent listing import:

1. `GET /api/inventory/import-batches/sources`
2. `POST /api/inventory/import-batches`
3. `GET /api/inventory/import-batches/{id}`
4. `POST /api/inventory/import-batches/{id}/commit`

The same flow is exposed through native MCP tools: `inventory.list-import-sources`, `inventory.create-import-batch`, `inventory.get-import-batch`, and `inventory.commit-import-batch`. Connectors and agents fetch or parse provider rows; Inventory source profiles decide row semantics and Catalog reference matching.

Sale shipment printing:

1. `GET /api/marketplace/account/sales/shipments`
2. `GET /api/marketplace/account/sales/shipments/packing-slips?shipmentIds=shp_1,shp_2`

Seller fulfillment command center:

1. `GET /api/marketplace/account/sales/shipments/command-center`: the shipments that need the seller now (not cancelled, in a working status or holding a conflict), bucketed as exceptions, ready to dispatch, needs label and needs packing, ordered by the Seller Desk attention policy, each with the title of its first line (`firstItemTitle`, null when it has no line yet), the printing its order keeps for that line (`firstItemCardVariant`, null when it keeps none) and its next action and disclosed actions. Each action's own command decides its legality against the shipment's stored state.

Notification center:

1. `GET /api/notifications/center`
2. `GET /api/notifications/center/unread-count`
3. `POST /api/notifications/center/{deliveryId}/read`
4. `POST /api/notifications/center/read-all`
5. `GET /api/notifications/preferences`
6. `POST /api/notifications/preferences/{key}`

Offer acceptance:

1. `POST /api/marketplace/account/offers/submitted`
2. `GET /api/marketplace/account/offers/matches`
3. `GET /api/marketplace/account/offers/matches/{id}/terms-preview`
4. `POST /api/marketplace/account/offers/matches/{id}/accept`

Marketplace exposes only source-list and direct offer acceptance APIs for offer matches. Durable seller review state belongs to Checkout at `/api/marketplace/account/sell-list`.

## Marketplace Sales Fee Confirmation

Seller-side marketplace sales fees are confirmed before publication or acceptance and then carried as per-unit snapshots. Ordering consumes those snapshots for listing purchases and accepted offers.

Listing preview returns:

```json
{
  "basis_amount": "20.00",
  "marketplace_sales_fee_unit_amount": "1.00",
  "seller_net_unit_amount": "19.00",
  "schedule_id": "cts_default",
  "agreement_id": null,
  "resolved_at": "2026-05-03T18:00:00.000Z",
  "fee_quote_fingerprint": "20.00|1.00|19.00|cts_default|"
}
```

Publish, active price edits, active quantity-cap edits, and offer acceptance must submit the confirmed `feeQuoteFingerprint`. If terms have changed since preview, the API returns:

```json
{
  "error": {
    "code": "fee_quote_stale",
    "message": "Fee quote is stale. Refresh the fee preview before continuing.",
    "currentQuote": {
      "basis_amount": "20.00",
      "marketplace_sales_fee_unit_amount": "2.00",
      "seller_net_unit_amount": "18.00",
      "schedule_id": "cts_default",
      "agreement_id": null,
      "resolved_at": "2026-05-03T18:05:00.000Z",
      "fee_quote_fingerprint": "20.00|2.00|18.00|cts_default|"
    }
  }
}
```

`GET /api/marketplace/account/listings/{id}/fee-history` returns the seller-visible lock history for listing creation, publication, active price edits, and active quantity-cap edits.

`GET /api/marketplace/account/listings/fee-lock-report` returns the seller-visible management report of current per-unit marketplace sales fee locks across the account's listings, including source schedule/agreement ids, resolved time, fee quote fingerprint, locked fee, and seller net.

The full policy and confirmation flow lives in [Marketplace Sales Fee Confirmation](../../bounded-contexts/marketplace/docs/marketplace-sales-fee-confirmation.md).

## Seller Listing Availability

Seller Listing Availability is the legacy name for an account-level Marketplace overlay that pauses new selling commitments without changing individual Listing Status values. `GET /api/marketplace/account/listing-availability` returns the current overlay. `POST /api/marketplace/account/listing-availability/disable` accepts optional `reasonCategory` (`travel`, `audit`, `operations`, or `other`) and optional `availableAgainOn` (`YYYY-MM-DD`) for account-facing context. `POST /api/marketplace/account/listing-availability/enable` restores the account's listings to public availability.

When the overlay is off, Marketplace blocks checkout confirmation and offer acceptance for the account's listings. Discovery hides affected listings from browse, search, item detail market supply, account pages, and sitemap surfaces, while direct listing URLs remain reachable with no buy action. The durable behavior model lives in [Marketplace Seller Listing Availability](../../bounded-contexts/marketplace/docs/seller-listing-availability.md).

## Marketplace Checkout Fee Confirmation

Payments quotes the buyer-side Marketplace Checkout Fee at payment level after wallet or platform credit and after order totals include shipping and sales tax. The percentage applies to the full amount charged, including the fee itself, and we round the fee up to the next cent. `GET /api/marketplace/account/checkout/status` returns the selected `marketplace_checkout_fee`, payment method quotes, and wallet credit amounts before payment.

Payment creation must submit the confirmed `marketplaceCheckoutFeeQuoteFingerprint`. Stale payment quotes return `409 fee_quote_stale` with the current `marketplace_checkout_fee`; clients should show the returned quote and retry with the new fingerprint.

`GET /api/marketplace/account/marketplace-checkout-fee-policy` exposes the active policy version, method adjustments, enabled jurisdictions, and quote audit fields for payment operations. The current fee policy lives in [Payments Marketplace Checkout Fee Policy](../../bounded-contexts/payments/docs/marketplace-checkout-fee-policy.md).

## Adding Funds

A card or US bank debit into an account's Prepaid Balance is a Wallet Funding Payment, separate from order payments. It works only where Settlement's Prepaid Balance setting is on.

1. `GET /api/marketplace/account/wallet-fundings/availability` answers `available: true` with `minimumAmount` and `maximumAmount` (the most one payment can add now, every limit of the account included), or `available: false` with a `reason` code. Offer adding funds only when it is available. It also says the most added money the account may hold (`maximumBalanceAmount`), how much more fits (`balanceRemainingAmount`), the lower limits of a new account and when they end (`newAccount`, or null), and how many hours money added now waits before it can be spent (`spendWaitHours.card` and `spendWaitHours["bank-account"]`). Offer only the `allowedMethods` returned here. Older responses without this field allow cards only.
2. `POST /api/marketplace/account/wallet-fundings` with `requestedAmount`, `currencyCode` `usd` and `paymentMethodCategory` `card` or `bank-account` answers a `fundingId` and a `quote`: `marketplace_checkout_fee_amount` is the fee and `processor_amount` is the total charge. Quote both methods separately before choosing. It starts nothing.
3. The same request with that `fundingId` and the `quoteFingerprint` the person agreed to starts the payment and answers `201`. Sent again it answers `201` with that same payment, even when the fee, the limits, the account or the setting has changed since; the same id for another amount, method, saved instrument or quote is refused as `funding_identity_conflict`. For an id that started nothing, a fee that changed answers `409` with the new `quote`. Starting charges nothing: the person confirms the payment in the processor's own fields. Only a `4xx` answer is a refusal. After any other answer, or before saying that nothing was charged, read `GET /api/marketplace/account/wallet-fundings/{fundingId}`: nothing was started only when it answers `404` or `paymentStarted: false`. A `status` of `quoted` alone does not say that.
4. `POST /api/marketplace/account/wallet-fundings/{fundingId}/check` asks the processor and answers `paymentState`: `ready` or `declined` (can still be paid, with a `confirmation` for the processor's fields), `processing`, `captured`, `closed` (never charged), `unavailable` (not paid, and the account may not add funds now) or `unknown`. Never present `unknown` as unpaid. It creates no payment, so it is safe to repeat. A bank debit in `processing` can take four business days and counts toward every limit. Do not start another. A failed bank payment can have `bankFailedAt` (when it failed) and `bankFailure` (`insufficient-funds`, `account-unavailable` or `debit-refused`). Wait for `closed` before starting again with a new id. A bank retry seen in processing clears both failure fields.
5. `GET /api/settlement/wallet/prepaid-funding-candidates/{fundingId}` answers `404` until the balance in `GET /api/settlement/wallet` includes the money. Say the funds were added only once it is found. Added does not mean spendable: `prepaid_waiting` in the same wallet answer lists each `funding_id` that waits with its `amount` and `available_at`. An empty list means that nothing waits; an answer without the list says nothing about it, so do not show the money as ready to use. `spendable_balance_amount` never includes it.

While the setting is off, availability answers `funding_prepaid_balance_off`, and quotes and new payments are refused with it before the processor is asked for anything. Reads need `orders.view`, writes and the check `orders.manage`, and Settlement's reads `payouts.view`. An agent may read, but it is refused every quote, payment, check and refund with `403 funding_agent_forbidden`: a person does those. Never store or log the `confirmation`.

`GET /api/settlement/wallet/prepaid-funding-candidates` lists every payment the balance holds, in `funding_id` order, up to 100 at a time, with what is left of each and what the wallet can set aside for a refund. Follow `next_cursor` with `after` and the first page's `revision`; `409 prepaid_funding_candidates_changed` means the wallet changed and the read starts again. `refundable_total_amount` is what refunds of all of them could ask for together, which is less than their own `refundable_amount`s added up when the account owes money.

`POST /api/marketplace/account/wallet-fundings/{fundingId}/refunds` with `refundId` (`wfr_` and a ULID you make) and `amount` asks for a refund to the original card or US bank account. Check the `refundBefore` instant on each bank funding in Payments, including older payments outside the latest page. Do not offer bank refunds at or after that instant. For a bank debit, `funding_bank_refund_expired` refuses new refunds 180 days after the confirmed quote, even if the wallet lists unspent money. The processing fee is not refunded. It answers `202` with the `refund` and its `status`: `202` means the request is recorded, not that the refund reached its destination. Send the same `refundId` and `amount` again when the answer was lost: it is the same refund and is never made twice. A `4xx` is a refusal, and the processor was not asked for a refund: `400` with a `code` such as `funding_not_refundable` when the request itself is refused, `409` when the balance could not set the money aside. After any other answer, read what became of it before you ask again under another `refundId`. Read what became of it from that payment's `refunds` in the list above: `active` is still in progress or being checked, `committed` was submitted to the processor, and after `released` or `credited` the money is back in the balance. Only those last two mean it can be spent.

Payout setup:

1. `GET /api/settlement/account-status`
2. `POST /api/settlement/payout-setup/embedded-session`
3. `POST /api/settlement/payout-setup/refresh`
4. `POST /api/settlement/payouts/preview`
5. `POST /api/settlement/payouts`. Send an `Idempotency-Key`: 503 `payout_request_unconfirmed` means that the payout may exist. Send the same key again, or look at the payouts. The list can lag, so a payout that is missing from it may still exist. Do not ask again under a new key until the first outcome is confirmed.

Embedded payout setup and account management:

- `POST /api/settlement/payout-setup/embedded-session` creates a short-lived embedded setup session for the authenticated account.
- `POST /api/settlement/payout-setup/account-management-embedded-session` creates a short-lived embedded account management session for an account with an existing payout account.
- Both routes require `payouts.setup`, return `401 authentication_required` without account context, and return `403 authorization_forbidden` without setup permission.
- `POST /api/settlement/payout-setup/refresh` always refreshes the payout account on record for the authenticated account, and creates one when there is none. An optional `providerReference` can only confirm it: a different one is refused with `400 validation_failed`, and it is ignored when nothing is on record.
- Embedded routes return only `{ "clientSecret", "providerReference", "expiresAt", "components" }`. Clients pass `clientSecret` directly to the embedded provider UI and must not store or log it.
- The launch API exposes no hosted redirect setup or login-link routes; payout setup and account management use embedded provider components only.

After purchase capture, Settlement posts seller item proceeds and shipping allowance credits as pending wallet entries. Pending credits become payout-eligible only after the order has a delivered Fulfillment fact, no active support hold, and the applicable release window has elapsed. The exception is an order refunded in full at the seller's cost: its pending credits are released to cover the refund debit without waiting for those conditions. Standard accounts release at the later of capture plus two days and delivery plus two days. New, unrated, untrusted, high-dollar, or manual-review accounts use delivery plus seven days. Payout preview can return `payout-release-hold-active` when the wallet has pending funds that are still blocked by delivery or risk release policy.
