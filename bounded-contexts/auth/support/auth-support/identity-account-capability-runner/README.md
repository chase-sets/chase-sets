# Auth account capability runner

The Auth group `auth-identity-account-capability-projection` over its one
Identity subscription, `auth.identity-account-capability-projection` v1:
fenced passes under the group's lease
`projection-group:auth.auth-identity-account-capability-projection`,
replay-only recovery and the operator's blocked-stream retry. No bootstrap,
wake, readiness or host registration; the TypeScript group keeps running.

Each stored `identity.account-capability.granted` or `.revoked` fact becomes
the upsert of the incumbent
`buildAuthIdentityAccountCapabilityProjectionHandlers` in
`../identity-projection.ts`, verbatim, keeping the newest assignment version
per tenant, account and capability key:

- `tenantId`, `accountId`, `capabilityKey` and `assignmentId` must be strings
  and `version` a safe integer of at least 1, read as the double `JSON.parse`
  gives. Otherwise the incumbent throws and both sides quarantine the stream.
- `tenantId` must equal the stored event's tenant, `event.tenantId`. The
  runner reads it with the shared source session's per-fact audit read, only
  once every other check has passed.
- Values are bound as text, as node-postgres sends them: the version as its
  digits, the status as `granted` or `revoked`, `updated_at` as the fact's
  recorded time. A version beyond `integer` fails in PostgreSQL on both sides.

The plan is `assignment` and `statement` in `src/lib.rs`; the upsert runs in
`src/postgres.rs`, which refuses any placeholder type other than the table's.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A payload number beyond the range of a double is refused by the shared
  reader, which stalls the group where the incumbent's parse would throw.

## Evidence and cutover

`../auth-identity-account-capability-native-runner-parity.db.test.ts` runs the
example binary against the incumbent's subscription runner on separate schemas
of one disposable database, with the Identity facts in their own schema and
role. It compares every column, the ledger and quarantine through grants,
revokes, stale and equal versions, a second tenant, other Identity types,
handback both ways, a lost marker, operator rebuild, every throw of the parse,
an event stored under another tenant than its payload names, an `integer`
overflow, member retries and a reset with blocked streams. It passes on
PostgreSQL 16 and 18.

Before the host serves it, the group must be registered with the native host's
shared groups (Identity into Auth, binding IDENTITY and AUTH), and the
cutover runbook's census, fingerprint, fencing and handback steps apply.