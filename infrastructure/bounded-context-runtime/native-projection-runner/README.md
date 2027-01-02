# Native runner

What the native projection groups and jobs of every context share: their sessions,
leases, checkpoints, schedules and transactions, and the appends they make. A crate
beside each group or job holds its own SQL and rules.

This crate selects nothing. The worker's native host runs a group or a job only when
the worker's settings list it.

## Which module to use

A projection group or reaction implements `Projection`. A job uses one of these:

| Module | For |
| --- | --- |
| `job` | Items that are due, each done in one transaction on the job's own context |
| `drain` | A list worked off in batches until nothing is left |
| `sweeps`, `tasks` | Old rows of several contexts, or a fixed list of tasks over them |
| `handoffs` | Items that each move through several contexts in transactions of their own |
| `steps` | Work that calls something outside the database between its transactions |
| `lane` | Jobs and work units that people and programs ask for in a context's own tables |

All of them hold the incumbent's lease and claim its schedule row, so a TypeScript
worker and a native host do not run the same job at once.

## How a run ends

A run whose work returned an error is never recorded as completed. `Steps` can also
end one that did not fail in another way, with `complete_as`:

- `Completion::Skip`: not completed, and due again when its claim said. For work that
  went on after a failed item or stopped before the end of its list.
- `Completion::AgainAfter`: not completed, and due no sooner than in that long. For
  work that a failure outside the database ended.

If a run asks for several, the last in the order of `Completion` holds.

Under `run_steps_to_end_fenced` a run that was not completed is due again within a
minute, not after the job's interval. Use it for a list that one pass may not finish.

## What a host can count

A host that calls `signals::watch` is told what its metrics count: each read of an event store and
each append to one, as `chase_sets_event_store_operations_total` and
`chase_sets_event_store_operation_duration_ms` with the labels `operation` and `status`, and what a lane
counts of its jobs. The operations are `read_all`, `read_stream`, `append_to_stream_in_transaction` and
`append_to_streams_in_transaction`.

- Each page that is read counts once. A long stream's first page can be read twice, and then counts twice.
- The time of `read_all` is that of the page alone. In the TypeScript event store it includes the
  look at how far reading is safe, so the two times are not comparable.
- What `target_stream_then` reads together with a stream is in the stream's time, and its failure
  counts as the stream's.
- A read or an append that a pass leaves, because its time is up, its lease is lost or the worker
  stops, counts as `error`.
- An append whose transaction is rolled back later has counted as `ok`, as in the TypeScript event store.

## When an event waits for another projection

A handler that finds that another projection has not applied its event yet returns
`Error::Waiting`, or `Error::Source` as most runners do. The event rolls back and is recorded
for another try, what came before it in the pass is saved, and it never counts towards
quarantine. The pass fails, and a group of several runs none of the sources after it. After
`Error::Waiting` the group has its next turn within five polls; after `Error::Source` the pause
doubles up to a minute, as after any failure.

A group whose sources do not build on each other can say so: `Projection::INDEPENDENT` on
every member, and `independentSources` in its context's manifest for the TypeScript runner.
Then the sources after one that cannot go on have their pass all the same, one after the
other in manifest order:

- **An event waits** (`Error::Waiting` only). `GroupApplied::waits` says so. The group is not
  caught up, and its rebuild does not complete.
- **A stream is blocked.** It is counted, its later events wait and the group stays degraded,
  as in every group. A rebuild does not complete before the stream is resolved.

Every other failure ends the pass. Declare it only when each handler waits for what it reads
itself and none relies on an earlier source of the group having been applied first.

## When a group's pass runs out of time

A pass, recovery or stream retry of a group that reaches its `pass_timeout` stops where it
is. What it finished stands, the event it was at rolls back, its lease is given back and
the group goes on from there at its next turn. The host and the other groups go on too.

- A page's events share one transaction. No further event starts once a quarter of the
  pass's time is over, and what is done then is committed. In a reaction that sets
  `ONLY_READS` the transaction ends sooner, right after the first event that appends
  something, and the next event opens another. A handler that would read elsewhere while
  an earlier event's append holds its locks can ask `follows_append` and refuse.
- An event that is still running at half that time rolls the page back. The page's events
  then run one by one, each in its own transaction, starting until three quarters.
- The page's first event, and one that runs alone, has until the end. If that is not enough,
  the pass returns `Error::Overrun`, or what the call did before it.

An event that ran out of time is not a failed event: nothing is recorded of it, and it
never counts towards quarantine. One that needs more than a whole pass therefore keeps its
own group behind until the handler or the limit changes.

