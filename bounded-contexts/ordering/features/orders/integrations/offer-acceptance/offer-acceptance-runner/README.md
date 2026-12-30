# Ordering offer acceptance reaction runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of either of Ordering's two offer
acceptance reactions, on the shared runner's `run_fenced`, `recover_fenced` and
`retry_fenced`. Both groups are at revision 1, and the native host registers
each off unless a worker selects it.

- `ordering-marketplace-offer-acceptance`, the host's `offer-accept`, reads
  Marketplace into Ordering under the lease
  `projection-group:ordering.ordering-marketplace-offer-acceptance` and the
  checkpoint `ordering-marketplace-offer-acceptance:marketplace:v4`.
- `ordering-unfinished-offer-batch`, the host's `offer-batch-end`, reads
  Checkout into Ordering under the lease
  `projection-group:ordering.ordering-unfinished-offer-batch` and the
  checkpoint `ordering-unfinished-offer-batch:checkout:v1`.

A `marketplace.offer.accepted` fact is kept in
`ordering_offer_acceptance_inputs`, only over an older version of the offer. An
offer in dollars then becomes the orders the incumbent's
`createOrdersFromAcceptedOffer` and `createOrdersFromAcceptedOfferBatch` create:

- An offer outside a batch is ordered at once. A batch is the recorded offers in
  dollars of one seller that name one batch id and one size, and an offer that
  names no size is a batch of one. An id may be used again, for another size or
  another sale. The fact that brings a batch to its size orders it, with the
  batch id as the orders' source. An offer beyond that is ordered alone, as an
  offer outside a batch is, with its offer id as the source.
- An offer the order pages already show an order for is not ordered again,
  whatever its batch (`listOrderedAcceptedOffers`): an order from the offer or
  its batch id, of the same buyer and seller, with a line on its listing whose
  evidence snapshot was made at the same moment as the offer's. The others of
  its batch are still ordered together. An offer without that moment is never
  taken for ordered.
- A `checkout.sell-list.checkout-confirmed` fact ends the seller's batches of
  each id its line outcomes name as unfinished. `offer-batch-end` records in
  `ordering_ended_offer_batches`, under `<seller account>/<batch id>`, how many
  offers the sale accepted, leaving out those Ordering holds in another
  currency. It then orders each batch of that id that holds that many and was
  not whole. It leaves everything as it is when a whole batch holds an offer of
  the sale, or when the id has ended before for that seller.
- Both groups take the transaction lock of the batch id
  (`lockAcceptedOfferBatch`) before they read its rows, as the incumbents do, so
  either group may run on either host. The target transaction runs under READ
  COMMITTED, so a fact that waited for the lock reads what the other committed.
  A batch fact reads the ended batch's count (`findEndedOfferBatchSize`) after
  the rows. A count smaller than the batch's size takes its place, so whichever
  of the end and the last acceptance comes last orders the batch.
- The listing, its item at the version the seller accepted against and that
  item's holds have to be here first. While they are not, a fact less than
  fifteen minutes old holds the whole group, as it does the incumbent's, and an
  older one quarantines its offer, or the sale that ended its batch. In a batch
  one overdue offer fails at once.
- Every offer is checked and priced before anything is claimed: the committed
  listing, the buyer's purchase limits, and the fee the seller accepted, which
  has to be the one its terms give.
- A committed listing is already sold, so neither its status nor its seller's
  counts, nor the quantity it still offers, nor the stock Ordering sees. The
  order is created, and Inventory decides when it asks for its units. A listing
  without fee terms, not in dollars, or whose inputs never came, is refused with
  the incumbent's message, which names the listing and why
  (`explainUnavailableCommittedListing`).
- Offers then group by buyer and address, and each group by seller and origin.
  Inventory cancels a whole order when it cannot reserve one of its lines, so an
  offer of a batch whose stock looks gone gets an order of its own. The batch
  counts each item's stock down in its own order, from what the item's first
  offer found, and an offer that finds too little takes nothing.
- The units a group's offers claimed when they were accepted, in
  `ordering_listing_quantity_claims`, end with their orders, which claim the
  same units for fifteen minutes (`moveOfferListingQuantitiesToOrders`). They
  are found by offer, so the claims of the batch's other groups stay. Nothing is
  checked and no listing is locked.
- Each order claims a place under its seller's Order Capacity, over their cap
  too (`mayExceedCap`): an accepted offer is a binding sale. The claims count
  for the carts beside them, which the incumbent refuses at the cap.
- Each order appends `ordering.order.created` and
  `ordering.order.line-item-amounts-published` at the start of its own stream,
  with the fact's tenant, audit and trace. A claim that reaches a seller's cap
  appends their `ordering.seller-capacity.reached`, and one beyond it no more.
  The places Marketplace reserved for the source in
  `ordering_offer_order_admissions` become `used` with the claims, also for a
  seller who has no cap any more.

For single-card blueprints, the plan reads the optional Catalog printing label
once before claiming stock. A nonblank label is copied unchanged as
`cardVariant`; missing, unknown, non-text or other-blueprint values leave that
field out and do not hold the reaction.

The row, both kinds of claims, every event and head, the ledger row and the
checkpoint commit together or not at all. The plan is `src/plan.rs`, `src/order.rs`,
`src/address.rs`, `src/rates.rs` and `src/money.rs`; the package plan is the
shared runner's, and the capacity statements are Ordering's order page runner's.

Purchase limits are read and not claimed, and no order carries an Evidence
Window check or sales tax. The incumbent quotes tax through the worker's port:
zero, or a refusal once production requires provider-backed quotes
(`TAX_PROVIDER_BACKED_QUOTES_REQUIRED`). This runner knows only the zero-tax
quote, so a worker that would refuse it keeps both groups on TypeScript, which
stops each stream as `bounded-contexts/ordering/docs/production-tax-readiness.md`
describes. The incumbents cannot be removed before this runner refuses or quotes
tax itself.

