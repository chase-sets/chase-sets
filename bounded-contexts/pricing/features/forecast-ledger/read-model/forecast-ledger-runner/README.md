# Pricing Forecast Ledger projection and grading runner

The opt-in `native-postgres` feature runs one leased pass of
`pricing-forecast-ledger-projection` (source and target Pricing, subscription
`pricing.pricing-forecast-ledger-projection` version 1, revision 1,
checkpoint `pricing-forecast-ledger-projection:pricing:v1`, streams under
`pricing.`), its leased replay-only recovery and the operator's
blocked-stream retry. Its settings are checked against Pricing's worker-graph
contract, `context.json` and the forecast ledger runtime's handler set, and
its statement against the incumbent's text. This crate has no worker
selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each `pricing.repricing-policy.evaluated` fact becomes the one
insert of the incumbent `buildForecastLedgerProjectionHandlers`: the entries
`pricedLedgerEntries` derives from the payload, bound column by column as the
arrays node-postgres sends for `unnest`, with `ON CONFLICT (entry_id) DO
NOTHING`. An evaluation that prices nothing writes nothing.

- A listing trace with a truthy `anchor.goal` whose outcome is `changed` or
  whose skip reason is `within-tolerance`, and whose target is not null,
  gives an incumbent entry. A shadow whose `skipped` is exactly null and whose
  target is not null gives a shadow entry. An absent target is not null, so
  it binds NULL and PostgreSQL refuses it, as for the incumbent.
- Entry ids are the incumbent's `join(":")` and template text: an absent or
  null part joins as empty, while the goal's `${goalId}@${goalVersion}` renders
  `undefined` and `null`. Numbers render as JavaScript's `String`.
- Each column is node-postgres's `arrayString`: NULL for undefined and null,
  every other element quoted with backslash escapes. Forecasts bind
  `JSON.stringify(forecasts ?? {})` into jsonb, which normalizes member order
  and number spelling.
- The derivation throws, and the stream is quarantined, when `listings` is not
  an array, a trace or shadow entry is null, or a trace's `shadow` is present
  but not an array. PostgreSQL's rejections (a NOT NULL column, a fractional
  or out-of-range integer, an unparseable time or number, a negative
  quantity) quarantine the stream on both sides.

The plan is `plan` in `src/lib.rs`; the write runs in `src/postgres.rs`,
checked for its placeholder count and the array types sent as text.

The group's reset is replay-only, as `context.json` declares: an entry is
written once and a replayed evaluation does nothing over it, so a replay in
order converges over the kept rows.

## The forecast grading

`postgres::run_forecast_grading` is one leased pass of the scheduled job
`pricing.forecast-grading` on the shared runner's `postgres::job`. It takes the
incumbent worker's lease `job:pricing.forecast-grading` and claims the job's row
in `platform_scheduled_runners`, so one of the two workers runs it for each
interval. A pass reads the policy `pricing.forecast-ledger` once, lists each goal
version and role priced within twice the longest horizon before today's UTC
midnight, and gives each a transaction of its own:

1. It takes the incumbent's advisory lock on the scope's day.
2. A scope graded under the same rules and checked within the hour is passed
   over. After the hour, one whose input version is unchanged is only marked
   checked.
3. Otherwise it reads the scope's entries, realized sales and stock, builds the
   cohort of each horizon, Forecast Kind and model as `buildForecastCohort` does,
   and grades it as `gradeForecast` does.
4. It replaces the scope's rows of the day in `pricing_forecast_grades`, records
   the rules and inputs, and appends one `pricing.forecast.graded` for each
   grade. A grade whose stream exists is not recorded again.

It differs from the incumbent in these ways:

- The facts and the cache commit together. The incumbent appends each fact by
  itself before the cache moves, and a pass that ends between the two finds its
  facts recorded at the next one. The native pass goes on from that state too.
  If the incumbent records one between the native pass's look and its append, the
  scope rolls back and the next pass grades it.
