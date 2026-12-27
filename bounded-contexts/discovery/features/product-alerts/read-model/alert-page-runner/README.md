# Discovery product-alert page projection runner

The opt-in `native-postgres` feature runs one leased pass of
`discovery-product-alert-page-projection` (source and target Discovery,
subscription version 1, revision 1, checkpoint
`discovery-product-alert-page-projection:discovery:v1`) and its leased
reset-and-replay recovery. Its settings are checked against the Discovery
worker-graph contract and the group in `context.json`. This crate has no
worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact applies the incumbent's statement text exactly as
its `upsertRow` and `transitionStatus` helpers build it: the page upsert for a
create, or the status update for a pause, resume or delete. Every statement is
prepared and refused unless PostgreSQL infers the parameter types the
incumbent binds. Timestamps and the threshold amount are sent as text, so
PostgreSQL parses them as it parses the incumbent's bind, and the selected
options are `JSON.stringify` of what node-postgres parsed from the stored
payload.

## Differences from the incumbent

- A non-string field (where the incumbent would send a number's or boolean's
  text) stalls the group without writing. The ledger records the fact as
  transient; the incumbent applies it on handback, and the native runner
  resumes after it.
- A stored payload that is not an object (or metadata that is neither an
  object nor null) stops both runners: the incumbent's row mapping throws and
  the shared native read refuses the same page, with no ledger row on either.
- A transition on a stream outside `discovery.product-alert-` quarantines the
  stream on both sides, as the incumbent's stream id parse throws.

## Evidence boundary

Unit tests check the settings against the contract and group, the plan, its
refusals and the driver binds. They do not establish database parity. The
opt-in
[`alert-page-native-runner-parity.db.test.ts`](../alert-page-native-runner-parity.db.test.ts)
runs the native runner against the real TypeScript handler set and compares
pages, the ledger and quarantine, including retry counts. It covers option
shapes (nested values, a large integer, doubles a parser can misread,
escapes), absent and null optional fields, non-array options, a rounded
amount, a create outside the alert prefix, every transition, a transition of
a page never created, a re-create, an unread type, handback in both
directions, lost-marker recovery over deleted rows, a stall with its
handback, a non-object payload that stops both reads until repaired, and
rejections (a stream outside the prefix, a market side the check refuses and
an amount numeric refuses) that quarantine on both sides with operator
retries.

Use only a fresh disposable PG18 cluster. Set `DISCOVERY_ALERT_RUNNER_URL` to
a literal 127.0.0.1 nondefault port, with database and disposable superuser
owner both `alert_runner_parity` and an independent 64-hex password. Set the
database comment externally to `alert-runner-parity:` followed by the fresh
64-hex `DISCOVERY_ALERT_RUNNER_MARKER`. Set `DISCOVERY_ALERT_RUNNER_BINARY` to
the absolute path of the `alert_page_runner_parity` example built with
`native-postgres`. Destroy the cluster afterward. This does not prove managed
authority or live cutover.

## Before cutover

- Census stored product-alert created facts for non-string fields; each one
  would stall the native group. A non-object payload already stops the
  incumbent today. The read-only
  [Native Group Census](../../../../../../.github/workflows/native-group-census.yml)
  with group `alert-page` rebuilds the group from an environment's stored facts
  into an empty disposable target and reports a stall. It also counts created
  facts the page table refuses (the market side check, an unparseable threshold
  amount, a missing required column), which quarantine the stream identically
  on both runners.
- A timestamp without an offset is read in the session time zone on both
  sides. Stored facts carry `Z`; confirm the native host's roles and the
  incumbent's resolve the same `TimeZone` in the target database.