Every statement ends with the pass, also one that waits for another session's lock: the
runner shortens `statement_timeout` for the open transaction once less time is left than
`statement_seconds`. A handler must not set that timeout in its own SQL. If a pass has not
ended 5 seconds after its time, nobody knows whether its transaction committed: it returns
`Error::Drain` and the host starts again.

Jobs and lanes keep their own limits, and one that overruns still ends as `Error::Drain`.

## How much a page holds

A pass reads at most 100 events, and none after the one with which the page's payloads
come to 16 MiB (`PAGE_BYTES`). A page has at least one event, whatever its size. The
database leaves the others out, so they never reach the host. Such a page is not the end
of the source: the checkpoint stops at its last event, and the next pass goes on from
there. TypeScript reads 100 events whatever they weigh; the two leave the same rows.

## Statements a page repeats

`Handler::prepare` prepares a text once in each transaction and keeps the statement for the
rest of the page. So a handler prepares what it needs for each fact and holds nothing itself.

- Nothing kept outlives its transaction. It is closed before the commit or the rollback, and
  a pass that ends in any other way gives up its connection.
- Only texts of the program itself are kept, 64 of them at most. SQL put together while the
  program runs goes through `query_typed` or `execute_typed`, which keep nothing.
- Each use is planned for its own values (`plan_cache_mode`), so a statement does not get
  another plan because a page uses it often.
- If a migration changes what a kept statement returns, PostgreSQL refuses the statement.
  The page rolls back and its events run again, each with statements of its own. No event is
  quarantined for it.

The ledger's own statements do not take a round trip for each fact. The inserts that claim a
page's facts are sent together before the first handler runs, and the updates that mark them
applied after the last, 50 at a time; each 50 share the time that is left when they are sent.
Only a fact that an earlier attempt left has round trips of its own. A claim that waits until
the pass's time is over ends the pass before any of the page's facts is applied. A fact the page
does not reach any more gives its claim back in the same transaction (`UNCLAIM`), so none is
stored for a fact that nobody has applied. Where each fact that publishes ends the transaction
(`ToOutput`), and where facts run alone, each is claimed and marked at its turn.

## Round trips of a fact that runs alone

Preparing a text takes a round trip, which pays only when the transaction sends it again. So
the runner's own statements go out unnamed with the types of their parameters, and nothing of
them stays on the session. Only a shared page prepares the ledger's, when it has more than
eight facts to claim or mark. Apart from its handler, the transaction of a fact that runs alone
then takes

1. one trip for `BEGIN`, the group's generation and the checkpoint,
2. one for its claim, after both were checked,
3. one that clears its cascade cursor and marks it applied, and
4. one for the commit.

One more asks whether the fact's stream is blocked, before that transaction or, when the page holds
only this fact, in it ahead of the claim.

The transaction that saves the checkpoint takes three: the first of these with the
checkpoint's lock behind it, the save and the commit. The lock has a trip of its own when the
last read of the checkpoint left open whether a crash had emptied it, since that is asked first.

PostgreSQL runs what is sent together one after the other, as if each had waited for the answer
before it. After the first that fails it refuses the rest of the transaction, and the first
failure is the one reported. The lease and the time that is left are checked before each
trip and not between its statements; no statement that writes shares one with the reads that
decide whether it may.

A handler's own writes need not take one either. `Handler::write` is `execute` for a write
whose answer the handler does not read. In a page whose facts share a transaction it waits and
is sent together with the next query, of this fact or a later one, or with the marks at the end
of the page. PostgreSQL runs the statements in the order in which the handlers gave them, so
each query finds what was written before it.

- At most 50 writes wait, and at most 1 MiB of their values.
- Whoever needs the number of rows, or has to tell why a write was refused, uses `execute`.
- When a write fails that was sent later, it is not known which fact it belongs to. The page
  rolls back and each of its facts runs alone, where every write goes out at once. So the same
  fact fails for the same reason as it would have with `execute`.
- A write that waits takes no time yet, so a page may start more facts than it has time for when
  its writes are slow. It then rolls back at half of the pass, and its facts run alone.
- Reactions, handlers that signal, jobs and facts that run alone send every write at once.

A job that calls `Handler::prepare` prepares each time. `Handler::rows` and `Handler::run`, there and
in a reaction or a fact that runs alone, prepare a
text of the program once in the process, to learn what its parameters are, and then send it with them
in one round trip. It goes unnamed, so nothing of it stays on a session behind a pooler. If a migration
changed what the statement needs, the work ends as `Error::Database` once in each process, which
counts as an attempt like any other, and the statement is prepared anew the next time.

## Work a fact leaves to its stream's next one

