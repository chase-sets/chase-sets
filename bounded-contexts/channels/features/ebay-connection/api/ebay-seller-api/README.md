# A seller's eBay connection, natively

What a seller sees of their eBay connection and answers there, for the routes that ask eBay nothing, answered by the
platform API's native host (`deployables/platform-api/native`). It is the mount `ebay-sellers`. No environment names it
in `PLATFORM_API_NATIVE_CONTEXTS`, so the TypeScript API goes on answering all of them.

| Route under `/api/channels/ebay`              | What it does                                                       | Needs                                                       |
| --------------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------- |
| `GET /consent`                                | Says what a seller is asked to allow at eBay                       | `channels.view`                                             |
| `POST /declined`                              | Ends a sign-in the seller did not finish                           | `channels.manage`                                           |
| `GET /connections/{id}`                       | Tells how the connection stands, and its sales to who may see them | `channels.view`, `orders.view` for the sales                |
| `POST /connections/{id}/orders/checked`       | Takes the seller's answer about one line of an order               | `channels.manage`, `orders.view`, `orders.manage`           |
| `GET /connections/{id}/listing-labels`        | Shows the custom labels and the list to confirm                    | `channels.view`, `channels.manage`                          |
| `POST /connections/{id}/listing-labels`       | Asks for a list, or confirms listings of it                        | `channels.manage`                                           |
| `GET /connections/{id}/new-listings`          | Tells which listings can go to eBay, which wait and what is wrong  | `channels.view`                                             |
| `POST /connections/{id}/new-listings`         | Asks for listings to be put on eBay                                | `channels.manage`                                           |

These stay with the TypeScript API: `start` and `callback`, which sign a seller in, and `listing-matches`,
`listing-stock`, `listing-photos` and `setup` of a connection.

It follows `ebay-connection/api/route.ts` and what that calls, which `src/incumbent_tests.rs` pins.

1. **Whose it is.** A connection of another account is answered as one that is not there: null where it is shown, and
   nothing changes where an answer is sent.
2. **An order's answer.** `handled` leaves stock alone and has the listing compared with eBay soon. `record` has a sale
   that was made during the matching check recorded like any other. An answer to a line that no longer waits for one
   changes nothing, and the sales are told as they are.
3. **Labels.** A list is confirmed by its proof and by the keys of its listings, 1 to 200 of them. Once it is gone the
   answer is `generation-conflict`. Reading the listings and sending the labels are the worker's.
4. **New listings.** Each listing with a photo is judged by what the worker judges it by before it lists it
   ([`listing-check-runner`](../listing-check-runner/README.md)), so a listing shown as ready is one it would send.
   Nothing can be asked for before the seller's listings at eBay are matched and their shipping is set up, and what was
   asked for before goes on waiting. A seller asks for all that are ready, for all that eBay refused, or for 1 to 100 by
   name. One that can't be sent is left out, and with none left the answer is `generation-conflict`. At most 5,000
   listings are looked at, and the first 100 of each group are told with the number of all.
5. **Credentials.** The labels and the new listings need the seller's credential to open and to be current. Nothing of it is told or logged.
6. Refusals are 409 with a code. A failure is 409 `unavailable`, and its cause is logged.

## Where it differs

A body that this host reads no JSON in goes on to the TypeScript API as it came, before anything is stored. So does a
request whose connection id is no valid escape or holds a `%00`.

A listing whose stored facts contradict each other, such as an option key that its options do not come to, makes the
answer about new listings `unavailable`. Nothing stores one.

## Settings

All of them are the TypeScript API's.

| Setting                              | What it holds                                                                    |
| ------------------------------------ | -------------------------------------------------------------------------------- |
| `EBAY_APPLICATION_CLIENT_ID`         | The deployment's application at eBay                                             |
| `EBAY_APPLICATION_CLIENT_SECRET`     | Its secret                                                                       |
| `EBAY_OAUTH_RUNAME`                  | Where eBay sends a seller back to, as eBay names it                              |
| `EBAY_PRODUCTION_CONNECTION_ENABLED` | Whether real sellers can sign in. Turned on, the three above have to be usable   |
| `DEPLOYMENT_ENVIRONMENT`             | `production` means eBay itself, everything else its sandbox                      |
| `CHANNELS_CREDENTIAL_KEYRING_JSON`   | The keys that open credentials, a secret                                         |
| `EBAY_LISTING_LABELS_ENABLED`        | Whether sellers give labels here                                                 |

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
- `UPDATE` on `event_store_streams` and `channels_ebay_seller_bindings`, whose rows are locked.
- `SELECT, UPDATE` on `channels_ebay_oauth_attempts`, `UPDATE` on `channels_ebay_order_lines`,
  `channels_ebay_order_reads` and `channels_ebay_sale_links`, and `INSERT, UPDATE` on `channels_ebay_label_runs`.
- What [asking a seller about an order](../../../order-fulfillment-observations/integrations/observation-retry-runner/README.md)
  needs of its attention rows.

In the database of Marketplace it needs `SELECT` on `marketplace_listing_pages`.

## Proof

`deployables/platform-api/__tests__/native-ebay-sellers-parity.test.ts` sends the same requests to the TypeScript API and
to this host in front of a second one and compares the answers and the rows. It calls no provider. It is run like the one
for [Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof).