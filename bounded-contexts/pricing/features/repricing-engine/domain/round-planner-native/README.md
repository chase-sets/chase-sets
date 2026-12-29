# Pricing repricing round planner

`plan_round` is `planRepricingRound` of `domain/round.ts` in Rust: the next price
of every assigned listing of one product, from the inputs its round captured. It
reads no database, clock or network, and it writes nothing. `api/evaluation-jobs-runner`
and `api/dry-run-jobs-runner` call it, in lanes that no environment lists yet, so the
TypeScript worker still plans every round.

It covers what a round's price depends on:

- the rule of its policy that a listing matches
- the anchors: the market estimate, the last sold price, competing asks and the five
  Pricing Goals (`fixed-percentile`, `target-horizon`, `profit-per-day`,
  `hold-value` and `cash-target`)
- one Portfolio Plan for each policy, currency, goal and set of parameters
- the offset, rounding, move limit, floor, ceiling and tolerance, and the
  guardrails between them (`hopeless-forecast-hold`, `market-evidence-floor` and
  `shipping-threshold-snap`)

`reads_demand_curve` and `requires_goal_economics` say what a round has to read
before it is planned. `forecasts` is `withForecasts` of the Forecast Ledger: the sell
times (`curve`, `buyer-choice` and `condition-rate`) that a round records beside a
price a goal chose.

`preview` is `portfolio/preview.ts`: what a seller's portfolio would list for with
every listing priced at one horizon, and under `profit-per-day` at other Daily Return
Hurdles. It prices nothing and no round runs it. It leaves out the fitted curve
itself, of which its reader uses the knee only.

## Exactness

The answer has to be the TypeScript's own, because a cent decides whether a price
moves and a Portfolio Plan's id hashes everything the plan read.

- Amounts are whole cents in an `i128`. One that does not fit is refused.
- Every other number is a double, with the TypeScript's order of operations and
  JavaScript's rounding and comparisons.
- `Math.exp` and `**` are those of `native-js-math`, which answers as Node 24 on
  x86-64 Linux does. On Windows Node itself answers a few `**` in 10,000 with
  another last bit.
- Plan ids are the SHA-256 of canonical JSON whose numbers are written as
  JavaScript writes them. The whole solver policy is part of it, with the members a
  plan does not use.
- Where the TypeScript throws, `Refusal::Thrown` has its message.

`js` and `time` are the shared projection runner's own files, compiled in by path.
They read no database, and a crate that depends on the runner has to be registered
as a PostgreSQL client.

## Differences from the TypeScript

- An unknown anchor, condition, rounding, terminal, supply status or curve point
  member is refused when the round is read. `round-inputs-native` looks for one before
  that and leaves out only the policies it concerns.
- A time or a curve price in a form Pricing does not store is refused as
  `Refusal::Unread`. The TypeScript asks `Date.parse` or `Number`.
- `percentOfEstimate: null` is refused like a missing one, and a shipping threshold
  of 0 counts as a threshold. Policies allow neither.
- A round's plans are part of the answer. `planRepricingRound` keeps only their
  effect.

These stay in TypeScript: shadow goals, of which none is registered, and the check of
exact evidence in `domain/evaluation-evidence.ts`. `Evaluation::trace` is
`traceFromEvaluation`, which the job that applies the plan stores.

## Evidence

`cargo test` replays `tests/recorded-rounds.ndjson`, the pinned app's goal and
portfolio oracles, and pins the ported sources by length and hash. The recorded
rounds are generated rounds cut down to what each outcome takes. The Vitest file
`domain/repricing-round-native-parity.test.ts` checks the same lines against the
TypeScript and that together they reach every outcome it lists. After an intended
change, run it with `-u` and read the difference before the pins move.

The same file compares both planners, both forecasts and both previews over as many generated
rounds as asked for:

```sh
cargo build --release --locked --example pricing_repricing_round_parity
PRICING_REPRICING_ROUND_PARITY_BINARY=<absolute path of the example> \
PRICING_REPRICING_ROUND_PARITY_ROUNDS=200000 PRICING_REPRICING_ROUND_PARITY_SEED=1 \
  pnpm vitest run features/repricing-engine/domain/repricing-round-native-parity.test.ts
```

A round that differs is named by its seed, and that seed with one round replays it.
