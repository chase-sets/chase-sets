# Inventory channel stock allocation runner (unwired)

A native Rust replay of the incumbent
`inventory.inventory-channel-stock-allocation-projection` subscription. One
leased pass reads `inventory.channel-stock-allocation.set` facts on
`inventory.` streams, plans the incumbent handler's single upsert with
`chase-sets-inventory-channel-allocation-projection`, and applies it under the
shared runner's group lease, checkpoint and strict-per-stream policy.

`recover_fenced` is the incumbent's `rebuildProjectionGroup` for this
`truncate-owned-tables` group, one leased step per call: the reset truncates
`inventory_channel_stock_allocations` and clears the subscription in one
transaction, replay refills it, and the caught-up step settles revision 1.
`retry_fenced` is the operator's blocked-stream retry.

Nothing registers or starts it. No worker, host, environment or deployment
refers to this crate.

## Parity

- Binds are sent in text format, as node-postgres sends them, so PostgreSQL
  parses each value for its placeholder's type as it parses the incumbent's.
- Numbers in `partitions` are written as `JSON.stringify` writes what
  `JSON.parse` read (`serde_json` with `float_roundtrip`).
- A payload that is not a JSON object stalls the group, as the incumbent's
  page read does. The incumbent's read also refuses non-object `metadata`;
  the shared reader does not read `metadata` yet, so such a row is applied
  here. Appended events always carry object metadata, so only a hand-edited
  stored row can differ.
- A stall records a transient application failure for the refused fact in
  the ledger; the incumbent's read-time refusal records nothing. Both stall
  the group and a handback applies the fact.
- A payload member that is an array, which node-postgres would bind as a
  PostgreSQL array literal, stalls the group until an operator hands it back
  to the incumbent. So does an object member with more than one member at any
  depth bound to text, whose `JSON.stringify` member order this port does not
  rebuild.
- A `setAt` without a zone is parsed in the session's `TimeZone`. Neither
  client sets one, so the native and incumbent roles must share the server
  default for their rows to agree.

## Parity tests

- `../projection.native-parity.test.ts` compares the plan with the incumbent
  handler's statement and binds; it runs when
  `INVENTORY_CHANNEL_ALLOCATION_PROJECTION_PARITY_BINARY` names the
  `projection_parity` example.
- `../channel-allocation-native-runner-parity.db.test.ts` replays stored facts
  through this runner and the incumbent against one disposable PostgreSQL
  database and compares rows, ledger, quarantine and lease handback. It runs
  when `INVENTORY_ALLOCATION_RUNNER_URL`, `_MARKER` and `_BINARY` (the
  `channel_allocation_runner_parity` example) are set; `_PG_MAJOR` selects 16
  or 18.

## Recovery differences

- A table outside the group with a foreign key to the owned table makes the
  incumbent reset that table's group too when it also truncates with no custom
  reset, and refuse otherwise. The native reset refuses in both cases
  (`Error::State`) and changes nothing; no such table exists today.
- The truncate keeps the session's statement timeout, where the incumbent
  drops it for the reset, so a long lock wait refuses the step rather than
  waiting.
- A replay stalls at a stored array fact, as a pass does, so while one is in
  the history a native rebuild cannot complete and needs a handback.
- The incumbent also resets a generation left `failed`; the native step
  refuses it and needs a handback. The incumbent leaves a truncating group
  `failed` only when it was reset as another group's foreign-key dependent,
  which cannot happen to this table.

## Stored-fact census

The confirmed `Inventory Channel Allocation Decode Census` workflow runs
`examples/channel_allocation_decode_census.rs` over the Inventory event store,
read-only, and reports counts only: facts the native runner stalls on, payloads
that stall either runner, metadata the incumbent refuses, facts
whose upsert PostgreSQL refuses (a missing id, `partitions` or `setAt`, a
`mode` outside the CHECK, or a `setAt` that is not a `timestamptz`, which
both runners quarantine alike), and `setAt` values without a UTC designator
or offset, whose stored instant depends on the session's `TimeZone`. The zone
check is lexical and only classifies; timestamp validity is PostgreSQL's own
`pg_input_is_valid`.
## Not covered

- Bootstrap, wake and readiness.
- A host. Only Discovery groups can be served natively today.
- Cutover. Running both runtimes against one checkpoint is not safe; the
  cutover runbook's fencing and handback steps apply.