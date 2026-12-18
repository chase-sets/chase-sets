# Inventory turnaround publication projection runner

The opt-in `native-postgres` feature runs one leased pass of
`inventory-turnaround-publication-projection` (source Marketplace, target
Inventory, subscription `inventory.turnaround-publication-projection` version 1,
revision 1, checkpoint
`inventory-turnaround-publication-projection:marketplace:v1`), its leased
truncate-and-replay recovery and the operator's blocked-stream retry. Its
settings are checked against Inventory's worker-graph contract, the manifest
subscription and the group in `context.json`. This crate has no worker
selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. The incumbent subscription sets no stream prefix, so a page
reads the six subscribed Marketplace listing types on every stream. Each fact
becomes the single insert of the incumbent
`buildInventoryTurnaroundPublicationHandlers`, with the values node-postgres
would bind, sent as text: a string as itself, a number or boolean through
`String`, undefined and null as NULL.

- `marketplace.listing.created` inserts the listing, item and account, and
  leaves an existing listing alone.
- `marketplace.listing.published` inserts an `active` state keyed by the
  fact's id, at the payload's `publishedAt` or else the fact's occurrence time,
  for the payload's `listingId` or else the listing its
  `marketplace.listing-` stream names.
- `.paused`, `.auto-unlisted`, `.operator-unlisted` and `.withdrawn` insert an
  `inactive` state at the occurrence time for the listing the stream names,
  ignoring the payload.
- As in `turnaroundListingStateFact`, a listing that is falsy in JavaScript
  (an empty string, zero, false, or no listing stream) writes nothing.

The pure plan is `statement` in `src/lib.rs`. The reset is the group's default
`truncate-owned-tables` over `inventory_turnaround_listings` and
`inventory_turnaround_listing_states`; Inventory links no reset to this group.
The shared runner refuses the truncate while a table outside the group holds a
foreign key to either table.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound
  directly, stalls the group without writing rather than quarantining its
  stream. The incumbent's page read refuses the first itself. It applies the
  others as text (a PostgreSQL array literal, or `JSON.stringify` in the key
  order JavaScript gives the parsed jsonb), so the group needs a handback to
  pass them.
- A truncate refused by a foreign-key dependent stalls the recovery
  (`Error::State`) without truncating. The incumbent would reset the
  dependent's group with it.

## Evidence boundary

Unit tests check the settings against the contract, subscription and group,
and the planned statements and binds. They do not establish database parity.
The opt-in
[`turnaround-publication-native-runner-parity.db.test.ts`](../turnaround-publication-native-runner-parity.db.test.ts)
runs the native runner against the incumbent subscription Inventory builds from
its manifest, and compares both tables, the application ledger, quarantine,
generations and receipts. It covers creation and re-creation, publications
with and without a payload listing or time, every inactive transition, falsy
and streamless listings, a creation off the listing streams, an unsubscribed
type, handback in both directions, a lost recovery marker, an operator
rebuild, a truncate refused by a foreign-key dependent, NOT NULL, primary key
and timestamp rejections that quarantine and defer on both sides with
operator retries, array and object binds that stall the native group until a
handback, and a replay with blocked streams that completes no rebuild on
either side.

Use only a fresh disposable PG18 cluster, or PG16 (production's major) with
`INVENTORY_TURNAROUND_PUBLICATION_RUNNER_PG_MAJOR=16`. Set
`INVENTORY_TURNAROUND_PUBLICATION_RUNNER_URL` to a literal 127.0.0.1
nondefault port, with database and disposable superuser owner both
`turnaround_publication_runner_parity` and an independent 64-hex password. Set
the database comment externally to `turnaround-publication-runner-parity:`
followed by the fresh 64-hex `INVENTORY_TURNAROUND_PUBLICATION_RUNNER_MARKER`.
Set `INVENTORY_TURNAROUND_PUBLICATION_RUNNER_BINARY` to the absolute path of
the `turnaround_publication_runner_parity` example built with
`native-postgres`. Destroy the cluster afterward. This does not prove managed
authority or live cutover.

## Before cutover

- Grant the native target role `SELECT`, `INSERT` and `TRUNCATE` on
  `inventory_turnaround_listings` and `inventory_turnaround_listing_states`,
  and the source role read access to Marketplace's event store.
- Census stored Marketplace listing facts for non-object payloads and array or
  object members, each of which would stall the native group.
- Host the runner, then enable it in staging and production through the same
  census, canary and handback steps as the Discovery groups. The subscription
  mounts only when Marketplace is mounted; the host must keep that condition.