A handler that rebuilds a whole row from a stream's history does the same work for each
of several facts in a row, and only the last result is ever read. `Projection::leaves`
says whether a fact's successor would write over all it does; the handler then asks
`Handler::may_leave` and leaves it out.

- The successor is the same stream's next event in the page, with nothing in between. Both
  commit together or neither does.
- Each fact keeps its own ledger row, and anything a reader sees of it alone, such as its
  realtime patch, must still be written.
- The last handler finds the facts before it in `Handler::left`. If one of them could have
  been refused where the last is not, it does that fact's work too. If that fails, it
  returns a transient error: the page rolls back and each fact runs alone, so the one at
  fault is quarantined and no other.
- Once a page may start no further event, a fact leaves nothing more, so the page still ends.

The parts of a Product Measure Publication use it in all five groups that read them
(`postgres::measures`). Where its completion is in the same page, a part is checked and not
staged, and the completion takes the parts from `Handler::left`. Where the page ends between
them, the parts are staged as TypeScript stages them, so either runtime can go on from there.

The runner never offers it to a reaction or a signalling projection. A projection with
cascades may offer it for facts that have none. One that visits a cascade site all the same
ends the page, and each of its facts runs alone.

## Writes that a repricing request may have reserved

An append that changes a listing, an item's stock or the categories an item is in returns
`Error::Unsettled` while an open request has it reserved. Nothing of its transaction is kept.

`Steps::on_settling` then settles the reservation, as `withOwnerPredicateWrite` does,
and runs the work once more. It needs the context that holds the requests, which is
Marketplace for all three. A lane names that context in `Lane::TERMINALS`, and
all its transactions settle in this way, those of `Claim::elsewhere` included. What is
still reserved after that is `Error::Unsettled` again, and a lane tries the job later.

Projection groups settle by themselves (`Projection::TERMINALS`). `run_job_fenced`,
`Steps::on` and `Stores::run` settle nothing.

Work that settles may therefore run twice. It must decide everything from what it reads in its own
transaction and change nothing outside it.

## Writing a lane

`lane.rs` says what each part does, and
[Durable Job Workflows](../../../docs/architecture/durable-job-workflows.md) how a
native lane and a TypeScript one take turns. A lane has to keep these rules:

- **Resume from what was saved.** A pass works for a few seconds (`Lane::SLICE`) and the
  next one goes on with the job. Save progress in the transaction that did the work, and
  ask `Claim::check` only after a step that got further.
- **Renew before a call outside the database**, with `Claim::renew`, and record what the
  call did with `Claim::settle`. A worker that lost its lease can still record it, but
  not one that lost its claim.
- **Make `Claim::elsewhere` safe to repeat.** It commits apart from the job's own row.
- **Say why work stopped.** `Halt::Fail` ends the job or unit in words its asker reads.
  `Error::Handler` and `Error::State` end it in `Lane::FAILED` words. After any other
  error it is tried again, at first after a second and later after up to a minute.
- **Expect a job's attempts to run out.** One that is claimed whole is tried 10 times.
  Only a worker that is stopping refunds an attempt.
- **Expect a unit to hold up the rest of its job until it ends.** So its work returns
  `Halt::Fail` or `Error::Handler` at once for what will never pass, such as a row of its own
  that it cannot read. Any other error fails a unit on its 100th attempt, after about an hour
  and a half, however the first 99 stopped. `Error::Unsettled` never does. A unit whose claim
  was lost ten times in a row, as when its work ends the worker each time, fails too.
- **Say which goes first.** A lane looks for units before jobs it claims whole.
  `Jobs::whole_first` turns that round, for one whose long jobs are cut into units by
  somebody else and must not keep the others waiting.
- **Name the kinds that can be left open.** A job whose units have all ended, but that
  nothing ended, stays open forever unless `Jobs::reconciled` names its kind and
  `Lane::reconcile` says how it ends.
- **Count in `Lane::told`.** It hears how each claim ended once that is stored, and `signals` hands
  a count to the host's metrics. A claim that was lost is told as released. It is not called for a
  claim that the pass keeps for the next one, where the database did not say whether the end was
  stored, nor for a whole job that is failed because its attempts were used up.

A claim that a pass kept for the next one belongs to `parked:<schedule name>` until then, or
to `parked:<schedule name>~last` if it is a job's last attempt. The host runs each lane once
more when the worker stops, to give such a claim back.

## Database rights of a lane

On its own context: SELECT and UPDATE on the jobs, SELECT and INSERT on their events. With
units also SELECT and UPDATE on those, and INSERT if the lane cuts jobs into them. On the
control plane: what every job needs for its lease and schedule row.