- The incumbent takes the lock only while it replaces the grades.
- An entry with a forecast that has no text `model`, or a `medianSellDays` that
  is neither a number, null nor absent, fails its scope before it writes anything. The
  incumbent can record a fact for one without a model and then fail on the cache.
  No Forecast Kind writes either. Before cutover, count such entries priced within
  the window.
- A scope that fails ends the pass, as it does for the incumbent, and the worker
  logs the failed job. Scopes run in the same order at each interval, so those
  after it are not graded until it passes. Only the native pass also fails on
  time: a statement has 15 seconds and the pass 60.
- A pass has 60 seconds and starts no scope after 30. The scopes it did not reach
  run at the next interval.

The input version renders the newest sale's time in the session's `TimeZone`. If
the native target role and the incumbent's pool resolve different defaults, each
handover regrades every scope of the day once.

Its Pricing target needs SELECT on `platform_policy_documents`,
`pricing_forecast_ledger_entries`, `pricing_market_listing_inputs`,
`pricing_market_trades` and `pricing_own_sale_observations`; SELECT, INSERT and
DELETE on `pricing_forecast_grades`; SELECT, INSERT and UPDATE on
`pricing_forecast_grading_inputs` and `event_store_streams`; and SELECT and
INSERT on `event_store_events` with its position sequence. Its control role needs
SELECT, INSERT and UPDATE on `platform_scheduled_runners` beside the lease
grants.

Its powers are computed with Pricing's `native-js-math`, as Node does on x86-64 Linux,
to the last bit. Builds before that took them from the C library they were linked
against, so `expectedShare` and `brier` could end in other digits.

- A replay, a recovery or a rebuild of the projection grades nothing, so it changes no
  stored value. The subscription version, the revision and the checkpoint must stay as
  they are.
- A scope is graded again only once its rules or inputs change. A fact that is recorded
  stays, and a grade's values are not part of its stream's name, so a new build
  records nothing twice.

## Differences from the incumbent

Each of these stalls the group without writing, so it needs a handback to
pass; the incumbent applies the fact, or quarantines it when it throws or
PostgreSQL refuses the statement. A throw anywhere in the evaluation still
quarantines it natively, as it would before the incumbent binds anything.

- A payload that is not an object (the incumbent's page read refuses it
  itself).
- An object or array rendered into an entry id (JavaScript gives
  `[object Object]`, the joined elements, or a throw for an object with its
  own `toString` member).
- An object or array as a column element (node-postgres sends an object's
  `JSON.stringify` text in JavaScript's member order and an array as a nested
  literal, which `unnest` flattens).
- A number beyond the double range (`1e400`) in a payload, which does not
  parse.

The repricing engine writes none of these. The census before wiring should
look for them.

## Evidence and cutover

`forecast-ledger-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares every column of the table (times as stored
text), the ledger and quarantine through incumbent and shadow entries, quoting
and JavaScript rendering, repeated and duplicate entries, an evaluation that
prices nothing, handback in both directions, replay-only recovery, an
operator rebuild, the derivation's throws, PostgreSQL rejections with their
retries, and the object and array stalls with their handback.

It also compares the grading with the worker's own scheduled runner over the
same entries, sales and stock: the grades, the facts with their streams, and the
recorded inputs, through a first grade of three scopes, a scope checked within
the hour, unchanged after it, changed by a sale and by stock, changed and refused
dials, facts recorded before the cache moved, and handover both ways. Grade
values are compared to the last digit. The unit tests reproduce the
parity app's recorded cohorts and grades. Before the grading's cutover, time its
version, entries and sales statements on the target against their 15 seconds.

The cutover
needs the runbook's readiness fingerprint and handback rehearsal like any
other group. The group is not required during bootstrap; its readers are the
forecast ledger's own queries in `queries.ts`.

An `evaluatedAt` without a time zone is read in the writing session's
`TimeZone`, on both sides. Before handoff, confirm the native target role and
the incumbent's pool resolve the same `TimeZone` default.
