# Inventory API

Twenty-four reads of what a seller has in stock, where it came from and where it may be sold, three changes
that put something in stock, two of where stock is kept, four of how much there is or is free, one of where it
may be sold, three of what a checkout keeps, two of what becomes of what came back, four of what a channel's
listings are, two of a seller's own record, three of a file to import and two of what a graded card is, under
`/api/inventory`, for the [native platform API](../../../../../../deployables/platform-api/native/README.md).
Two more routes are a `POST` and change nothing: which items a seller's own SKUs stand for, and what a cost
comes to for each of many cards. The TypeScript routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS`
names `inventory`. Both read and write the same tables, so requests may be split between them, and either
answers a change the other made.

| Route | Handler |
| --- | --- |
| `GET /items` | `items.rs` |
| `POST /items` | `new_items.rs`, `receipt_cost.rs`, `acquired.rs` |
| `POST /items/listing-stock/ensure` | `listing_stock.rs`, `new_items.rs` |
| `GET /items/{id}` | `items.rs`, `receipts.rs` |
| `POST /items/{id}/adjustments` | `adjustments.rs`, `receipt_cost.rs`, `acquired.rs` |
| `POST /items/{id}/offline-sales` | `offline_sales.rs` |
| `GET /items/{id}/slab-correction` | `slab_correction.rs`, `selection.rs` |
| `POST /items/{id}/slab-correction` | `slab_correction.rs`, `certificates.rs`, `new_items.rs`, `receipts.rs` |
| `POST /items/{id}/slab-correction/draft` | `slab_correction.rs` |
| `POST /items/{id}/holds` | `holds.rs` |
| `POST /holds/{id}/release` | `holds.rs` |
| `POST /checkout-reservations` | `checkouts.rs`, `checkout_sessions.rs`, `holds.rs` |
| `POST /checkout-reservations/batch` | `checkouts.rs`, `checkout_sessions.rs`, `holds.rs` |
| `POST /checkout-reservations/{id}/extend` | `checkouts.rs`, `checkout_sessions.rs` |
| `POST /checkout-reservations/{id}/release` | `checkouts.rs`, `checkout_sessions.rs`, `holds.rs` |
| `GET /items/{itemId}/channel-stock-allocation` | `items.rs` |
| `PUT /items/{itemId}/channel-stock-allocation` | `allocations.rs` |
| `GET /catalog-items/{id}` | `cards.rs` |
| `GET /stock-intake/cards` | `cards.rs` |
| `POST /stock-intake` | `stock_intake.rs`, `new_items.rs`, `adjustments.rs` |
| `POST /stock-intake/cost-preview` | `stock_intake.rs` |
| `GET /storage-locations` | `locations.rs` |
| `POST /storage-locations` | `location_changes.rs` |
| `PATCH /storage-locations/{id}` | `location_changes.rs` |
| `GET /restock-decisions` | `restock.rs` |
| `POST /restock-decisions/{id}/decision` | `returned.rs` |
| `GET /recovered-items` | `recovered.rs` |
| `GET /recovered-items/metrics` | `recovered.rs` |
| `GET /recovered-items/{id}` | `recovered.rs` |
| `POST /recovered-items/{id}/actions` | `recovered_changes.rs` |
| `GET /mutation-attempts/{id}` | `attempts.rs` |
| `GET /import-batches` | `imports.rs` |
| `GET /import-batches/sources` | `imports.rs` |
| `GET /import-batches/{id}` | `imports.rs` |
| `GET /import-batches/jobs/{jobId}` | `imports.rs` |
| `GET /import-batches/jobs/{jobId}/events` | `imports.rs` |
| `GET /import-batches/templates/native-csv` | `files.rs` |
| `GET /import-batches/exports/native-csv` | `files.rs` |
| `GET /switching-tools/template.csv` | `files.rs` |
| `POST /import-batches` | `import_creates.rs`, `jobs.rs` |
| `POST /import-batches/{id}/commit` | `import_commits.rs`, `import_stock.rs`, `jobs.rs` |
| `POST /import-batches/{id}/rows/{rowId}/resolve` | `import_rows.rs`, `import_stock.rs` |
| `POST /import-batches/account-sku-mappings/resolve-inventory-items` | `seller_skus.rs` |
| `GET /switching-tools` | `switching.rs`, `comparison.rs` |
| `POST /switching-tools` | `switching_changes.rs`, `ledger.rs` |
| `POST /switching-tools/activate` | `switching_changes.rs` |
| `GET /channel-skus` | `channel_skus.rs` |
| `GET /channel-skus/items` | `channel_skus.rs`, `review_looks.rs` |
| `POST /channel-skus/tcgplayer/form` | `channel_sku_changes.rs`, `review_looks.rs` |
| `POST /channel-skus/tcgplayer/confirm-printings` | `printings.rs`, `channel_sku_changes.rs` |
| `POST /channel-skus/tcgplayer/{skuId}/answer` | `channel_sku_changes.rs`, `printings.rs` |
| `POST /channel-skus/tcgplayer/{skuId}/ignore` | `channel_sku_changes.rs` |
| `POST /channel-skus/tcgplayer/{skuId}/start-over` | `channel_sku_changes.rs` |
| `GET /turnaround` | `turnaround.rs` |

Every route is here, and a test fails when one is not. The host relays the stream
`GET /import-batches/jobs/{jobId}/events` while it is not told where
[streams](../../../../../../deployables/platform-api/native/README.md#streams) are counted
(`PLATFORM_CONTROL_DATABASE_URL`), and the three routes of a graded card's correction while it has no bucket
with the photos of listings or leaves Inventory's changes to the TypeScript API.

`selection.rs` reads a card's product schema: which options were chosen, which are graded and which are
still to choose. The source profiles that `GET /import-batches/sources` tells are those the
[import jobs](../../../import-batches/api/import-batch-jobs-runner/README.md) read a file by. A test
compares both with the TypeScript text they follow.

`for_attention.rs` answers no route. It tells the [seller
desk](../../../../../marketplace/features/seller-desk/api/seller-desk-api/README.md) of Marketplace which
files have rows that only their seller can put right, and needs `SELECT` on `inventory_import_batches`,
`inventory_import_batch_rows` and `inventory_import_connector_shadows`.

`for_ebay.rs` answers no route either. The [eBay routes of a
seller](../../../../../channels/features/ebay-connection/api/ebay-seller-api/README.md) ask it which graded cards are
in stock, and add those a seller confirms from their listings at eBay. A listing always comes to the same item, which is
made with the message for its draft listing or not at all, by the same rules as `POST /items`. Only one is added for an
account at a time. What stands in the way is told in one word: the `location`, the `certificate`, the `grade` where
the card can be graded and leaves out this grading company or this grade beside it, and the `card` for all else.

## What agents read

At `/mcp`, `agents.rs` answers these tools and addresses with what the read of a route finds. The
[host](../../../../../../deployables/platform-api/native/README.md#what-agents-find) decides who may call them, and
answers one only while each route it tells of is native.

| Tool, or address under `chase-sets://inventory/{accountId}/` | Route under `/api/inventory`                       |
| ------------------------------------------------------------ | -------------------------------------------------- |
| `inventory.list-items`                                       | `/items`, `/storage-locations`                     |
| `items/{inventoryItemId}`                                    | `/items/{id}`                                      |
| `inventory.list-import-sources`                              | `/import-batches/sources`                          |
| `inventory.get-import-batch`, `import-batches/{batchId}`     | `/import-batches/{id}`, with the first of its rows |
| `inventory.list-intake-cards`                                | `/stock-intake/cards`                              |
| `inventory.preview-stock-cost`                               | `POST /stock-intake/cost-preview`                  |
| `inventory.get-mutation-attempt`                             | `/mutation-attempts/{id}`                          |
| `inventory.list-recovered-items`                             | `/recovered-items`                                 |
| `inventory.get-recovered-item-metrics`                       | `/recovered-items/metrics`                         |

