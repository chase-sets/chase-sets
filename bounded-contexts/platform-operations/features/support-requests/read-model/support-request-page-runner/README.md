# Support request page projection runner

The opt-in `native-postgres` feature runs one leased pass of
`support-request-projection` (source and target Platform Operations,
subscription `platform-operations.support-request-projection` version 1,
revision 1, checkpoint `support-request-projection:platform-operations:v1`),
its leased replay-only recovery and the operator's blocked-stream retry. Its
tests pin its settings to Platform Operations' worker-graph contract and
`context.json`, its handler set and statements to the incumbent's text, and
the domain functions it ports to their source files. This crate has no worker
selection, grant, readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the 25 `support.support-request.*` facts, read under
the stream prefix `support.`, does in the pass's transaction what the
incumbent's `buildSupportRequestProjectionHandlers` does:

1. Fifteen case facts run one statement over `support_request_pages`:
   opened, evidence, affected line items, responses and offers, escalation,
   resolution, closure, cancellation, the two reminders and the return's
   delivery, dispute and release. The resolution first passes
   `normalizeSupportResolutionForReplay` (`src/resolution.rs`).
2. Nine remedy facts read the case's page and write its remedy, approval
   workflow, presentation and closure fields together, through the domain's
   own functions (`src/remedy.rs`). A case without a page, or a fact about
   another remedy, writes nothing.
3. `platform-coverage-requested.v1` writes no page.

After any of them, whether or not a row changed, the fact records the
Operations Attention invalidation that the services'
`publishOperationsAttentionChanges(..., "support-request-deadline")` wrapper
adds: one summary patch naming only the source, on
`platform-operations:admin:operations-attention`.

The binds are node-postgres's over the payload: strings as themselves, numbers
and booleans through `String`, `undefined` and `null` as SQL NULL, and the
incumbent's `JSON.stringify` for `jsonb` parts, whose member order the column
does not keep. A handler that would throw, or a permanent PostgreSQL
rejection, quarantines the stream; a transient SQLSTATE retries.

The display reference is the incumbent's first choice, the last eight
characters of the ULID. When another case already holds it, both sides
quarantine the stream: the incumbent does try ten and twelve characters next,
but in a transaction the unique violation has already aborted.

The reset is the group's `replay-only`: a recovery replays every fact over the
kept rows. Evidence, responses and offers are appended, so a replay appends
them again, on both sides.

## Differences from the incumbent

Each of these stalls the group without writing, so it needs a handback to
pass. The incumbent applies the fact, or quarantines it when a handler or
PostgreSQL refuses it:

- a payload that is not an object (the incumbent's page read refuses it
  itself);
- an array or object where the incumbent binds or renders a scalar, a string
  where it spreads or counts a list, and a remedy part of the wrong kind where
  it spreads an object;
- a required approval count stored as text, a list or an object, which the
  incumbent coerces to a number;
- remedy facts it has to sort by a time or id that is not text;
- remedy facts it has to sort by text beyond printable ASCII. The incumbent
  sorts with `localeCompare`; this port has the order of Node's default
  `en-US` collation for printable ASCII only;
- a remedy completion time in a form other than the ISO timestamps
  `toISOString` writes, which the seven-day closure time is computed from;
- a number beyond the double range (`1e400`) in a fact payload, which does not
  parse.

The support commands write none of these. The census before wiring should look
for them.

The seven days before a completed remedy's case closes are counted in UTC. The
incumbent counts them in its process's time zone; the image and chart set
none, so that is UTC too. The two would differ by an hour across a
daylight-saving change in another zone.

A quarantined stream's stored reason for a PostgreSQL rejection is this
runner's fixed text rather than PostgreSQL's message.

## Evidence and cutover

`support-request-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares every column of the page (times as stored
text), the realtime outbox and topic heads, the ledger and the quarantine
through:

- cases the domain's own decider writes, which cover every fact type;
- random well-formed facts, with equal times and repeated keys;
- facts with one member at a time removed or replaced;
- handback in both directions, replay, an operator's rebuild, refusals with
  their retries, the stalls, and a replay over blocked streams.

The native checkpoint is pinned through the receipts; the two sides'
checkpoints are not compared.

The target role needs SELECT, INSERT and UPDATE on `support_request_pages`
with the runner's realtime, ledger, quarantine and generation grants, which
the test's setup lists.

The cutover needs the runbook's readiness fingerprint and handback rehearsal
like any other group. The deadline jobs and the support queue read this page,
so a native stall or handback lag delays reminders, automatic closure and
return refund releases, and the check for an open case on the same order misses
one that is not applied yet.

The group is `requiredDuringBootstrap` in `context.json`, so once it is
enabled natively the deploy bootstrap's TypeScript seed drain still writes it
under the group lease. The cutover has to account for that drain until
bootstrap runs the native pass.
