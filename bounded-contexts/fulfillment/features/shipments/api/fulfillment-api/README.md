# Fulfillment API

Sixteen reads of the shipments an account is sent and sends, of what it picks, of how it ships, of what
comes back to a facility, and of what an operator asks about a seller, and twenty-one changes: eight of a
shipment, two of the lists a seller picks from, three of the packages of a label batch, three of how one
ships, what an operator lets a seller do, and four of what a facility takes in, under `/api/marketplace`, for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `fulfillment`. Both read the same
tables and write the same events, so requests may be split between them. `PLATFORM_API_NATIVE_EXCEPT`
hands routes back: `fulfillment:writes` all twenty-one changes, or a single one by its name, such as
`POST /api/marketplace/account/sales/shipments/{id}/cancel`.

Nothing here asks a carrier, keeps a file, or buys, prices or voids postage. Where the TypeScript API
writes while it reads, this leaves the request to it (points 9 and 15 of what it refuses).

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
`packing.rs` decides them.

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

The other changes are these.

| Route | What it asks for | Handler |
| --- | --- | --- |
| `POST /account/sales/channel-picks/preview` | What a list of these orders would be. It stores nothing | `pick_session.rs`, `pick_list.rs` |
| `POST /account/sales/channel-picks/session` | A list is opened where it was left, or what was counted of it is saved | `pick_session.rs`, `pick_list.rs` |
| `POST /account/sales/channel-postage/packages/{packageId}/pack` | A package with a label is packed: all of it, or its lines by `counts` | `packages.rs`, `package.rs` |
| `POST` to `/ship` below `/account/sales/channel-postage/packages` | These packages left | `packages.rs`, `package.rs` |
| `POST /account/sales/channel-postage/packages/{packageId}/write-back/{recordId}/retry` | A channel that refused what it was told of a parcel is told again | `packages.rs`, `package.rs` |
| `PUT /account/sales/channel-shipping-preferences` | How the account packs and sends its channel orders | `preferences.rs` |
| `PUT /account/seller-shipping-setup` | Where the account ships from, and how it makes labels | `setup.rs` |
| `PUT /guest/seller-shipping-setup` | The same for the list a guest sells from | `setup.rs` |
| `POST /operations/seller-shipping-support` | Which labels an operator lets a seller make | `setup.rs`, `operator.rs` |
| `POST /operations/return-intake/{returnShipmentId}/complete` | A parcel arrived that somebody waited for | `taking.rs`, `evidence.rs` |
| `POST /operations/return-intake/unidentified` | A parcel arrived that nobody could name | `taking.rs`, `evidence.rs` |
| `POST /operations/return-intake/{returnShipmentId}/corrections` | What was written down wrong about a parcel that was taken in | `intake.rs` |
| `POST /operations/return-intake/unidentified/{unidentifiedPackageId}/reconcile` | Which return a parcel without a name belongs to | `intake.rs` |

The host relays the rest: the other changes, the carrier's webhook, and
`POST /operations/return-intake/evidence`, which draws a picture anew before it is kept.

A test names every route that is relayed, and fails when the TypeScript gains one that is in neither list.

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

## How a package is packed and sent

1. A package is one label of a batch the seller confirmed, named by the `attempt` of that confirmation. Its
   label is bought by the TypeScript. What it holds and what was done to it are read from the events of the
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
11. A parcel without a name is recorded once under the id its form gives it. The same form again is told the
   version there is, and one with another facility or another custody is refused. Without an id it gets a new one.

## Settings

The pictures of a facility are in the bucket the TypeScript API is given for the photos of a listing, as private
objects. This host uses it when `MARKETPLACE_LISTING_PHOTO_STORAGE_KIND` is `s3` and
`MARKETPLACE_LISTING_PHOTO_S3_BUCKET`, `_REGION`, `_ACCESS_KEY_ID` and `_SECRET_ACCESS_KEY` are all set.
`_ENDPOINT` and `_FORCE_PATH_STYLE` may be. It only reads: `s3:GetObject` on `return-intake/*` is enough.

Without a bucket it can use, it leaves the three routes that need one to the TypeScript API. It does so too where
that API keeps the pictures in a folder, or in the bucket of `CATALOG_ASSET_STORAGE_KIND`, which it falls back to
in production: give this host that bucket under the names above. No environment gives it a bucket today, so all
three are still relayed.

## Database access

The host reads `DATABASE_URL_FULFILLMENT`, `DATABASE_URL_CATALOG`, `DATABASE_URL_CHANNELS`,
`DATABASE_URL_IDENTITY`, `DATABASE_URL_INVENTORY` and `DATABASE_URL_ORDERING`, besides what every context
needs. Its login needs `SELECT` in the databases of the others on:

1. Ordering: `ordering_postage_policy_pages`.
2. Identity: `event_store_events`.
3. Channels: `channel_fulfillment_orders`, `channels_connection_facts`, `channel_order_lines` and
   `channels_ebay_order_lines`.
4. Inventory: `inventory_channel_sku_links` and `inventory_storage_locations`.
5. Catalog: `catalog_items`, `catalog_resolved_product_measures`, `catalog_dimensions`,
   `catalog_dimension_options`, `catalog_external_product_references`,
   `catalog_external_catalog_item_references`, `catalog_source_observations`, `catalog_reference_records` and
   `catalog_reference_record_aliases`.

In Fulfillment's it needs `SELECT` on:

1. `fulfillment_shipment_pages`, `fulfillment_shipment_line_pages`,
   `fulfillment_shipment_exception_pages`, `fulfillment_shipment_conflict_pages`,
   `fulfillment_order_source_lines`, `fulfillment_payment_dispute_holds` and `fulfillment_account_pages`.
2. `fulfillment_label_address_override_audit_pages`, `fulfillment_postage_label_operations`,
   `fulfillment_postage_provider_events` and `fulfillment_shipment_tenant_resolutions`.
3. `fulfillment_return_shipment_operator_pages`, `fulfillment_unidentified_return_package_pages` and
   `fulfillment_channel_fulfillment_record_tenant_resolutions`.
4. `event_projection_blocked_streams`, `event_projection_group_generations`,
   `event_projection_group_revisions`, `event_projection_poison_events`,
   `event_projection_recovery_markers`, `event_store_events`, `event_store_streams` and
   `event_subscription_checkpoints`.

For the changes it needs besides:

1. `SELECT` on `fulfillment_payment_fraud_review_holds`.
2. `INSERT` on `event_store_events`, and `INSERT` and `UPDATE` on `event_store_streams`.
3. `USAGE` on the sequence `event_store_events_global_position_seq`.
4. `UPDATE` on `fulfillment_postage_label_operations`. Nothing here changes it: PostgreSQL asks for the right
   to lock a row.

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
9. The packages that were left are told in the order they were asked for. The TypeScript tells them as they
   come.
10. A picture is named by an id and a digest of letters and digits, as the TypeScript API names it. One with
    anything else in either, or for a facility without a name, is told as one that is not there.
11. A picture that a page has without its type, or with one that is none of JPEG, PNG and WebP, is 500, and so
    is one whose end is no time. The TypeScript API sends both. Nothing stores one. The policy a picture comes
    with is the one of every answer here, `default-src 'none'; frame-ancestors 'none'`, which allows nothing in it
    to run. The TypeScript API's says `sandbox` instead of the second half.
12. The time of a picture without a zone, which nothing writes, is left to the TypeScript API.

A request with a body that finds no room for its rows and has stored nothing is left to the TypeScript API, as the
host's README says. One that finds no connection is told what its handler makes of a database that fails.

## Proof

`deployables/platform-api/__tests__/native-fulfillment-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer. It is run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own.