## Differences from the incumbent

- The postage policy and the shipping rates are read in the fact's transaction.
  The incumbent keeps the rates in a cache, so for as long as an entry lives an
  order of its may still carry rates an operator has replaced.
- Only the refusals of a committed listing carry the incumbent's message in
  `event_projection_poison_events`. Every other one has the runner's fixed
  text, as each row of `event_subscription_applications` has.
- A wait for inputs is reported as a failed pass, `page refused` in the fixture.
  It reads like any other stall until the inputs arrive or the fact is fifteen
  minutes old.
- Options under more than one dimension are sorted as `localeCompare` sorts
  letters, digits, `-` and `_`. A dimension id with any other character stalls
  the group rather than order an event's options another way.
- A batch id or an accepted offer's id in a sale's outcomes that is not text
  stalls the group rather than end a batch JavaScript would name or count by
  its text. An outcome that is null, or outcomes that are no list, quarantine
  the sale's stream as they do the incumbent's. No current source writes any.
- An offer in a batch whose seller is not text, or a sale that ends one without
  naming its seller as text, stalls the group. No current source writes either.
- An id that is not text, or a stored value the plan does not read as
  JavaScript would, stalls the group: a postage policy or a listing's measure
  without its members, or a grading company that is an object. No current source
  writes one; a census reads the stored ones.
- A batch reads its terms' time back from its row as PostgreSQL renders it,
  which depends on the session's time zone. The host's sessions and the
  worker's both use the server's. Compare them before cutover.
- The commit notification for the wake relay is sent only when the worker says
  its own Ordering event store would send one, as `NATIVE_HOST_OFFER_ACCEPT_WAKES`
  and `NATIVE_HOST_OFFER_BATCH_END_WAKES`. It is not attested: it changes when a
  consumer hears of an event, never what is stored.

## Evidence and cutover

`offer-acceptance-native-runner-parity.db.test.ts` runs the example binary
against the incumbents' own subscription runners and commands on separate schemas
of one disposable database. It compares the accepted rows, the events and stream
heads, both kinds of claims, the caps, the row count of every Ordering table, the
ledger with its output positions, the checkpoints and the quarantine. An id
either side mints stands for its place in order of appearance, and a time read
from the clock for the word now. It covers:

- single offers with a trace, in another currency, with every optional member
  left out, by parcel under a capped fee, already ordered, and accepted twice
- batches over buyers, addresses and origins, one id used by two sellers, and
  without a size
- a batch id used again, with the order pages behind and current: single offers,
  an offer beyond a batch, two sizes, two sellers, an early end after a single
  offer and before its own, an end that orders two sizes, another seller's end,
  an offer whose id is another seller's batch id, one buyer's offers on one
  listing delivered again, and an end whose row is gone
- batches whose sale ended, both groups native against both incumbents: the
  part accepted and an offer that arrives later, an end before any offer of
  its batch, an end that counts no offer, the acceptance that completes an
  ended batch and is retried after a failure, a batch whole before its end, an
  offer the end did not name arriving first, the same facts again, and the end
  and the last acceptance waiting on each other in both orders
- one sale that ends several batches, sales that end none, an end that waits for
  stock, one that is overdue and is retried, a seller at their cap, outcomes
  that throw, and the end group's own notifications, failed ledger write,
  handback, replay and rebuild
- handback in both directions, commit notifications, and a lost recovery marker
  and an operator's rebuild, which order nothing again
- each input a fact waits for, and the overdue ones, alone and in a batch
- purchase limits from pages and claims, and a seller who reaches their cap and
  passes it, alone and in a batch, with carts beside them still refused
- the reserved places those orders use, an expired one and one of a seller with
  no cap among them, and the ones of another source and of another seller, which
  stay
- each refusal with the message of a committed listing's, a deferred fact, and
  retries that stay blocked and that order
- offers whose listing or stock has too little left, alone and in a batch, whose
  others keep one order, and the units their orders take over, beside open ones
  of other offers and of another order on the same listing, which stay
- a ledger write that fails after the appends and rolls everything back
- generated offers and batches under a stored postage policy and stored rates

A census can show only that the stored facts decode and that each has an order:
run `order-page` before it in the same report, because an offer the pages do not
show is refused for its missing supply. Compare what it refuses with the offers
the deployed group has quarantined.

Run `offer-batch-end` after `offer-accept` in the same report, for the offers it
counts.

A replay finds each offer's row at its own version, and each batch already
ended, and orders nothing again. It is safe only while those rows are kept: never
clear `ordering_offer_acceptance_inputs` or `ordering_ended_offer_batches` to
repair a group.

Beside the grants every group needs, the target role of either needs:

- SELECT and INSERT on `event_store_events`, SELECT, INSERT and UPDATE on
  `event_store_streams`, and USAGE on the events' position sequence
- SELECT, INSERT and UPDATE on `ordering_offer_acceptance_inputs`,
  `ordering_seller_order_capacity_inputs` and
  `ordering_listing_quantity_claims`, and SELECT and INSERT on
  `ordering_seller_open_order_claims` and `ordering_ended_offer_batches`
- SELECT and UPDATE on `ordering_offer_order_admissions`
- SELECT on `ordering_market_listing_inputs`, `ordering_inventory_item_inputs`,
  `ordering_inventory_hold_inputs`, `ordering_inventory_pending_hold_claims`,
  `ordering_order_pages`, `ordering_order_line_pages`,
  `ordering_listing_purchase_limit_claims`, `ordering_postage_policy_pages`,
  `ordering_catalog_card_variants` and
  `platform_policy_documents`
