# Seller Order Capacity

Seller Order Capacity is Marketplace's account-level setting for the maximum number of Open Orders a seller account will accept at once (the Order Capacity term).

## Model

- The setting is scoped by account id and is event-sourced on a Marketplace-owned stream (`marketplace.seller-order-capacity-{accountId}`).
- State is `{ accountId, maxOpenOrders }`. `maxOpenOrders: null` means unlimited -- the default, and no stream exists until a seller sets a cap for the first time.
- `SetSellerOrderCapacity` requires `maxOpenOrders` to be a whole number of at least 1. Re-setting the same value is a no-op (idempotent double-submit protection); changing the value emits a fresh `.set` fact.
- `ClearSellerOrderCapacity` returns the account to unlimited. Clearing while already unlimited is a no-op.

## Invariants

1. This setting gates NEW order intake only -- it never affects in-flight orders, payments, fulfillment, refunds, or the account's buying ability.
2. An accepted Offer is a binding sale, so Ordering always creates its order, even over the cap. That order counts as open like any other. The cap is checked before the acceptance commits instead: Marketplace asks Ordering for a place and refuses with `seller_order_capacity_reached` when there is none, so nothing is sold.
3. Ordering refuses new cart checkouts for a seller whose open orders have reached the cap, or passed it.
4. Sellers read and change their cap on the listings page. The number of open orders shown there leaves out places held for acceptances still in progress, so a refusal can come just before the page shows the cap reached.

## Accepting An Offer

Marketplace declares the Offer Order Admission port (`features/offers/domain/order-admission.ts`) and the API host binds Ordering's implementation.

- `acceptOffer` asks as its last step before the commit, with a new attempt id each time. Ordering holds the place for 15 minutes, and creating the order uses it up.
- Offers of one acceptance batch that become one order take one place, and so do repeated attempts at the same Offer.
- A batch is accepted one Offer per call, and Ordering creates its orders only once all of them are accepted. The first call names the batch's Offers (`acceptanceBatchOffers`, up to 100), and Ordering holds places for all of them or refuses before anything is accepted.
- Once a batch has a place, Ordering never refuses the rest of it, even when its places have expired. Otherwise the Offers already accepted would have no order. The seller can pass the cap by at most the batch's other orders. This lasts until the batch's places are deleted, 30 days after they expire: an Offer accepted later counts as a new batch and can be refused.
- When the commit is refused, Marketplace gives the place back. After a crash or an answer it cannot trust it does nothing: the order uses the place, or the place expires.
- A refusal carries `limit`, `openOrders` (open orders plus held places), `needed` and `fits`.
- The same call claims the units the Offer takes from its Listing, for every seller. It refuses with `listing_quantity_reached` (`listingId`, `needed`, `left`) when other sales still in progress have taken them. Only the Listing the Offer is accepted on counts. The claim follows the same rules as the place: 15 minutes, given back when the commit is refused, and a begun batch is never refused.
- A host that does not bind the port, or has no Ordering database, refuses with `offer_order_admission_unavailable` instead of accepting unchecked.
- An agent gets the reason, the cap and the places taken as text. Its idempotency key keeps that answer, so it has to call again with a new key.
- The cap can still be passed: when an order is created more than 15 minutes after its Offer was accepted, when a begun batch completes, or when the seller lowers the cap.

## Cross-Context Facts

Marketplace publishes:

- `marketplace.seller-order-capacity.set`
- `marketplace.seller-order-capacity.cleared`

Ordering owns Open Order truth (counting orders that are neither cancelled nor dispatched) and enforcement -- computing the At Capacity signal, excluding at-capacity sellers' supply from new commitments, and refusing new cart orders once a seller is at capacity.
