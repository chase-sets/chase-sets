# Marketplace API

The reads and changes below, under `/api/marketplace`: a seller's listings with their photos and terms, stock that
is not on sale, offers and what a buyer lets be done with them, reviews, how a seller does, what a seller sets
for the account, what a guest would sell, the policies of listings and the text buyers consent to, and what became
of a change. They are for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `marketplace`. Both read the same
tables and store the same events, so requests may be split between them. Nothing here asks another service.
What a seller is charged is read from the databases of Commercial Terms and Identity, what a product is
worth now from that of Pricing, and what an item in stock is from that of Inventory. The order an accepted
offer becomes takes its place in that of Ordering, and whether an item may still sell in an eBay listing is read
from that of Channels.

| Route | Handler |
| --- | --- |
| `GET /account/listings` | `listings.rs` |
| `POST /account/listings` | `listing_create.rs`, `listing_snapshot.rs`, `listing_photo_files.rs`, `evidence.rs` |
| `GET /account/listings/fee-lock-report` | `listings.rs` |
| `GET /account/listings/target-prices` | `targets.rs` |
| `GET /account/listings/{id}` | `listings.rs`, `evidence.rs` |
| `GET /account/listings/{id}/fee-history` | `fees.rs` |
| `POST /account/listings/prices/bulk` | `batch_changes.rs` |
| `POST /account/listings/{id}/price` | `listing_changes.rs` |
| `POST /account/listings/{id}/quantity-cap` | `listing_stock.rs` |
| `POST /account/listings/{id}/purchase-limits` | `listing_changes.rs` |
| `POST /account/listings/{id}/certification-number` | `listing_changes.rs`, `evidence.rs` |
| `POST /account/listings/{id}/photos` | `listing_photo_files.rs`, `listing_photo_lines.rs` |
| `POST /account/listings/{id}/photos/{photoId}/replace` | `listing_photo_files.rs`, `listing_photo_lines.rs` |
| `GET /account/listings/{id}/photos/{photoId}/jpeg` | `listing_photo_files.rs`, `listing_photo_lines.rs` |
| `POST /account/listings/{id}/photos/reorder` | `listing_photo_changes.rs`, `photos.rs` |
| `POST /account/listings/{id}/photos/{photoId}/classify` | `listing_photo_changes.rs`, `photos.rs` |
| `POST /account/listings/{id}/photos/views` | `listing_photo_changes.rs`, `photos.rs` |
| `DELETE /account/listings/{id}/photos/{photoId}` | `listing_photo_changes.rs`, `photos.rs` |
| `POST /account/listings/{id}/publish` | `listing_stock.rs`, `evidence.rs` |
| `POST /account/listings/{id}/pause` | `listing_changes.rs` |
| `POST /account/listings/{id}/withdraw` | `listing_changes.rs` |
| `POST /account/listings/batch` | `batch_changes.rs` |
| `POST /account/listings/batch/prepare` | `batch_prepare.rs` |
| `POST /account/listings/batch/retry` | `batch_changes.rs` |
| `GET /account/listings/batch/{batchId}` | `batches.rs` |
| `POST /account/listings/preview` | `previews.rs` |
| `POST /account/listings/evidence-readiness/preview` | `previews.rs`, `evidence.rs` |
| `POST /terms/public-standard/listing-preview` | `previews.rs` |
| `GET /account/listing-inventory` | `supply.rs` |
| `GET /account/supply-locations/exists` | `supply.rs` |
| `GET /account/listing-availability` | `account.rs` |
| `GET /account/order-capacity` | `account.rs` |
| `POST /account/order-capacity` | `seller_settings.rs` |
| `DELETE /account/order-capacity` | `seller_settings.rs` |
| `POST /account/listing-availability/disable` | `seller_settings.rs`, `time_away.rs` |
| `POST /account/listing-availability/enable` | `seller_settings.rs`, `time_away.rs` |
| `POST /account/listing-availability/away-window` | `seller_settings.rs`, `time_away.rs` |
| `DELETE /account/listing-availability/away-window` | `seller_settings.rs`, `time_away.rs` |
| `GET /account/offers/submitted` | `offers.rs` |
| `GET /account/offers/submitted/{id}` | `offers.rs` |
| `POST /account/offers/submitted` | `offer_changes.rs` |
| `PATCH /account/offers/submitted/{id}/price` | `offer_changes.rs` |
| `POST /account/offers/submitted/{id}/pause` | `offer_lifecycle.rs` |
| `POST /account/offers/submitted/{id}/resume` | `offer_lifecycle.rs` |
| `POST /account/offers/submitted/{id}/withdraw` | `offer_lifecycle.rs` |
| `POST /account/offers/submitted/bulk` | `offer_lifecycle.rs` |
| `GET /account/offers/matches` | `offers.rs` |
| `GET /account/offers/matches/{id}` | `offers.rs` |
| `GET /account/offers/matches/{id}/terms-preview` | `offer_acceptance.rs` |
| `POST /account/offers/matches/{id}/accept` | `offer_acceptance.rs`, `evidence.rs` |
| `POST /account/offers/matches/{id}/decline` | `offer_changes.rs` |
| `GET /account/offer-policies` | `offer_policies.rs`, `offer.rs` |
| `GET /account/offer-policies/{id}` | `offer_policies.rs`, `offer.rs` |
| `POST /account/offer-policies/{id}/commands` | `policy_changes.rs` |
| `GET /account/offer-payment` | `offer_payment.rs`, `consent.rs` |
| `POST /account/offer-payment/commands` | `payment_changes.rs`, `consent.rs` |
| `GET /products/{productId}/market-summary` | `public.rs` |
| `GET /products/{productId}/listings` | `public.rs` |
| `GET /reviews/written` | `reviews.rs` |
| `GET /reviews/received` | `reviews.rs` |
| `GET /reviews/opportunities/orders/{orderId}` | `reviews.rs` |
| `GET /reviews/{id}` | `reviews.rs` |
| `POST /reviews` | `authoring.rs` |
| `POST /reviews/{id}/update` | `authoring.rs` |
| `POST /reviews/{id}/withdraw` | `authoring.rs` |
| `POST /reviews/{id}/reply` | `authoring.rs` |
| `POST /reviews/{id}/report` | `reports.rs` |
| `POST /listings/{id}/report` | `reports.rs`, `listing_reports.rs` |
| `GET /accounts/{accountId}/review-summary` | `reviews.rs` |
| `GET /accounts/{accountId}/reviews` | `reviews.rs` |
| `GET /account/seller-metrics` | `metrics.rs` |
| `GET /accounts/{accountId}/behavioral-metrics-chips` | `metrics.rs` |
| `GET /account/unlisted-stock` | `unlisted.rs` |
| `GET /account/unlisted-stock/items` | `unlisted.rs` |
| `POST /account/unlisted-stock` | `unlisted_changes.rs` |
| `POST /account/unlisted-stock/prices` | `unlisted_changes.rs` |
| `POST /account/unlisted-stock/confirm` | `unlisted_changes.rs` |
| `POST /guest/listing-draft-intents` | `drafts.rs` |
| `POST /account/listing-draft-intents/{id}/claim` | `drafts.rs` |
| `GET /mutation-attempts/{attemptId}` | `recovery.rs`, `attempts.rs` |
| `GET /listing-gate-policy` | `gate.rs` |
| `POST /listing-gate-policy` | `gate.rs` |
| `PUT /listing-gate-policy/{id}` | `gate.rs` |
| `GET /listing-evidence-policy` | `evidence_policy.rs` |
| `GET /listing-evidence-policy/selectors` | `evidence_policy.rs` |
| `POST /listing-evidence-policy/drafts` | `evidence_policy.rs`, `evidence_rules.rs` |
| `POST /listing-evidence-policy/documents/{id}/rollback-draft` | `evidence_policy.rs`, `evidence_rules.rs` |
| `POST /listing-evidence-policy/drafts/{id}/validate` | `evidence_steps.rs`, `evidence_rules.rs` |
| `POST /listing-evidence-policy/drafts/{id}/reject` | `evidence_steps.rs`, `evidence_rules.rs` |
| `POST /listing-evidence-policy/drafts/{id}/activate` | `evidence_steps.rs`, `evidence_rules.rs` |
| `POST /policies/offer-payment-consent/activate` | `consent.rs` |

