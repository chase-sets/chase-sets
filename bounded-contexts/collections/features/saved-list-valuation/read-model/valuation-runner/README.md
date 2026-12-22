# Collections Saved List valuation projection runner

The opt-in `native-postgres` feature runs one leased pass of
`collections-saved-list-valuation-projection` (target Collections, revision 1)
over both of its subscriptions under the group's one lease
`projection-group:collections.collections-saved-list-valuation-projection`:

- Collections' Saved List facts (`collections.saved-list-valuation-projection`
  version 1, order 30, checkpoint
  `collections-saved-list-valuation-projection:collections:v1`);
- Pricing's published estimates (`pricing.market-price.estimated`, order 40,
  checkpoint `collections-saved-list-valuation-projection:pricing:v1`).

It also runs the group's truncating reset and replay and the operator's
blocked-stream retry of either member. Its settings are checked against
Collections' worker-graph contract and `context.json`, and its statements
against the incumbent's templates and values arrays in `projection.ts` and
Pricing's decoder in `integrations/pricing/market-price-estimated.ts`. This
crate has no worker selection, grant, readiness, wake, session or serving
change.

The shared runner owns the sessions, lease, transactions, application ledger
and quarantine. Each fact becomes the statement of the incumbent handler, sent
as its template text:

- `created` upserts the list's owner and visibility, active; `archived` and
  `visibility-changed` update its lifecycle or visibility. Each is guarded by
  the fact's stream version.
- `line-added` upserts the line from `product.catalogItemId` and
  `product.productId` with its tracked quantity, active; `line-changed`
  updates the quantity and `line-removed` deactivates the line. Each is
  guarded by the line's version.
- `pricing.market-price.estimated` decodes the estimate as Pricing's decoder
  does (trimmed texts, canonical money amounts, a lower-case currency, the
  band containing the amount, ordered window and freshness times) and upserts
  the product's estimate, guarded by the fact's global position. Production
  registers no observer, so the handler runs no count.

Every bind is what node-postgres sends: SQL NULL for null or undefined, a
string as itself and a number or boolean as its `JSON.stringify` text.
`line-added` reads `data.product.catalogItemId` before any write, so a null or
missing product throws and quarantines the stream; any other product that is
not an object binds both members as NULL. Every refusal in the estimate
decoder throws and quarantines the stream the same way. PostgreSQL's
rejections quarantine the stream on both sides too (a missing column value, a
visibility or confidence outside its check, a fractional or text quantity, a
time PostgreSQL cannot parse). The plan is `plan` in `src/lib.rs`; the writes
run in `src/postgres.rs`.

The group's reset truncates its three owned tables once, from its first
member, as `context.json` declares, and a foreign key from outside the group
refuses it without touching the rows or generation. Collections registers
each source's incumbent handlers as its own handler set; the manifest
subscriptions name that set rather than an inline or second write path, and
no other production path writes these tables.

Pricing's subscription declares a cascade chunk size of 100. Its handler
refreshes no cascade, but the setting makes the incumbent quarantine a batch
whose transaction budget keeps overrunning, so the Pricing member replays with
a bounded cascade budget of 100 as well.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A member bound as an array or object stalls the group rather than send a
  different text: node-postgres sends a PostgreSQL array literal, or the
  object's `JSON.stringify` text in its jsonb key order. No producer writes
  one.
- An estimate time is checked with `Date.parse` only over the forms
  the shared runner's `time` module evaluates: an ISO date and time with
  seconds and `Z` or an offset. Pricing writes every time with `toISOString`. Any other form stalls
  the group unless the decoder refuses the estimate for another reason, in
  which case both sides quarantine the stream.
- A stall holds both members until an operator hands the group back to the
  incumbent, which applies the fact; the native runner continues after it.
- A reset and replay with a blocked Collections stream ends with a database
  error at the first fact PostgreSQL rejected, before Pricing: the reset's
  blocked streams stay resolved, the rows after that fact and the estimates
  are not replayed, and the recovery fails on every retry. The incumbent's
  replay quarantines those facts again and also refills the estimates.
  Neither replay completes the rebuild. Handed back, the incumbent resumes
  the same rebuild on the native target, quarantines the same facts again
  and refuses to complete it, as its own next sync does, leaving the
  incumbent's lists, lines, Collections quarantine and rebuilding
  generation. Only a drain that leaves no stream blocked completes it.

## Evidence and cutover

`saved-list-valuation-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored Collections and Pricing facts, each source read through its own
role. It compares every column of the three tables (times and amounts as the
server renders them), both checkpoints, the ledger and quarantine through list
creation, recreation, visibility, archiving, lines added, changed, removed and
re-added, writes for unknown lists and lines, estimates with and without a
band and with trimmed texts, the type filters, handback in both directions,
truncate and replay after a lost marker, operator rebuild, an array bind and
an unparsed time that stall the native side and apply on handback, decoder
throws and PostgreSQL rejections with their retries, a blocked earlier member
that halts the later one, a replay that stops on blocked streams, and the handback that refuses to complete it.

The host registers the group as `list-valuation`, off by default; the worker
binds the Pricing member with the cascade budget of 100 its registry entry
declares for Pricing, which must equal the subscription's chunk size. The
group is required during bootstrap, and its cutover still needs the runbook's
stored-event census, readiness fingerprint and handback rehearsal like any
other group.