1. An agent may narrow the list of items to a card, a product, a place and to what is `available`, `held` or
   `out-of-stock`. A place is named by its id or by its name, archived ones too. A name that several places have is
   refused, with the id of each.
2. The preview of what a delivery cost stores nothing. What is wrong with one card is told with its place in the list.
3. The result of a change is told or is unavailable, and which of the reasons it was is not said.

## What agents change

`agent_changes.rs` answers these tools at `/mcp`. Each ends in the change of the route beside it. The host looks at who
asks, at what they agreed to and at the key, and answers a tool only while its route is native.

| Tool                                                                | Route under `/api/inventory`           |
| ------------------------------------------------------------------- | -------------------------------------- |
| `inventory.adjust-item`                                             | `POST /items/{id}/adjustments`         |
| `inventory.add-stock`                                               | `POST /stock-intake`                   |
| `inventory.create-import-batch`                                     | `POST /import-batches`                 |
| `inventory.commit-import-batch`                                     | `POST /import-batches/{id}/commit`     |
| For operators: `inventory.identify-recovered-item`                  | `POST /recovered-items/{id}/actions`   |
| `inventory.inspect-recovered-item`                                  | the same, as are all below             |
| `inventory.require-recovered-item-authenticity-review`              |                                        |
| `inventory.complete-recovered-item-authenticity-review`             |                                        |
| `inventory.record-recovered-item-disposition-authority`             |                                        |
| `inventory.decide-recovered-item-disposition`                       |                                        |
| `inventory.record-recovered-item-value`                             |                                        |
| `inventory.correct-recovered-item-source`                           |                                        |
| `inventory.merge-recovered-item`                                    |                                        |

1. The key of a change of stock is the name of its attempt, a UUID of version 4. The same change under the same name is
   told what it came to, here and at its route, and another one under it is refused. The host keeps no such key.
2. A file is left to the import jobs under its key too, to be checked or to be put into stock. Its receipt names the job.
   Of the second the host keeps the key besides.
3. The host alone keeps the key of an action on a card that came back.
4. A change of an item takes no cost and corrects none. A day it was acquired on belongs to more of it only.
5. Stock that orders need is kept, unless a manager or an owner says that it was sold elsewhere and confirms that the
   orders cannot be filled. The orders that give way are told.
6. What is wrong with one card of a delivery is told with its place in the list, and then none of them is added.
7. A change that the database fails to make is a failure and not a refusal, unless it took longer than a change may: that
   is refused in words. The same call may be sent again where the key is an attempt's.
8. A new file is refused in fewer words than at its route, which tells a seller the row of the spreadsheet. Its stock may go
   to a place that is named, among those that are not archived. That looks the places up, so the tool is answered only
   while their list is native too.

