# The operators' routes for projections, natively

These answer part of `/api/platform/projections` for the platform API's native host
(`deployables/platform-api/native`): the work an operator starts, and the wakes that start projections. The
TypeScript is `infrastructure/platform-runtime/projection-operations-routes.ts` and `control-plane.ts`.

They belong to no bounded context. `PLATFORM_API_NATIVE_CONTEXTS` turns them on under the name
`platform-control`, and no environment names it.

| Route | Permission | Answer |
| --- | --- | --- |
| `GET /operations` | `projection-operations.view` | The newest operations, 50 unless `limit` says otherwise and at most 200, and how many there are in each state |
| `GET /operations/{operationId}` | `projection-operations.view` | One operation, or 404 `operation_not_found` |
| `POST /operations/{operationId}/cancel` | `projection-operations.operate` | Ends one that waits and asks a running one to stop; 409 when there is nothing to cancel |
| `POST /groups/{contextName}/{projectionName}/rebuild` | `projection-operations.rebuild` | 202 and the operation. The body has to say `{"confirm":"rebuild"}` |
| `POST /groups/{contextName}/rebuild` | `projection-operations.rebuild` | The same for a whole context, with `{"confirm":"rebuild-all"}` |
| `POST /{projectionKey}/blocked-streams/{streamId}/retry` | `projection-operations.operate` | 202 and the operation |
| `GET /wake-status` | `projection-operations.view` | What waits, who relays it, and what the registry says |

The TypeScript API still answers the state of the projection groups (`GET /`, `POST /refresh`,
`POST /refresh-checkpoint`, `GET /{projectionKey}/blocked-streams`) and the event stream of an operation.

## What to know

1. **Asked twice, done once.** A rebuild or a retry that is still `queued` or `running` is answered again
   instead of being added a second time. Both runtimes take the same advisory lock on the kind of work and what
   it is for, so it holds whichever of them is asked. An operation that ended, or whose end was asked for, does
   not count: the next request makes a new one. An operation that waits out the time after a failed attempt
   does count. To have it done at once, cancel it and ask again.
2. **Nothing is rebuilt here.** The worker takes the operation. It hands the group of the native worker host to
   that host.
3. **A name is not checked.** An operation for a context or a projection there is not fails in the worker, as
   with the TypeScript API.
4. **A lost answer.** When the answer to `COMMIT` is lost the caller is told 500 and the operation may exist.
   Asking again answers it.
5. **The registry** in `src/wake-registry.json` is written by
   `infrastructure/platform-runtime/native-wake-registry.test.ts`. Run that file with `-u` after a change of the
   wake registry.
6. **A body** of more than 1 MiB is 413, as on every native route.

## Database

The routes read and write the control database, `PLATFORM_CONTROL_DATABASE_URL`, or `DATABASE_URL` where that is
unset. The login needs:

- `SELECT, INSERT, UPDATE` on `platform_projection_operations`
- `INSERT` on `platform_projection_operation_events`
- `SELECT` on `platform_control_leases`, `platform_projection_checkpoint_readiness`,
  `platform_projection_checkpoint_waiters`, `platform_projection_wake_intents`,
  `platform_projection_wake_relay_cursors` and `platform_worker_heartbeats`

`PLATFORM_EVENT_STORE_WAKE_NOTIFICATIONS_ENABLED` is read as in the TypeScript API: on unless it says no.

## Checks

`cargo test` in this directory needs no database. `native-platform-control-parity.test.ts` in
`deployables/platform-api/__tests__` compares both hosts on PostgreSQL 16 and 18. The native host's README says
what it needs.
