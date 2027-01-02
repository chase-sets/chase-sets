# A seller's eBay connection, natively

What a seller sees of their eBay connection and answers there, answered by the platform API's native host
(`deployables/platform-api/native`). It is the mount `ebay-sellers`. Staging alone names it in
`PLATFORM_API_NATIVE_CONTEXTS`, and there `start`, `callback`, `declined` and both of `setup` stay with the TypeScript
API. Only `callback` and `setup` ask eBay themselves; for the others the worker does.

| Route under `/api/channels/ebay`         | What it does                                                                              | Needs                                                    |
| ---------------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `GET /consent`                           | Says what a seller is asked to allow at eBay                                              | `channels.view`                                          |
| `POST /start`                            | Begins a sign-in and says where at eBay the seller goes                                   | `channels.manage`                                        |
| `POST /callback`                         | Ends the sign-in of a seller who came back, and keeps what they allowed                   | `channels.manage`                                        |
| `POST /declined`                         | Ends a sign-in the seller did not finish                                                  | `channels.manage`                                        |
| `GET /missing-cards`                     | Lists the cards added from eBay that may be gone                                          | `channels.view`, `channels.manage`                       |
| `POST /missing-cards`                    | Takes the seller's word that one of them is still there                                   | `channels.manage`, `listings.manage`                     |
| `GET /connections/{id}`                  | Tells how the connection stands, and its sales to who may see them                        | `channels.view`, `orders.view` for the sales             |
| `POST /connections/{id}/orders/checked`  | Takes the seller's answer about one line of an order                                      | `channels.manage`, `orders.view`, `orders.manage`        |
| `GET /connections/{id}/listing-labels`   | Shows the custom labels and the list to confirm                                           | `channels.view`, `channels.manage`                       |
| `POST /connections/{id}/listing-labels`  | Asks for a list, or confirms listings of it                                               | `channels.manage`                                        |
| `GET /connections/{id}/listing-matches`  | Shows how the last check of the seller's listings stands, or what it found                | `channels.view`, `channels.manage`                       |
| `POST /connections/{id}/listing-matches` | Asks for a check, or answers what one found                                               | `channels.manage`                                        |
| `GET /connections/{id}/new-listings`     | Tells which listings can go to eBay, which wait and what is wrong                         | `channels.view`, `channels.manage`                       |
| `POST /connections/{id}/new-listings`    | Asks for listings to be put on eBay                                                       | `channels.manage`                                        |
| `GET /connections/{id}/listing-stock`    | Tells which graded cards at eBay can become stock here, and what came of those confirmed  | `channels.view`, `channels.manage`                       |
| `POST /connections/{id}/listing-stock`   | Asks for the list, adds cards of it, or goes on adding                                    | `channels.manage`, `inventory.manage`, `listings.manage` |
| `GET /connections/{id}/listing-photos`   | Shows the photos that came from eBay with the drafts they are in                          | `channels.view`, `channels.manage`                       |
| `POST /connections/{id}/listing-photos`  | Asks for photos, or says which show the front and the back                                | `channels.manage`, `inventory.manage`, `listings.manage` |
| `GET /connections/{id}/setup`            | Shows the policies and locations at eBay, what the seller chose and what is wrong with it | `channels.view`                                          |
| `POST /connections/{id}/setup`           | Keeps what the seller chose, and makes locations at eBay for places that have none        | `channels.manage`                                        |

It follows `ebay-connection/api/route.ts` and what that calls, which `src/incumbent_tests.rs` pins.

1. **Signing in.** A sign-in lasts ten minutes, is the account's that began it and is ended once, before eBay is asked
   anything. eBay is then asked once for the tokens and once whose they are, in 20 seconds together. Of the user only the
   id is read, and it is stored sealed, beside a fingerprint that finds it again. A seller at eBay belongs to the first
   account that signed them in, so another one is told `seller-conflict`. A seller without a connection gets one, and one
   who has it gets new tokens for it. `stale-authorization` is the answer where the account is closed, where the sign-in
   was for another connection or for tokens that were replaced since, and where the seller's access was ended after the
   sign-in began or is being ended.
   The binding, the credential, the connection's event and when the access is renewed are one transaction. A sign-in
   that fails after its state is ended can't be tried again with the same code: the seller begins anew. Neither the
   state nor the code nor anything eBay says of the seller is logged.
2. **Whose it is.** A connection of another account is answered as one that is not there: null where it is shown, and
   nothing changes where an answer is sent.
3. **Orders.** What went wrong with reading them is told while a listing at eBay is linked to one here or ended within
   30 days, and when a card was added from a listing. In an answer about a line, `handled` leaves stock alone and has
   the listing compared with eBay soon if it is sold through Chase Sets. `record` has a sale that was made during the
   matching check recorded like any other. An answer to a line that no longer waits for one changes nothing, and the
   sales are told as they are.
4. **Labels.** A list is confirmed by its proof and by the keys of its listings, 1 to 200 of them. Once it is gone the
   answer is `generation-conflict`. Reading the listings and sending the labels are the worker's.
5. **New listings.** Each listing with a photo is judged by what the worker judges it by before it lists it
   ([`listing-check-runner`](../listing-check-runner/README.md)), so a listing shown as ready is one it would send.
   Nothing can be asked for before the seller's listings at eBay are matched and their shipping is set up, and what was
   asked for before goes on waiting. A seller asks for all that are ready, for all that eBay refused, or for 1 to 100 by
   name. One that can't be sent is left out, and with none left the answer is `generation-conflict`. At most 5,000
   listings are looked at, and the first 100 of each group are told with the number of all.
6. **Cards that become stock.** The worker reads the list of graded cards from eBay. It can be added from for an hour and
   is confirmed by its proof, 1 to 25 listings at once, all into one place that the seller's setup names. What was
   confirmed is kept first. Then it is noted which listing each card comes from, and the card becomes an item with a
   draft listing by [Inventory's rules](../../../../../inventory/features/inventory-items/api/inventory-api/README.md).
   What came of it is kept at once. None is begun after 20 seconds, and `finish` goes on with those left. A card whose certificate is
   in stock already, or that the seller's last matching check did not see for sale, is left out.
7. **Cards that may be gone.** A card that was added from a listing at eBay may sell there too. Once that listing has
   sold or ended, or once no check can say what became of it because eBay is no longer connected, the card waits for the
   seller's word as long as it is in stock. The latest 100 are told with the number of all. One whose sales at eBay are
   counted here isn't among them, and neither is one with an order that is still being recorded or asked about. The
   seller's word that a card is still there is kept, and the worker then puts back the listings it paused. It repeats what
   the seller was shown, so it is `generation-conflict` for a card that went missing anew since, for one with such an order
   and for one that eBay may still be selling. The same word again keeps the first one, and the
   worker tries again at once.
8. **Photos.** They belong to cards added from the list, and to drafts here with the certificate and the grade of a
   listing on it. A draft of another grade gets them too where a withdrawn listing of the same slab had that grade.
   Where a card's draft was withdrawn, they belong to the one other draft of the same slab that no other card has, if
   there is one, whatever its grade. What was asked for another draft is not told for it. The worker brings them. A
   seller names two photos of a draft as its front and its back, for 1 to 25 drafts at once. Each draft is
   recorded by itself, at the version it was judged at and up to five times anew when it changed meanwhile, and the
   answer names those that were not. A page has 25 cards.
9. **Matches.** The worker reads the seller's listings at eBay and says which is which here
   ([`listing-check-runner`](../listing-check-runner/README.md)). A seller asks for that, says what a listing is, has
   those that are matched managed from here, or has up to 50 moved to where they can be, which they confirm each time.
   All but the first need the proof of the last list, and leave to change listings at eBay. One check of a seller goes on
   at a time: the same wish again is told how it stands, and another is `generation-conflict`. A check that reads the
   listings reserves the calls it may make. Where the seller's or the application's day has no room left, or the last
   look was less than two minutes ago, nothing begins, and the last results are told with the reason and the time when
   there is room again. Some checks of a seller's day are kept for a move and for managing.
10. **Setup.** eBay lists the seller's shipping, payment and return policies and their locations, one list after the
   other, in 20 seconds at most. A list that does not come whole is told as `incomplete`, and the log names the members
   of eBay's answer and never what they hold. What the last daily check found wrong is told too. What eBay lists as
   usable again is left out, and the check is asked for anew, at most once a minute.
   A choice has one policy of each kind and 1 to 200 places of the seller, each with its location at eBay, and it is made
   from the choice the seller was shown. A place without a location gets one from its postal code and its country, where
   the seller lets us list. Its name at eBay comes from the place and its address, so a place has one location however
   often it is asked for, and one that is off is turned on again. eBay's answer to that request is not taken as proof: the
   location counts once eBay lists it.
   The choice, its event, the connection's event and the end of what the seller was asked to put right are one
   transaction, and so is a new check of the seller's listings where they had asked for one before.
   Saving may ask eBay for 52 seconds in all: 20 for what there is, 20 to make locations and 12 to list everything
   once more. It and the end of a sign-in have 60 seconds to answer where the other routes have 30, so at least 8 are left
   for the databases. A choice that is cut off before it is stored is not kept, and the next one finds the locations
   that were made for it.
11. **Credentials.** The setup, the labels, the matches, the new listings, the cards that become stock and asking for
   photos need the seller's credential to open and to be current. Nothing of it is told or logged.
12. Refusals are 409 with a code. A failure is 409 `unavailable`, and its cause is logged.

## Where it differs

A body that this host reads no JSON in goes on to the TypeScript API as it came, before anything is stored. So does a
request whose connection id is no valid escape or holds a `%00`.

A stored check of a setup with members it can't have is `invalid-selection` here. Nothing stores one.

While a choice is saved, eBay lists what there is before the transaction that keeps it, not within it. What that
transaction goes by, which is the connection, its credential and the choice before, is read in it once more.

A text of eBay's with half a character in it makes its list `incomplete`.

A place's name is cut to 1,000 UTF-16 units for eBay. A character that would be cut in half is left out.

A listing whose stored facts contradict each other, such as an option key that its options do not come to, makes the
answer about new listings `unavailable`. Nothing stores one.

## Settings

All but `EBAY_STAND_IN_ORIGIN` are the TypeScript API's.

| Setting                              | What it holds                                                                                      |
| ------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `EBAY_APPLICATION_CLIENT_ID`         | The deployment's application at eBay                                                               |
| `EBAY_APPLICATION_CLIENT_SECRET`     | Its secret                                                                                         |
| `EBAY_OAUTH_RUNAME`                  | Where eBay sends a seller back to, as eBay names it                                                |
| `EBAY_PRODUCTION_CONNECTION_ENABLED` | Whether real sellers can sign in. Turned on, the three above have to be usable                     |
| `DEPLOYMENT_ENVIRONMENT`             | `production` means eBay itself, everything else its sandbox                                        |
| `CHANNELS_CREDENTIAL_KEYRING_JSON`   | The keys that open credentials, a secret                                                           |
| `EBAY_STAND_IN_ORIGIN`               | For tests: `http://127.0.0.1:<port>` in eBay's place. Refused in production, staging and a preview |
| `EBAY_LISTING_LABELS_ENABLED`        | Whether sellers give labels here                                                                   |
| `EBAY_LISTING_STOCK_ENABLED`         | Whether graded cards at eBay can become stock here                                                 |
| `EBAY_LISTING_PHOTOS_ENABLED`        | Whether photos come from eBay                                                                      |

Where a listing's photos are is read from the same settings as
[Marketplace's](../../../../../marketplace/features/listings/api/marketplace-api/README.md#settings). Without them no
listing has one.

The host does not start with one that cannot be used. Without eBay's three values the connection is still shown, with
`authorizationAvailable` false.

In the database of Channels the login needs, besides what every wait needs:

- `SELECT` on `event_store_events`, `event_store_streams`, `channels_ebay_seller_bindings`,
  `channels_ebay_disconnect_records`, `channels_ebay_credential_refresh`, `channels_connection_credentials`,
  `channels_ebay_seller_setup`, `channels_ebay_sale_links`, `channels_ebay_order_lines`, `channels_ebay_order_reads`,
  `channels_listing_publication_facts`, `channels_ebay_label_runs` and `channels_ebay_listing_labels`.
- For the new listings, `SELECT` on `channels_ebay_listing_checks`, `channels_ebay_setup_cycles`,
  `channels_connection_publication_settings`, `channels_inventory_item_facts`, `channels_inventory_hold_facts`,
  `channels_inventory_allocation_facts`, `channels_seller_availability_facts`, `channels_catalog_item_category_facts`,
  `channels_catalog_category_facts`, `channels_external_product_reference_facts` and `platform_policy_documents`, and
  `SELECT, INSERT, UPDATE` on `channels_ebay_new_listings`.
- For the matches, `SELECT, INSERT, UPDATE` on `channels_ebay_listing_checks` and
  `channels_ebay_listing_census_reservations`.
- For cards that become stock and for photos, `SELECT, INSERT, UPDATE` on `channels_ebay_stock_runs`, and these with
  `DELETE` on `channels_ebay_listing_stock` and `channels_ebay_listing_photos`. For those cards
  and for the ones that may be gone, `SELECT, INSERT, UPDATE` on `channels_ebay_card_origins`.
- For the setup, `INSERT, UPDATE` on `channels_ebay_seller_setup`, `UPDATE` on `channels_ebay_setup_cycles`, `INSERT` on
  `event_store_streams` and `event_store_events`, `USAGE` on the sequence of its positions, `SELECT, INSERT, UPDATE` on
  `channel_connection_health`, `channel_connection_attention` and `event_configuration_journal_heads`, `SELECT, INSERT` on
  `channel_health_observations`, `event_configuration_store_identity` and `event_configuration_guard_history`, `SELECT` on
  `platform_policy_document_history`, and `UPDATE` on `platform_policy_documents`, which is only locked.
- For signing in, `SELECT, INSERT` on `channels_ebay_oauth_attempts`, `INSERT` on `channels_ebay_seller_bindings`,
  `SELECT` on `channels_ebay_closed_accounts` and `channels_ebay_account_deletion_leases`, `INSERT, UPDATE` on
  `channels_connection_credentials`, `INSERT, DELETE` on `channels_ebay_credential_refresh`, `INSERT` on
  `channels_ebay_credential_refresh_outcomes`, and what the setup needs of events and of the connection's health.
- `UPDATE` on `event_store_streams` and `channels_ebay_seller_bindings`, whose rows are locked.
- `SELECT, UPDATE` on `channels_ebay_oauth_attempts`, `UPDATE` on `channels_ebay_order_lines`,
  `channels_ebay_order_reads` and `channels_ebay_sale_links`, and `INSERT, UPDATE` on `channels_ebay_label_runs`.
- What [asking a seller about an order](../../../order-fulfillment-observations/integrations/observation-retry-runner/README.md)
  needs of its attention rows.

In the database of Inventory it needs `SELECT` on `inventory_items`, `inventory_storage_locations`,
`inventory_catalog_items`, `event_store_events` and `event_configuration_store_identity`, `SELECT, INSERT, UPDATE` on
`inventory_certificate_holders`, `event_owner_stream_invalidations` and `event_store_streams`, `SELECT, UPDATE` on
`event_owner_stream_reservations`, `SELECT, INSERT` on `inventory_import_draft_listing_outbox`, `INSERT` on
`event_store_events` and `USAGE` on the sequence of its positions.

In the database of Marketplace it needs `SELECT` on `marketplace_listing_pages`, `platform_policy_documents` and
`event_store_events`, `SELECT, INSERT` on `event_configuration_store_identity` and `event_configuration_guard_history`,
`SELECT, INSERT, UPDATE` on `event_configuration_journal_heads` and `event_store_streams`,
`SELECT, UPDATE` on `event_request_terminals`, `INSERT` on `event_store_events` and `USAGE` on the sequence of its
positions.

## Proof

`deployables/platform-api/__tests__/native-ebay-sellers-parity.test.ts` sends the same requests to the TypeScript API and
to this host in front of a second one and compares the answers, the rows and what is asked of eBay, for which a server
of its own stands in. It calls no provider. It is run like the one
for [Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof).