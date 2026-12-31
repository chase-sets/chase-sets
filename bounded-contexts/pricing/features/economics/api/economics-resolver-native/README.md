# Pricing Economics resolver

`Evidence::resolve` is `createEconomicsRuntime`'s `resolve` of `api/runtime.ts` in
Rust: what a sale of one stock item costs its seller where it is sold, what the stock
cost them, how long their money is tied up and the daily return a price has to beat,
each with its source, its override and the revision of the whole. A page of requests is answered from rows that are read once for all of
them.

The opt-in `native-postgres` feature adds `postgres::resolve`, which reads those
rows from a `Source`: a job's transaction, with Commercial Terms' on the session the
shared runner keeps for that context, or the sessions of the native Pricing API. It
writes nothing.

## Exactness

A revision hashes everything its answer was made from, so each value has to be the
TypeScript's own to the last digit.

- Amounts are whole cents, and the few numbers with a fraction are doubles with the
  TypeScript's order of operations.
- `Math.log` is that of `native-js-math`, which answers as Node 24 does.
- Rows of one time are ordered by `localeCompare`, which is ICU's `en-US` collation
  in Node. The crate pins the version of `icu_collator` it was compared with.
- Hashes are the SHA-256 of canonical JSON whose numbers are written as JavaScript
  writes them.
- Where the TypeScript throws, `Refused` has a fixed code for what was refused. The
  other requests of the page are still answered.

## Differences from the TypeScript

- `Place` says where a seller sells. No provider says what a channel charges, so the
  Economics of a sale there are `provider-unavailable`, as in the TypeScript. A provider
  that `createEconomicsProviderRegistry` is given has to be ported before it is used.
- Setting and clearing overrides is the native Pricing API's.
- `postgres::resolve` refuses a request while Commercial Terms has no row for its
  account (`account-terms`), or while the fee schedule or the account's own agreement
  states a share that is no whole number, or too large for one (`fee-document`). Terms
  that are only late are not unavailable ones: the caller has to ask again later. Other
  accounts are answered, and so is one that is not active, whose terms no record would
  change. Only while Commercial Terms cannot be read at all does the page wait
  (`Error::Source`). `resolveFromRecordedTerms` waits for the same two.
- `postgres::resolve_now` is for a job that has to answer now. An account without a
  row there has no Economics, as in the TypeScript.
- `postgres::resolve_shown` is for a page that shows what is known. An account that
  `postgres::resolve` refuses has no Economics, as in the TypeScript.
- Purchases and sales outside the policy's window, and excluded sales, are not read.
- The policy is read again for every page. The TypeScript may take the one its cache
  still holds.
- `postgres::resolve` takes any time that PostgreSQL can read. One it cannot, such as the
  30th of February, is its error.
- A stored row that cannot be read is refused (`stock`, `history`, `override-history`,
  `checkpoint`). The TypeScript throws there, and its route answers 400 to some of them.

## Evidence and cutover

`cargo test` replays `tests/recorded-economics.ndjson` and pins the ported sources
by length and hash. `economics-resolver-native-parity.test.ts` checks the same lines
against the TypeScript and that together they reach every outcome it lists. It also
compares both over as many generated pages as asked for:

```sh
cargo build --release --locked --example pricing_economics_parity
PRICING_ECONOMICS_PARITY_BINARY=<absolute path of the example> \
PRICING_ECONOMICS_PARITY_PAGES=50000 PRICING_ECONOMICS_PARITY_SEED=1 \
  pnpm vitest run features/economics/api/economics-resolver-native-parity.test.ts
```

`economics-resolver-native-parity.db.test.ts` stores generated pages in one
disposable database, with a row beside them for every condition of every read, and
compares `postgres::resolve` with the incumbent's own readers. It then breaks the
rows, the tables and the Commercial Terms session and checks what each side does.

The target role needs SELECT on `platform_policy_documents`,
`event_subscription_checkpoints`, `pricing_inventory_item_inputs`,
`pricing_inventory_acquisition_lots`, `pricing_market_trades` and
`event_store_events`. The Commercial Terms role needs SELECT on
`commercial_terms_account_pages` and `platform_policy_documents`.
