# Marketplace offer projection runner

The opt-in `native-postgres` feature runs one leased pass of
`marketplace-offer-projection` (source and target Marketplace, subscription
`marketplace.marketplace-offer-projection` version 1, revision 4, checkpoint
`marketplace-offer-projection:marketplace:v1`), its leased truncating recovery
and the operator's blocked-stream retry. Its settings are checked against
Marketplace's worker-graph contract and `context.json`, and its statements and
binds against the incumbent's text. The host serves it as the `offer` group,
off unless the worker lists it.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the eleven facts becomes the statements of the
incumbent `buildMarketplaceOfferProjectionHandlers`, in the pass's
transaction, over the passthrough payload (`plan` in `src/lib.rs`):

1. `submitted` upserts the offer page. `price-updated`, `paused`, `resumed`,
   `withdrawn` and `accepted` update it, and `managed-evaluated` and
   `buyer-policy-bound` move its version only. Each carries the incumbent's
   `last_stream_version` guard.
2. `match-declined` upserts the seller's decline and adds one to their decline
   count for the buyer and Listing. The count has no version guard: only the
   application ledger keeps a fact from counting twice, as for the incumbent.
3. `buyer-muted` and `buyer-unmuted` set and clear the seller's mute.

Each bind is node-postgres's text: a number through `String`, a boolean as
`true` or `false`, undefined and null as NULL, and options and the shipping
destination as `JSON.stringify`'s text.

## Realtime patches

After its statements, every fact but `managed-evaluated`,
`buyer-policy-bound`, `buyer-unmuted` and a mute that names no offer records
the incumbent's `emitOfferPatch` in the same transaction, even when the version
guard passed the write over:

1. the buyer's offer as it now stands (`offer:<offer>`, topic
   `account:<buyer>:offers`);
2. for every seller with an active Listing or available stock for the product,
   and the seller who accepted it, their Match or its removal
   (`offer-match:<offer>:<seller>`, topic `account:<seller>:offer-matches`).

The account page runner records the same patches for every submitted offer of a
buyer whose account status changes, through `emit_buyer_offers`.

An offer with no page patches nothing. The values are `response-shape.ts`'s
public members only, so the shipping destination never reaches a patch. The
runner writes the outbox, its topics and heads and the `NOTIFY` through the
shared runner.

The Match read is `listOfferMatchesForSellers`'s statement with the offer's
columns named. It is assembled at run time in TypeScript, so
`offer-runner-sql.test.ts` captures what the incumbent sends and compares it with
`MATCHES_SQL`; that test runs in the ordinary unit suite, and an edit to
`queries.ts` that is not mirrored here fails it.

The order of a fact's seller patches is PostgreSQL's `UNION` order on both
sides, so their `outbox_id`s are not deterministic. Their keys, topics and
values are.

## Tables

The target role needs, beyond the runner's own ledger tables:

1. `SELECT`, `INSERT`, `UPDATE` and `TRUNCATE` on `marketplace_offer_pages`,
   `marketplace_offer_seller_controls` and
   `marketplace_offer_seller_declines`;
2. the realtime outbox, its topics and heads, and the outbox sequence;
3. `SELECT` on `marketplace_account_pages`, `marketplace_listing_pages`,
   `marketplace_supply_items`, `marketplace_supply_holds`,
   `marketplace_seller_listing_availability_pages`,
   `marketplace_buyer_offer_policy_pages`,
   `marketplace_buyer_offer_policy_memberships`,
   `marketplace_managed_offer_audit`, `event_store_events` and
   `event_store_streams`.

The last list belongs to other projections and the event store. A patch shows
them as they stand when the fact is applied, on both sides: a lagging listing
or supply group gives a Match its older price or stock until the next patch, and
a replay writes today's values over the retained patch of an old fact.

`context.json` resets the group at revision 4 by truncating the three pages.
The outbox is kept, and a replay rewrites its rows by position and patch key
and sends their wake hints again. A foreign key onto any of the three from a
table outside the group refuses the native truncate, where the incumbent would
reset the referencing table's group with it. No such table exists today. The
three are UNLOGGED, so a crash or failover empties them and the group replays
from the start: through the native recovery once an environment lists the group,
and through the incumbent's own recovery until then.

## Quarantine

The incumbent throws over an acceptance whose `listingEvidenceSnapshot` is
missing or null, and over a stored option that is null. PostgreSQL rejects a
missing or null required member, a quantity below one, and an unparsable amount
or time. The realtime topic policy, not PostgreSQL, refuses an account id that
names no topic. Each quarantines the stream on both sides and writes and patches
nothing; a transient SQLSTATE retries.

## Differences from the incumbent

Each of these stalls the group without writing, so it needs a handback to
pass:

- a payload that is not an object (the incumbent's page read refuses it
  itself);
- a bind that is an array or object other than the options and the shipping
  destination (node-postgres sends a PostgreSQL array literal or
  `JSON.stringify` text in JavaScript's member order);
- an offer id that is a number, a boolean, an array or an object on a fact that
  patches, including a buyer mute, whose statement does not bind it. The
  incumbent applies it, or quarantines it where a seller's Match is removed;
- a number beyond the double range (`1e400`) in a fact payload, which does
  not parse.

Marketplace writes none of these. The census before wiring should look for them.

A timestamp without a zone, or a bare date, is parsed under the session's
`TimeZone` and `DateStyle`. Neither driver sets them, so both sides use the
server and role defaults. The parity test proves equality only under shared
defaults, so the worker's native role and its TypeScript role must not differ in
`ALTER ROLE ... SET timezone` or `datestyle`.

## Evidence and cutover

`offer-native-runner-parity.db.test.ts` runs the example binary against the
incumbent on separate schemas of one disposable database over the same stored
facts and the same seeded market. It compares every column of the three pages,
every outbox row, topic and head, the distinct wake hints, the ledger and the
quarantine through every fact, Listing and stock Matches, removals, each managed
standing, the version guards, the filters, handback in both directions, truncate
and replay, operator rebuild, a foreign-key dependent, thrown and rejected
facts with their retries, and the stalls. The native checkpoint is pinned through
the receipts; the two sides' checkpoints are not compared.

Buyers' and sellers' offer screens read the offer and decline pages
(`read-model/queries.ts`) and follow these patches, so a native stall or
handback lag shows them older offers. Nothing reads the controls page today. Cut
it over with the runbook's readiness fingerprint and handback rehearsal, and
check that an open buyer and seller screen follow a price change under each
runner.
