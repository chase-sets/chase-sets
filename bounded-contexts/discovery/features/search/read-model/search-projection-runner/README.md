# Discovery search-item projection runner

The opt-in `native-postgres` feature runs one leased pass of
`discovery.catalog-search-projection` (Catalog to Discovery, revision 2,
checkpoint `discovery-search-item-projection:catalog:v9`). The caller supplies
the current alias contribution setting. The platform worker's Discovery
host selects it; this crate has no worker selection,
grant, readiness, wake, enrichment or serving change.

The shared runner owns the sessions, lease, transaction and application
ledger. Only the active generation is eligible. A rebuilding generation is a
refusal, not a request to reset. The backend's synchronous planner can request
one statement at a time from the borrowed handler. It has no connection of
its own. Each fan-out uses the handler's site cursor and 500-item budget;
a partial chunk commits without completing the claim or advancing past the
event. A pass spends at most one budget across all its fan-outs: a chunk
larger than what is left of it stays pending, unrefreshed, for the next pass,
and a row applied on a shared batch page refreshes no fan-out items, so a
page that reaches a fan-out with items left rolls back before refreshing them
and the runtime applies its events one at a time under the same pass budget.
No fan-out item is refreshed twice for one event. The items of a chunk are read
and written together, in about 40 statements for 500 items that share a few
Blueprints and reference records; rows, terms, market signals, order and cursor
are those of the item-by-item path. An item the database refuses fails its
statement and so the event, as before. A Category event that changes neither
the name, the slug nor the status search has stored completes without a refresh.
So does an option's event that changes nothing search shows of it, or whose
option no Blueprint allows, and a Blueprint's revision that keeps its name.

An event that changes only which Dimension options items show writes that list alone, up to
5,000 rows a pass (see the [backend](../search-projection-backend/README.md#transaction-boundary)).
Where the next fact of a Blueprint's stream that this group subscribes to sets its rules
again, and nothing can keep it from being applied, the earlier one leaves the rows to it.
The source stream is read for it, so the two may be in different pages and passes, and
whoever goes on comes to the later one: another pass, the incumbent or a rebuild. Rules
followed by a revision are not left to it, because a revision that keeps the name refreshes
nothing.

Consecutive facts of one item in a page refresh its search row once, for the last
of them (`Projection::leaves`), because each refresh reads the whole item and its
references again. Every fact keeps its own mirror write, slug redirect and ledger
row, and one that changes the item's names or status still refreshes what the item
is contained in. These rules keep the incumbent's rows and quarantines, but for the two
cases after them:

- A fact that replaces something a fact before it in the run wrote, such as the
  value of the same field, first refreshes the item as it stood. So a value the
  index refuses is met, and an embedding is dropped, although a later fact puts it
  right again.
- An archive neither leaves its refresh nor takes one over, because it removes the row
  and the embedding stored on it.
- A refusal in a run rolls the page back and each fact runs alone, so the fact at fault
  is quarantined and no other. A page with a fan-out that has items to refresh is
  applied the same way.

A row differs in one case: when the facts of a run change the embedded text and
change it back without replacing one another, such as one field cleared and another
set to its words, the embedding, which is that text's, stays.

A run can accept one fact that the incumbent refuses. A run's facts are judged by the row
they come to together, unless a later one replaces an earlier one's value. When one fact
adds a large value and the next clears another large value from before the run, the row
after the first alone would be too large: the incumbent quarantines that fact, and here
both apply.

The 5-second statement and 40-second pass
limits match the category runner, not the incumbent's longer projection
limits.

Recovery is separate from a pass. `recover_fenced` steps, under the group
lease, start a rebuilding generation, clear the checkpoint and rebuild and
swap the search index from its mirrors in one transaction, as the incumbent
reset does, then replay and cut over to the new generation, keeping the
previous one. It recovers a revision change, a crash that truncated the
unlogged tables, and an interrupted rebuild.

## Evidence boundary

Unit tests check the manifest, stream and bigint identity, and driver codecs.
They do not establish database parity. The opt-in
[`search-native-runner-parity.db.test.ts`](../search-native-runner-parity.db.test.ts)
compares stored facts, search rows, claims and durable progress with the real
TypeScript subscription. It exercises both handbacks, contention and takeover,
a 501-item cascade, a handback part-way through a 501-item cascade in each
direction, 520 items of every shape under each kind of fan-out with a refused
item in the first and in the last chunk and a market write still open, Category
events that change nothing items show, a Blueprint's rules and name changed apart and
together, two Blueprints in turn, items that move between two events, a pass cut by its
time and cursors of either side, runs of one item's facts (counting the
refreshes of either side, with a fan-out, an archive, a refused value or the page's
end inside a run), a page
that mixes ordinary revisions with two fan-outs, two
quarantine classes, idle settlement and rebuilding refusal, and native
recovery after a revision change and after a crash, landing on the
incumbent's rows. A skipped test is not a handback receipt.

Use only a fresh disposable PG18 cluster with `vector` and `pg_trgm` in
`public`. Set `DISCOVERY_SEARCH_RUNNER_URL` to a literal 127.0.0.1 nondefault
port, with database and disposable superuser owner both `search_runner_parity`
and an independent 64-hex password. Set the database comment externally to
`search-runner-parity:` followed by the fresh 64-hex
`DISCOVERY_SEARCH_RUNNER_MARKER`. Set `DISCOVERY_SEARCH_RUNNER_BINARY` to the
absolute path of the `search_projection_runner_parity` example built with
`native-postgres`. For a PostgreSQL 16 cluster, also set
`DISCOVERY_SEARCH_RUNNER_PG_MAJOR` to `16`. The admin creates separate limited source, target and
lease roles for the TLS probe. Each case needs its own fresh cluster, so
select one with `-t`. Destroy the entire disposable cluster afterward.
This does not prove managed authority or live cutover.

## Before cutover

- Check ICU ordering against the actual target Node runtime.
- Review the [backend decode and binding inventory](../search-projection-backend/README.md#decode-and-binding-differences)
  against stored history. A stricter refusal can quarantine a stream the
  incumbent would have accepted.
- Resolve the incumbent emoji defect: enumerating a string-valued JSON
  `values` property splits supplementary characters into UTF-16 units.
  Replacement text in the hash and escaped surrogate facets are parity
  targets, not approved behavior.
- The native reset rebinds `public.discovery_suggestion_items` and
  `public.discovery_similar_items_reader` when they exist, as the incumbent
  does ([#12469 Rebind the Discovery similar-items reader view when the search index rebuild swaps generations](https://github.com/chase-sets/chase-sets/pull/12469)).
  The PG18 parity case proves it with the host role owning the index tables and
  views and a reader holding SELECT on the views only. The reset still runs in
  one pass budget (40 s); a catalog that overruns it falls back to the
  TypeScript recovery until the reset is resumable.
