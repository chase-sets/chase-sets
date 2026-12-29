# Projection schedule

What a native host needs to schedule its own projection groups instead of being asked for each pass: whether a group's stored rows call for a pass, a recovery or rest, whether a pass left the rows it reported, how long a failing group waits, and the status that is published. The rules are those of the TypeScript dispatch pump and its dispatchers in `infrastructure/platform-runtime`.

It takes two kinds of lease, both the TypeScript worker's own: the admission that lets one host pass at a time (`admission.rs`), and a group's lease for two statements of its own (`postgres.rs`): one publishes a rebuild a blocked stream holds open, the other moves checkpoints past events their group ignores. It starts no pass and applies no event: `deployables/platform-worker/native` does, behind `WORKER_NATIVE_SCHEDULER`.

## Who Has The Next Turn

Everything a host runs takes one admission: the schedule's groups, each job, the passes a worker asks for its wakes and operators, and the checks of a database that refused. Whoever asked first goes first (`places.rs`), as in the TypeScript worker's `createHostAdmission`. After a start every group needs a full pass before it may rest, and they get those first turns in the order in which the worker names them: first the ones that reads wait for (`deployables/platform-worker/src/native-group-order.ts`). An asker that was admitted is the last to arrive when it asks again, and one whose wait ended without a turn keeps its place.

The schedule asks for one group at a time, yet each of its groups has a place of its own, which dates from when the group fell due. A job that comes later waits until that group has asked, for at most two seconds after the host is free, because the reads before a group's turn can take long or fail.

So when a failover makes every group rebuild at once, each group gets one step before any other gets its second, for as long as one host runs, and a job or a wake waits behind the groups that fell due before it and no longer. A group with few events is done after its first turns, while those that replay the whole Catalog go on taking turns. A long rebuild holds the others up by one step a round, at most one pass of 75 s. This is the order that the TypeScript pumps have without the schedule. What differs is that the schedule reads a group's rows only once its turn has come, so the host is idle for those reads.

Places and back-off live as long as the host. One that is started again begins a new round with its first group, and each group goes on from its last step. A host that ended again and again at the same group would therefore keep every group behind it from having a turn, so a pass or step that runs out of time must not end the host: it answers `overrun`, and only its group waits. The TypeScript pumps keep their places in the worker, which outlives its host.

Between two workers only the admission's lease decides, with or without the schedule. A group that finds it held is not failing: it asks again after 2 to 6 polls while it rebuilds, and at the next poll otherwise. `failover_tests.rs` rebuilds 39 groups beside three jobs that are always due, some of them waiting for another's checkpoint, and as many beside a group whose steps never have the time, while the host is started again twice.

## Events A Group Ignores

Most events of a source concern few of the groups that read it, yet each moves the checkpoint of every one. A pass whose page holds no event of the types a group handles calls no handler: all it does is move the checkpoint. So such a group takes no turn. When a source has gone on, the schedule reads once which types of events lie between its groups' checkpoints and its end, at most 1,000 positions back by the primary key (`recent.rs`), and moves the checkpoints of the groups that handle none of them, beside the turns and without the admission.

A move writes what an idle pass would, under the group's lease and its number: checkpoints, markers, receipt, status and readiness. Whoever waits for a checkpoint after a write, or reads readiness, sees no difference. The statement (`ADVANCE`) writes all of a group's checkpoints or none, and only while each is where it was read, its marker is there and not behind it, the generation and revision are the ones in service, and no stream is blocked. When it refuses, the group has a turn. Groups are moved in the order in which they came, and one that meanwhile needs more than a move leaves that line for a turn. What was read is looked at again right before the move, and readiness that could not be recorded is recorded in the group's next turn. A group also keeps its turns while it fails, recovers or is further behind, and has a pass every 300 s in any case.

Among the groups that wait for a turn, those with an event they handle go first. The others let them for two seconds at most, then the order is again the one in which they fell due. Seven groups' handlers ask whether another group's checkpoint has passed the event and are tried again until it has (`Group::awaits`), so that other group goes before them. A group goes ahead of its place in these two ways only while it has had no turn since the first of those that wait fell due. One with many pages or steps before it is done therefore goes ahead once and then takes its turns in order, and nobody else gets a second turn before those that wait have had their first.

## Quiet Groups

A caught-up group costs no statement of its own: the look at its context covers it. It still has a pass at least every 300 s, which keeps its published status current and shows that its own sessions open. After a start, or an event that many groups read, those passes come one right after another. They would come together again every 300 s, so each group has a moment of its own in the interval, which only its name decides (`pace.rs`). Its first pass after the start is followed by one at that moment, and by one every 300 s from there. A group that has passed for an event returns to its moment, or to the one half an interval off, and never rests for less than 150 s, so events cost no second round of passes.

## Two Workers On One Database

The opt-in `deployables/platform-worker/__tests__/native-projection-schedule.db.test.ts` runs two workers as they are deployed, each with its own host, one with `WORKER_NATIVE_SCHEDULER=native` and one without. They share their groups while a lease is lost, appends overlap, a database refuses its credential, and a host or a worker is stopped or killed in the middle of a pass. The rows must then be those of a clean replay, each event applied once and under lease numbers that only rise. It needs Linux and takes about six minutes. Set:

1. `NATIVE_SCHEDULE_URL`: a fresh, disposable PostgreSQL 16 or 18 cluster with pgvector, on 127.0.0.1 and not on port 5432, whose superuser and database are both named `native_schedule_spec`, with a password of 64 hexadecimal digits.
2. `NATIVE_SCHEDULE_MARKER`: 64 hexadecimal digits, which the database's comment repeats as `native-schedule:<marker>`.
3. `NATIVE_SCHEDULE_BINARY`: the absolute path of the host binary, `discovery-projections`.
4. `NATIVE_SCHEDULE_PG_MAJOR`: `18` (default) or `16`.