The host relays every other request under `/api/marketplace`. In `incumbent_tests.rs`, `LEFT_CHANGES` and `LEFT`
name the context's changes and reads among them:

1. What waits at the seller's desk, which asks other contexts and has
   [a crate and a mount of its own](../../../seller-desk/api/seller-desk-api/README.md).
2. Photos, and a new listing, in a form of more than 64 MiB or of a length it does not say.
3. A listing's target price, and that it goes on sale on a channel.

A route the TypeScript gains fails that test until it is added here or there.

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
   only to a seller who could fill them.
5. Where an offer is sent to is told by none of these, and is not read from the database.
6. Policies and what a buyer pays with need `offers.view` too. They tell only of the caller's own account,
   and another account's policy is not found.
7. The reads under `/reviews` need `reputation.view`. A review is told to its author and to the account it
   is about, and to anyone else it is not found. Until it is revealed, and while it is held, the account it
   is about is told of it without its rating and its words.
8. Anyone may read what an account is rated and the reviews of it that are active, revealed and not held.
   An account nobody has reviewed and one that does not exist are answered alike. `reviews.rs` names every
   column of a review that anyone is told. The account itself, with `reputation.view`, is also told the
   order of each, so that list is answered with `Cache-Control: private, no-store`. What a reply said is told to no one once the reply is withdrawn.
9. Whom a caller may review is told only where the order is between the two, in the roles it has them in.
10. A seller's own counts and rates need `listings.view`. A buyer is told no count and no rate, only whether
    a rate is good, and only while the policy in force allows it. The chip for shipping on time is told of
    a seller who has dispatched as many shipments as the policy asks for, and the two others of one with as
    many orders.
11. How many drafts and photos a listing may have is told to operators, who have `platform-policy.view`. A
    document of any other policy is not found there.
12. The policy of evidence, with each of its documents and what its rules can name, is told to operators alone,
    who have `listing-evidence-policy.view`.

13. Writing in reviews needs `reputation.manage`. An account writes of an order it was in, once in each
    direction, changes only what it wrote and only until that is shown, and answers only what is about it.
    Every account may report a review anyone can see, but not its own, and once. So may every account report a
    listing that is not its own, and so may a visitor, of whom only a fingerprint is stored. Whoever checks out
    without an account reports a listing as a visitor.
14. How many drafts and photos a listing may have is changed with `platform-policy.manage`, and a policy of
    evidence is drafted and rejected with `listing-evidence-policy.draft`, checked with
    `listing-evidence-policy.validate` and put in force with `listing-evidence-policy.activate`. The text a buyer
    consents to is put in force with `platform-policy.manage` by who signed in within the last 15 minutes, and only
    where `DEPLOYMENT_ENVIRONMENT` is `test` or `staging`: no approval of its words is recorded yet.
15. How many open orders a seller takes at once, and when the seller is away, are changed with `listings.manage`,
    for the session's account alone. So are the price of a listing, how many of it are offered and how many a buyer can have,
    the number of its card's certificate and whether it is on sale, and the review of the seller's stock that is not on sale.
    Another account's listing is not found.
16. Anyone may keep a draft of what they would sell. It belongs to the guest who made it, whose name is `anon_`
    and something after it. Whoever has `listings.manage` and names the same guest claims it for the session's
    account, and no other account can after that.
17. What a listing would come to is told with `listings.manage`, by the terms of the session's account and for
    that account's own stock. Another account's item is not found. What the standard terms leave a seller is
    told to anyone, and names no account.
18. Everyone who is signed in may make an offer, and an agent with `offers.manage`. A guest at checkout is 403
    `account_registration_required`. A price, a pause, a resumption and a withdrawal need `offers.manage`, or
    a role that has it once the caller's email is verified. Each is of the session account's own offers alone,
    and another account's offer cannot be told from one there is not when it is paused, resumed or withdrawn.
19. A match is declined with `offers.manage` and `listings.view`, by a seller whose listing it is of. It is accepted
    with the same two, for a listing of the session's account that is on sale, by anyone but the buyer. What the
    seller would be paid for it is told with the permissions of the matches.
20. A policy is made and changed by whoever may change the price of an offer, for the session account's own offers
    alone. Another account's policy is not found, and its offers are refused like one there is not. The same
    callers say how their account's offers are paid.
21. A listing is made with `listings.manage`, of the session account's own stock. Another account's item is not
    found, and neither is another account's listing whose id is asked for.
22. What became of a change is told to whoever may send one of its kind, and of the session account's own changes
    alone. What another account sent under the name is told as if nobody had, and how another account pays is not found.
    The question names the kind, what the change is of and the hash of what was asked for. It stores nothing.

A rule is not written twice: what evidence a policy asks for and which photo fills a slot are
`inventory-supply-runner`'s, an edit of photos is `listing-runner`'s, the fingerprint of an attempt is
`listing-command-runner`'s and the address of a photo is `native-public-gallery`'s. How a photo is made and kept, and
how many a listing may have, are [`native-listing-photos`](../native-listing-photos/README.md)'. Which offers a seller
could fill, and how each is told, are `offer-runner`'s; an offer's events are `managed-work-runner`'s, a
policy's `offer-policy-runner`'s, and what a buyer allowed `offer-payment-authorization-runner`'s. How a
seller's orders are counted, and the policy of it, are `seller-metrics-runner`'s. What withdrew a review is
`review-moderation-runner`'s, which directions support holds `review-support-runner`'s, and how both reviews
of an order are shown `review-sweeps-runner`'s. What a seller's events of time away come to is
`seller-availability-sweeps-runner`'s. How many orders a seller can still take is
[`native-offer-order-admission`](../../../../../ordering/features/orders/api/native-offer-order-admission/README.md)'s
in Ordering. Which terms a seller has, and what they leave of a price, are
[`native-listing-terms`](../../../../../commercial-terms/features/resolutions/read-model/native-listing-terms/README.md)'
in Commercial Terms. What an item in stock is, and how many of it nobody holds, is
[`native-current-item`](../../../../../inventory/features/inventory-items/api/native-current-item/README.md)'s
in Inventory.

