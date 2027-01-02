# Fulfillment API

Sixteen reads of the shipments an account is sent and sends, of what it picks, of how it ships, of what
comes back to a facility, and of what an operator asks about a seller, and forty-one changes: ten of a
shipment, two of the lists a seller picks from, nine of a seller's label batches, six of the labels that bring
an order back, two of where a channel's order ships, three of the packages of a batch, three of how a seller ships,
what an operator lets a seller do, and five of what a facility takes in, under `/api/marketplace`, and what
EasyPost reports of parcels and refunds, for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `fulfillment`. Both read the same
tables and write the same events, so requests may be split between them. `PLATFORM_API_NATIVE_EXCEPT`
hands routes back: `fulfillment:writes` all forty-two changes, or a single one by its name, such as
`POST /api/marketplace/account/sales/shipments/{id}/cancel`.

Ten changes ask EasyPost: a shipment's label is bought or voided, and the labels of a batch and those of a return
are priced, bought, checked and voided. A sheet of labels is made of the files EasyPost keeps, and nothing here
keeps one. The pictures a facility takes are kept in a bucket. Where the TypeScript API writes while it reads, this
leaves the request to it (points 9 and 15 of what it refuses).

| Route | Handler |
| --- | --- |
| `GET /account/shipments` | `shipments.rs` |
| `GET /account/shipments/{id}` | `shipments.rs` |
| `GET /account/sales/shipments` | `shipments.rs` |
| `GET /account/sales/shipments/command-center` | `command_center.rs`, `actions.rs` |
| `GET /account/sales/shipments/packing-slips` | `shipments.rs` |
| `GET /account/sales/shipments/{id}` | `shipments.rs`, `actions.rs` |
| `GET /account/sales/shipments/{id}/mutation-recovery` | `recovery.rs` |
| `GET /account/sales/channel-picks/ready` | `pick_queue.rs`, `pick_sources.rs` |
| `GET /account/sales/channel-shipping-preferences` | `preferences.rs` |
| `GET /account/seller-shipping-setup` | `setup.rs` |
| `GET /guest/seller-shipping-setup` | `setup.rs` |
| `GET /operations/return-intake` | `returns.rs` |
| `GET /operations/return-intake/resolve` | `returns.rs` |
| `GET /operations/return-intake/evidence/{attachmentId}` | `evidence.rs` |
| `GET /operations/accounts/{accountId}/seller-shipping-support` | `setup.rs`, `operator.rs` |
| `GET /operations/accounts/{accountId}/unshipped-orders` | `unshipped.rs` |

The changes of a shipment are below `/account/sales/shipments/{id}`. Their handler is `changes.rs`, and
`packing.rs` decides them. The two of its label have `labels.rs`, with `label_request.rs` for what is asked
for and `label_operations.rs` for the row that says who may ask the carrier.

| Route | What it asks for |
| --- | --- |
| `POST /packing/start` | Packing begins |
| `POST /packing/lines/{lineId}` | A line is packed (`confirmed`), up to a `confirmedQuantity`, or no longer |
| `POST /pack` | All is packed, in `packageCount` packages |
| `POST /dispatch` | The parcel is on its way |
| `POST /deliver` | It arrived |
| `POST /return` | It came back, with a `reason` |
| `POST /exception` | It is held up: an `exceptionType` with `notes` |
| `POST /cancel` | It is not sent, because its order was cancelled |
| `POST /label/purchase` | Its label is bought, by the shipment's plan or by the `serviceLevel`, addresses and package sizes in the body |
| `POST /label/void` | Its label is voided, and its refund asked for |

The other changes are these.

| Route | What it asks for | Handler |
| --- | --- | --- |
| `POST /account/sales/channel-picks/preview` | What a list of these orders would be. It stores nothing | `pick_session.rs`, `pick_list.rs` |
| `POST /account/sales/channel-picks/session` | A list is opened where it was left, or what was counted of it is saved | `pick_session.rs`, `pick_list.rs` |
| `POST /account/sales/channel-postage/ready` | The orders to choose from for labels, and the batches that are not finished. It ends a purchase that waited for its package | `postage.rs`, `pick_queue.rs`, `channel_labels.rs` |
| `POST /account/sales/channel-postage/preview` | The labels of a selection with their prices, before any is bought. It keeps the prices, and the selection when the wallet cannot pay for all | `label_review.rs`, `review_words.rs`, `label_orders.rs` |
| `POST /account/sales/channel-postage/buy` | The labels of a review its seller confirmed are bought, as many as one request can. Sent again, it goes on with the rest | `label_purchase.rs`, `label_operations.rs`, `channel_labels.rs` |
| `POST /account/sales/channel-postage/check` | It is found out what came of a label nobody has the answer for | `label_check.rs`, `label_purchase.rs` |
| `POST /account/sales/channel-postage/void` | A label that was bought goes back to the carrier | `label_void.rs`, `label_check.rs` |
| `POST /account/sales/channel-postage/batch` | How a batch stands. It stores nothing | `postage.rs`, `label_words.rs` |
| `POST /account/sales/channel-postage/documents` | The packing slips of a batch, and which packages its sheets of labels have. It may keep a corrected address longer | `label_slips.rs`, `label_plan.rs` |
| `POST /account/sales/channel-postage/labels` | The labels of a batch of one size and mode as one PDF, by `part`. It stores nothing | `label_sheets.rs` |
| `POST /account/sales/channel-postage/drop` | Another label for an order is given up before it is bought | `postage.rs`, `channel_labels.rs` |
| `POST /account/sales/channel-postage/ship-to` | Where a channel's order ships, and whether the seller may correct it. It may keep a correction longer | `ship_to.rs`, `pick_sources.rs` |
| `POST /account/sales/channel-postage/ship-to/correct` | The address of such an order is corrected, or the marketplace's is used again | `ship_to.rs` |
| `POST /account/sales/channel-postage/return-label` | An order's return labels, and whether another can be bought. It stores nothing | `return_labels.rs`, `return_words.rs` |
| `POST` to `/find` below it | The seller's shipped orders with one number. It stores nothing | `return_labels.rs` |
| `POST` to `/review` below it | What one return label costs from the buyer's address the seller typed. It stores nothing | `return_labels.rs` |
| `POST` to `/buy` below it | The return label reviewed is bought | `return_labels.rs`, `label_sale.rs` |
| `POST` to `/check` below it | It is found out what came of one nobody has the answer for | `return_labels.rs`, `label_check.rs` |
| `POST` to `/void` below it | One that was bought goes back to the carrier | `return_labels.rs`, `label_void.rs` |
| `POST /account/sales/channel-postage/packages/{packageId}/pack` | A package with a label is packed: all of it, or its lines by `counts` | `packages.rs`, `package.rs` |
| `POST` to `/ship` below `/account/sales/channel-postage/packages` | These packages left | `packages.rs`, `package.rs` |
| `POST /account/sales/channel-postage/packages/{packageId}/write-back/{recordId}/retry` | A channel that refused what it was told of a parcel is told again | `packages.rs`, `package.rs` |
| `PUT /account/sales/channel-shipping-preferences` | How the account packs and sends its channel orders | `preferences.rs` |
| `PUT /account/seller-shipping-setup` | Where the account ships from, and how it makes labels | `setup.rs` |
| `PUT /guest/seller-shipping-setup` | The same for the list a guest sells from | `setup.rs` |
| `POST /operations/seller-shipping-support` | Which labels an operator lets a seller make | `setup.rs`, `operator.rs` |
| `POST /operations/return-intake/evidence` | A picture of what arrived is drawn anew and kept, for the change that will name it | `evidence_upload.rs`, `evidence.rs` |
| `POST /operations/return-intake/{returnShipmentId}/complete` | A parcel arrived that somebody waited for | `taking.rs`, `evidence.rs` |
| `POST /operations/return-intake/unidentified` | A parcel arrived that nobody could name | `taking.rs`, `evidence.rs` |
| `POST /operations/return-intake/{returnShipmentId}/corrections` | What was written down wrong about a parcel that was taken in | `intake.rs` |
| `POST /operations/return-intake/unidentified/{unidentifiedPackageId}/reconcile` | Which return a parcel without a name belongs to | `intake.rs` |

