# The operators' routes over all contexts, natively

These answer for the platform API's native host (`deployables/platform-api/native`) what operators ask of more than
one context: how far every projection group is, the work an operator starts, the wakes that start projections, and
Platform Operations' reads over several databases. The TypeScript of the first three is
`infrastructure/platform-runtime/projection-operations-routes.ts` and `control-plane.ts`, with `projection-groups.ts`
and `subscriptions.ts` of `infrastructure/bounded-context-runtime` for the state of the groups.

They belong to no bounded context. `PLATFORM_API_NATIVE_CONTEXTS` turns them on under the name
`platform-control`. Staging and previews name it, and production does not.

| Route | Permission | Answer |
| --- | --- | --- |
| `GET /` | `projection-operations.view` | All of it: every group, what is stuck, the workers and runners, the newest 25 operations, and what to look at first |
| `POST /refresh` | `projection-operations.operate` | Reads every database and answers how far each group is |
| `POST /refresh-checkpoint` | `projection-operations.operate` | The same, for the position of one projection with one source; 404 when there is none |
| `GET /{projectionKey}/blocked-streams` | `projection-operations.view` | The streams and events a subscription or a whole group is stuck at |
| `GET /operations` | `projection-operations.view` | The newest operations, 50 unless `limit` says otherwise and at most 200, and how many there are in each state |
| `GET /operations/{operationId}` | `projection-operations.view` | One operation, or 404 `operation_not_found` |
| `GET /operations/{operationId}/events` | `projection-operations.view` | The same operation as it goes on, as an event stream that ends with it |
| `POST /operations/{operationId}/cancel` | `projection-operations.operate` | Ends one that waits and asks a running one to stop; 409 when there is nothing to cancel |
| `POST /groups/{contextName}/{projectionName}/rebuild` | `projection-operations.rebuild` | 202 and the operation. The body has to say `{"confirm":"rebuild"}` |
| `POST /groups/{contextName}/rebuild` | `projection-operations.rebuild` | The same for a whole context, with `{"confirm":"rebuild-all"}` |
| `POST /{projectionKey}/blocked-streams/{streamId}/retry` | `projection-operations.operate` | 202 and the operation |
| `GET /wake-status` | `projection-operations.view` | What waits, who relays it, and what the registry says |

These paths begin with `/api/platform`. They wait for Platform Operations' projections, as all reads of that context
do. The TypeScript is `insights-dashboards`, `offer-economics`, `support-reference-lookup`,
`operations-attention-queue` and `provider-connections` in `bounded-contexts/platform-operations/features`.

| Route | Permission | Answer |
| --- | --- | --- |
| `GET /insights/ops/summary` | `insights-dashboards.view` | What was sold in some days, how much there is to sell, and the ten best sellers unless `limit` says otherwise |
| `GET /insights/ops/series` | `insights-dashboards.view` | The same by day, week or month |
| `GET /insights/offer-economics/summary` | `insights-dashboards.view` | What sellers without a sales fee listed and sold, and what the standard fee would have been |
| `GET /support-reference-lookup/{reference}` | `support.platform.manage` | What an order, shipment, payout, support, adjustment or checkout reference is of, or 404 |
| `GET /operations-attention` | signed in | What waits for an operator, the most pressing first, of the sources the caller may see |
| `GET /provider-connections` | `provider-connections.view`, as a platform administrator | How each provider of the Catalog stands, and the first 1,000 connections of sellers to their channels |

## What agents read

