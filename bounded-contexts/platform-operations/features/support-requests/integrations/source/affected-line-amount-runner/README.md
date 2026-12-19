# Support affected-line-amount projection runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of the
`support-affected-line-amount-projection` group (target Platform Operations,
revision 1): its Ordering subscription (`ordering.order.line-item-amounts-published`,
checkpoint `support-affected-line-amount-projection:ordering:v1`, manifest order 71)
and then its Payments subscription (`payments.payment-created`, checkpoint
`support-affected-line-amount-projection:payments:v1`, order 72), both under the
group lease `projection-group:platform-operations.support-affected-line-amount-projection`.
It is the first group of several subscriptions on the shared runner's
`run_group_fenced`, `recover_group_fenced` and `retry_group_fenced`. This
crate has no worker selection, grant, readiness, wake or serving change.

Each fact runs the incumbent's statements verbatim and in their order, bound
as node-postgres binds the payload's values (text format; null and missing
values as NULL; numbers as their JavaScript text), and each statement is
refused unless PostgreSQL infers the placeholder types the incumbent binds.

## Differences from the incumbent

- Recovery is the incumbent's replay-only `rebuildProjectionGroup` over both
  subscriptions: a lost marker on either member, a stale revision or an
  operator's rebuild starts one rebuilding generation and clears both
  checkpoints, ledgers and markers; replay rounds run Ordering then Payments,
  as the incumbent's drain does, until a round finds both caught up; that
  round settles the generation once neither member has a blocked stream. A
  blocked stream leaves the rebuild unfinished on both sides.
- An operator's retry names the member by its checkpoint and retries one of
  its blocked streams, as the incumbent's retry on that subscription does.
- The incumbent checks every member's recovery marker before any member runs.
  Native checks each member's own marker when that member starts, so a lost
  Payments marker refuses the pass after Ordering has committed its page. The
  group recovery then resets both members.
- A payload value node-postgres would bind as JSON text or an array literal
  (an object or array where a string is read), or line items or order ids
  given as a string (which the incumbent iterates character by character),
  stalls that member without writing (an earlier member's page in the same
  pass stands); the incumbent applies it on handback. Reads that throw in the incumbent (line items or order ids that
  are not iterable, a currency code that is not a string, a property of null)
  poison the stream on both sides.
- `updated_at` is each transaction's `now()` on both sides.
- The 5-second statement and 40-second pass limits match the other native
  runners; the pass limit covers both subscriptions. Once half the pass is
  spent, or another member as long as the longest so far would not fit, the
  remaining members wait for the next pass rather than turn the committed
  work into a drain failure.
- A pass does not itself reset the group when recovery is required or the
  revision is stale, and does not mark the revision synced on an idle settle,
  as the incumbent's group `runOnce` does; the caller runs a recovery step.

## Evidence boundary

The unit test checks both subscriptions' settings and manifest orders against
the worker-graph contract and the manifest group. It does not establish
database parity. The opt-in
[`affected-line-amount-native-runner-parity.db.test.ts`](../affected-line-amount-native-runner-parity.db.test.ts)
runs the native group pass against the incumbent's group runner and compares
rows, both checkpoints, the ledger and quarantine across pricing, removal and
rounding, handback in both directions, numbers bound as their JavaScript text,
a non-string currency that poisons the Payments stream, a later member's stall
after an earlier member commits, a later lease holder's token on the Payments
checkpoint refusing only that member's save on both sides, and refused or
overflowing amounts and missing
line items that quarantine Ordering streams and halt the later
Payments order on both sides. It also compares recovery: one member's lost
marker resetting and replaying both members against the incumbent's
`syncProjectionGroup` (rows, checkpoints, ledger, quarantine and generation),
an operator rebuild against `rebuildProjectionGroup`, member retries (still
blocked, nothing blocked, a checkpoint outside the group) against the
incumbent's retry, and a reset with blocked streams that leaves both rebuilds
unfinished. Ordering and Payments facts come from separate
source schemas and roles whose positions do not overlap, so each checkpoint
shows which source its member read.

Use only a fresh disposable PG18 cluster. Set `SUPPORT_AFFECTED_RUNNER_URL`
to a literal 127.0.0.1 nondefault port, with database and disposable superuser
owner both `affected_runner_parity` and an independent 64-hex password. Set
the database comment externally to `affected-runner-parity:` followed by the
fresh 64-hex `SUPPORT_AFFECTED_RUNNER_MARKER`. Set
`SUPPORT_AFFECTED_RUNNER_BINARY` to the absolute path of the
`affected_line_amount_runner_parity` example built with `native-postgres`.
Destroy the cluster afterward. This does not prove managed authority or live
cutover.

## Before cutover

- Wiring must run a recovery step before a native pass when recovery or a
  revision sync is due (natively, or by handing back to the incumbent), and
  give each member a distinct source role and database.
- Census stored line-amount and payment facts for object or array values
  where the incumbent reads strings, and for lineItems or orderIds stored
  as a string; each one would stall the native group.

The read-only [Support Affected Line Decode Census](../../../../../../../.github/workflows/support-affected-line-decode-census.yml)
(`pnpm run ops support:affected-line-decode-census`) answers the second
point: it plans each stored Ordering line-amount fact, then each Payments
payment fact, with this runner's `plan` in each source's global order. It
reports the field stalls, the reads both runners poison, and the line and
order writes the target refuses on both runners (a null order, line or
amount, or an amount that is not `numeric(12, 2)`), which quarantine the
stream and defer its later facts. It does not follow a quarantined Ordering
order into a later Payments fact for that order; both runners halt that fact
alike. Only counts leave the run.
