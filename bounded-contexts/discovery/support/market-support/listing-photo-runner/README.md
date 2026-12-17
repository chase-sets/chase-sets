# Discovery listing photo projection runner

The opt-in `native-postgres` feature runs one leased pass of
`discovery-listing-photo-projection` (source Marketplace, target Discovery,
subscription version 1, revision 1, checkpoint
`discovery-listing-photo-projection:marketplace:v1`) and its leased
reset-and-replay recovery. Its settings are checked against the Discovery
worker-graph contract and the group in `context.json`. This crate has no
worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each photo fact follows the incumbent's
`buildDiscoveryListingPhotoProjectionHandlers` in its order: drop a fact
older than five minutes, drop a fact already decided, wait until Marketplace's
`marketplace-listing-projection:marketplace:v2` has applied it, check the age
again, read the Listing's buyer visibility, check the age again, then record
the decision and, for a Listing a buyer can open, the realtime patch on its
`listing:` topic and, when the item page shows it, its `item:` topic. The
statements are the incumbent's, with `listing-visibility.ts` expanded, and
each is prepared and refused unless PostgreSQL infers the parameter types the
incumbent binds. The patch is written by the shared runner's port of
`recordRealtimeProjectionPatch`.

The wait is the shared runner's port of `hasProjectionAppliedEvent`,
`Handler::source_projection_applied`. It reads Marketplace's checkpoint,
recovery marker, application ledger and blocked streams on the pass's source
session, outside the target transaction, under READ COMMITTED.

## Differences from the incumbent

- A wait that is not satisfied, and any failure of the wait's read, is a
  transient failure the group retries. The incumbent rethrows a read failure
  PostgreSQL does not class as retryable, which can quarantine the stream; the
  native runner stalls instead.
- The wait always reads on its own source session. The incumbent reads on the
  target transaction's client when the source and target share a pool, which
  only a same-context projection does.
- The window is checked against the native host's wall clock, as the
  incumbent's is checked against its own.

## Evidence boundary

Unit tests check the settings against the contract and group, the window,
the listing id and the patch JSON. They do not establish database parity. The
opt-in
[`listing-photo-native-runner-parity.db.test.ts`](../listing-photo-native-runner-parity.db.test.ts)
runs the native runner against the real TypeScript subscription built from
the manifest, with Marketplace's store on its own pool, and compares
decisions, the realtime outbox and topic heads, the ledger and quarantine. It
covers every photo type, a Listing an item page shows, one only its own page
shows, Listings hidden by status, seller, quantity or measures, a Listing
Discovery never saw, an unread type, handback in both directions, the wait on
a Marketplace checkpoint behind the fact, a blocked Marketplace stream and a
lost Marketplace recovery marker (each stalls both, then applies), a fact past
the window, a rebuild that decides and sends nothing again, and rejections (an
item topic the outbox refuses and a photo fact outside the listing prefix)
that quarantine on both sides with operator retries.

Use only a fresh disposable PG18 cluster, or PG16 (production's major) with
`DISCOVERY_PHOTO_RUNNER_PG_MAJOR=16`. Set `DISCOVERY_PHOTO_RUNNER_URL` to
a literal 127.0.0.1 nondefault port, with database and disposable superuser
owner both `photo_runner_parity` and an independent 64-hex password. Set the
database comment externally to `photo-runner-parity:` followed by the fresh
64-hex `DISCOVERY_PHOTO_RUNNER_MARKER`. Set `DISCOVERY_PHOTO_RUNNER_BINARY`
to the absolute path of the `listing_photo_runner_parity` example built with
`native-postgres`. Destroy the cluster afterward. This does not prove managed
authority or live cutover.

## Before cutover

- Grant the native source role `SELECT` on Marketplace's
  `event_subscription_checkpoints`, `event_projection_recovery_markers`,
  `event_subscription_applications` and `event_projection_blocked_streams`,
  in addition to its event store.
- Confirm the native host's clock is synchronized with the incumbent worker's;
  the window decides whether a fact is notified at all.