## How a change is made

1. A review, a reply, a report, an offer, its price, the decline of a match, a step of a policy and one of how offers are paid carry the name their caller
   gave them, `attemptId`. It is stored in the
   append of the change, as an event of a stream named after the account, the kind, the target and that
   name (`attempts.rs`). The same request sent again, to either host, is answered from it and stores
   nothing. Another request under the same name is refused.
2. A report is a stream of what it is of and of who made it, stored before its name is. A send that ended between
   the two is finished by the next one. A listing that as many accounts reported as the policy
   `marketplace.listing-report-auto-unlist` asks for, within its days, goes off sale (`listing_reports.rs`): 3 in 7
   days unless that policy says otherwise. What a visitor reports is for the operators, and is not counted. That is an append of its own between the two, which settles what rests on
   the listing first and is tried up to three times, but not where its COMMIT got no answer in time: that is 500, and
   the same report sent again does the rest. A report made before the listing last went on sale does not take it off
   again, unless it is the one that is sent.
3. A review is decided from its own events, and appended at the version they were read at. Which review an
   account may change, and whether it may write one of an order, is asked of the read model. The id of a new one
   is made of the order, the direction and how many of it were taken back, so of two sent at once, to whichever
   host, only one is stored (`review_id` in `authoring.rs`).
4. A public text may hold no control or direction characters, no link but `https://`, and no link twice
   (`authored_text.rs`). Words a review already has are not judged again.
5. Once both have written of an order both reviews are shown, in an append for each after the review itself
   is stored. Where that does not happen, because the other is not seen yet or the host ended, the sweep of
   the worker shows them.
6. A document of either policy is stored by
   [`native-policy-documents`](../../../../../../infrastructure/platform-policy/native-policy-documents/README.md),
   and the next read is told to wait for `marketplace`. `evidence_rules.rs` puts a draft in the one form the
   runners read: lists sorted and without repeats, amounts to the cent, and rules by priority and id.
   A draft is checked before it is put in force (`evidence_steps.rs`): whether Marketplace knows every id it names, and
   of how many listings it asks something else than the policy in force, 500 at a time and each looked at. A draft that
   names an id nobody knows is answered 422 and stays as it is. The answer carries a hash of what it told, and only
   who sends that hash puts the draft in force. That is one append: a new document, the end of the one it follows,
   unless that ends by then already, and the end of the draft. It is stored only while the draft and every other
   document of the policy are as they were read. The policy is compared with the listings there were when the draft
   was checked, and not again.
7. What a seller sets, for the account or for one listing, carries its name in `idempotencyKey` or the header
   `Idempotency-Key`. The name is kept in
   the ids and the metadata of the events themselves, so there is no second append. The same request sent
   again is answered from them, and one that found everything so already is decided anew. A name that ends in
   what a form does, and under which the form said beforehand what it would send, is of that alone
   (`batches::bound`). Anything else under it is refused, and where what was said cannot be read every change
   under it is, 409 `history_incomplete`.
8. The review of stock that is not on sale is a row of its own and stores no event. The worker prices what is
   started here and lists what is confirmed here, in the name of whoever confirmed it. A price and a
   confirmation carry the revision the seller saw, and one statement changes the review at that revision or
   not at all. The same confirmation sent again is answered with the review as it is.
9. An offer is decided from the catalog's row of its card and from the buyer's own listings and events. That
   the buyer is not away from offers holds until the offer is stored: the append also names the version of
   that stream. Another setting changed in the meantime is read again once.
10. The price of an offer that follows a policy is changed within the policy alone, and the append names the
    version of the policy it was judged by.
11. A pause, a resumption and a withdrawal have no name. What is so already stores nothing and is told as
    `unchanged`. Many at once are changed one after another, each by itself. All of them are open only while
    `CHASE_SETS_OFFER_LIFECYCLE_OPEN` is set and every worker that reads offers also reads these events, as
    the platform's own database says for each request (`Admission` in `offer_lifecycle.rs`).
12. A buyer allows a policy only what its last preview showed. Both the preview and the consent read the offers
    and the prices anew, and the append names the version of the policy and of every offer in it. A price that
    has another version or amount since is refused as `stale_preview`; that time has passed alone is not. The
    first consent binds each offer to the policy for good. What each offer would ask for is `managed-work-runner`'s to
    say, as it does when the worker brings the offers to their prices.
13. How offers are paid has one stream for each account. Every step but a preview stores two events there: what the
    buyer allowed, and for others where it stands then. A preview and the consent to it name the version of the
    consent text's authority in the append, so nobody agrees to a text that is no longer in force. An instrument is
    looked up when it is shown and again when it is allowed. The same `operationId` under another name is told what
    it came to the first time.
    A text is put in force by the policy document that approves it. The text is registered first, in an append of
    its own that puts nothing in force. The version is then stored only while the document and the authority are as
    they were read, and only if its number is higher than that of the one in force.
14. A guest's draft is a row of its own and stores no event. The same draft sent again is the one there is, kept
   for as long as a new one. How many a guest may have, and for how many days, the policy of listings says.
15. A change of a listing is decided from the listing's own events and appended at the version they were read at.
    Each unit keeps the terms it was listed at, so a new price is worked out by those. A price, a pause and a
    withdrawal are what Pricing's requests rest on. Those are settled in the same transaction first
    ([`native-owner-writes`](../../../../../../infrastructure/event-core-postgres/native-owner-writes/README.md)).
    A number of a certificate is judged by the policy of evidence, and decided again, up to five times in all,
    where another change came before it. A price, limits, a pause and a withdrawal are not.
16. How many units a listing offers, and that it goes on sale, is decided beside the item's other listings and
    what is left of the item (`listing_stock.rs`). The append also names the version of the item's own stream,
    which every such change writes, so of two listings changed at once one is decided again. Units on sale for
    the first time must all be there. A listing that was on sale before may offer what is left, as long as it is
    the item's only one. Units that are added have the terms of now, whose fingerprint the seller has to have
    seen, and the newest go first when there are fewer. A quantity of `null` is all there is, also later.
    No change of a listing, a new one included, is decided again where the COMMIT got no answer in time, since it
    may be stored, also a moment later. For a change with a name of its own the listing is read once more. Where it
    has the change, that is told, and else the answer is 500. Asking again by the same name tells it then, or makes
    it. A change of a photo has no such name and is 500 at once. So is a connection or a query that took too long.
17. Whoever publishes a listing or accepts an offer is refused where Channels knows of an eBay listing that may still
    sell the item or has sold it. To publish, Channels is asked before the certificate, the price, the evidence and
    the stock are looked at, and for an offer once there is stock for it. A new quantity for a listing that sold every
    unit asks last of all, because the listing goes back on sale with it. Where its seller had paused it before, it stays
    paused, and only publishing asks. No other change of a quantity asks. An eBay listing the seller has confirmed, and
    one that is managed here, hold nothing back.
18. A listing that goes on sale is told first what the policy of evidence asks of it now. That is an append of
    its own, and stays where the listing is not ready. A rule by a Blueprint or a Category is only left out once
    Marketplace has all that Catalog said of the item. Until then nothing is stored, and the seller is told so. A
    certificate's number, a listing that goes back on sale and a listing an offer is accepted for wait for the same.
19. A new listing is stored together with what the item's own stream says of its listings, so of two made at once
    one is decided again, up to five times in all. Its id is made of the account and the name of the request, unless
    the caller names one. A listing of the account's that has that id is told as it is, and nothing is stored.
20. A page may show an item Marketplace has not heard of yet, in `inventorySnapshot`. It has to show what Inventory
    records of it: the card, the product, the place, how many there are and, where it says so, how many are left.
    Marketplace's rows of the item and of its place are then brought to what Inventory records, before the listing
    is made. A place Inventory's own events have reached keeps what they said of it, and the listing ships from
    there. Nothing the page shows is stored, and no row of another account is changed.
21. Many listings are changed one after another, each as it would be alone, under the name of the batch or, for a
    price, a name of its own. What became of each is recorded on a stream of the account, the kind of change and the
    name (`batches.rs`). Sent again, a batch changes only those that are not settled. A listing whose change may or
    may not have been stored is told as `unknown`, and the next send finds out from the listing's own events. A
    batch whose record cannot be read changes nothing, and each of its listings is `unknown`.
22. Prices are taken at the pace the policy of prices in bulk sets, or at the standard one while there is none. While
    that policy cannot be read none is taken, and each is `unknown`. How many prices one request may have is not
    limited, but the host ends a request after 30 seconds. What is left is stored all the same, and the batch sent
    again tells what came of it.
23. A form of a seller's page records what it is about to ask before it asks (`batch_prepare.rs`): the name, the
    listings, and hashes of what is asked of each. Two hundred listings go into one event. A browser keeps the
    reference it is answered with. If it comes back with it, it gets the reference again while the form is the same
    and may be sent, and otherwise what became of the change. Under the name of a form of many, listings are
    recorded before any of them is changed, also where nobody prepared it.
24. A retry sends what is `unknown` of a batch that goes off sale, from what is recorded of it, and none of it where
    one listing is `ambiguous`.
25. An offer is accepted by the events of the offer, of the listing and of the time away of both accounts, at the
    terms and by the policy of evidence of now (`offer_acceptance.rs`). One append stores what is sold, to whom, at
    which fee and with which photos, that the listing is committed, and that the seller was selling. It names the
    versions all of these were read at, and that of the policy the offer follows, so none of it can have changed in
    between. The seller has to have seen the fee. For an offer that follows a policy the fingerprint of the fee also
    names the versions of the offer and of the listing.
26. An accepted offer is a binding sale, so its order takes its place and its units in Ordering first, and with it
    those the rest of its batch would take. Where the acceptance is refused because another change came before it
    they are given back. In any other case the order takes them, or they run out after 15 minutes.
27. An offer this seller has accepted for this listing already is told as accepted, whatever name the request has.

## Settings

1. `MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL`: where photos are served from. The TypeScript API falls
   back to its own port on a developer's machine, and this host does not.
2. `MARKETPLACE_LISTING_PHOTO_STORAGE_KIND` and `DEPLOYMENT_ENVIRONMENT`: photos kept in files are
   served from this machine only where the environment is `dev` or `local`, by name.
3. `CATALOG_ASSET_PUBLIC_BASE_URL` and `CHASE_SETS_RUNTIME_PROFILE`: in production without a storage
   kind, photos are served from where Catalog's pictures are, unless the profile is `landing`.

Without an address, or with one that is not a hosted name over https, a product's listings are answered
without photos, and a seller's with the addresses they were stored with.

4. `CHASE_SETS_RATE_LIMIT_MARKETPLACE_REVIEW_AUTHORING_MAX`, `_WINDOW_MS` and `_DISABLED`: how many
   reviews, updates and replies an account may send, 30 in ten minutes unless set. Taking one back is not
   counted.
5. `CHASE_SETS_RATE_LIMIT_MARKETPLACE_REPORT_LISTING_SUBMIT_MAX`, `_WINDOW_MS` and `_DISABLED`: how many
   reports of reviews and listings together an account may send, 5 in ten minutes unless set. As many reports
   of listings are taken from one address for all its visitors.
6. `CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_SUBMIT_ACCOUNT_MAX` and `CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_SUBMIT_IP_MAX`,
   with `_WINDOW_MS` and `_DISABLED`: how many offers an account may send, 50 in a day unless set, and one
   address, 20 in an hour. `CHASE_SETS_RATE_LIMITS_DISABLED` lifts all these limits.
7. `CHASE_SETS_OFFER_LIFECYCLE_OPEN`: whether offers can be paused, resumed and withdrawn. Unless it is `true`,
   `1`, `yes` or `on`, each of these is 503 `offer_lifecycle_closed`.
8. `CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_ACCEPT_ACCOUNT_MAX` and `CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_ACCEPT_IP_MAX`,
   with `_WINDOW_MS` and `_DISABLED`: how many offers an account may accept, 100 in a day unless set, and one
   address, 60 in an hour.

How many drafts one address may send, 30 in ten minutes, and how often it may ask for the standard terms, 120
times in ten minutes, is for the rate limit policy to change.

Each host counts for itself, so an account whose requests are split may send as many to each.

## What agents read

At `/mcp`, `src/agents.rs` answers these tools and addresses with what the read of a route finds. The
[host](../../../../../../deployables/platform-api/native/README.md#what-agents-find) decides who may call them, and
answers one only while each route it tells of is native.

| Tool, or address under `chase-sets://marketplace/{accountId}/` | Route under `/api/marketplace`                                      |
| --------------------------------------------------------------- | ------------------------------------------------------------------- |
| `marketplace.list-listings`                                     | `/account/listings`                                                 |
| `marketplace.get-seller-insights`                               | the same, with those of time away, of fee locks and of stock        |
| `listings/{listingId}`                                          | `/account/listings/{listingId}`                                     |
| `marketplace.list-offers`                                       | `/account/offers/submitted`, or `/account/offers/matches`           |
| `offers/{offerId}`                                              | the same for one offer                                              |
| `marketplace.get-reputation-summary`, `reputation/summaries/{subjectAccountId}` | the public summary of an account                    |
| `marketplace.list-reviews`                                      | the reviews an account wrote, was given, or is shown with in public |
| `reviews/{reviewId}`                                            | `/reviews/{reviewId}`                                               |
| `marketplace.get-unlisted-stock-review`                         | the review of stock that is not on sale, with one page of it        |
| `marketplace.get-listing-evidence-policy-overview`, `marketplace.get-listing-evidence-policy-selectors` | the operators' reads of the evidence policy |

1. A list of listings is of one `status`, or of every one where none or `all` is asked for. Its `total` counts what is
   asked for.
2. The address of a listing tells what is stored of it: neither where it is sold nor whether its evidence is complete.
3. No offer says whether its buyer is away, not even to that buyer.
4. Public reviews are told as to a visitor, also those of the caller's own account.
5. Matches need `listings.view` beside `offers.view`. Without it the address of an offer finds only the caller's own.
6. A page starts and ends where it was asked to, up to 2^53 - 1. A page of unlisted stock has at most 200 items, and
   what does not fit is told as the schema says it.
7. What a rule of the evidence policy can name is narrowed by `search`, as at the route. No ids are taken.

`marketplace.get-seller-attention-queue` is left to the TypeScript API, because its route is.

## What agents change

`src/agents/changes.rs` answers these tools at `/mcp`. Each ends in the change of the route beside it, and refuses
before that in the order and the words of its `mcp.ts`. The host looks at who asks, at what they agreed to and at the
key, and answers a tool only while its route is native.

| Tool                                                       | `POST` under `/api/marketplace`                      |
| ---------------------------------------------------------- | ---------------------------------------------------- |
| `marketplace.create-listing`                               | `/account/listings`                                  |
| `marketplace.update-listing-price`                         | `/account/listings/{listingId}/price`                |
| `marketplace.publish-listing`                              | `/account/listings/{listingId}/publish`              |
| `marketplace.unpublish-listing`                            | `/account/listings/{listingId}/pause`                |
| `marketplace.submit-offer`, `marketplace.counter-offer`    | `/account/offers/submitted`                          |
| `marketplace.update-offer-price`                           | `/account/offers/submitted/{offerId}/price`, a `PATCH` |
| `marketplace.accept-offer`                                 | `/account/offers/matches/{offerId}/accept`           |
| `marketplace.decline-offer`                                | `/account/offers/matches/{offerId}/decline`          |
| `marketplace.start-unlisted-stock-review`                  | `/account/unlisted-stock`                            |
| `marketplace.set-unlisted-stock-prices`                    | `/account/unlisted-stock/prices`                     |
| `marketplace.confirm-unlisted-stock-listings`              | `/account/unlisted-stock/confirm`                    |
| `marketplace.create-listing-evidence-policy-draft`, and those that roll back, validate, reject and activate one | the same steps of the evidence policy |

1. A listing is changed under the `idempotencyKey` of its call, and an offer under its `attemptId`. Each says with
   `requestHash` what it asks for, as the page of a seller does. Once the host has forgotten a key, the name still
   changes nothing a second time.
2. `confirmed` says that somebody agreed, and is not kept with what was changed.
3. The `feeQuoteFingerprint` of a listing's price or publication is taken and not looked at.
4. A refusal that passes by itself says to use a new key: a seller who has all the orders they take, a listing whose
   units orders have taken, and one whose card is still loading.
5. A seller without terms is a failure, and so is one Commercial Terms does not know. A place without a whole address is
   refused in the words of the route.
6. A change that cannot be stored, because it is too large or has the character NUL, is a failure. A history that cannot
   be read is told in one sentence, whatever is wrong with it.
7. An id that is none is told before a hash that does not match.

## What Checkout asks

The review of a Sell List shows what each offer would pay its seller, and whether the listing has the photos it was
published for. Checkout's native routes ask `for_checkout.rs`, as the TypeScript asks through the ports of its host.
It is the work of `GET /account/offers/matches/{offerId}/terms-preview` with the same refusals, and stores nothing. They
work it out there even where the environment does not name `marketplace`. It needs `SELECT` in Marketplace on
`marketplace_account_pages`, `marketplace_listing_pages`, `marketplace_offer_pages`,
`marketplace_offer_seller_declines`, `marketplace_buyer_offer_policy_pages`,
`marketplace_buyer_offer_policy_memberships`, `marketplace_managed_offer_audit`,
`marketplace_seller_listing_availability_pages`, `marketplace_supply_items`, `marketplace_supply_holds`,
`event_store_events` and `event_store_streams`, in Commercial Terms on `commercial_terms_account_pages` and
`platform_policy_documents`, and in Identity on `event_store_events`.

A confirmed Sell List has offers accepted and listings created and published. These are the routes' own changes, asked
for the seller, with the permissions and the access that the routes need. How many offers are accepted is counted
together with the route.

## What Inventory asks

A seller who corrects the company, grade or certification number of a graded card gets another item in stock.
Inventory's native routes ask `for_inventory.rs` for what is listed of the card, as the TypeScript asks
`replacement-draft.ts` through a port of its host.

1. `read` names the card's open listing, and says whether a draft can still be made of one that ended or still lacks
   its photos.
2. `withdraw` ends every listing of the card, each in a change of its own. One that ended before stays as it is.
3. `remake` makes a draft like the listing that ended last, at its price, with the limits it had and with copies of its
   photos. The ids of the draft and of its photos are made of those of the item, the listing and the photos, so one
   listing makes one draft of an item and the same files take the same places. A photo that lost one of its files is
   left out. Nothing is made of a listing that was taken down or was never offered on Marketplace.

It needs the bucket with the photos of listings, and in the databases what `POST /listings` and the changes of a
listing need.

## Database access

The host reads `DATABASE_URL_MARKETPLACE`, besides what every context needs. For the changes its login needs
`INSERT` on `event_store_events`, `INSERT` and `UPDATE` on `event_store_streams`, and `USAGE` on
`event_store_events_global_position_seq`, and `INSERT` and `UPDATE` on `marketplace_unlisted_stock_reviews` and
`UPDATE` on `marketplace_unlisted_stock_review_items`. It needs `SELECT`, `INSERT` and `UPDATE` on
`marketplace_anonymous_listing_draft_intents`, and `INSERT` and `UPDATE` on `marketplace_supply_items` and
`marketplace_supply_locations`. To settle requests that rest on a listing it needs `SELECT` on
`event_configuration_store_identity`, `SELECT` and `UPDATE` on `event_owner_stream_reservations` and
`event_request_terminals`, and `SELECT`, `INSERT` and `UPDATE` on `event_owner_stream_invalidations`. It needs
`SELECT` there on:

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
5. `marketplace_offer_payment_authorizations` and `marketplace_buyer_payment_instruments`.
6. `marketplace_review_pages`, `marketplace_review_account_sources`, `marketplace_review_summary_pages`,
   `marketplace_review_eligibility_pages` and `marketplace_review_order_sources`.
7. `marketplace_seller_metrics_summary_pages`, `marketplace_seller_metrics_order_sources`,
   `marketplace_seller_metrics_shipment_sources`, `marketplace_seller_metrics_payment_disputes` and
   `marketplace_seller_metrics_support_request_sources`.
8. `platform_policy_documents` and `platform_policy_document_history`.
9. `event_projection_blocked_streams`, `event_projection_group_generations`,
   `event_projection_group_revisions`, `event_projection_poison_events`,
   `event_projection_recovery_markers`, `event_store_events`, `event_store_streams`,
   `event_subscription_applications` and `event_subscription_checkpoints`.

It also reads `DATABASE_URL_COMMERCIAL_TERMS`, where its login needs `SELECT` on `commercial_terms_account_pages`
and `platform_policy_documents`, `DATABASE_URL_IDENTITY`, where it needs `SELECT` on `event_store_events`, and
`DATABASE_URL_PRICING`, where it needs `SELECT` on `pricing_market_price_estimates`, and `DATABASE_URL_INVENTORY`,
where it needs `SELECT` on `event_store_events` and `event_store_streams`. In `DATABASE_URL_CHANNELS`, which only
changes ask, it needs `SELECT` on `channels_ebay_card_origins` and `channels_ebay_sale_links`. What it needs in
`DATABASE_URL_ORDERING` is named by [`native-offer-order-admission`](../../../../../ordering/features/orders/api/native-offer-order-admission/README.md).
In the platform's own database, `PLATFORM_CONTROL_DATABASE_URL`, it needs `SELECT` on `platform_control_leases`,
`platform_worker_heartbeats` and `platform_worker_quiesces`.

## What it refuses and what it keeps

1. A list has 1 to 250 rows, 50 unless asked, and the fee lock report 1 to 500, 100 unless asked. A
   whole number out of range is held within it, and any other is 400 `invalid_query`. So is a limit of 2^53
   or more, which the TypeScript route holds within the range. For reviews a limit that is whole once it is
   held there is taken. The list of unlisted stock has 1 to 200 rows and refuses any other limit with 400
   `invalid-request`, as the TypeScript route does. A page of policies has 1 to 100, and any other whole
   number is 409 `invalid_authority`, as there.
2. A listing is folded from its events. A gap, or an event no command writes, is 500. The target prices
   are then refused as a whole, 409, and a batch is told as `ambiguous`.
3. `now` of the evidence coverage is a date and a time to the second with its offset. Any other form is
   400 `invalid_query`. So are a year before 1000 and a fraction of more than nine digits, which the
   TypeScript route takes.
4. The evidence policy is read for each request. The TypeScript API keeps one for up to a second, and
   the last one while the database fails. One that is not in the form every command stores, such as with
   its rules out of order, is 500 here, where the TypeScript API puts it in order, and one such document
   is 500 for the operators' list of them all. So is a policy of a
   seller's metrics with a number stored as text, which the TypeScript API takes for the number. A draft
   can be checked beside an evidence policy with its rules out of order: they are put in order for that.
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
9. A policy and the offers it names are folded from their events, up to 10,000 of each. A policy whose
   events cannot be read is 409 `history_incomplete` by itself and is left out of its buyer's list, and an
   offer is left out of the versions. The TypeScript API also logs which one it left out. A database that
   fails is 409 `history_incomplete` for all of them.
10. What a buyer allowed is told as it is stored. A row no command writes is 400 `invalid_authority`, as in
    the TypeScript. Which cards and accounts can pay is judged by the database's clock, and there by the
    API's.
11. The version of the consent text a buyer can agree to is read from its events. It is null unless the
    one published text is in force. A history that cannot be read is 500, and never no version.
12. A change is refused with the status, code and words of the TypeScript route. In a question, a review, a
    report, limits, a seller's settings and a guest's draft, no body names no fields. A body there that is no
    JSON or no object is 400 `validation_failed` and changes nothing. So is JSON with a value that cannot be
    held here, such as half a surrogate pair or a number no double holds. A review, an order or an account by
    an id nothing can be stored under is 400 `validation_failed`, and so is a report whose details have more
    than 1000 UTF-16 units. A report of a listing that names no visitor and comes from nobody signed in is 400
    `reporter_required`, and one of a listing there is not, or of one's own, 400 `validation_failed`. A second report
    of the same thing by the same reporter is 409 `report_already_submitted`.
13. A database that fails while a change is made is 500, also while an attempt or a report is read, and says
    no more than that. So is an event no command writes. What an attempt or a report stored of itself and
    cannot be read is `history_incomplete`. A change of a review that another writer came before is 409
    `conflict`.
14. A review that is stored and then cannot be shown is told as stored, and the log says that it is not shown.
15. Limits out of their range are 400 `listing_gate_policy_invalid`. So is what the rules of every policy refuse,
    such as a limit that is no number, two documents at one time or an id nobody has. So is a change that
    another writer was before.
16. The first thing wrong with a draft is told in the words of the TypeScript route. A rule that names a
    dimension or an option by an id with any character but letters, digits, `-`, `_`, `:` and `.` is refused
    here, because no reader of the policy could tell where it goes among the others.
17. A limit of open orders is a whole number from 1 to 2,147,483,647. Any other is 400 `order_capacity_invalid`.
18. When a seller leaves or comes back is a date, or a date and a time in ISO form, in UTC unless it has an
    offset. The other forms JavaScript reads, such as `Jun 1 2050`, are 400 `listing_command_rejected`.
19. An event no command writes among those of a setting is 500, and a stream with a gap, or that cannot be
    read, 409 `history_incomplete`. A setting sent again names the last event it stored. One that
    could not be stored because of another change, or of a lock another one held, is 409 `listing_changed`, and
    nothing of it is stored.
20. A revision over 2,147,483,647 is one no review of stock has, and 409 `review-changed`. An item named with
    half a surrogate pair is 400 `invalid-request`.
21. A draft of something that cannot be sold, such as without a price or with a path to another site, is 400
    `listing_command_rejected`, and so are one too many and a claim of a draft that is gone or another's.
    A claim by an id nothing can be stored under is 400 `listing_request_id_invalid`.
22. What a price would leave a seller is 400 `listing_command_rejected` for a price that is none or nothing,
    400 `listing_price_below_fee` where the fee would be more than the price, and 500 where there are no terms.
    Where only the evidence is asked for, no rule about prices holds for such a price. An item no item is named
    like is 400 `listing_request_id_invalid`, and one the account does not have 400 `inventory_item_not_found`.
    With a `listingId` the price is asked for that listing: `listing_units` says what each of its units would
    leave by the terms it was listed at, where units that pay the same are one entry, and is empty for a listing
    that is sold out. An id nothing can be stored under is 400 `listing_request_id_invalid`, before the price is
    looked at. A listing the account does not have is 404 `listing_not_found`, one made for a channel 400
    `listing_command_rejected`, and a price below the fee of any of its units 400 `listing_price_below_fee`. Where
    only the fee of now is more than the price and the listing has units, the answer is 200 with `basis_amount` and
    `listing_units` alone. A listing with stored terms its price could not be changed by is 500.
23. The first thing wrong with an offer, a price or a decline is told in the words of the TypeScript route, as
    400 `validation_failed`. No body names no fields, and one that is no JSON or no object is refused, as in the
    changes of point 12. So is an offer, a card or a product by an id nothing can be stored under, before anything
    is read. A text with a NUL is refused. A title and each line of an address have at most 1024 UTF-16 units. A
    card whose dimensions cannot be read is 500.
24. A buyer makes at most 25 offers in 24 hours by the database's clock, counted on the offers' page, so one that
    is not there yet is not counted. The next is 400 `offer_daily_submission_cap_reached`.
25. An offer, or the policy it follows, whose events cannot be read is 409 `history_incomplete`. Among many it is
    `rejected` by itself with that code, and the others are changed. A database that fails is 500 for all of them,
    and those before it are changed.
26. An offer, a price or a decline another change came before is 409 `conflict`, a price within a policy 409
    `managed_offer_conflict`, and a pause, a resumption or a withdrawal 409 `offer_conflict`.
27. A step of a policy is refused with a code alone: 400 `invalid_authority` for a request that is none, 404
    `not_found` for a policy that is not the caller's, 409 `invalid_authority` for terms the policy or its offers do
    not allow, 409 `stale_preview` where the policy, an offer or a price is another than the caller saw, and 409
    `operation_conflict` where its `operationId` was used for another step. Told in words as well are 409
    `attempt_conflict`, where the attempt's name was used for another request, 409 `history_incomplete`, where its
    events or the policy's cannot be read, and 400 `validation_failed` for a preview of so many offers that its event
    is too large to store.
28. A step of how offers are paid is refused with a code alone as well: 400 `invalid_authority` for a request that is
    none, and 409 with `stale_preview`, `operation_conflict`, `invalid_payment_source`, `invalid_transition` or
    `offer_payment_consent_not_approved`. Its attempt's name and its events are refused as a policy's are, in words.
    Putting a consent text in force is refused with a code alone too: 403 `permission_required` and
    `recent_authentication_required`, 400 `invalid_activation_input`, and 409 for a version, its words or a document
    that is not what was published (`publication_...`, `document_...`), for a version that is not newer
    (`version_not_newer`), for a text registered in other words (`registration_conflict`) and where another change
    came before (`activation_concurrency_conflict`). A history that cannot be read, and a database that fails, are
    503 `activation_unavailable`.
29. A change of a listing is 400 `listing_command_rejected` where the listing does not allow it: one that is
    withdrawn, a price or limits of one made for a channel, a price that is none, limits that are over what is
    listed or over one another, a pause of a draft, and the number of a card that was on sale or is in no slab. A
    price and a number take no field they do not know, 400 `listing_request_unknown_field`, and a number's body that
    is no JSON or no object is refused so too. A price in no currency is 400 `listing_price_currency_invalid`, a
    number of another form than the policy asks for 400 `listing_certification_number_invalid`, and a listing by an
    id nothing can be stored under 400 `listing_request_id_invalid`. A price below the fees of its terms is 400
    `listing_price_below_fee`. A change another came before, and one while a request that rests on the listing cannot
    be settled, are 409 `listing_changed` and store nothing. The same change can be sent again.
30. A quantity is a whole number from 1 to 2,147,483,647, or `null`. Any other is 400 `listing_command_rejected`. More
    than there is in stock is 400 `listing_quantity_exceeds_stock`, and an item that is not in stock at all 400
    `inventory_item_not_found`. Units that are added at a fee the seller has not seen are 409 `fee_quote_stale`,
    with the terms of now, also where they are too many, and 400 `listing_price_below_fee` where the
    fee would be more than the price. A listing that sold every unit, or a card without its certificate's number, does not go on
    sale: 409 `listing_quantity_sold` and `listing_certification_number_required`. One without the evidence the
    policy asks for is 409 `listing_evidence_incomplete`, and says what is missing. One whose rules cannot be told
    before more of its item is known is 409 `listing_item_details_loading`, and so is the number of its certificate.
    One whose item may sell in an eBay listing is 409 `listing_listed_elsewhere`. Where Channels cannot be asked it is
    503 `listing_outside_check_unavailable`, and the same request can be sent again. Neither stores anything.
31. A new listing is refused in this order. A field it does not know, or another scope than `native` and
    `channel-only`, is 400 `listing_request_unknown_field`, and a price in no currency 400
    `listing_price_currency_invalid`. What a page shows of the item and cannot is 400
    `listing_inventory_snapshot_invalid`, and so is what Inventory does not record. An item, shown or not, or a
    listing by an id nothing can be stored under is 400 `listing_request_id_invalid`. An item the account does not
    have is 400 `inventory_item_not_found`, one whose card nobody has measured 409
    `listing_shipping_measure_missing`, and one whose place has no whole address 409
    `listing_ship_from_address_missing`. A price below its fees is 400 `listing_price_below_fee`. A price that is none, limits over what is listed and a quantity as in 30 are 400 `listing_command_rejected`, and
    so is one that is only on sale elsewhere without a quantity or in a currency nobody pays in. The number of a
    card in a slab has to have the form the policy asks for, 400 `listing_certification_number_invalid`. A snapshot
    sent as text counts as none if the text is no JSON. JSON that cannot be held here, such as half of a surrogate
    pair, is 400 `listing_inventory_snapshot_invalid`.
    What a page shows, once Inventory records the same, is kept as Marketplace's own row of the item, with the
    version of the item's history it was read at. A row that is as new already stays as it is.
32. An item that a page shows, and whose place has no address in Inventory, is 400 `inventory_item_not_found`. One
    whose events, or those of its place or its holds, do not hold together, is 500. Nothing is stored for either. A name that made a listing at one id is no name for a
    listing at another, or at none: 500, and nothing is stored.
33. A batch names its kind, `listing.pause` or `listing.withdraw`, and 1 to 500 listings. Another kind and a field it
    does not know are 400 `listing_request_unknown_field`, a name that is none 400 `invalid_attempt`, and a list that
    is none, or an id nothing can be stored under, 400 `listing_request_id_invalid`. Then nothing is changed. Prices
    are refused so too, whatever their number, and with 400 `listing_price_currency_invalid` for one in no
    currency. Only a price for an id nothing can be stored under is `error` by itself, and nothing is recorded of
    it. A row of them without a listing is left out. Of a listing that comes twice with different prices the first
    counts, and the other is `conflict`.
34. A listing that is refused, such as one of another account, is `error` in an answer that is 200, and one that was
    changed otherwise under the same name, or that another change came before, `conflict`. Why is not told.
    While a request that rests on the listing cannot be settled, a change of it is `unknown`, so it is made when the
    batch is sent again once that request has ended. Each listing is changed by itself, and one that has to wait
    keeps no other from being changed.
35. A form or a reference that is none is 400 `invalid_attempt`. A form that is another than what is recorded under
    its name, and one whose record cannot be read or stored, are 409 `history_incomplete`. A form the pages do not
    have is told that nothing is kept of it, with `null` for its reference.
36. What a photo shows, the order of the photos and that one is shown no longer are changed without a name, so a
    change that is sent twice is made twice, and one another change came before is 409 `listing_changed` and stores
    nothing. A photo
    the listing does not show, an order that does not name each shown photo once, a place or a view that is no
    short name in lower case, a time of capture that is not written as `2026-12-01T10:00:00Z` is, with or without
    parts of a second, and a withdrawn listing are 400 `listing_command_rejected`. A description of a photo may not
    hold what a review may not, with the same codes, unless the photo says it already. What several photos show is
    said at once by 1 to 200 entries, each with a photo and its place, and is stored for all of them or for none. A
    photo that shows it already is passed over, so the same request sent again stores nothing, and one that another
    change came before is decided again, at most five times in all. A photo the listing does not show is 409
    `listing_photo_view_gone`, one chosen for another's place is 400 `listing_photo_view_taken`, and one whose
    picture shows another place too is 400 `listing_photo_view_same_picture`, each with the `photoId`.
37. An offer that cannot be accepted is 409 and says what it was: `offer_not_open` for one that is not open, or whose
    buyer is away or not active, `offer_already_accepted`, `listing_not_eligible` for a listing that is not the
    seller's, not on sale or of another product, or whose item may sell in an eBay listing,
    `listing_evidence_incomplete` and `listing_seller_trust_incomplete` for one that lacks what the policy asks for, `listing_item_details_loading`
    for one whose rules cannot be told before more of its item is known, and `fee_quote_stale`, with the
    terms of now, for a fee the seller has not seen. An offer that follows a policy is `managed_offer_held` where the
    policy asks for nothing now, `managed_offer_refresh_required` where it asks for another price or its price is not
    on record yet, and `managed_offer_conflict` where another change came before. One's own offer, one below its fee, a
    seller who is away and too little in stock are 400 `validation_failed`.
38. An order without a place is 409 `listing_quantity_reached` or `seller_order_capacity_reached`, with the numbers.
    Where Ordering or Channels cannot be asked it is 503 `offer_order_admission_unavailable`. Nothing is stored for
    any of them.
39. A batch is named by a text of 1 to 512 characters without space around it or control characters, and has 1 to 100
    offers. An acceptance under another one is 400 `validation_failed`, unless that offer was accepted so before, and
    so is one of a listing with a photo whose time of capture cannot be read. Neither is stored or takes a place.
40. What became of a change is `committed`, with what it changed and its version, `not-observed`, `conflict` for another
    request under the same name, or `ambiguous` where its history cannot be read, a database that fails among it. A
    listing's, an offer's, a policy's or a setting's name that is of another request is told as `not-observed`. A
    kind, a name, a target or a hash that is none is 400 `invalid_attempt`. A listing that was asked for at an id of
    its caller's is found if the question names that id as `listingId`. A change that is `committed` is told with
    the headers of its commit, as its own answer had them. Where the history under the name of an accepted offer
    cannot be read, it is `ambiguous` for whoever asks.
41. Photos that are added, and one that takes the place of another, are made and kept first and named by the listing
    then. What was kept is removed again where the listing does not name it: after a refusal, after a failure, and
    where another change came before, which is 409 `listing_changed`. Only where nobody knows whether the listing
    names a photo do its files stay. A request that is sent twice adds its photos twice, and it runs to its end
    when its caller leaves.
42. One photo of a host is made at a time, and the requests take turns by photo. Three uploads are in line at once and
    two of an account, ten downloads and five of an account; one more is 503 `listing_photos_busy` with
    `Retry-After: 60`. An upload begins no photo after 40 seconds, which is 503 `listing_photos_too_slow` and stores
    nothing. A photo over the policy's size, of a kind other than JPEG, PNG or WebP, one too many, and one that takes
    the place of a photo the listing does not show, are 400 `listing_command_rejected`. A picture that cannot be read,
    and pictures that come to more than the policy allows, are 400 `listing_evidence_invalid`.
43. A photo as a JPEG is made from the kept copy for each request, and counted before that: 30 in ten minutes for an
    account, unless a policy says otherwise. One that is not shown, or whose file is gone, is 404.
44. A new listing that comes as a form is the one a body with the same fields makes, under the same name. Its photos are
    made after its price was found good and before its evidence is asked for, and the event that makes the listing
    names them. Sent again it makes none. At an id that is a listing already they are added to that one, each time
    they are sent.
45. The TypeScript API answers these four where a setting for photos is missing, where the form does not fit into
    what is free of the 64 MiB for files or says more than 1 MiB beside them, and where the program that makes the
    pictures does not start or does not answer. Nothing was stored then. A download that took 20 seconds here goes there
    too, and then takes both times. Without the settings for photos a new listing is still made here from a form of up to
    1 MiB that has none. One of an item that only its page has shown so far is 503 `listing_photos_busy` instead, as
    the item is stored by then. An environment may leave the upload, the replacement and the JPEG to the TypeScript
    API by name. That says nothing of a new listing's form, which goes by the settings for photos alone.
46. What a rule of the evidence policy can name is told whole, but for the cards and the products. Of each of these the
    first 50 are told, and `hasMoreCatalogItems` and `hasMoreProducts` say whether there are more. `search` narrows both:
    each of its words has to be in the card's title, its set or its number. What `catalogItemId` and `productId` name,
    each as often as it is given, is told besides, and an id there is none of is left out.

## Proof

`deployables/platform-api/__tests__/native-marketplace-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer. `native-marketplace-writes-parity.test.ts` beside it
does the same for the changes. So do `native-marketplace-listing-create-parity.test.ts`, `native-marketplace-listing-changes-parity.test.ts`,
`native-marketplace-listing-stock-parity.test.ts`, `native-marketplace-listing-photos-parity.test.ts`,
`native-marketplace-listing-reports-parity.test.ts` and `native-marketplace-listing-batches-parity.test.ts` for those of
listings,
`native-marketplace-offers-parity.test.ts` and `native-marketplace-offer-acceptance-parity.test.ts` for those of offers, `native-marketplace-offer-policies-parity.test.ts`
for policies and `native-marketplace-offer-payments-parity.test.ts` for how offers are paid, and
`native-marketplace-evidence-policies-parity.test.ts` for the steps of an evidence policy. They compare what the
two sides stored, and end hosts while they store. `native-agent-marketplace-parity.test.ts` asks for what agents read, and
compares what is kept of each call, and `native-agent-marketplace-changes-parity.test.ts` changes what they may. All of them are run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own.

`native-marketplace-listing-photo-files-parity.test.ts` does so for the photos that come as files, and
`native-marketplace-listing-forms-parity.test.ts` for the new listings that bring theirs. Both compare the files that
were kept besides. They are told two paths more: `PLATFORM_API_NATIVE_PARITY_PICTURE_MAKER`, the picture maker built from
this tree, and `PLATFORM_API_NATIVE_PARITY_PICTURE_LIBRARY`, the libvips that sharp ships with.
