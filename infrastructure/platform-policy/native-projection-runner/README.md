# Platform policy document projection runner

The opt-in `native-postgres` feature runs one leased pass of the shared
`platform-policy-document-projection` for one adopting context (source and
target are the context itself, subscription version 1, revision 1,
checkpoint `platform-policy-document-projection:<context>:v1`). The same
handler set is registered as the same replay-only group in Channels,
Customer Feedback, Discovery, Identity, Marketplace, Ordering, Payments,
Platform Operations, Public Presence and Settlement; each is a marker type
whose settings are checked against that context's worker-graph contract.
Commercial Terms is not one: its policy group also applies agreement and
schedule facts, so it has
[a runner of its own](../../../bounded-contexts/commercial-terms/support/runtime-support/policy-document-runner/README.md)
that plans and writes its rows with this crate. This crate has no worker
selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and the `platform-policy.document-` stream prefix filter, which it reads the
way the incumbent's page does. Each fact applies the incumbent's statements,
verbatim, in its order: the document upsert or revision, then its history row.
Timestamps and the policy value are sent as text, so PostgreSQL parses them as
it parses the incumbent's bind, and the value is `JSON.stringify` of what
node-postgres parsed from the stored payload (numbers through a double).

## Differences from the incumbent

- A non-string field (where the incumbent would send a number's or boolean's
  text) and a missing or null `actorUserId` (where the incumbent falls back
  to the fact's audit user, which the shared runner does not read) stall the
  group without writing. The ledger records the fact as transient; the
  incumbent applies it on handback, and the native runner resumes after it.
- A pass does not invalidate any process's policy cache. The incumbent only
  invalidates the cache of the process that applies the projection, so other
  readers are already bounded by the cache's maximum age.
- The 5-second statement and 40-second pass limits match the other native
  runners.

## Evidence boundary

Unit tests check every context's settings against its contract, the plan
and its refusals, the value serialization and the driver binds. They do not
establish database parity. The opt-in
[`policy-document-native-runner-parity.db.test.ts`](../../../bounded-contexts/discovery/tests/policy-document-native-runner-parity.db.test.ts)
runs the Discovery marker against the real TypeScript handler set and
compares documents, history (without the sequence-assigned `history_id`),
the ledger and quarantine, including retry counts. It covers creates and
revisions with nested, large-integer, fractional, null and escaped values,
timestamp spellings, doubles a non-round-trip parser misreads and the
largest finite double, a revision without a document, the prefix and type
filters, handback in both directions, lost-marker recovery over deleted rows,
each stall with its own handback, and PostgreSQL rejections that
quarantine on both
sides with an operator retry.

Use only a fresh disposable PG18 cluster. Set `DISCOVERY_POLICY_RUNNER_URL` to
a literal 127.0.0.1 nondefault port, with database and disposable superuser
owner both `policy_runner_parity` and an independent 64-hex password. Set the
database comment externally to `policy-runner-parity:` followed by the fresh
64-hex `DISCOVERY_POLICY_RUNNER_MARKER`. Set `DISCOVERY_POLICY_RUNNER_BINARY`
to the absolute path of the `policy_projection_runner_parity` example built
with `native-postgres`. Destroy the cluster afterward. This does not prove
managed authority or live cutover.

## Before cutover

- Census stored policy facts in each context for non-string fields and
  missing actors; each one would stall that context's native group.
- A timestamp without an offset is read in the session time zone on both
  sides. Confirm the native host's roles and the incumbent's resolve the same
  `TimeZone` in each target database, or census for such timestamps.

The read-only [Platform Policy Decode Census](../../../.github/workflows/platform-policy-decode-census.yml)
(`pnpm run ops platform:policy-decode-census`) answers the first point for
every context in `CONTEXTS`: it plans each stored created and revised fact
with this runner's `plan` in that context's global order, and reports the
stalls (by field or a missing actor)
and the writes the target refuses on both runners (a NULL in a `NOT NULL`
column, or an effective time that is not a `timestamptz`), which quarantine
the stream and defer its later facts. Only counts leave the run.
