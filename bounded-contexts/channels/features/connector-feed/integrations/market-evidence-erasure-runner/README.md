# Channels seller market evidence erasure runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of
`channel-seller-market-evidence-erasure`, the host's `evidence-erasure`, on the
shared runner's `run_fenced`, `recover_fenced` and `retry_fenced`. It reads
Identity into Channels as subscription
`channels.channel-seller-market-evidence-erasure` version 1, at revision 1, on
the checkpoint `channel-seller-market-evidence-erasure:identity:v1`.

An account's closure is the one fact it handles. It runs the seven statements
of the incumbent `eraseAccountSellerMarketEvidence`, in its order:

1. ensure the account's row in `channel_tcgplayer_seller_binding_accounts` and
   lock it, as every path that issues, binds or settles for the account does
   first
2. record the closure at the fact's `recordedAt`, keeping an earlier one
3. delete the account's market evidence requests and pseudonyms
4. clear the seller an earlier release left on its order history scans, and
   delete its TCGplayer seller bindings

The account is the one the stream names; the payload is not read. The lock is
held until the group's transaction ends, so a request issued or a seller bound
at the same moment either is erased here or finds the account closed. The
erasure, the ledger row and the checkpoint commit together or not at all.

It appends no event. It is a reaction all the same, so the host attests it as
one and takes the worker's wake decision beside its socket as
`NATIVE_HOST_EVIDENCE_ERASURE_WAKES`, which has nothing to notify.

The plan is `plan` in `src/lib.rs`; the statements run in `src/postgres.rs`.
Its settings are checked against Channels' worker-graph contract and
`context.json`, and its statements against the incumbent's text.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- Each statement is given five seconds. A closure that waits longer than that
  for the account lock is rolled back and retried, where the incumbent waits up
  to its transaction budget. Nothing is erased in part, and the retry erases it.

## Evidence and cutover

`seller-market-evidence-erasure-native-runner-parity.db.test.ts` runs the
example binary against the incumbent's own subscription runner on separate
schemas of one disposable database. It compares every row of the five tables,
the checkpoint, the ledger and the quarantine through:

- a closed account with requests, pseudonyms, bindings and scans on two
  connections, beside an account that stays open
- an account Channels never saw, one already closed, and a repeated closure
- other Identity facts, and a closure on a stream of another kind
- handback in both directions, replay in place and an operator's rebuild
- a closure that waits for a request being issued under the account's lock
- a retry that is still blocked, and a replay that stops on a blocked stream

The rows it removes are personal data a closed account must not keep, and a
missed closure would leave them. Before cutover confirm that the incumbent's
group has no blocked stream. A census into an empty target removes nothing and
shows only that each stored closure is read.

The target role needs SELECT, INSERT and UPDATE on
`channel_tcgplayer_seller_binding_accounts`, SELECT and UPDATE on
`channel_order_history_scans`, and SELECT and DELETE on
`channel_seller_market_evidence_requests`,
`channel_seller_market_evidence_subjects` and
`channel_tcgplayer_seller_bindings`, beside the grants every group needs.
