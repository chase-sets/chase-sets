# A place among a seller's orders, before an offer is accepted

An accepted offer is a binding sale and always gets its order. So whoever accepts one asks Ordering first, and stores
the acceptance only after `admit` has said yes.

1. `admit` takes a place among the seller's open orders, where the seller has a limit, and the units each offer takes
   from its listing. Both are kept for 15 minutes by the database's clock. After that they are free again, so an
   acceptance that was never stored needs no clean-up.
2. It refuses when the listing has too few units left beside those other orders and offers took, or when the orders
   the offers become are more than the seller can have open. A refusal stores nothing.
3. Offers of one source, buyer, destination and ship-from address become one order, and take one place. The order is
   known by a hash of these, so no address is stored.
4. A batch that has begun is not refused any more, because its other offers are sold already.
5. The rows of the listings are locked first, in the order of their ids, and then the row of the seller. Everyone who
   takes units or places does it in that order. A seller without a limit is not locked.
6. `cancel` gives back what an attempt took. It is only for an attempt that is known not to have been stored.
7. `left` holds the parts a checkout needs as well: what a listing has left beside every claim, and how many orders
   and places a seller has open. Each is asked in the transaction that stores the claim.

It needs a connection to Ordering's database with `SELECT` on `ordering_market_listing_inputs`,
`ordering_listing_quantity_start` and `ordering_seller_open_order_claims`, `SELECT` and `UPDATE` on
`ordering_listing_quantities`, `SELECT`, `INSERT` and `UPDATE` on `ordering_seller_order_capacity_inputs`, and
`SELECT`, `INSERT`, `UPDATE` and `DELETE` on `ordering_listing_quantity_claims` and `ordering_offer_order_admissions`.
