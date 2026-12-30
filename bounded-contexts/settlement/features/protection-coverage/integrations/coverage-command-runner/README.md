# Settlement coverage command runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of two Settlement groups, on the
shared runner's `run_fenced`, `recover_fenced` and `retry_fenced`:

| Host group         | Projection                                          | Source              | Order |
| ------------------ | --------------------------------------------------- | ------------------- | ----- |
| `coverage-reserve` | `settlement-liability-allocation-reserve-projection` | Platform Operations | 12    |
| `coverage-recover` | `settlement-inventory-recovery-workflow`            | Inventory           | 61    |

Each holds the group lease `projection-group:settlement.<projection>` and the
checkpoint `<projection>:<source>:v1`. Neither writes a table. The
`settlement.protection-coverage.{reserved,rejected,recovery-posted}.v1` facts
they append are their whole output.

Both are commands on a currency's protection reserve
(`settlement.protection-reserve-<currency>`), which is read whole, folded as
`evolveProtectionCoverage` does and decided as `decideProtectionCoverage` does:

- A support case's request for platform coverage reserves the amount when the
  funded pool, less what is held and spent, plus what was recovered, covers it.
  Otherwise the refusal and its reason are recorded. The funded pool is read
  from `settlement_protection_reserve_facts` in the same transaction and is one
  amount for every currency, as the incumbent has it. A coverage already
  reserved on the same terms appends nothing.
- A recovered item's reported value is posted to the coverage of its remedy, as
  `settlement_protection_coverage` names it, once that coverage has settled. A
  value already posted on the same terms appends nothing.
- A value reported while its coverage has no row and no refusal, or is still
  reserved, waits for up to 15 minutes from when Inventory recorded it, and the
  group's later values wait behind it. Each pass rolls the value back and asks
  again, so a restart does not begin the 15 minutes anew.
- The fact is appended at the version that was read, with the applied fact's
  tenant, audit and trace, on the group's own target transaction. The fact, the
  stream head, the ledger row and the checkpoint commit together or not at all.
- What the handler or the command throws quarantines the source stream on both
  sides. That includes a value whose coverage was refused, ended without a
  refund or had not settled after those 15 minutes, which an operator retries
  once it has, and any request while more was taken back from the pool than was
  ever put in.

The incumbent registers both as projections whose handler appends, not as
reactions. The groups therefore signal (`Projection::SIGNALS`) and apply up to
100 facts to a transaction, and their ledger records no output position.

The plan is `asked`, `recovered` and `Reserve` in `src/lib.rs`; the reads and the
append are the shared runner's `target_stream` and `postgres::append`.

## Differences from the incumbent

- A reserve that moves between the read and the append is transient: the page
  rolls back, nothing is quarantined, and the same pass applies the fact again
  over the moved stream. The incumbent decides again up to eight times on the
  spot and then quarantines the source stream.
- A coverage request whose time is not in one of the ISO forms the shared runner
  reads stalls its group rather than decide it differently. So does a recovered
  value whose `recordedAt` is missing or not text, which the incumbent stamps
  with its own clock or refuses, and a stored reserve fact whose coverage or
  recovery id is not text. No source writes one.
- A recovered value's time is kept as it was written, in any form but a blank
  one. An operator may post one to Inventory in a form other than ISO, and
  Inventory's own command has already put it through the same `Date.parse` check
  the incumbent repeats.
- The totals only Settlement's metrics read (released, gross and cost) are not
  folded, so one that is malformed or beyond the money limit does not stop a
  command here.
- The incumbent's `protection-coverage-*` operational signals are not recorded.
  Nothing gives Settlement a recorder, and its default one drops them.
- The commit notification for the wake relay is sent only when the worker says
  its own Settlement event store would send one. The host takes that decision
  beside each group's socket as `NATIVE_HOST_COVERAGE_RESERVE_WAKES` and
  `NATIVE_HOST_COVERAGE_RECOVER_WAKES`. It is not attested: it changes when a
  consumer hears of an event, never what is stored.

## Evidence and cutover

`coverage-command-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's own subscription runner and protection coverage services
on separate schemas of one disposable database. It compares every column of the
target's events except the ids and times each appender makes for itself, the
stream heads, the row count of every Settlement table, the ledgers, the
checkpoints and the quarantine through:

- a coverage reserved, asked for again on the same and on other terms, and
  refused for want of funds or for its currency, beside ones released and expired
- a recovered value and a cost posted, reported again, and reserved against
- a value that waits for its coverage until that settles, is refused or the 15
  minutes are over
- a traced and an untraced fact, and the commit notifications each sends
- handback in both directions
- a lost recovery marker and an operator's rebuild
- a rival reservation that takes the last of the reserve under the command, and
  a ledger write that fails after the append and rolls it back
- the times and the payload that stall a group, and their repair
- the rejections, a retry that is still blocked, and ones that decide a corrected
  request or a value whose coverage has settled since, with the fact deferred
  behind it

**A replay is not free of effects, on either side.** It keeps what was reserved
or posted, but it decides every refused request again and records the answer
again. A request refused for want of funds is reserved if the funds are there by
then. Before a cutover, a rebuild or a restored checkpoint, count the stored
`settlement.protection-coverage.rejected.v1` facts. A missing generation row
starts a replay, so confirm both groups' are `active` first.

A census into an empty target proves nothing here, because the reserve streams
and tables the commands read are missing there. Before cutover, confirm neither
group has a blocked stream.

The target role needs SELECT and INSERT on `event_store_events`, SELECT, INSERT
and UPDATE on `event_store_streams`, USAGE on the events' position sequence, and
SELECT on `settlement_protection_reserve_facts`, `settlement_protection_coverage`
and `settlement_protection_coverage_rejections`, beside the grants every group
needs.
