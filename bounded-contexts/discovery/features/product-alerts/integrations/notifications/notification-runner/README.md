# Discovery product-alert notification projection runner

The opt-in `native-postgres` feature runs one leased pass of
`discovery-product-alert-notification-projection` (source Marketplace, target
Discovery, subscription version 2, revision 1, checkpoint
`discovery-product-alert-notification-projection:marketplace:v2`) and its
leased reset-and-replay recovery. Its settings are checked against the
Discovery worker-graph contract and the group in `context.json`. This crate has
no worker selection, grant, readiness, wake, delivery or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact applies the incumbent's statements exactly as its
handlers build them: the market activity upsert or status update, the alert
candidate read, the match insert and the notification outbox enqueue. Every
statement is prepared and refused unless PostgreSQL infers the parameter types
the incumbent binds. Listing and offer updates decode the stream's listing or offer
id, read the previous activity row and return before decoding any other field
when the activity was never created, as the incumbent does. The notify rules, `parseMoneyCents`,
`formatMoney`, `encodeURIComponent`, the item link, the message and channel
JSON (in the incumbent's key order) and the delivery id are ported and
compared byte for byte by the parity test.

## Differences from the incumbent

- A field the incumbent converts with `String()` from a non-string value, or
  binds raw (the Away account id), stalls the group without writing. So does
  a quantity (`quantityCap`, `quantityRequested`) that is not a JSON
  integer within int4: a string such as `"3"` or `""` or a boolean, which
  the incumbent's `Number()` would write, and a fraction or out-of-range
  value, which it would quarantine. The ledger records the fact as transient;
  the incumbent applies it on handback, and the native runner resumes after
  it.
- `formatMoney` renders only USD (`# Discovery product-alert notification projection runner

The opt-in `native-postgres` feature runs one leased pass of
`discovery-product-alert-notification-projection` (source Marketplace, target
Discovery, subscription version 2, revision 1, checkpoint
`discovery-product-alert-notification-projection:marketplace:v2`) and its
leased reset-and-replay recovery. Its settings are checked against the
Discovery worker-graph contract and the group in `context.json`. This crate has
no worker selection, grant, readiness, wake, delivery or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact applies the incumbent's statements exactly as its
handlers build them: the market activity upsert or status update, the alert
candidate read, the match insert and the notification outbox enqueue. Every
statement is prepared and refused unless PostgreSQL infers the parameter types
the incumbent binds. Listing and offer updates decode the stream's listing or offer
id, read the previous activity row and return before decoding any other field
when the activity was never created, as the incumbent does. The notify rules, `parseMoneyCents`,
`formatMoney`, `encodeURIComponent`, the item link, the message and channel
JSON (in the incumbent's key order) and the delivery id are ported and
compared byte for byte by the parity test.

## Differences from the incumbent

, en-US grouping). Any other
  three-letter currency stalls the group the same way when a match must be
  rendered. A code that is not three uppercase letters never notifies on
  either side.
- A catalog item id the incumbent's link builder refuses quarantines the
  stream on both sides.
- The outbox row's `created_at`, `updated_at` and `next_attempt_at` are the
  native host's wall clock at enqueue, as the incumbent's are its own.
- The native activity and alert reads cast `numeric` columns to text, which
  is the text node-postgres returns to the incumbent.

## Evidence boundary

Unit tests check the settings against the contract and group, decoding, the
notify rules, money parsing and rendering, the message JSON and the driver
binds. They do not establish database parity. The opt-in
[`notification-native-runner-parity.db.test.ts`](../notification-native-runner-parity.db.test.ts)
runs the native runner against the real TypeScript subscription built from
the manifest and compares activity rows, matches, the outbox (every row
stamped), the ledger and quarantine, including retry results. It covers a
listing lifecycle (a draft, publishing, a threshold crossing, out of stock and
back), the owner, a paused alert and another product, a stream-derived id,
unavailable and suspended sellers, updates to a listing never created,
default title and summary, a grouped amount, demand from an Offer, Away
silencing a second Offer, Offer lifecycle updates, an unread type, handback in
both directions with increasing fencing tokens, lost-marker recovery over
deleted rows without a second notification, stalls for a numeric amount and a
EUR match with their handbacks, and rejections (a link the builder refuses,
an amount numeric rejects and a negative quantity) that quarantine on both
sides with operator retries.

Use only a fresh disposable PG18 cluster. Set `DISCOVERY_NOTIFY_RUNNER_URL` to
a literal 127.0.0.1 nondefault port, with database and disposable superuser
owner both `notify_runner_parity` and an independent 64-hex password. Set the
database comment externally to `notify-runner-parity:` followed by the fresh
64-hex `DISCOVERY_NOTIFY_RUNNER_MARKER`. Set `DISCOVERY_NOTIFY_RUNNER_BINARY`
to the absolute path of the `alert_notification_runner_parity` example built
with `native-postgres`. Destroy the cluster afterward. This does not prove
managed authority, outbox delivery or live cutover.

## Before cutover

- Census stored Marketplace listing and offer facts for non-string text
  fields and Away account ids, for quantities that are not JSON integers
  within int4 (including numeric strings and booleans), and for currencies
  other than USD on facts that can match an alert; each would stall the
  native group.
- Confirm the incumbent worker's default `Intl` locale renders USD as
  en-US (`$1,234.50`).
- A timestamp without an offset is read in the session time zone on both
  sides. Confirm the native host's roles and the incumbent's resolve the same
  `TimeZone` in the target database.

The read-only [Discovery Alert Notification Decode Census](../../../../../../../.github/workflows/discovery-alert-notification-decode-census.yml)
(`pnpm run ops discovery:alert-notification-decode-census`) answers the first
point: it plans each stored fact with this runner's `plan` and reports field
stalls, non-USD currencies and unlinkable items that matter only when an alert
matches (`alert-dependent`), and writes the activity table refuses on both
runners, which quarantine the stream and defer its later facts. It assumes a
price update's version guard matches, as it does within the activity's own
stream, so an overflowing amount on a cross-stream update to a newer row is
over-reported as refused rather than missed. It does not read live alerts; an `alert-dependent` result needs that
check before cutover. Only counts leave the run.