A lane that appends needs the event store's rights too, and one with `TERMINALS` those
that settling takes, on both contexts. The parity test below grants exactly what its two
lanes use.

## Evidence

- `cargo test --features native-postgres` covers the rules that need no database.
- `../../platform-runtime/durable-job-lane-native-runner-parity.db.test.ts` runs two small
  lanes (`examples/durable_job_lane_runner_parity.rs`) on PostgreSQL. It checks that
  reservations are settled on the same attempt, that work an error stopped is tried again
  after its wait and fails once it was tried too often, that parked claims go on or are
  given back, that units and whole jobs are claimed in the order the lane names, that jobs
  no unit is left to end are ended, that a statement whose parameter a migration changed is
  refused once and then goes through, and that nothing is written for a
  claim another lane took or a job an operator ended. Where the TypeScript job stores have the
  same operation, it compares the rows, events and notifications of both.
- `../../platform-runtime/pass-deadline-native-runner-parity.db.test.ts` runs two small groups
  (`examples/pass_deadline_runner_parity.rs`) into their time limit on PostgreSQL: with slow
  events, an event no pass has time for, a locked row, a blocked stream's retry and a
  recovery. It ends the process in the middle of a page, and compares rows, ledger,
  quarantine and position with a clean TypeScript replay.
- `../../platform-runtime/append-batch-native-runner-parity.db.test.ts` appends the same
  batches (`examples/append_batch_runner_parity.rs`) as `event-store.ts` does, and compares
  events, positions, heads and notifications. It checks that a batch with one refused part
  leaves nothing, that the streams are locked in the order given with no append held up
  meanwhile, and that both can write the same streams at once.
- Each job and lane has a parity test of its own beside its crate.

## Recording TypeScript's half

A parity test needs TypeScript's side for as long as there is one. Before a group's TypeScript is removed, its parity
test can keep what that side did in a file beside it, `<the test>.recorded.txt`, through
`openRecordedIncumbent` in `../../event-core-postgres/recorded-incumbent.test-support.ts`. The file holds the result of
each thing TypeScript did and the rows the test read from its database afterwards, each row once, with the source events
counted and hashed so that a changed fixture is told as one.

`RUNNER_PARITY_RECORD` chooses what a run does:

- Not set: both sides run and are compared as before. Where there is a file, TypeScript has to do what it says.
- `write`: the same, and the file is written once the test has passed. Run it on PostgreSQL 16 and on 18: the second run
  has to do what the first wrote, or it fails. The workflow `Native Parity` does both with `recorded` set to `write`, and
  hands over the files as the artifact `recorded-parity` where both servers wrote the same. Where one test fails there is
  no such artifact, and each other run's own is `recorded-<number>`.
- `alone`: TypeScript does not run, and the native side is compared with the file. A file that only one of the two
  servers wrote is refused.

What the test has to do for it:

- Give its source store `fixedEventIdentity()`, so that ids and times are the same on every run.
- Use `recorded.pool` as TypeScript's database, and put each thing TypeScript does there into `recorded.ran(label, ..)`.
  What that returns is kept, so return what the test looks at and nothing that differs between runs. The same goes for
  the rows it reads there, for example the lease's owner after two workers ran at once.
- Skip, when `recorded.alone`, what hands the native side's database to TypeScript, and start that database with a native
  recovery.
- End with `recorded.finish(eventTypes)`, which refuses a test without an event of each type.

Before the TypeScript goes, run the test `alone` on both servers and say so in that change. A test can pass with both
sides and still need something of TypeScript's. The workflow `Native Parity` does it with `recorded` set to `alone`.

Once the TypeScript is gone, leave `incumbent` out, and with it whatever the test writes there through a connection of its
own. The test then always runs alone. For a new case, a changed schema or an intended change of the native side, run it
with `write` on both servers: the rows then come from the native side and the results of `ran` from the last file. Nothing
but the file's diff then says whether those rows are right, so check each changed one against the rule.

- A new `ran` has no result in the last file and returns `null`. Where the test looks at it, put it into the file before
  the run, as two lines ahead of `## end`: `## ` and its label, then two spaces and the result as JSON.
- The file's second line says who wrote it. If you change a result by hand, make it `from the native side`.
- The first line names the test. Change it with the test's name.

The file cannot show the handover between the two, two workers that meet on one lease, or a value the native side leaves
to TypeScript. The first ends with TypeScript, the second needs no second side, and for the third the test has to mend
the source event (`recorded.mended`), whose payload then no longer counts in the hash. An error is kept as its message
alone. Whether TypeScript still does what the file says shows only in a run of both sides.
