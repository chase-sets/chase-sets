# Discovery item-detail projection runner

The opt-in `native-postgres` feature runs one leased pass of
`discovery-item-detail-projection` (source Catalog, target Discovery,
subscription version 3, revision 1, checkpoint
`discovery-item-detail-projection:catalog:v3`) and its leased reset-and-replay
recovery. Its settings are checked against the Discovery worker-graph contract
and the group in `context.json`. This crate has no worker selection, grant,
readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger,
cascade cursors and quarantine. `plan.rs` decodes each fact into the
incumbent handler's statements, in order, with the text the projection helpers
build and the values node-postgres would send. `postgres.rs` reads the old
slug before a revision and remembers the redirect after it, then refreshes
the pages: one item directly, or a blueprint, category, field, reference
record or dimension through one bounded cascade site that refreshes at most
500 items per pass in UTF-16 id order and resumes from the saved cursor.
`page.rs` mirrors `refreshDiscoveryItemDetailPageChunk` in 200-item chunks,
including the reference graph (four relationships deep) and the product
schema, whose allowed options sort by display order and then by an en-US
collator.

Consecutive facts of one item in a page refresh its item page once, for the last of
them (`Projection::leaves`). Each keeps its own mirror write, slug redirect and ledger
row. A fact that replaces something a fact before it in the run wrote, such as the value
of the same field, first refreshes the item as it stood, so a value the page refuses is
met although a later fact puts it right again. An archive neither leaves its refresh nor
takes one over, and a page with a fan-out is applied fact by fact when a run is beside
it. A refusal in a run rolls the page back and each fact runs alone, so the fact at fault
is quarantined and no other.

A run can accept one fact that the incumbent refuses. A run's facts are judged by the page
they come to together, unless a later one replaces an earlier one's value. When one fact
adds a large value and the next clears another large value from before the run, the page
after the first alone would be too large: the incumbent quarantines that fact, and here
both apply.

A page shows two things of a Blueprint, its name and the product schema that follows from
its rules, its Dimensions and their options. So the facts of a Blueprint, a Dimension or an
option do not refresh the pages as the other fan-outs do:

- Where no Blueprint allows an added or revised option, or none names a Dimension, nothing
  is refreshed and the fact completes, also if either runtime has begun its cascade site. A
  Blueprint that allows the option later refreshes its items with its own fact.
- A Blueprint's fact leaves the refresh to the next fact of its stream that this group
  subscribes to, where that one also refreshes the Blueprint's items and nothing can keep it
  from being applied. An item that gets or loses the Blueprint in between is refreshed by
  its own fact.
- An added or revised option leaves it to a later fact where the facts stored right after
  this one in its stream are option facts that nothing can keep from being applied, and one
  of their options is allowed by every Blueprint that allows this one, in its rule of their
  own Dimension. That fact refreshes all items this one would, from mirrors that hold both.
  A Blueprint that changes in between refreshes its items itself.
- The source stream is read for the later fact, so the two may be in different pages and
  passes. Whoever goes on after the first comes to the later one: another pass, the
  incumbent, or a rebuild, which starts at the first fact. Until the later fact is applied,
  the pages show what they showed before.
- What remains writes `blueprint` and `product_schema` alone, 100 items a statement, and
  only where one of them differs. Ten of them count as one item of the budget, so a pass
  takes up to 5,000, and it begins no further statement after ten seconds. The cascade site,
  its cursor and the order are those of the other fan-outs, so each runtime goes on from the
  other's cursor.

The incumbent refreshes every item of the Blueprint or the Dimension in full for each of
these facts. The rows are the same once the facts are applied. One thing it does besides is
to make a page that is missing, which here waits for the next fact of the item itself or a
rebuild.

The three subscribed category lifecycle facts have no incumbent handler. The
incumbent reads past them without a claim, deferral or retry, and so does the
shared runner for this group's `UNHANDLED` types.

## Differences from the incumbent

- A wrong stream for a stream-keyed fact quarantines the stream on both sides.
- Every other refusal stalls the group without writing. For some shapes the
  incumbent applies the fact on handback (a numeric `optionIds` member, a
  number where a string id is bound); for others it throws and quarantines
  the stream (a non-string `subtitle`, a non-array `lines` or `optionIds`, a
  null product-contents line).
- Some refusals come from stored state, not the fact: a null field-value
  entry, a field-value `fieldId` that is an array or object, a blueprint
  dimension rule with a non-string `dimensionId`, clause or option id, and an
  option whose `applies_when` is not a list of such clauses. Each
  stalls every later refresh of the items that hold it, including cascades
  over them, until the state is repaired. The incumbent renders most of them;
  a null field-value entry or a null `appliesWhen` clause throws there and
  quarantines the stream instead.
- A number where the incumbent binds text keeps its JavaScript text. An
  object bound to a text column is serialized in stored key order, while
  `JSON.stringify` puts integer-like keys first; this only affects an object
  where a string id is expected. jsonb columns normalize key order.
- With no cascade budget left, the native site saves a pending cursor row
  where the incumbent only marks the pass exhausted. Both resume the same
  work on the next pass.

## Evidence boundary

Unit tests check the settings against the contract and group, the plan for
every handler, its refusals and the binds. They do not establish database
parity. The opt-in
[`item-detail-native-runner-parity.db.test.ts`](../item-detail-native-runner-parity.db.test.ts)
runs the native runner against the real TypeScript subscription and compares
every owned table, the redirects, the ledger, the cascade cursors and
quarantine. It covers option facts that no, some or all Blueprints allow, Blueprint facts that
change rules, a name or both, two Blueprints in turn and an item that moves between two
facts, a refresh left to a later fact that the incumbent, a later pass or a rebuild then
does, and cursors begun by either runtime. It also covers every handler with localized, tied and numeric
options, a reference graph with odd edges, field values with absent, null,
numeric and boolean ids, an empty blueprint id, resolved product contents
and fan-out revisions; handback in both directions; lost-marker recovery
over deleted rows; a numeric `optionIds` stall with its handback; a
non-object payload that stops both reads until repaired; rejections that
quarantine on both sides with operator retries, including an unhandled fact
on a quarantined stream; a 501-item category cascade; and an incumbent
finishing a native cascade cursor on the native target.

Use only a fresh disposable PG18 cluster. Set `DISCOVERY_DETAIL_RUNNER_URL`
to a literal 127.0.0.1 nondefault port, with database and disposable
superuser owner both `detail_runner_parity` and an independent 64-hex
password. Set the database comment externally to `detail-runner-parity:`
followed by the fresh 64-hex `DISCOVERY_DETAIL_RUNNER_MARKER`. Set
`DISCOVERY_DETAIL_RUNNER_BINARY` to the absolute path of the
`item_detail_runner_parity` example built with `native-postgres`. Destroy the
cluster afterward. This does not prove managed authority or live cutover.

## Before cutover

- Census stored Catalog facts and the item-detail mirrors for every refused
  shape above, including the stored-state refusals, which recur on refresh.
  [Native Group Census](../../../../../../.github/workflows/native-group-census.yml)
  with group `item-detail` rebuilds the group from an environment's stored
  facts into an empty disposable target, and reports a stall and what is
  quarantined. It does not read the mirror rows already stored in Discovery.
- The option sort assumes the worker's `localeCompare` resolves to en-US
  (V8 maps `C` and `en_US_POSIX` to it) and that the pinned ICU4X collation
  data matches the worker's Node ICU. Confirm both for the deployed images.
- A timestamp without an offset is read in the session time zone on both
  sides. Stored facts carry `Z`; confirm the native host's roles and the
  incumbent's resolve the same `TimeZone` in the target database.