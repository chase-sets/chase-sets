# Discovery reader views

Discovery defines security-barrier views through which a login other than its owner could read
suggestions, similar items and the item page. Nothing installs them: not startup, a migration, a
rebuild or a workflow. Discovery's API reads the tables with the context's own login, and so does the
native API host.

The definitions stay in use in two places. The native parity tests read through them, and a rebuild
of the search index keeps an installed view bound to the table it swaps in. The rules below apply to
anyone who installs one.

## Suggestions And Similar Items

`public.discovery_suggestion_items` and `public.discovery_similar_items_reader` read the search table,
which a rebuild replaces.

1. Install as the Discovery owner in one transaction, with `installDiscoverySuggestionReaderView` or
   `installSimilarItemsReaderView`. Both first take the transaction advisory lock
   `discovery-suggestion-reader-view-lifecycle`, which a rebuild also takes. A plain `CREATE VIEW`
   outside that lock is not safe.
2. Neither function grants anything. Grant SELECT on the view only, never on either table generation,
   and check inherited and default privileges as well as the explicit ones.
3. A rebuild leaves an absent view absent. For an installed one it keeps the identity and the grants,
   and binds it to the new table in the transaction that swaps the tables. During that swap a reader
   waits, and an interrupted rebuild keeps the old table and binding.
4. Remove an installed view under the same lock before rolling back to a release whose rebuild does
   not know it. That rebuild would leave the view on the retired table, and the next one would fail.

The suggestions view shows item details for active rows only. It also shows set codes that occur only
on inactive items, because synonym lookup uses them. The similar-items view lists every active item
with its category names and its embedding, not only the eight neighbors that a request returns.
Filtering through a security-barrier view can change which index a search uses, so measure the plan
before sending traffic to one.

`public.discovery_suggestion_vocabulary_candidates` shows the active revisions of Discovery's query
vocabulary with their effective windows. A rebuild does not touch the table behind it.

## Item Page

Five views show pages (inactive ones too, as the public route does), resolved item aliases, eligible
listings with visible quantity and seller display fields, submitted eligible offers with buyer display
fields, and content lines in either direction. A reader can list every eligible row, but not raw
inventory, accounts, buyer standing or redirect history.

Install them with `installItemPageReaderViews` in the owner's transaction. No rebuild swaps the tables
behind them, so they need no rebinding.

## Temporary Tables In Staging

`PUBLIC` has no `TEMPORARY` privilege on `chase_sets_staging_discovery`. It was revoked on 2026-12-06
for a restricted reader that was never created, and the logins that existed then were granted it one by
one. A login created since needs its own grant before it can create a temporary table there.
