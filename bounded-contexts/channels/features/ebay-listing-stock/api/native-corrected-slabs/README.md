# Corrected slabs

What Channels knows of a graded card whose seller corrects its company, grade or certification number, for Inventory's
native API. The card becomes another inventory item then. It is `corrected-slabs.ts` of this feature, whose statements a
test holds to these.

1. `read` says why the card can't be corrected now, whether it was added from the seller's own eBay listing, and where the
   seller can check its listings.
2. `prepare` asks that again right before the card moves, in one transaction that waits for a sale that is being
   recorded. Where nothing stands against it, what keeps the card off sale because of its eBay listing is stored for the new
   item too, before that exists.
3. `move_added` lets the eBay listing that a card was added from sell the new item. It can be asked for again.
   `is_behind` says whether that is still to be done.

None of them asks eBay. A statement that fails, or a COMMIT without an answer, is an error, and the caller asks again.

## Database access

In Channels' database, for the login of the host that answers Inventory's changes: SELECT on
`channel_connections`, `channel_outbound_lanes`, `channel_outbound_operations`, `channels_channel_listing_links`,
`channels_ebay_disconnect_records`, `channels_ebay_listing_checks`, `channels_ebay_new_listings`,
`channels_ebay_order_lines`, `channels_ebay_seller_bindings`, `channels_listing_publication_facts` and
`event_store_events`; SELECT and UPDATE on `channels_ebay_listing_stock`, `channels_ebay_order_reads` and
`channels_ebay_sale_links`; SELECT and INSERT on `channels_ebay_card_origins`; SELECT and DELETE on
`channels_ebay_listing_photos`. `read` and `is_behind` only read.