`POST /api/fulfillment/provider/postage/webhooks` is where EasyPost reports. `webhook.rs` checks who sent a report and
reads it, and `carrier_events.rs` stores it and does what it says, by the rules of the
[worker's job](../carrier-event-retry-runner/README.md) that tries it again.

Every route of the TypeScript is here. A test fails when it gains another.

`for_attention.rs` answers no route. It tells the [seller
desk](../../../../../marketplace/features/seller-desk/api/seller-desk-api/README.md) of Marketplace which
shipments are not on their way, how many orders of other channels are ready for a label or wait for the
seller first, and how many packages have a label and are not marked shipped. When an order has to be
prepared before it can be counted, or without the carrier's account, it leaves the count to the
TypeScript API.

## What agents read

At `/mcp`, `agents.rs` answers these tools and one address with what the read of a route finds. The
[host](../../../../../../deployables/platform-api/native/README.md#what-agents-find) decides who may call them, and
answers one only while each route it tells of is native.

| Tool or address                                               | Route under `/api/marketplace`                                        |
| ------------------------------------------------------------- | --------------------------------------------------------------------- |
| `fulfillment.list-shipments`                                  | `/account/shipments`, or `/account/sales/shipments` for `side` `sale` |
| `fulfillment.get-tracking`                                    | `/account/shipments/{id}`, or else `/account/sales/shipments/{id}`    |
| `chase-sets://fulfillment/{accountId}/shipments/{shipmentId}` | the same                                                              |
| `fulfillment.get-channel-shipping-preferences`                | `/account/sales/channel-shipping-preferences`                         |
| `fulfillment.get-return-intake-queue`, for operators          | `/operations/return-intake`                                           |
| `fulfillment.resolve-return-intake`, for operators            | `/operations/return-intake/resolve`                                   |

The first 50 shipments of a list are told. A parcel is told as how far it has come, with the carrier's events; the
address tells all that the side of it which asks may see. That no return is expected under an identifier, or more than
one, is told as an `outcome` and not as a failure.

## What agents change

`agent_changes.rs` answers these tools at `/mcp`. Each ends in the change of the route beside it. The host looks at who
asks, at what they agreed to and at the form of the key, and answers a tool only while its route is native.

| Tool                                                      | Route under `/api/marketplace`                         |
| --------------------------------------------------------- | ------------------------------------------------------ |
| `fulfillment.update-channel-shipping-preferences`         | `PUT /account/sales/channel-shipping-preferences`      |
| For operators: `fulfillment.complete-return-intake`       | `POST /operations/return-intake/{id}/complete`         |
| `fulfillment.correct-return-intake`                       | `POST /operations/return-intake/{id}/corrections`      |
| `fulfillment.record-unidentified-return-package`          | `POST /operations/return-intake/unidentified`          |
| `fulfillment.reconcile-unidentified-return-package`       | `POST /operations/return-intake/unidentified/{id}/reconcile` |

1. Preferences are saved whole, over the version they were read at. A refusal names the field it is about and says what
   to do next, in one text.
2. Nothing at a facility can be tried without doing it: `dryRun` is refused.
3. The pictures of a parcel were uploaded before. Each is looked up in the private bucket and compared with what the
   call says of it, before anything is stored. Without a bucket here, a parcel cannot be taken in or recorded.
4. The times of pictures must be full times with their zone. At a route the TypeScript API answers any other; a tool
   refuses it.
5. A parcel that was taken in already is seen again, which changes nothing of how it was. One without a name that was
   recorded already is left as it is. When two calls record it at once, the later is refused and can be
   sent again.

### The steps of a shipment

`agent_shipments.rs` answers these for the seller, for a shipment of their own. Each also needs the read of what was sold
(`GET /account/sales/shipments/{id}`).

| Tool                                   | Route under `/api/marketplace/account/sales/shipments/{id}` |
| -------------------------------------- | ----------------------------------------------------------- |
| `fulfillment.advance-shipment`         | `POST /packing/start`, and each step that can be next       |
| `fulfillment.purchase-label`           | `POST /label/purchase`                                      |
| `fulfillment.void-label`               | `POST /label/void`                                          |
| `fulfillment.cancel-shipment`          | `POST /cancel`                                              |
| `fulfillment.dispatch-shipment`        | `POST /dispatch`                                            |
| `fulfillment.raise-shipment-exception` | `POST /exception`                                           |

1. The key of a call is the name of its attempt, and Fulfillment keeps it, as it does for the routes. The same key
   sent again is told what it did, at the tool and at the route, whatever the shipment's page shows by then.
2. `fulfillment.advance-shipment` takes the one step that is next: packing starts, the package is ready, a label is bought,
   the parcel leaves; or the label is given back and the shipment cancelled, where its order was. The step is
   chosen once and stored under the key (`next_step.rs`) before anything is done, so the same key never means a later
   step, also when the step it chose was refused. The same key with another request is refused.
3. What a shipment does not allow in its status is refused in the words of the seller's pages, before anything is stored
   or asked of the carrier. While a payment is disputed, or after it was lost, nothing is packed, bought or sent.
4. A label is bought and given back as at its route, with the same checks and the same record of what the carrier was asked.
   Where this host has no account at the carrier that it can use, the TypeScript API answers the three tools that may need one.
5. `fulfillment.advance-shipment` may end in the change of any route of a step, or tell what one did. It is left to the
   TypeScript API while one of them is: `/packing/start`, `/pack`, `/label/purchase`, `/label/void`, `/dispatch`,
   `/deliver`, `/return`, `/exception` or `/cancel`.
6. `dryRun` is refused.

## Who may read what

1. Every route but the two setups, those of a facility and the two of an operator needs `fulfillment.view`
   and reads only what the session's account bought, sold or saved. Another account's shipment is not found, and is left out of
   the packing slips.
2. A buyer is not told what belongs to the seller. The place a parcel starts from, the label, the
   postage and its cost, errors and refunds of the label are null. Conflicts, corrected addresses and
   work on labels are empty, and `payment_hold`, whether a dispute holds the order, is null. Of the carrier's messages a buyer reads the scans: status, detail and time.
3. Of the plan, a buyer is not told the postage policy, which products lack a measure, or why it cannot
   be a letter.
4. Both sides read the address a parcel goes to. No address, and nothing else of a shipment, is logged.
5. What became of a change is told to the shipment's seller, for the `Idempotency-Key` the change was sent
   with. A shipment of another seller or tenant, and one that does not exist, are refused in the same words.
6. An account's shipping setup is told to any session of the account but that of a guest who buys. A
   guest's is told for the list `X-Checkout-Anonymous-Sell-List-Id` names.
7. What comes back to a facility is told to who holds `return-intake.view`, which no role of a seller or a
   buyer has. They read all of a return: both addresses, the label, its cost, and who took the parcel in.
   A return is found only at the facility it is expected at. The changes need `return-intake.manage`.
   A picture is told to who may read the parcel it is of, by the facility that took it in, and until the day
   it is kept for.

8. An operator is a platform administrator with a session of their own. For what a seller may do with
   labels, Identity's own events of the membership must say so too: the role a session has is a copy. An
   operator reads which labels an account may make and which it chose, never where it ships from.
9. What a seller still has to ship is told to an operator who also holds `accounts.manage`, as counts only.
10. What there is to pick is told to who holds `fulfillment.view`, of the account's own channel orders. It says
    which cards, where they are and for which order, never who bought them or where they go. Only who
    holds `fulfillment.manage` too may save a list.

A test compares the columns kept from a buyer with those the TypeScript names.

## How a shipment is changed

1. A change needs an `Idempotency-Key`, a lower-case UUIDv4, and `fulfillment.manage`. The key is looked
   at first, then who asks, then the body.
2. The shipment must be the caller's own. A shipment of another seller or tenant, and one that does not
   exist, are refused in the same words.
3. What the shipment is by now is read from its own events, so a change does not wait for its page to be up to date.
   The answer names what to wait for before the page is read.
4. The change and a receipt of its key are stored together or not at all. The same request with the same key
   is answered from the receipt and changes nothing. The key with another request is refused.
   A key that an agent was given for its next step binds the agent's own tools. Whoever names the change here is
   not asked about it, as in the TypeScript API.
5. A change that is already so stores the receipt alone and tells the version there is. One the shipment's
   state does not allow is refused for good: its key is told the same the next time.
6. When another writer is first, the change is decided again from what is stored then, three times in all.
   After that it is told as a failure on our side, and may be sent again with its key.
7. A shipment is not sent while Stripe reviews its payment. That is looked at after the receipt, so a request that
   was carried out is told again during a later review. A shipment without its page is neither sent nor cancelled.
8. While a dispute of the payment holds the order, and once it was lost, the shipment is neither packed nor sent
   nor marked as delivered: 409 `payment_disputed`. That is looked at after the receipt and before point 7. It ends
   once the parcel has left or the shipment was cancelled. The other changes stay possible.
9. A seller cancels only a shipment that is being packed or needs a label, and only after its order was
   cancelled. That is looked at after the receipt too. What points 7 to 9 refuse leaves no receipt, so the same
   key may be tried again.
10. While an order group holds a shipment, it is not started, packed, held up or cancelled. The caller is asked
   to try again, and no receipt is stored.

What other contexts do about a change follows from its event alone, so it does not depend on which host
stored it.

## How a label is bought and voided

1. The host needs `EASYPOST_API_KEY`, and `EASYPOST_MODE` where the key is not a test key. `EASYPOST_API_BASE_URL` is for
   tests. Without a key both routes are left to the TypeScript API. The key is only sent to EasyPost.
2. The `Idempotency-Key` names one operation of the seller's, a row of `fulfillment_postage_label_operations`.
   It is stored as `invoking` and committed before EasyPost is asked. When that commit is not certain, nothing is
   asked.
3. A label's place has one operation at a time: a purchase that is under way, or whose outcome is not known, keeps
   every other key out. Its row says so in the database, whichever host or worker made it.
4. EasyPost is asked once. An answer that is not known for certain, such as one that never came, leaves the
   operation `ambiguous`. No request asks again: the [reconciliation](../postage-operation-runner/README.md) looks
   up what became of it. When EasyPost turns a void down, its shipment is read once, which settles whether a refund
   stands. That page also says what is stored when it stays unknown.
5. Only a clear refusal before anything was sold ends the operation, and the seller may then buy with a new
   key. The shipment records why.
6. What was bought is stored first, and then recorded on the shipment in one transaction with the end of the
   operation. When the second step does not happen, a repeat with the same key does it, or the reconciliation does.
7. A label without the insurance its postage policy asks for is not used. Its operation is closed and its void
   reserved in one statement, and the seller is told to buy again.
8. A repeat with the same key is told what became of the first request, and asks nothing. The key with another
   request is refused, and so is a key that made another step of the shipment.
9. An address other than the shipment's own needs an `overrideReason`. The shipment records both addresses, the
   reason, who asked and when. What the plan's postage policy does not allow is refused before the carrier is
   asked.
10. A label is voided with the account it was bought with. One of another account or mode is refused.
11. What the seller pays for a shipment's label is not decided here. Its purchase and its void read and change no
    balance.
12. While a dispute of the payment holds the order, and once it was lost, no label is bought for it: 409
    `payment_disputed`. That is looked at before the operation is stored, and again just before the carrier is asked.
    An order held in between gets the same answer, and its operation ends as `payment-disputed` without a request to
    the carrier. When something fails on our side before the carrier is asked, the operation ends as
    `failed-before-carrier`, and the seller can start a new one. A repeat of an earlier purchase is still told what
    became of it, and a label may still be voided.

## How the carrier's reports are taken in

1. The host needs `EASYPOST_WEBHOOK_SECRET` beside the account's key. Without either it relays every report. The secret
   is in no answer and no log.
2. A report is looked at only when it was signed with that secret, for this path, not more than a minute ago and not more
   than 30 seconds ahead. What the signature says is compared in constant time. Nothing is stored of any other.
3. A report is stored first, under its own id and with a hash of what it says. The same id again does nothing when the
   report is done, and with another hash it never does anything.
4. Then this request takes it for a minute, and does all that it says in one transaction with its end: what the shipment or
   the return records, how the void ended, and the receipt of a return's scan. What another writer came before, or what the
   database refused, is tried three times.
5. A report that finds no shipment and no return stays `unmatched`, and one whose request failed stays as it was stored.
   The worker's job tries both again, for two and a half days. EasyPost sends a report again too until it is answered
   with 200.
6. A report whose rows contradict each other is set aside as `quarantined`, as in the TypeScript.
7. An event is stored for the seller of the shipment, or for the platform where it is a return's, by nobody's request, so
   it has no trace.

## What a seller picks

1. An order is ready to pick while its channel shows it as ready to ship, the stock it took is recorded, and
   nothing was done with it here after its label. A list has 1 to 100 of them, each once.
2. What was accepted is read from the order's own events. A large one is kept in parts, whose digest must fit.
   Which stock its lines took is asked of Channels, which card each is of Catalog, and which printing and
   language of the seller's own links in Inventory first. A card that is not linked is told in its channel's words.
3. A list has one row for each card in each place. A row's id is made of the work it stands for and of what is
   known of the card. A count belongs to its work, so it drops out with it.
4. The counts are kept in the events of the list's first order, and each other order names that one. A list is
   saved over the state its picker saw, with the version of every order in it. When an order was sent, or
   another picker was first, it is 409 `progress_changed`. The same save sent again is told again.
5. Orders that are in another saved list leave it only for a picker who was told: `replacesSaved` in the answer,
   and `replace` in the request. Otherwise it is 409 `selection_in_use`.
6. How somebody last sorted is theirs alone. Opening a list with another `sort` stores it.

## How a seller's label batches are told

1. A batch is what a seller confirmed once, named by its `attempt`. How each package stands is read from its purchase in `fulfillment_postage_label_operations`, so
   a batch is told the same whichever host or worker bought it.
2. A batch is read only by the seller who confirmed it, and only while each of its orders is still theirs.
   All need `fulfillment.view`, and `drop` needs `fulfillment.manage` too. None asks
   EasyPost for anything, but all are left to the TypeScript API while the host has no account there: which
   labels count is a matter of the account's mode.
3. `ready` tells the orders to pick without those that have a label or one that is being bought, and up to five
   batches with something to buy, to check or to send, the newest first. An order whose label is bought for
   another order's package has a purchase of its own that waits for that one. `ready` ends it once the other
   was bought or was not.
4. Only another label for an order that had one is dropped, and only while its purchase did not begin. When
   nobody recorded the purchase yet, it is recorded first and then closed, so that a confirmation that arrives later
   finds it dropped. A purchase that begins takes the same claim, so it is either bought or dropped.
5. A purchase that is dropped is closed in three steps: why it closes, then the money held for it in the
   seller's wallet is returned, then its end. When a step does not happen, the next request or the reconciliation
   goes on from there, and the money is returned once. A test account holds none.
6. A label that was confirmed more than 15 minutes ago and has no purchase is never bought. Dropping it stores
   nothing.

## How labels are reviewed before they are bought

1. `preview` needs `fulfillment.view`. It plans a label for each order of the selection as it stands now, with the
   seller's preferences and the postage policy in force, and says why an order gets none. Orders that go to the same
   place share a package, unless one of them is to ship on its own.
2. EasyPost is asked for the price of each package. That creates a shipment there and buys nothing. With an account
   that is no test account it is only asked where `CHASE_SETS_LIVE_CHANNEL_LABELS_ENABLED` is on. Elsewhere the
   review says that labels are not sold here, and asks nothing.
3. Eight prices are asked for at a time, and none is begun after 20 seconds. Then the answer says how many there are,
   in `quoting`, and the same request with its `attempt` goes on from there. Prices are kept in the events of the
   review for 15 minutes, by a hash of all that is asked of the carrier. When they cannot be kept, there is no review.
4. The `digest` names what the seller saw: the orders at their versions, the packages, their prices and which of them
   the wallet pays for. `buy` compares it.
5. The wallet is only read, and only with an account that is no test account. Nothing is held for a review. When the
   wallet does not pay for every package, the selection is kept, and a request with nothing but the `attempt`
   reviews it again.
6. An `attempt` that was confirmed already is not used again: the review gets another.
7. Another label for an order that has one is reviewed alone, as a `replacement` or as a `second-box`. An eBay order
   gets no second box, because eBay keeps one tracking number for a line.
8. The addresses are in no answer, event, error or log. What a review keeps names an address only by the hash.

## How the labels of a batch are bought

1. `buy` needs `fulfillment.manage`. It names a review by its `attempt` and `digest`, with the selection that was
   reviewed. The selection is planned again first. When the digest is another by now, or not every price is known,
   it is 409 `rates_changed` with the new review in `preview`, and nothing is stored or bought.
2. A confirmation is stored once, before anything is bought. The same one sent again goes on with the same batch,
   and another one with that `attempt` is refused. One with more than 100 orders or 60 KiB is stored in up to
   16 parts, all in one transaction. When it is sent twice at once, the request whose own review is refused looks
   for the batch of the other one, and goes on with that.
3. A request buys four packages at a time and begins none after 8 seconds. The answer tells the batch as it stands,
   and the same request goes on with the rest. Only the packages the wallet paid for in the review are bought.
   The host answers 503 after 30 seconds. What the request began still goes on to its end, and the same request
   sent again tells what came of it.
4. Each package has one purchase, a row of `fulfillment_postage_label_operations`, whichever host or request came
   first. Every other order of the package gets a row of its own that waits for that one, so that no other label
   can be bought for it. Only who holds the claim of the purchase goes on with it.
5. Once a purchase has its orders, everything is looked at again: that they are still to be shipped, unchanged since
   the confirmation, at the addresses reviewed, with the same parcel and service, and that no other purchase has
   them. A corrected address is compared under the lock a correction takes. Any difference ends the
   purchase, and the seller reviews the order again.
6. The price is held in the seller's wallet before the carrier is asked. A test account holds and charges nothing.
   With an account that is no test account nothing is bought unless `CHASE_SETS_LIVE_CHANNEL_LABELS_ENABLED` is on.
7. One shipment is made at the carrier for a purchase and recorded there. Every later request uses that one, and
   the carrier sells a shipment one label at most.
8. The purchase says `invoking`, and that is committed, before the label is asked for. When the commit is not
   certain, nothing is asked. EasyPost is asked once. When its answer is not known for certain, the purchase is
   `ambiguous`, and `buy` does not ask again: `check` or the [reconciliation](../postage-operation-runner/README.md)
   finds out what became of it. A label that costs more than its review said is not bought.
9. A label is stored first, and then charged and recorded on its orders. When the second step does not happen, the
   next request or the reconciliation does it, and it is charged once.
10. A label without the insurance that was asked for is not used and not charged. Its void is reserved in the
    transaction that takes it from its purchase, and EasyPost is asked for the refund once nothing is held for it.
11. When something cannot be read or stored, no other package begins in that request. When only the state of a
    package's orders cannot be told now, that package waits, and the others go on. A purchase that did not say
    `invoking` yet is let go of at once then, so the next request goes on with it. The TypeScript API lets
    some of them wait until their claim lapses.
12. Another label for an order that has one is only begun within 15 minutes of its confirmation. After that its
    purchase ends.

## How a label is checked and voided

1. `check` and `void` name a batch by its `attempt` and a package by its first order's `recordId`. Both need
   `fulfillment.manage`, and answer with the batch as it stands.
2. `check` settles a purchase that is `ambiguous`, or that says `invoking` after its claim lapsed. EasyPost is asked
   for the one shipment the purchase named. A label on it is stored and charged, and one without its insurance is
   given back as when it is bought.
3. A label EasyPost refunded already is not charged: its purchase closes and what was held goes back. While a refund
   is undecided, nothing is charged and nothing closes.
4. A shipment without a label is bought now, under the claim of its purchase, but only when its package can still be
   bought exactly as reviewed and its price is held. Any other answer than a label leaves the purchase as it is, for
   the next check or the reconciliation. No check makes a second shipment.
5. A purchase whose label was stored and not charged is charged. In any other state `check` changes nothing.
6. `void` takes a label that was bought with this account, in this mode, and whose package was not sent off. Its void
   is stored under the lock of its purchase, which marking the package shipped takes too, and before EasyPost is
   asked. There is one void for each label. Asked again, `void` goes on with that one. It is read under that lock
   and only stored where there is none, so requests about one label at once never wait for each other in a circle.
   A request that waited until the label was given up tells how its void stands.
7. Once EasyPost takes the request, the purchase closes, with the places of the package's other orders, so that each
   order can have a new label. The postage goes back to the wallet once, when EasyPost says that it is refunded.
   Until then the void stays open for the [reconciliation](../postage-operation-runner/README.md).
8. A label EasyPost refuses to refund stays bought and can be used. With `withoutRefund` its seller gives it up all
   the same, and pays for it. The label of a test account is always given up.
9. When EasyPost does not answer, the void is stored, the package says so, and the reconciliation asks again.

## How a label brings an order back

1. A return label goes from the buyer to the place the order shipped from. It is a purchase of its own kind: no
   read that ships an order, counts its labels or tells a channel of a parcel finds it. All six routes need
   `fulfillment.view`, and `buy`, `check` and `void` need `fulfillment.manage` too.
2. The buyer's address is the one the seller types. It goes to EasyPost with the review and with the purchase, and
   is told back by the review alone. It is in no table, event, error or log: the purchase keeps the hash of all that
   was asked of the carrier.
3. An order has room for one when it was sent, was planned as one package, and every line shipped from places with the
   same whole address. With a test account, where nothing ships, its test label is enough. Each label it has had must be
   given back: a label that is being bought, is not known yet, or can be used keeps the next one out.
4. The parcel is of the order's planned size and weight, and no smaller than USPS takes. It has no insurance and no
   signature.
5. The `digest` of a review names the order, the hash of what is asked of the carrier, the price, and the return labels
   the order had. A confirmation with any of them changed is 409 `cannot_buy`, and nothing is stored.
6. A purchase holds the place of the next return label after those the order had. Of all that are confirmed at once one
   is bought. The others are recorded as closed, and are told as not bought.
7. It is bought by the same steps as a label of a batch (points 6 to 9 there): the price is held first, one shipment is
   made and named, `invoking` is stored, and only then is that shipment bought. The same `attempt` sent again
   goes on with the same purchase. One that did not begin within 15 minutes is closed.
8. `check` settles it as a label of a batch is settled, and pays it as whoever confirmed it. Without a label on its
   shipment the same shipment is bought. One that never began is closed.
9. `void` stores one void for each label, under the lock of its purchase, before EasyPost is asked. The purchase stays
   as it is, and the void says how the label stands. A label the carrier does not refund can still be used.

## What the packing slips of a batch say

1. `documents` tells one slip for each package, in the order of the batch, and which packages each sheet of
   labels has. A sheet is of one size and one mode, for each hundred packages, so a part always names the
   same packages. Nothing is bought.
2. A package with an order that cannot be read any longer, or that was cancelled, has no slip and is counted in
   `omittedCount`.
3. A slip has the address its label was bought for. A correction cannot change while the label stands, so when the
   marketplace gives another address since, the slip still has the corrected one.
4. A slip names a sender only when it is the one the label was bought with: an address of the order or of its
   place that has the hash the confirmation kept. A batch from before that hash is planned again, and its sender
   told when all that was asked of the carrier is the same. Otherwise `shipFromMissing` says why there is none.
5. What each card is comes from the same sources as the pick list. When they cannot be read, a line has only
   what its order says, and `cardDetailsIncomplete` is set. The slip of a second box lists no cards.
6. How a package was packed and sent, and what its channel made of it, is read from the package's own events.

## How labels are put on a sheet

1. `labels` answers one PDF with a page of the stock's size for each page of each label: 4 by 6 inches for a parcel,
   7 by 3 for a letter. A label is turned when it lies the other way, scaled to fit and centred. It has the packages
   that `documents` counts for that sheet. No label is left out: when one cannot be had, there is no sheet.
2. A label is read only from the host that EasyPost keeps its files on, over HTTPS, without the key, and no redirect
   is followed. It has 15 seconds and at most 5 MiB, and all of a sheet have 32 MiB and 250 pages. Four are asked
   for at once and read together once there is room for all four. The next four follow when these are drawn.
3. A label may be a PDF, a PNG or a JPEG, by its first bytes. A JPEG goes into the sheet as it is, and so does
   the packed picture of a PNG in gray, in colors or of a palette, for a PDF knows how a PNG prepares its rows. A PNG
   of 16 bits, with something seen through or stored in passes is decoded, row by row but for the last, and packed
   again.
4. An image has at most 40 million points. One that is larger or damaged is 503 `labels_unavailable`: a PNG has
   every chunk up to its end, each that carries the picture with a right checksum, and unpacks to exactly its
   points; a JPEG has a frame, a scan and an end mark. A whole PNG that takes more than three times its size and
   256 KiB when it is packed again, or whose rows or palette are not what a PDF can show, is left to the
   TypeScript API.
5. What a PDF says is not believed. `label_sheets/document.rs` finds its objects where they stand, reads no table of
   where they should be and looks up no length. They stay the bytes they are, and what a page refers to is copied
   word by word. Limits hold for one document: 20,000 objects, those that are replaced later counted too, 2 MiB in
   all its streams of objects, 2 MiB in the pages made of several streams, 64 MiB read again for what it refers to
   more than once, 128 brackets in each other, 512 KiB for one object without its stream, and on the sheet twice
   its own size and 256 KiB.
6. A PDF with a password, and one that passes such a limit, is left to the TypeScript API with the whole request.
   So is one whose page is made of several streams, or whose streams of objects are packed, in another way than
   plain Flate, and one that lists a page twice. Nothing was stored by then.
7. A sheet takes as much of the host's memory as it needs, and counts all of it before it is taken: the documents on
   their way, one document's limits, and the sheet so far. It is kept and sent in parts, so there is never a second
   copy of it, and its answer has no `Content-Length`. The most a request may have is the room for large answers,
   32 MiB of a host with 128. A sheet that needs more is left to the TypeScript API. With a larger room the same code
   makes larger sheets, up to the 32 MiB of labels.
8. A label is drawn on a thread of its own, which nothing stops from outside. So it looks whether its caller has
   left at each object, piece of a picture and row, and ends there. Until then it keeps the document, the sheet so
   far and the picture it is at, although the request's room was given back. The longest step is a PNG stored in
   passes, which is decoded in one piece of at most 32 MiB.

## Where a channel's order ships

1. Only the address of a TCGplayer order can be corrected here, and only before its label is bought. It is the one
   the order's own record has, or that of the seller's latest accepted read of the order, which Channels keeps.
   No channel is asked. Where the seller has no TCGplayer connection of that name, the TypeScript API asks
   the channel, and gets the request whole. eBay keeps its addresses, so this only says so.
2. A correction is one row beside the marketplace's address, which never changes. It names that address by a hash,
   its `basis`. When the marketplace gives another address, neither is used until the seller chooses.
3. A change names the revision and the basis its page showed. If either is another by now, it is 409
   `address_stale` and nothing is saved. While a label is bought, being bought or not yet known it is 409
   `address_locked`. Both have the address as it stands in `shipTo`. A change that is sent again with its
   `attempt` is told as saved.
4. The row and its event are stored in one transaction, which holds the same lock per order as a purchase of the
   label. So a change is either seen by the purchase or refused because of it.
5. A correction is deleted 90 days after the marketplace's address beside it was received. If that was a day ago or
   longer and there is a later read of the same address, the correction is kept as long as that one. That is
   the only thing `ship-to` and `documents` store. When a correction was deleted, its last event says so, and the
   order ships nowhere until the seller chooses again.
6. Names and addresses are in the answers and in the seller's own row. No event, error or log has one: the
   event names only which parts changed.

## How a package is packed and sent

1. A package is one label of a batch the seller confirmed, named by the `attempt` of that confirmation. What it holds and what was done to it are read from the events of the
   batch, of its orders and of its own, so nothing waits for a page to be up to date.
2. A batch is read only by the seller who confirmed it, and only while each of its orders is still theirs.
3. A package is packed, and a channel told again, at the version the caller saw. Otherwise it is 409
   `stale_package`.
4. Up to 500 packages are sent at a time, four at once. Each stands on its own: one that cannot leave is told in
   `left` with its reason, and the rest still leave. One that is not packed yet is packed as it leaves.
   Sending it again sends nothing twice. Those that something else came before are looked at again, together and
   once all have been tried, and are sent once more where an order was only moved on by another box. The rows of a
   batch count towards the host's room only while they are read, so that a request that has sent one package does
   not have to wait for much more.
5. That a package left, and that each of its orders did, is stored in one transaction. It holds the row of the
   label, and only a label that stands can be used: nobody asked to void it, and no other label replaces it
   or may do so. An order is marked as sent once, by its first package.
6. The channel is told by the workers, from the events alone.

## How the other things are changed

1. None of them needs an `Idempotency-Key`. Preferences and setups that are saved already are told again, and
   nothing is stored. An operator's change has an `operationId`, which is the id of its event: the same
   operation is told again as it was then, and another one with that id is refused.
2. Preferences need `fulfillment.view` and `fulfillment.manage`. They are saved whole, over the version the
   caller saw. They are held to the limits of the postage policy in force. When another request saves first,
   this one is done if that saved the same, and is refused otherwise.
3. An account's setup is saved by any session of the account but that of a guest who buys. A guest's is saved
   for the list `X-Checkout-Anonymous-Sell-List-Id` names, until that list belongs to an account. Each new
   setup is a place of its own.
4. A setup, and what an operator changes, is decided and stored in one transaction. It holds the same two
   advisory locks as the TypeScript: of the operation, where there is one, and of the owner's stream.
5. An active account that saves a setup before anybody turned shipping on or off for it gets shipping turned on
   in the same transaction.
6. A return is corrected at the version the caller names, or at the one there is when they name none. A
   correction sent again is another correction, or 409 `stale_intake` with the version it named before.
7. A parcel without a name belongs to one return of its own facility. The same return again is told the
   version there is, and another one is refused.
8. A parcel is taken in with one to many pictures. Each is asked of the bucket, one after another, and must be
   what the request says: under the facility's name, of the same type and length, and with the same digest. That is
   done before the return is looked at, and nothing is locked while the bucket is asked.
9. A return is taken in once. After that it is only seen again: that is stored, nothing of how it was changes,
   and the answer has `duplicate` and what was found the first time. Of several who take it in together one is
   first. The others are looked at once more, and whoever is overtaken again is 409 `stale_intake`.
10. One that was cancelled or expired is taken in for quarantine or for a manual review only, and that it came
   nevertheless is stored in the same transaction.
11. A picture is taken in before the parcel it is of, as a form with `facilityId` and the file `evidence`: a JPEG,
   PNG or WebP of at most 10 MiB. The [picture maker](../../../../../platform-operations/features/support-requests/api/native-evidence-pictures/README.md)
   draws it anew, which leaves out what a camera wrote into it, and only that copy is kept. The answer says under
   which name, with the digest, type and length the next change must repeat. Nothing else is stored, and a picture
   no change names is never told to anybody. The same file sent twice is two pictures.
12. A parcel without a name is recorded once under the id its form gives it. The same form again is told the
   version there is, and one with another facility or another custody is refused. Without an id it gets a new one.
   A new one is refused where another already has its custody identifier, at whichever facility, and is told the
   id of the first that has it. Both hosts take the same lock for an identifier in the transaction that stores
   the parcel, and ask the stored events, since the pages can be behind.

## Settings

The pictures of a facility are in the bucket the TypeScript API is given for the photos of a listing, as private
objects. This host uses it when `MARKETPLACE_LISTING_PHOTO_STORAGE_KIND` is `s3` and
`MARKETPLACE_LISTING_PHOTO_S3_BUCKET`, `_REGION`, `_ACCESS_KEY_ID` and `_SECRET_ACCESS_KEY` are all set.
`_ENDPOINT` and `_FORCE_PATH_STYLE` may be. It needs `s3:GetObject` and `s3:PutObject` on `return-intake/*`.

A picture is drawn by a program of its own, which `NATIVE_LISTING_PICTURE_MAKER` and
`NATIVE_LISTING_PICTURE_LIBRARY` name as they do for the photos of a listing. What it does and how much memory it
may take is in the [README of evidence pictures](../../../../../platform-operations/features/support-requests/api/native-evidence-pictures/README.md).

Without a bucket it can use, it leaves the four routes that need one to the TypeScript API, and without the program,
or while that draws a sample otherwise than the TypeScript does, the one that takes a picture in. It does so too where
that API keeps the pictures in a folder, or in the bucket of `CATALOG_ASSET_STORAGE_KIND`, which it falls back to
in production: give this host that bucket under the names above. Staging gives it the bucket and not the
program, so there only taking a picture in is relayed. The other environments give it neither.

## What Checkout asks

Before a Sell List is confirmed Checkout asks whether the seller ships as they saved it, and which labels they can make:
`Setups::resolved`. Both answers are of one read, so of one revision of the setup. For an account that is active and
saved its setup before Fulfillment knew that, shipping is turned on first, as it is when the account opens its settings.

A guest's Sell List becomes that of an account when its seller signs in. Checkout's native route asks
`for_checkout.rs` to end the guest's setup first, as the TypeScript does in its own process. It is one event of
the setup, stored under the same lock as every other change of it. For the same account it is stored once, and
another account is refused. Checkout asks here even where the environment does not name `fulfillment`. It needs
`SELECT` on `fulfillment_account_pages`, `event_store_events` and `event_store_streams`, `INSERT` on the last
two, `UPDATE` on `event_store_streams`, and `USAGE` on the sequence `event_store_events_global_position_seq`.

## Database access

The host reads `DATABASE_URL_FULFILLMENT`, `DATABASE_URL_CATALOG`, `DATABASE_URL_CHANNELS`,
`DATABASE_URL_IDENTITY`, `DATABASE_URL_INVENTORY`, `DATABASE_URL_ORDERING`, `DATABASE_URL_PAYMENTS` and
`DATABASE_URL_SETTLEMENT`, besides what every context needs. Its login needs `SELECT` in the databases of the others on:

1. Ordering: `ordering_postage_policy_pages`.
2. Identity: `event_store_events`.
3. Channels: `channel_fulfillment_orders`, `channels_connection_facts`, `channel_order_lines` and
   `channels_ebay_order_lines`. For where an order ships also `channel_connections`,
   `channel_fulfillment_observations` and `channel_connector_inbound_payloads`, which holds buyers' addresses.
4. Inventory: `inventory_channel_sku_links` and `inventory_storage_locations`.
5. Catalog: `catalog_items`, `catalog_item_product_measures`, `catalog_dimensions`,
   `catalog_dimension_options`, `catalog_external_product_references`,
   `catalog_external_catalog_item_references`, `catalog_source_observations`, `catalog_reference_records` and
   `catalog_reference_record_aliases`.
6. Settlement: `event_store_events` and `event_store_streams`, for what the seller's wallet has. To hold the price of a label, charge it or return it, it needs
   `INSERT` on both, `UPDATE` on the second, and `USAGE` on the sequence
   `event_store_events_global_position_seq`.
7. Payments: `platform_policy_documents` and `payments_wallet_funding_creation_reservations`. With Identity's events
   they say when money the seller added by card can be spent. What has to wait is not offered for a label, and none
   of it is while either does not answer.

In Fulfillment's it needs `SELECT` on:

1. `fulfillment_shipment_pages`, `fulfillment_shipment_line_pages`,
   `fulfillment_shipment_exception_pages`, `fulfillment_shipment_conflict_pages`,
   `fulfillment_order_source_lines`, `fulfillment_payment_dispute_holds` and `fulfillment_account_pages`.
2. `fulfillment_label_address_override_audit_pages`, `fulfillment_postage_label_operations`,
   `fulfillment_postage_provider_events` and `fulfillment_shipment_tenant_resolutions`.
3. `fulfillment_return_shipment_operator_pages`, `fulfillment_unidentified_return_package_pages` and
   `fulfillment_channel_fulfillment_record_tenant_resolutions`, and `fulfillment_channel_package_pages`.
4. `event_projection_blocked_streams`, `event_projection_group_generations`,
   `event_projection_group_revisions`, `event_projection_poison_events`,
   `event_projection_recovery_markers`, `event_store_events`, `event_store_streams` and
   `event_subscription_checkpoints`.

For the changes it needs besides:

1. `SELECT` on `fulfillment_payment_fraud_review_holds`.
2. `INSERT` on `event_store_events`, and `INSERT` and `UPDATE` on `event_store_streams`.
3. `USAGE` on the sequence `event_store_events_global_position_seq`.
4. `INSERT` and `UPDATE` on `fulfillment_postage_label_operations`.
5. `SELECT`, `INSERT` and `UPDATE` on `fulfillment_channel_ship_to_corrections`.
6. For what the carrier reports, `INSERT` and `UPDATE` on `fulfillment_postage_provider_events`, `SELECT`, `INSERT` and
   `UPDATE` on `fulfillment_return_shipment_provider_events`, and `UPDATE` on `fulfillment_shipment_tenant_resolutions`.

## What it refuses and what it keeps

1. A list has 1 to 250 rows, 50 unless asked, and a limit or an offset out of range is held within it.
   One that is no whole number is 400 `invalid_query`.
2. Packing slips are asked for 1 to 100 shipments at a time, each counted once, and otherwise it is 400
   `validation_failed`. They come in the order asked, read four at a time.
3. One shipment tells its last 25 pieces of work on labels and its last 25 messages of the carrier.
4. The command center has every shipment that needs its seller, without pages: the critical ones first,
   then the oldest. Shipments of the same millisecond are in the order of their ids, by the collation
   of the API's Node release, whose tables `Cargo.toml` pins.
5. A stored plan that is no object is told to a buyer as an empty one. Nothing writes such a plan.
6. A database that fails is 500, and so is a time that is stored as `infinity`, which nothing writes.
7. What became of a change is 400 `invalid_idempotency_key` without a key that is a lower-case UUIDv4,
   before anybody asks who the caller is. Otherwise it is told, or 409 `mutation_recovery_unavailable`.
   A history or a database this host cannot read is told as a failure on our side, without its cause.
8. The preferences are those saved last, or the standard ones of the postage policy in force. A policy that
   cannot be read, or lacks a rule, which nothing writes, is 503 `sources_unavailable`. Saved preferences
   that cannot be read are 500.
9. A setup is asked for without a query, and otherwise it is 400 `invalid-input`. One that cannot be read,
   or that what was asked does not explain, is 503 `source-unavailable`. An active account that saved a
   setup before anybody turned shipping on or off for it gets shipping turned on by its first read. That
   stores an event, so this host sends such a request on to the TypeScript API, and answers the next one.
   Whether the account is active is what `fulfillment_account_pages` says.
10. No answer about preferences, a setup, picking or packages may be kept. A 500 is the host's own: it says
    nothing of the account, and is `private, no-cache` like every other, where the TypeScript API says `no-store`.
11. A facility's queue and what a parcel is are asked for with `facilityId`, and the second with `identifier`
    too, without the spaces around them. Otherwise it is 400 `validation_failed`. An identifier is the id
    or the tracking number of a return. One nobody expects there is 404, and one that stands for two is
    409, each with its `outcome` alone.
12. The version of a return is the length of its history, which its next change must name. A history with
    a gap, or with something this host does not know, is 500 and has no version. Nothing writes one.
13. A read that names the writes it must see waits for the projections in `routes.rs`, which are all
    Fulfillment's. One sale, what became of a change to it, the command center and the packing slips wait
    for the shipments alone. The TypeScript API waits for the same ones where
    `Chase-Sets-Read-Target-Context` names Fulfillment, and otherwise for those of the context it names, or
    of others under the prefix.

14. What a seller still has to ship is every order its channel shows as not shipped, but those marked as sent
    here, and every shipment that has not left. A database that fails is 500.
15. The ready orders are told 50 at a time, with how many there are in all, and the first 50 that wait for
    something. A page begins at a `cursor` that is signed for the seller's session, so this host sends a caller
    without a session, which an agent is, on to the TypeScript API. It does the same while the summary of an
    order is missing, or due to be tried again a quarter of an hour after it failed, because the TypeScript
    makes it then. A cursor that is none is 400 `validation_failed`, and one of another session, or after an
    order that is not ready any more, is 409 `selection_unavailable`.
16. A language is told by its English name, as the API's Node release does. The table in `pick_sources.rs` has
    those that Catalog's providers name cards in. Any other is told by its code here.

Of a change of a shipment:

1. Whatever a change is refused for, once its body is read, is 400 `validation_failed`. The words tell the
   caller why, or that it failed on our side. The log has the cause then.
2. A body that is no JSON is 500 for `pack` and `exception`, as in the TypeScript. For a line and a
   return it is an empty object. `null` is 500 for a line. The other four take any body and
   do not look at it, but one that is too large or breaks off is refused as elsewhere.
3. JSON that holds half of a surrogate pair, or a number too large for a double, is 400 wherever a body is
   read, and nothing is stored. The TypeScript reads it, and makes the change where the odd part is not used.
   Taking it for an empty object would clear a line.
4. A history nobody writes, such as a shipment without lines, is told as a failure on our side. The TypeScript
   repeats the rule that was broken.
5. A body of more than the host's limit is 413.

Of a label:

1. What a purchase is refused for is 400 `label_purchase_failed`, and what a void is refused for 400
   `label_void_failed`. That holds for a failure on our side too, whose cause only the log has.
2. JSON that only JavaScript reads is left to the TypeScript API, before anything is stored.
3. After EasyPost answered, a step that meets a failing database or another writer is tried again for up to 20
   seconds. The TypeScript tries once and leaves the rest to the reconciliation.
4. The refund of a label without its insurance is asked for by the reconciliation. The TypeScript asks at
   once too.
5. Rates that name no shipment of the carrier's end the purchase before anything is bought. The TypeScript asks
   for the label of a shipment called `null`.
6. The end of an operation and what the shipment records of it are stored together. The TypeScript stores
   one after the other.

Of what the carrier reports:

1. A report whose signature, or a header of it, is missing or wrong is 400 `postage_webhook_rejected`, which says why.
   One that was signed for another path or at another time is 500 `postage_webhook_processing_failed`, and so is all that
   fails on our side. Only the log has the cause.
2. A report that is no JSON, or whose time or body only JavaScript reads, is left to the TypeScript API, before anything
   is stored.
3. What a shipment or a return refuses to record is 500 in general words. The TypeScript repeats the rule that was broken.
4. When the void it is about moved while the report was taken in, the void is read again. The TypeScript sets the report
   aside as `quarantined`.
5. When the scan of a return is refused, nothing of it is kept but the report itself. The TypeScript keeps a receipt of
   the scan that says nothing.
6. When the worker took the report over meanwhile, the answer is 200 with `pending`.

Of the others:

1. Preferences that are no whole set, or that name no version, are 400 `validation_failed`. One outside the
   limits is 400 `over_limit` with its `field`, and an older version is 409 `preferences_changed`. A policy that
   cannot be read is 503 `sources_unavailable`, and nothing is saved.
2. A setup or an operator's change that cannot be read is 400 `invalid-input`. A guest's list that belongs to an
   account is 409 `invalidated`. An operation that was another is 409 `conflicting-operation`, and so is turning
   shipping on twice. Changing one kind of label before that is 409 `support-not-initialized`.
3. Whoever is no operator is 403 `forbidden`, and an operator whose membership cannot be read is 503
   `authority-unavailable`. A caller with a session is told of a body that is no JSON before that.
4. What is stored and cannot be read, or a database that fails, is 503 `source-unavailable`. For preferences it
   is 500.
5. JSON with half of a surrogate pair, or a number too large for a double, is refused as no JSON. The TypeScript
   refuses it too, except for half of a pair in an address or a reason, which PostgreSQL cannot store.
6. A choice of orders, or counts, that cannot be read are 400 `validation_failed`. An order that cannot be picked
   is 409 `selection_unavailable`, counts that do not fit the list are 400 `invalid_counts`, and a count of a
   card that is known better by now is 409 `rows_changed`.
7. For the four changes of a facility, a body that is no JSON, or `null`, is 500, and so is what point 5
   names. A return nobody expects at the facility is 404 for a correction and when it is taken in, and 409 `reconciliation_conflict`
   for a parcel without a name. A correction the return does not allow is 400 `correction_failed`. What
   cannot be taken in is 400 `intake_failed` or `unidentified_package_failed`, with the reason, and so is a
   picture that is not there or not the one that was kept. A change that another writer went before is 409
   `stale_intake`. For a parcel that is recorded or seen again that is so only when it is overtaken a second time. A
   bucket that fails is 500, and nothing is stored.
8. What is asked of packages and cannot be read is 400 `validation_failed`. What a package does not allow is 409,
   and the words for it are its `code`. A database that fails, or something stored that cannot be read, is 500.
   The TypeScript answers 409 to those too, except when packages are sent.
9. What is asked of label batches and cannot be read is 400 `validation_failed`. A batch that is not the seller's
   is 404 `not_found`. A cursor after an order that is not ready any more, and a drop of a batch that is no
   other label, are 409 `selection_unavailable`. A drop that comes too late is 200 with the notice
   `drop-refused` and the batch as it stands. A caller without a session is sent on for `ready`, as for the
   orders to pick. A confirmation that misses a part is 500, and is left out of `ready`.
10. The packages that were left are told in the order they were asked for. The TypeScript tells them as they
   come.
11. A question about where an order ships that cannot be read is 400 `validation_failed`, and an address that no
   label prints 400 `address_invalid`, with its wrong parts in `invalid`. A correction that only JavaScript
   reads as JSON is left to the TypeScript API, because it may name such a part. An order that does not wait to be
   shipped by this seller is 409 `selection_unavailable`. Where the marketplace's address or the correction
   cannot be read, it is 503 `address_unavailable`.
12. The marketplace's address and when it was received are read once for a correction. The TypeScript reads
   them again before it saves, and refuses the change as stale if they are others by then. A read that arrives in
   that moment is seen here by the next request, which tells the seller that the address changed.
13. The slips of a batch with an order whose address only its channel has are left to the TypeScript API, before
   anything is stored. Where Fulfillment's own corrections cannot be read, this is a 500. The TypeScript API
   tells the slips then, without the addresses that may have been corrected.
14. A review that cannot be read is 400 `validation_failed`, and an `attempt` of which nothing was kept is 404
   `not_found`. When an order of the selection is not to be shipped by this seller any more, it is 409
   `selection_unavailable`. When what a label is planned with cannot be read, it is 503 `sources_unavailable`. A
   review with an order whose address only its channel has is left to the TypeScript API, before the carrier is asked
   and before anything is stored.
15. A confirmation that cannot be read is 400 `validation_failed`. One of an `attempt` that was confirmed with another
   digest or selection is 409 `selection_unavailable`. A review that is not what was confirmed is 409 `rates_changed`, and one
   that buys nothing 409 `cannot_buy`, both with the review as it is now in `preview`. A batch that does not fit 16
   parts is 400 `too_many`. What a review is refused for, a confirmation is refused for too.
16. A batch with a package to buy next whose address only its channel has is left to the TypeScript API, before
   anything is stored. The first 40 packages that are not bought are looked at for that. When such an order comes
   later in the batch, its package waits for the next request.
17. Where the orders of a package cannot be read at the moment, the package waits. The TypeScript fails the request.
18. A label that was bought is tried to be stored for up to 20 seconds. After that the reconciliation finds it on its
   shipment.
19. A check or a void that cannot be read is 400 `validation_failed`, and one of a batch that is not the seller's 404
   `not_found`. A label that cannot be voided is 409 `not_voidable`. A check of a package that would have to be bought
   now, and whose address only its channel has, is left to the TypeScript API before anything is stored.
20. A picture is named by an id and a digest of letters and digits, as the TypeScript API names it. One with
    anything else in either, or for a facility without a name, is told as one that is not there.
21. A picture that a page has without its type, or with one that is none of JPEG, PNG and WebP, is 500, and so
    is one whose end is no time. The TypeScript API sends both. Nothing stores one. The policy a picture comes
    with is the one of every answer here, `default-src 'none'; frame-ancestors 'none'`, which allows nothing in it
    to run. The TypeScript API's says `sandbox` instead of the second half.
22. The time of a picture without a zone, which nothing writes, is left to the TypeScript API.
23. Whatever is asked of return labels and cannot be read is 400 `validation_failed`, and an address no label prints
   400 `address_invalid` with its wrong parts in `invalid`. An order or a label that is not the seller's is 409
   `selection_unavailable`, an order that has no room for one 409 `return_blocked` with how it stands in `returns`,
   and a label that cannot be given back 409 `not_voidable`. Without a price it is 503 `rates_unavailable`. A review or
   a confirmation that only JavaScript reads as JSON is left to the TypeScript API, because it may name such a part.
24. A page of a label's PDF whose sides do not begin at 0 is drawn from where they begin. A PNG that can go on
   the sheet as it is packed does, where the TypeScript writes three colors of eight bits for each of its points. What
   is printed is the same.
25. A form with a picture that is larger than 11 MiB, that does not say how long it is, or that has more than 1
    MiB beside its picture is left to the TypeScript API. So is a picture the program has not drawn within 40
    seconds. Nothing was kept by then.
26. A form without a facility or without a file, or that cannot be read, is 400 `validation_failed`. Of a file,
    a type other than JPEG, PNG or WebP is 400 `invalid-content-type`, none or more than 10 MiB 400 `too-large`,
    and one that is no such picture, or is several, 400 `invalid-content`. When eleven others are being drawn or
    wait for it, it is 503 `storage-unavailable`. A bucket that fails is 500.
27. A wallet that is not set up is a failure of this host's configuration, so a review never says that wallet payments
   are off. The TypeScript API does.

A request with a body that finds no room for its rows and has stored nothing is left to the TypeScript API, as the
host's README says. One that finds no connection is told what its handler makes of a database that fails.

## Proof

`deployables/platform-api/__tests__/native-fulfillment-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer. `native-fulfillment-labels-parity.test.ts` does it for a
shipment's label, `native-fulfillment-postage-parity.test.ts` for label batches,
`native-fulfillment-documents-parity.test.ts` for their packing slips,
`native-fulfillment-previews-parity.test.ts` for the reviews before them,
`native-fulfillment-purchases-parity.test.ts` for buying what was reviewed,
`native-fulfillment-voids-parity.test.ts` for what becomes of a label after that, each with a `-paid-parity` test
beside it for a wallet that pays, and
`native-fulfillment-ship-to-parity.test.ts` for where an order ships, each side with a stand-in for EasyPost of
its own, and `native-fulfillment-webhook-parity.test.ts` for what EasyPost reports, signed with a secret of the
test's. They are run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own.