At `/mcp`, `agents.rs` answers operators' agents `platform-operations.get-offer-economics-summary` and the address
`chase-sets://platform-operations/offer-economics/summary` with what `GET /api/platform/insights/offer-economics/summary`
finds. The address is told for the last 60 days. The
[host](../../../../../../deployables/platform-api/native/README.md#what-agents-find) decides who may call them, and answers them
only while that route is native.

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
   memory of that, as with several TypeScript APIs. What is stuck is read at once. Of each worker it tells all that
   the worker said of itself but the event types it reads, which are most of it.
8. **One reading at a time.** A refresh reads the databases one after the other on one connection each. Who asks
   while one is under way, or within a second of its end, is told the same, as with the TypeScript API. That
   one reads the end of a source once for each subscription; here every end is read once, after all checkpoints. Reading an end waits for the saves under way in that database, at most five seconds.
9. **A database that can't be read** fails the whole refresh with 500, and what was read before is kept.
10. **A body** of more than 1 MiB is 413, as on every native route.
11. **A `limit` that is no whole number** is 400 `invalid_query` for `/insights/ops/summary`.
12. **A source that can't be read** does not hide the others in `/operations-attention`. The answer says
    `source unavailable` of it, or `source returned a non-conforming item` where one of its rows has no id, and the log
    says why (`operations_attention.source_unavailable`). It never says `not-mounted` or `wake status unavailable`: this
    host does not start without the databases those two are about.
13. **What is stuck** in `/operations-attention` follows item 7: a group no worker spoke of lately counts with what this
    process read last.
14. **The events of an operation** are read every half second, as all [streams](../../../../../../deployables/platform-api/native/README.md#streams)
    of the native host, and take a place beside them. Where that host counts no streams, this one stays with the
    TypeScript API.
15. **The connections to providers** stay with the TypeScript API unless `catalog-providers` is on as well and can say
    how the Catalog's providers stand
    ([when that is](../../../../../catalog/support/authoring-support/catalog-providers-api/README.md#the-connections-to-providers)).
    That mount has the key for Scrydex where there is one, and makes the check. This one is given neither.
    - The Catalog's part and the Channels' are read each by itself. One that can't be read is `unavailable` and has no
      rows, and the log says why (`provider_connections.source_unavailable`). The TypeScript API logs nothing of it.
    - The connections of sellers and what is known of their health are read in one statement, and not by the hundred.
      So the part is also `unavailable` where only their health can't be read and there is no connection.
    - A stored time of 24 o'clock, or with more than nine digits after the second, gives no age here.

## How the API is

`src/health.rs` answers `GET /api/health`, `/api/health/live` and `/api/health/ready` as a mount of its own,
`platform-health`. No environment names it either, and none may while the native host has the TypeScript API behind
it: these answers are about the process that gives them, and callers mean the one that does the work. The
development stack names it where the host may hand nothing over (`PLATFORM_API_RELAYS=refused`), since the host does
all the work then.

- Anybody may ask. One look at the control database serves whoever asks within a second, and one reading of the
  projections whoever asks within ten.
- A caller waits ten seconds for the projections and is then told that they are still being read. The reading goes
  on, and the next caller waits for the same one.
- Where something can't be read, the answer names what, and the log says why (`health.check.failed`).
- Ready means: the control database answers, each context's database has answered once since the start
  (`context.databases`), and the process has not been told to stop (`process.draining`). The second is asked so that
  a wrong address stops a release. The TypeScript API does not ask it. A context's database that is lost later fails
  its own routes only.
- With this mount the host answers `/health` as `/api/health`. `/health/live` and `/health/ready` say the same as
  `/native-host/live` and `/native-host/ready`, in Corten's words instead of JSON, and by any name or address,
  since Kubernetes asks by the pod's. Ready there is what `/api/health/ready` says, within two and a half seconds.

## Database

The routes read and write the control database, `PLATFORM_CONTROL_DATABASE_URL`, or `DATABASE_URL` where that is
unset. They also read the database of every context with projections, so the host has to have the address of each.
The login needs the following.

The control database:

- `SELECT, INSERT, UPDATE` on `platform_projection_operations`
- `SELECT, INSERT` on `platform_projection_operation_events`
- `SELECT` on `platform_control_leases`, `platform_projection_checkpoint_readiness`,
  `platform_projection_checkpoint_waiters`, `platform_projection_wake_intents`,
  `platform_projection_status_snapshots`, `platform_projection_wake_relay_cursors`, `platform_runner_statuses` and
  `platform_worker_heartbeats`

Every context's database:

- `SELECT` on `event_projection_blocked_streams`, `event_projection_group_generations`,
  `event_projection_group_revisions`, `event_projection_poison_events`, `event_projection_recovery_markers`,
  `event_subscription_applications` and `event_subscription_checkpoints`
- `USAGE` on the sequence `event_store_events_global_position_seq`

For the reads over several contexts, `SELECT` on these too:

- Channels: `channel_connections` and `channel_connection_health`
- Checkout: `checkout_session_pages` and `checkout_sell_list_confirmation_pages`
- Commercial Terms: `platform_policy_documents`
- Fulfillment: `fulfillment_shipment_pages`
- Marketplace: `marketplace_listing_pages`
- Ordering: `ordering_order_pages`, `ordering_payment_deadline_inputs`, `ordering_order_payment_disputes` and
  `ordering_fulfillment_cancellation_inputs`
- Payments: `event_store_events`
- Platform Operations: `event_store_events`, `experience_platform_feedback_pages`,
  `platform_operations_reported_content_queue_pages`, `support_request_pages`, `support_return_label_sources` and
  `support_shipment_sources`
- Pricing: `pricing_catalog_item_inputs`, `pricing_market_listing_inputs`, `pricing_market_state_snapshots`,
  `pricing_market_trades`, `pricing_platform_daily_rollups` and `pricing_product_market_aggregates`
- Settlement: `settlement_payout_pages`, `settlement_protection_reserve_facts` and
  `settlement_wallet_adjustment_pages`

`PLATFORM_EVENT_STORE_WAKE_NOTIFICATIONS_ENABLED` is read as in the TypeScript API: on unless it says no.

## Checks

`cargo test` in this directory needs no database. `native-platform-control-parity.test.ts` and, for the reads over
several contexts, `native-platform-reads-parity.test.ts` and `native-provider-connections-parity.test.ts` in `deployables/platform-api/__tests__` compare both hosts on
PostgreSQL 16 and 18. The native host's README says what they need.
