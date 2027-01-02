# What Inventory records of an item now

The platform API's native routes ask this crate what a seller's stock item is, where it is kept, how much of it there
is and how much of that nobody has reserved. A listing made before the marketplace has caught up with Inventory rests
on the answer.

1. The answer is folded from the events of the item, of its place and of its holds, so it does not wait for a
   projection. Nothing is written and no transaction is opened.
2. `read` answers none for an item that does not exist, is another account's, or whose place is not that account's.
3. A history that does not hold together is an error, never a guess: a gap, an event of another tenant, a hold nobody
   can account for, or holds that keep more than there is.
4. `version` is the version of the item's history its quantity is read at, so a copy that keeps both knows which later
   events it still needs. Its holds and its place are read after it.
5. Holds are read in pages of 250 streams.
6. `history` reads the events of one item, and `held` how much of it is kept, for who folds the item otherwise.
7. `HOLDS`, `HISTORIES` and `stored` are public, because Inventory's own routes read the same histories inside their
   transactions.

It needs a connection to Inventory's database with `SELECT` on `event_store_events` and `event_store_streams`.