## Who may do what

1. A read needs `inventory.view`, and a change `inventory.manage`. What came back to the facility needs
   `recovered-inventory.view`, and an action on it `recovered-inventory.manage`. Its evidence, its
   history and what it was worth also need `recovered-inventory.evidence`. Without that the item is told
   and those parts are empty. What a checkout keeps needs `orders.manage` or, of a guest,
   `guest-checkout.manage`.
2. The result of a change is told to whoever has `inventory.view`, `orders.manage` or
   `guest-checkout.manage`, and only to the user and the account that asked for the change. Anything
   else is one 404, which never says why, and the answer is never stored.
3. Stock, places, decisions, files, records, links and money are of the session's account. Another
   account's are not found. A card is of the catalog and is told to every seller. What came back is the
   facility's, and is told to its operators whichever account it was sold from.
4. Work on a file is told only to the user, the account and the tenant that asked for it, and to nobody
   where it does not say who did.
5. Where an item may be sold is answered for any id: one without a stored choice, of this account, is
   shared with every channel. Stock is set aside and shared for the seller's own items only: any other
   is 400 "Inventory item not found.".
6. A checkout keeps stock of a seller who has nothing to do with the session. Whose it is, and that this
   buyer's checkout wants it, is what the checkout's own events in Checkout's database say, and never what
   the body says. Anything else is one 404 without a message.

## How a change is made

1. `mutations.rs` is the way of every change that has a name. Its caller names the attempt in
   `Inventory-Mutation-Attempt`, and what the change stores, its events and the receipt in
   `inventory_mutation_attempts` are one transaction.
2. The same attempt again gets the stored answer and stores nothing. For anything else, or anybody else,
   it is 400 `validation_failed`, and so is a receipt that does not agree with itself. The key and the
   fingerprints are made of the same bytes as in `mutation-attempt.ts` and `mutation-intent.ts`.
3. A place that is put away is told anew first. Each of the two has a receipt of its own, below that of
   the whole.
4. A body or an address with a field nobody knows, and an attempt that is no name of one, are 400
   `inventory_mutation_refused`, with one text for all of them.
5. The row of a place is written with its event. The worker writes it again from the event, with the same
   values.
6. A change that waits 5 seconds for another one, or finds that another was first, is 409 `conflict` and
   can be sent again. "What a checkout keeps" tells how that differs for a checkout.
7. Where the answer to the commit is lost it is 500, and the same attempt says what became of it.

## How an item comes into stock

1. `POST /items` puts copies of one card in one of the seller's places. The card has to be active and the
   place not put away. `selection.rs` works out which product the options make, and for a graded card its
   company and grade: the seller adds the number of the certificate, or says that there is none.
2. A certificate is of one item in stock. The claim of `certificates.rs`, in the same transaction, refuses
   one that another item has: that item's own events decide, as the stock list may be behind them.
3. What was paid is told as an amount for each copy, as a receipt cost, or as both. The amount is then what
   the dearest copy cost.
4. `POST /items/listing-stock/ensure` sees to it that a listing has as much free stock as it wants to sell.
   Such stock is in a place of its own, "Listing stock", which is made with the listing's address when the
   seller has none. The id of the item is made of the seller, the product, the graded card and the place,
   so the same product is the same item. The space around the evidence of a card does not count, and an item
   that is named after evidence with space is found by the same evidence. What is missing is added to the
   item, and nothing is ever taken away.
5. The place, its item and what is added have receipts of their own, below that of the whole, and all of it
   is one transaction. The row of that place has the address as it was written, until the worker writes it
   from the event, without the space around its parts.
6. `POST /stock-intake` counts up to 100 cards into one place, all of them or none. A product goes to the
   oldest item it is kept on there, or to a new one, whose id is made of the seller, the product and the
   place. Graded cards are added one by one. A refusal names the first card that is wrong, and one receipt
   stands for the whole.
7. The cards may have one cost together: a total, or a rate of what each is worth. A total is shared to the
   cent, by value where every card has one, else by copy. What a card is worth comes with the request: it
   is what `POST /stock-intake/cost-preview` told, from Pricing's current prices in US dollars. Where
   Pricing cannot be read, the preview shares a total by copy, and has no answer for a rate.

## How stock changes

1. `POST /items/{id}/adjustments` adds stock, takes it away, or corrects what a lot of it cost. What
   there is and what is kept of it is read from the events of the item and of its holds (`stock.rs`),
   by the rules the native order reservations go by. A history that does not hold together is refused.
   Once a graded card's details were corrected, the card is another item, and what it cost is changed
   there. A lot of several can still be changed here, for the cards that stayed.
2. Less than was asked for is taken away where orders need the rest (`reductions.rs`, `collisions.rs`).
   An owner, a manager or a platform administrator may let a sale outside Chase Sets win instead: the newest orders
   give way, each hold and its reservation in the same transaction, and each release has a receipt below
   that of the change. What a seller or a checkout set aside never gives way.
3. A price or an offer of Marketplace's may rest on the stock. Before it changes, its place in the
   seller's stock and its two streams are closed, as `stock-reservations.ts` does, with
   [`chase-sets-owner-writes`](../../../../../../infrastructure/event-core-postgres/native-owner-writes/README.md).
   A request that is still open is ended first, in Marketplace's database, and the change is made anew. One
   whose end nobody can tell keeps the change from being made: 409 or 400, and nothing is stored.
4. A graded card is in stock on one item (`certificates.rs`). An item with nothing in stock takes its
   certificate in the transaction that adds to it, or is refused.
5. Where another change of the item was first, taking away is tried twice more on what there is then.
   Adding and correcting are 409 and can be sent again.

## How a graded card is corrected

A card's company, its grade and its certification number are part of what an item is. Somebody who corrects them
therefore gets a new item, and has to have `listings.manage` as well.

1. Nothing is touched before every reason against it was looked for, in one order: the item is not one graded card
   in stock, it is kept for somebody, the details are no product of this card or the ones it has, another card has
   the number, or the card is for sale on a channel or may be.
   [`native-corrected-slabs`](../../../../../channels/features/ebay-listing-stock/api/native-corrected-slabs/README.md)
   says the last.
2. The card's listings then end, each in a change of its own in Marketplace, and the channels are asked once more.
   They have to have heard of the end. Until then it is `unconfirmed`, and the same request goes on later.
3. The card moves in one transaction: one copy leaves the item, and the new item comes into stock with its cost, the
   day it was bought and its place. A cost that changes at the same moment stops the move, which then carries the
   new one. The claim of the certificate is part of it.
4. The item it was names the new one, so the same request again finds what it became and goes on from there. Other
   details for the same item are `already-corrected`, with the id of what it is now.
5. The seller's own eBay listing goes along, and a draft is made like the listing that ended last, with copies of its
   photos. Whatever fails here, the card is corrected, and the answer says `unfinished`. `POST .../draft` finishes it.
6. No step is undone when a later one fails. Inventory, Marketplace and Channels have a transaction each.

## How a sale is recorded

1. `POST /items/{id}/offline-sales` records a sale outside Chase Sets, at a price or at none. Stock goes
   by the rules above. When orders keep all of it nothing is sold, and no sale is stored.
2. The seller's form names the sale by `idempotencyKey`. The key, the events and what the sale came to
   are one transaction, in `inventory_item_adjustment_idempotency`. The same sale again is told the
   stored result, whichever API recorded it.
3. A form takes a new key after a 400. So only what the sale itself refuses is 400: every copy of it is
   refused alike. All else is 503 `offline_sale_unconfirmed`, whose text says what the seller can do: the
   sale may be recorded, the stock was still changing, or the key was used with other details.
4. Nothing is committed more than 60 seconds after the sale arrived. What the seller is told about
   entering a sale anew rests on that limit.
5. The log says why a sale could not be confirmed, and nothing of the sale.

## How a file is sent

1. `POST /import-batches` takes a file as text or as rows in JSON, or as a file or text in a form, says
   which marketplace it is from, and may say how it counts and where its stock goes. The
   [import jobs](../../../import-batches/api/import-batch-jobs-runner/README.md) read it by the same
   `intake.rs`, so there is no second copy of what a column means.
2. The file is taken whole or not at all. What cannot be read is 400 `validation_failed` with the row
   of the spreadsheet to look at. Rows of eBay that contradict each other are 400 `ebay_import_conflict`:
   the first 20, and how many there are. A row of more than 2,000 columns or 256 KiB is not read: it is
   kept as one that is refused, with its number and why, and the other rows go on. Where the row with the
   names of the columns is that large, the file is refused.
3. The rows, the hashes that prove them, the new batch, the job that checks it, its first event, a piece of
   work for each row and the receipt are one transaction. The answer is 202 with the job and the batch.
4. The same attempt with the same rows is told the same job as it was when it was made, however they are
   sent. With other rows it is 400.
5. A file is gone through a row at a time, once to check and hash it and once to store it, a page of at
   most 1,000 rows at a time. What is held of the whole file is its text and two hashes for each row, and of
   one of eBay what its rows are compared by. It is read on a thread of its own, so other requests go on.
6. A file that takes longer than the host gives a request is answered 503. Its work goes on, and the same
   attempt is then told the job it made. There is never a second one.
7. What this host has [no room for](../../../../../../deployables/platform-api/native/README.md#how-much-answers-may-hold)
   is left to the TypeScript API as it came, before any of it is stored: a request of more than 8 MiB
   (more on a [host with more memory](../../../../../../deployables/platform-api/native/README.md#how-much-answers-may-hold)),
   and a file of more than 100,000 rows. A request of more than about 1.2 MiB takes most of what one may hold, so it is left there above about 65,000 rows already, a
   file of eBay above about 9,000, and any of them while other requests hold the rest.

## How a row of a file is fixed

1. `POST /import-batches/{id}/rows/{rowId}/resolve` takes the card, the options and the place a seller
   picked for a row. The row is read again from its stored columns, by the rules its file was read by, with
   the picks put over what it says. The rules are those of the import jobs, and there is no second copy.
2. It is stored only when nothing is left to correct, and only while it is the row the seller saw: the body
   names its version and its fingerprint. A row that sets stock is weighed against the file's other rows
   for the same stock first.
3. The row, the counts of its file, the receipt and, for a file in Chase Sets' own format, what the
   seller's SKU names from now on are one transaction. Stock does not change.
4. The answer is the whole file as it is then, and the next row that waits for its seller. The same
   attempt again is told that too, and stores nothing.
5. A body that is no fix is 400, a row that changed, was put into stock or is not found is 409, and an
   attempt that was used for another fix is 409 `attempt_conflict`. Each has a code and a fixed text.

## How a file is put into stock

1. `POST /import-batches/{id}/commit` leaves the accepted rows of a file to the
   [import jobs](../../../import-batches/api/import-batch-jobs-runner/README.md), whichever runtime runs
   them, and answers 202 with the job. Stock does not change here. A file has at most one such job that has
   not ended.
2. Rows that set stock are weighed against the stock there is now, as it can change after the file was
   checked. A row that no longer says how much to set is refused with the reason its seller reads, and
   the others go on. Where none is left it is 400 with the first of those reasons, and no row is refused.
3. The refused rows, a copy of the accepted ones with a hash of it, the job, its first event, a piece of
   work for each row and the receipt are one transaction. Whoever follows the job is told when it is
   committed.
4. The same attempt again is told the same job as it was when it was made. Its caller asks
   `GET /import-batches/jobs/{jobId}` how far it is.
5. Everything it refuses is 400 `validation_failed` with a text of its own. Its body is not looked at.
6. The database copies the accepted rows itself, and their hash is then taken 250 rows at a time. So a file
   is no longer left to the TypeScript API because it has many rows, only where a page of it needs more than a
   request may hold here, or there is no room for one in time. Nothing of it is stored before. Each of these
   statements has 20 seconds instead of 5. If they take longer together than the host gives a request, its
   caller is told 503 and the work goes on: the same attempt is then told its job. PostgreSQL keeps at most 256 MiB of rows in one value, whichever
   API is asked: 100,000 rows fitted, and 200,000 did not. What is stored and its hash are the same, except
   that a number in a column of the file itself stays written as it was, `0.10` for example, where the
   TypeScript API stores `0.1`. Both read and hash it alike.

## How stock is set aside and shared

1. `POST /items/{id}/holds` sets some of what is free aside, for a reason, and `POST /holds/{id}/release`
   lets it go again. Only what was set aside by hand can be released: what an order or a checkout holds
   ends on its own. Both have a receipt, and close the stock first, as above.
2. A new hold is told in the item's events too. Whoever takes of the item at the same time finds it
   changed, and a hold is then tried twice more on what is free.
3. `PUT /items/{itemId}/channel-stock-allocation` says how many of an item each channel may sell. It has no
   receipt: its caller names the revision it replaces, and is told which one stands where that is
   another. So the same choice sent again is 409, and changes nothing. It is the same 409 where a decision
   on the stock is still open or another change took too long: then the two revisions are one, and the choice
   can be sent again. Its answer names no event. What names another account before the seller's own first
   choice is passed over, though it counts in the revision.
4. The event of a choice happened at the time it names itself, to the millisecond. A stored one that does
   not is no choice, and the item's choices are then refused with the number of that event.

## What a checkout keeps

1. `POST /checkout-reservations` keeps what one line of a checkout wants, for 15 minutes. The body names the
   checkout, the line, the item, the seller and how many. It has to be what the checkout showed its buyer:
   one item of a seller's once, for all its copies, under the key of its first line
   (`checkout_sessions.rs`). What it showed before counts as well, so that an earlier hold can be let go.
2. `POST /checkout-reservations/batch` asks for 1 to 50 such lines at once. Each names its own attempt, and is
   the same change as the line asked for alone, so one request finds what the other kept. They go one after
   the other, each in a transaction of its own, and the checkout is read once for all. The answer says of each
   line that it is held, refused, unconfirmed or not tried. Where too few are free the next is tried. Any other
   refusal, and a line that may be held or not, is the last. None is begun after 10 seconds, but the first is
   always tried. So the same request again gets further.
3. The id of the hold is made of the checkout, the line, the item and which of the line's holds it is. So the
   same line asked for again is told the hold it has. Where that is over, the next of 25 names is tried.
4. What this seller keeps for checkouts nobody came back to is free first, up to 100 of them. The list says
   which, and the events of each decide. The TypeScript worker ends the others.
5. `POST /checkout-reservations/{id}/extend` gives 5 minutes from now, three times at most.
   `POST /checkout-reservations/{id}/release` lets the hold go, and tells one that is over as it is. A
   checkout that was cancelled or has its orders keeps nothing more, and can still let go.
6. The events and the receipts are for the seller's account, by the buyer who asked. The receipt names the
   buyer's account too, and only the buyer is told it. More time has no receipt: the same request again
   gives more.
7. What cannot be kept is 409. Its code is `checkout_reservation_unavailable` where too few are free, and
   `validation_failed` for anything else that Inventory refuses. Many buyers may want one item at once: each
   waits for the one before, for 5 seconds at most. Where that is too short, or anything else fails, it is
   500, because the stock may be kept all the same. The checkout then looks its attempt up. A line of a
   batch is `unconfirmed` then.
8. The TypeScript API cancels a checkout and asks for the release over HTTP. Checkout's native route calls
   `for_checkout.rs` instead, which is the same work, for the same callers, with the same attempt and
   answers, over Inventory's own database access. It does so even where the environment does not name
   `inventory`, or hands that route back to TypeScript.

## What becomes of what came back

1. `POST /restock-decisions/{id}/decision` puts what came back from an order in stock again, or writes it
   off. It names the version it was made of, and is made once. What goes back in stock and the decision
   are one transaction, each with a receipt. Stock goes by the rules above, a graded card's included.
2. The decision and the item are read from their events. Where either does not hold together, or some of
   the same order was put back in the item's stock before, nothing is decided.
3. `POST /recovered-items/{id}/actions` tells what an operator found out about a card at the facility, or
   decides what becomes of it: what it is, its condition, whether it is authentic, who owns it, where it
   goes and what that brought in or cost. Every action names its evidence, and
   `domain/recovered-item.ts` says which may follow which.
4. Such an action has no receipt, so the same one again is told again. Only an amount has an id of its
   own: the same id with the same terms changes nothing. Of two actions made at once, one is 409
   `conflict` and can be sent again.

## What a channel's listings are

1. `GET /channel-skus/items?group=awaiting-form` keeps what its reader was shown, for an hour: each
   listing with its revision. The pages of one look belong together, and the last says that all was seen
   (`review_looks.rs`).
2. `POST /channel-skus/tcgplayer/form` says of all listings at once that they are raw, or takes that back.
   Where some were marked as graded, the seller must have seen every listing that waits, in one look at
   this statement: otherwise it is 409 `channel_sku_unseen`. A listing that changed after it was shown
   is asked about instead. Said of all of them without exception, it also answers the questions whether a
   listing is raw or a slab, a graded copy in stock notwithstanding: those are matched again, but for the
   listings that the seller marked as a slab or set aside.
3. `POST /channel-skus/tcgplayer/{skuId}/answer` chooses one of the options its question names. Which
   product that makes it is worked out by the rules of the
   [native rematch](../../../channel-sku-links/api/channel-sku-rematch-runner/README.md), from the facts
   the connector read. `POST /channel-skus/tcgplayer/{skuId}/ignore` sets a listing aside, or takes it
   back. `POST /channel-skus/tcgplayer/{skuId}/start-over` takes back all that the seller answered about a
   listing, a mark as a slab included, and decides it anew. Stock that was added to its product stays.
   `GET /channel-skus/items?group=answered` lists the matched ones among those, and `answers` has what was
   answered of each listing that can be started over, in the words of the catalog.
4. A card stands for one printing. An answer that confirms one is 409 `channel_sku_another_printing` where
   another of the seller's listings of that card is of a different printing for sure, also where the
   listing was confirmed before and is of another card by now. It is so for sure once it is matched, is
   ready to be matched when the seller says that their listings are raw, or was confirmed. The names of one
   edition, such as `1st Edition` and `First Edition`, are one printing. A listing whose card came in one
   edition only is matched without that question, unless the seller has another printing of the card: then
   an answer about its form leaves it asking which printing it is.
5. `POST /channel-skus/tcgplayer/confirm-printings` confirms the printings of up to 100 listings at once. Each
   is a change of its own, in the order sent, and the answer says what became of each. What was confirmed stays
   where a later one fails, and the same page can be sent again. A listing is left to be looked at by itself
   where the card may have another printing: another listing of it has one (`another-printing`), one that may be
   the card is not read yet (`still-matching`), or there is stock of it that no matched listing accounts for
   (`other-stock`).
6. None of the five has a receipt. Each names the revision it answers, so the same one again is 409
   `channel_sku_refused`, or `changed` on a page, and changes nothing. Where another change takes more than 5
   seconds it is 500.
7. An answer holds the seller's statement, then the printing of the card where one is confirmed or the card may
   settle it, and then the card until it is written. Both APIs and the worker hold them in this order. So
   nothing an answer rests on changes under it, and two printings that are confirmed or that the card settles
   never come onto one card at once.

## How a seller's own record is taken in

1. `POST /switching-tools` takes a record of the seller's stock as a CSV file of at most 8 MiB. It is
   either in the format of `template.csv`, in up to 100 parts of up to 1,000 rows and 1 MiB each, or
   another marketplace's export as it is, of up to 50,000 rows. `ledger.rs` reads both. A file that is
   refused stores nothing, and the first row that is wrong is named with its reason.
2. The parts of a record arrive in their order. The same part again is told the same receipt, by the same
   `Inventory-Mutation-Attempt` or by another. A row is told apart from an older one by the digest of its
   JSON, so `ledger.rs` writes the same bytes as `domain/ledger.ts`.
3. An account has eight records at most. A new one takes the place of the oldest that was completed.
4. `POST /switching-tools/activate` begins to sell from the stock here. It names the latest record, which is
   complete, a day old at most and agrees with the stock, and says that the old system has stopped. What is
   sold elsewhere stays held until a later look at the channel agrees too, which the TypeScript worker
   checks.
5. Neither changes any stock. Each is one transaction, and those of one account wait for each other.
6. A record is read 500 rows at a time, both for the comparison with the stock and for the digest a start
   keeps. Of each row and each item only its numbers are kept, about 100 bytes for the two and up to twice
   that with the room the tables have left, and the few that are told in full are read again. So the largest
   record fits in what a request may hold, beside some 100,000 items. A seller with more of them
   is left to the TypeScript API, as is a file that needs more.

## Before the TypeScript routes go

One thing is left to them that this host has to do itself first: a file above the limits of "How a file is sent".
The largest request the TypeScript API takes is 18 MiB, which is a file of 8 MiB as text in JSON.

## Database access

The host reads `DATABASE_URL_INVENTORY`, `DATABASE_URL_MARKETPLACE`, `DATABASE_URL_PRICING` and
`DATABASE_URL_CHECKOUT`, besides what every context needs. Its login needs `SELECT` on:

1. `inventory_items`, `inventory_holds`, `inventory_item_ledger`, `inventory_storage_locations`,
   `inventory_channel_stock_allocations`, `inventory_restock_decisions` and
   `inventory_mutation_attempts`.
2. `inventory_recovered_items`, `inventory_recovered_item_audit` and `inventory_recovered_item_values`.
3. `inventory_catalog_items`, `inventory_catalog_dimension_options`,
   `inventory_catalog_external_product_references` and
   `inventory_catalog_external_catalog_item_references`.
4. `inventory_import_batches`, `inventory_import_batch_rows`, `inventory_import_batch_jobs`,
   `inventory_import_batch_job_events`, `inventory_import_connector_shadows`,
   `inventory_import_draft_listing_outbox`, `inventory_import_account_sku_mappings` and
   `inventory_catalog_gtins`.
5. `inventory_switch_runs`, `inventory_switch_members`, `inventory_switch_revisions` and
   `inventory_switch_cutover_baselines`.
6. `inventory_channel_sku_links` and `inventory_channel_sku_form_assertions`.
7. `inventory_turnaround_items`, `inventory_turnaround_sales`, `inventory_turnaround_receipt_entries`,
   `inventory_turnaround_listings` and `inventory_turnaround_listing_states`.
8. `event_projection_blocked_streams`, `event_projection_group_generations`,
   `event_projection_group_revisions`, `event_projection_poison_events`,
   `event_projection_recovery_markers`, `event_store_events`, `event_store_streams`,
   `event_subscription_applications` and `event_subscription_checkpoints`.
9. In Pricing's database, `pricing_market_price_estimates`.
10. In Checkout's database, `event_store_events` and `event_store_streams`.

For its changes it also needs:

1. `INSERT` and `UPDATE` on `inventory_mutation_attempts`, `inventory_storage_locations` and
   `event_store_streams`, `INSERT` on `event_store_events`, and `USAGE` on
   `event_store_events_global_position_seq`.
2. `SELECT`, `INSERT` and `UPDATE` on `inventory_certificate_holders`,
   `inventory_item_adjustment_idempotency` and `event_owner_stream_invalidations`, and `SELECT` and
   `UPDATE` on `event_owner_stream_reservations`.
3. `INSERT` on `inventory_channel_sku_form_assertions`, and `UPDATE` on it, on
   `inventory_channel_sku_links` and on `inventory_catalog_items`, which it locks and never changes.
   `SELECT`, `INSERT` and `UPDATE` on `inventory_channel_sku_fences`, and these with `DELETE` on
   `inventory_channel_sku_review_looks`.
4. `SELECT`, `INSERT` and `UPDATE` on `inventory_switch_runs`, `inventory_switch_attempts`,
   `inventory_switch_revisions` and `inventory_switch_cutover_baselines`, `SELECT` and `INSERT` on
   `inventory_switch_parts` and `inventory_switch_members`, and `DELETE` on `inventory_switch_runs`.
5. `UPDATE` on `inventory_import_batches` and `inventory_import_batch_rows`, and `INSERT` and `UPDATE` on
   `inventory_import_account_sku_mappings`. `INSERT` on `inventory_import_batch_job_inputs`,
   `inventory_import_snapshot_rows`, `inventory_import_batches` and `inventory_import_batch_jobs`, `SELECT`
   and `INSERT` on `inventory_import_batch_job_events` and `inventory_import_batch_work_units`, and
   `SELECT`, `INSERT` and `UPDATE` on `inventory_import_commit_inputs`.
6. In Marketplace's database, `SELECT` on `event_configuration_store_identity`, and `SELECT` and
   `UPDATE` on `event_request_terminals`.

To correct a graded card, and to show what it can be, it also reads `DATABASE_URL_CHANNELS`,
`DATABASE_URL_COMMERCIAL_TERMS` and `DATABASE_URL_IDENTITY`, and the settings
`MARKETPLACE_LISTING_PHOTO_STORAGE_KIND`, `MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL` and
`MARKETPLACE_LISTING_PHOTO_S3_*`. Its login needs what
[Marketplace](../../../../../marketplace/features/listings/api/marketplace-api/README.md#what-inventory-asks) and
[Channels](../../../../../channels/features/ebay-listing-stock/api/native-corrected-slabs/README.md#database-access)
list for it.

## What it refuses and what it keeps

1. Stock and what came back have 1 to 250 rows a page, 50 unless asked, files 1 to 100, 25 unless
   asked, and the listings of a channel 1 to 100, 20 unless asked. A whole number out of range is held
   within it. Anything else is 400 `invalid_query`.
2. The other pages refuse what is out of range: decisions and places `validation_failed` and
   `invalid-request`, the rows of a file `invalid_page`, and a record `invalid-page`.
3. A total is of everything that was asked about, on a page past the last one and on a page of places
   that leaves some out as well.
4. A stored option that cannot be read is left out of its item, and the item is told with the others. A
   card whose choices cannot be read costs its items their summary, has no way to be counted in, and
   leaves a listing of it only to be ignored. The export marks such an option, and once all of it is on
   its way the host logs how many items have one, with the ids of 50, as
   `inventory.export.options-unreadable`.
5. An item tells what was paid for each of its lots from its own events, which are read whole. Where they
   do not agree with each other or with the item it is 400 `validation_failed`, and tells nothing.
6. A record is compared with the stock as it is at one moment: every statement of
   `GET /switching-tools` runs in one read-only transaction.
7. Money is counted in whole cents without a loss, whatever its size.
8. A read that names the writes it must see waits for the projections in `routes.rs`, which are all
   Inventory's. An item, the places and the decisions wait for those they are made of alone. The
   TypeScript API waits for the same ones, unless `Chase-Sets-Read-Target-Context` names another
   context: then it waits for that context's.
9. Any other stored value that cannot be read is 500, and so are a time that is stored as `infinity`,
   which the TypeScript routes tell as none, and one before the year 100. Nothing writes either. Such an
   answer to `GET /switching-tools` is `private, no-cache`, where the TypeScript route says `no-store`.
10. A route asks for the permission of its own pattern. The TypeScript asks for
    `recovered-inventory.view` wherever a path holds `/recovered-items`, so for an item or a card whose
    id begins with it as well. No id does.
11. A change that waited 5 seconds for an event stream is told that another was first. The TypeScript
    says that it took too long. Both are 409 `conflict`.
12. A body with half a character, a number no double holds or more than 128 levels of nesting is 400
    here, and so is a sale in a body that is no JSON. A place or a card at the facility with more than
    10,000 events is 500 here.
13. A change of stock needs a reason, which `return-restocked` is not: only a restock decision makes such
    a change. An item has 2,147,483,647 at most, and no more is taken away or sold at once. Anything else
    is 400 `validation_failed`. Events that were stored with a blank reason are still read.
14. A change of stock that waited 5 seconds for another one is always 409 `conflict` here. What a
    checkout asks for, stock, more time or letting go, is the exception: that is 500 in both.
15. A choice of channels in a body that is no JSON is 400 here.
16. A sale whose key was taken and never ended is 503 `offline_sale_unconfirmed` here. The TypeScript looks
    for its event first. No sale leaves such a key: it is taken and ended in one transaction.
17. An answer about a listing holds what it rests on while it works the product out. The TypeScript reads
    first, and tries up to three times where something changed. A listing whose stored facts cannot be read
    is 500 here, and a revision that is no whole number is 409 `channel_sku_refused`: no listing has one.
18. Selling begins with the id of a record and an ISO time. Any other id is 409 `run-incomplete` here, any
    other time 409 `old-writer-not-stopped`, and a body that is `null` 400 `invalid-cutover`.
19. A `null` body asks for no SKUs here, and a SKU with a zero character in it is told as `missing`.
20. A new item whose cost is no amount is 400 `validation_failed` here, and so are cards that are counted in at
    one. A question of what a cost comes to is 400 in a body that is no JSON.
21. Where another change was first while listing stock was seen to, it is 409 `conflict` here and can be sent
    again, and what this API cannot do is 500. The TypeScript answers 400 `validation_failed` to both. A
    field that has no text is 400 "Request failed." here.
22. Where a checkout asks for stock, for more time or lets stock go, and the stored history of the item or of a
    hold cannot be read, it is 500 here. The TypeScript answers 409. A checkout of more than 10,000 events is
    500 here as well. What a checkout says of the cart it clears is not looked at here.
23. A hold nobody came back to whose events do not hold together is left as it is here, and the others are
    ended. The TypeScript ends it where it can, and refuses the checkout where it cannot. Which of
    a line's holds is asked for may be the 9,007,199,254,740,966th at most here.
24. The receipt of a hold that ended names the hold and its version here. The TypeScript keeps its events in
    it as well. Nothing reads either.
25. A row's version on a day the calendar does not have, or in the year 0, is 400 `invalid_row_facts`
    here. The TypeScript refuses it with another code, or not before it looks for the row. No row has one.
26. A row of a file with a stored column that cannot be read is 500 here, as in 9.
27. A request that sends a file and names one thing twice is 400 here.
28. The export says which items it has, in which order, and which options have a column at one moment. It
    then reads 500 items at a time, each page once the one before it is on its way, so an item that
    changes meanwhile is told as it is when its page is read. The TypeScript reads all of them at once. When a page
    cannot be read, an item of it is gone, or one has an option by then that has no column, the connection ends
    before the end of the file, which no caller takes for all of it. The first page is read before the answer
    begins, and then it is 500. No transaction stays open for the whole file: it would last as long as its caller
    takes to read, and keep a connection.
29. The ids of the items an export has are held until its end and count towards the memory of all answers. A
    seller with more than 1 MiB of them, about 33,000 items, or of different selections of options gets the file
    from the TypeScript API. PostgreSQL adds up both before it sends either. A host with more memory holds more.

30. A draft of a corrected card whose account has no terms in force is 500 here. The TypeScript answers 400 with a
    sentence. In the answer of a correction both say `unfinished`.

31. Where the connection ends before the COMMIT that moves a corrected card is answered, this host reads the card
    again and goes on from what it finds. The TypeScript answers 500, and asking again goes on from there.

## Proof

`deployables/platform-api/__tests__/native-inventory-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer. `native-slab-correction-parity.test.ts` does so for
graded cards that are corrected, with the listings, photos and eBay listings they have, and compares what
Inventory, Marketplace and Channels store. `native-agent-inventory-parity.test.ts` and
`native-agent-inventory-changes-parity.test.ts` do so for what agents read and change, and compare what is kept of each
call. They are run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own.
