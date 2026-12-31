# The operators' routes for projections, natively

These answer part of `/api/platform/projections` for the platform API's native host
(`deployables/platform-api/native`): how far every projection group is, the work an operator starts, and the wakes
that start projections. The TypeScript is `infrastructure/platform-runtime/projection-operations-routes.ts` and
`control-plane.ts`, with `projection-groups.ts` and `subscriptions.ts` of
`infrastructure/bounded-context-runtime` for the state of the groups.

They belong to no bounded context. `PLATFORM_API_NATIVE_CONTEXTS` turns them on under the name
`platform-control`, and no environment names it.

| Route | Permission | Answer |
| --- | --- | --- |
| `GET /` | `projection-operations.view` | All of it: every group, what is stuck, the workers and runners, the newest 25 operations, and what to look at first |
| `POST /refresh` | `projection-operations.operate` | Reads every database and answers how far each group is |
| `POST /refresh-checkpoint` | `projection-operations.operate` | The same, for the position of one projection with one source; 404 when there is none |
| `GET /{projectionKey}/blocked-streams` | `projection-operations.view` | The streams and events a subscription or a whole group is stuck at |
| `GET /operations` | `projection-operations.view` | The newest operations, 50 unless `limit` says otherwise and at most 200, and how many there are in each state |
| `GET /operations/{operationId}` | `projection-operations.view` | One operation, or 404 `operation_not_found` |
| `POST /operations/{operationId}/cancel` | `projection-operations.operate` | Ends one that waits and asks a running one to stop; 409 when there is nothing to cancel |
| `POST /groups/{contextName}/{projectionName}/rebuild` | `projection-operations.rebuild` | 202 and the operation. The body has to say `{"confirm":"rebuild"}` |
| `POST /groups/{contextName}/rebuild` | `projection-operations.rebuild` | The same for a whole context, with `{"confirm":"rebuild-all"}` |
| `POST /{projectionKey}/blocked-streams/{streamId}/retry` | `projection-operations.operate` | 202 and the operation |
| `GET /wake-status` | `projection-operations.view` | What waits, who relays it, and what the registry says |

The TypeScript API still answers the event stream of an operation, `GET /operations/{operationId}/events`.

## What to know

1. **Asked twice, done once.** A rebuild or a retry that is still `queued` or `running` is answered again
   instead of being added a second time. Both runtimes take the same advisory lock on the kind of work and what
   it is for, so it holds whichever of them is asked. An operation that ended, or whose end was asked for, does
   not count: the next request makes a new one. An operation that waits out the time after a failed attempt
   does count, and so does one that runs already, which may have begun before the data was repaired. To have it
   done afresh, cancel it and ask again.
2. **Nothing is rebuilt here.** The worker takes the operation. It hands the group of the native worker host to
   that host.
3. **A name is not checked.** An operation for a context or a projection there is not fails in the worker, as
   with the TypeScript API.
4. **A lost answer.** When the answer to `COMMIT` is lost the caller is told 500 and the operation may exist.
   Asking again answers it.
5. **The registry** in `src/wake-registry.json` is written by
   `infrastructure/platform-runtime/native-wake-registry.test.ts`. Run that file with `--update=all` after a change of the
   wake registry.
6. **The groups** in `src/groups.json` are written by
   `deployables/platform-api/__tests__/native-projection-groups.test.ts`. Run that file with `--update=all` after a change
   of any projection or reaction. The list holds those of both runtimes: how far a group is stands in its
   context's database, whoever runs it.
7. **`GET /` reads no context's checkpoints.** Of a group it tells what a worker said in the last two minutes, or
   else what this process read at the last refresh, or else that nothing was read. Each process has its own
   memory of that, as with several TypeScript APIs. What is stuck is read at once.
8. **One reading at a time.** A refresh reads the databases one after the other on one connection each. Who asks
   while one is under way, or within a second of its end, is told the same, as with the TypeScript API. That
   one reads the end of a source once for each subscription; here every end is read once, after all checkpoints. Reading an end waits for the saves under way in that database, at most five seconds.
9. **A database that can't be read** fails the whole refresh with 500, and what was read before is kept.
10. **A body** of more than 1 MiB is 413, as on every native route.

## How the API is

`src/health.rs` answers `GET /api/health`, `/api/health/live` and `/api/health/ready` as a mount of its own,
`platform-health`. No environment names it either, and none may while the native host has the TypeScript API behind
it: these answers are about the process that gives them, and callers mean the one that does the work.

- Anybody may ask. One look at the control database serves whoever asks within a second, and one reading of the
  projections whoever asks within ten.
- A caller waits ten seconds for the projections and is then told that they are still being read. The reading goes
  on, and the next caller waits for the same one.
- Where something can't be read, the answer names what, and the log says why (`health.check.failed`).
- A process that is about to stop still answers `/api/health/ready` with 200. Kubernetes asks
  `/native-host/ready`, which says so. The TypeScript API's `/health`, without `/api`, is for Kubernetes too and has
  no counterpart here.

## Database

The routes read and write the control database, `PLATFORM_CONTROL_DATABASE_URL`, or `DATABASE_URL` where that is
unset. They also read the database of every context with projections, so the host has to have the address of each.
The login needs the following.

The control database:

- `SELECT, INSERT, UPDATE` on `platform_projection_operations`
- `INSERT` on `platform_projection_operation_events`
- `SELECT` on `platform_control_leases`, `platform_projection_checkpoint_readiness`,
  `platform_projection_checkpoint_waiters`, `platform_projection_wake_intents`,
  `platform_projection_status_snapshots`, `platform_projection_wake_relay_cursors`, `platform_runner_statuses` and
  `platform_worker_heartbeats`

Every context's database:

- `SELECT` on `event_projection_blocked_streams`, `event_projection_group_generations`,
  `event_projection_group_revisions`, `event_projection_poison_events`, `event_projection_recovery_markers`,
  `event_subscription_applications` and `event_subscription_checkpoints`
- `USAGE` on the sequence `event_store_events_global_position_seq`

`PLATFORM_EVENT_STORE_WAKE_NOTIFICATIONS_ENABLED` is read as in the TypeScript API: on unless it says no.

## Checks

`cargo test` in this directory needs no database. `native-platform-control-parity.test.ts` in
`deployables/platform-api/__tests__` compares both hosts on PostgreSQL 16 and 18. The native host's README says
what it needs.
