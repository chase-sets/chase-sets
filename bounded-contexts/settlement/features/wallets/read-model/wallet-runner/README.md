# Settlement wallet projection runner

A native Rust port of Settlement's wallet read model
(`settlement.settlement-wallet-projection`): the pages of wallets, ledger
entries, spend holds, prepaid items and Wallet Adjustments, and the notice an
account gets when an operator's adjustment moves its money or is taken back. The
worker's native host runs it as group `wallets` when
`WORKER_NATIVE_PROJECTION_GROUPS` lists it; nothing does by default, so the
TypeScript incumbent keeps running.

The pass, its recovery and the operator's blocked-stream retry go through the
shared projection runner with the incumbent's subscription, checkpoint key,
lease, batch size and timeouts. Settlement's `context.json` declares no group for
this projection, so the worker runs it as a local group at revision 1 with no
reset and no owned tables, and recovery replays over the rows that are there. The
tests pin the incumbent's handlers, statements and notices, so a TypeScript
change fails here until it is mirrored.

## What it writes

`plan` in `src/lib.rs` turns each of the 25 stored facts into the incumbent's
statements, with every value sent as text, as node-postgres sends it.

1. A ledger entry, an entry that becomes available and a movement of Prepaid
   Balance write or change their own row first. When that changes nothing, the
   fact was applied before and no balance moves, so a replay is safe over the
   kept rows. An entry that becomes available moves its amount from the pending to the
   available balance, or the other way where the fact says that it is a debit.
2. The part of an entry that came from, or went back to, Prepaid Balance moves
   only that balance.
3. A proof credit changes no page. Its receipt is read from the wallet's stream.
4. An adjustment that is posted enqueues one notice for the account's
   notification center and, when the account gave an email address for its
   payouts, one by email. An adjustment that takes another back enqueues none:
   the one it takes back gets the notice, which names both. Both sides write
   these rows to `notification_outbox` in the transaction that moves the
   adjustment's page, and a repeated fact enqueues nothing.
5. The first of two approvals writes who gave it, its reasons and the limits of
   that time. The adjustment stays `requested` and no notice is written.

The shared outbox's rules on age and retention cover these rows whichever runner
wrote them; see `docs/architecture/postgres-retention-sweeps.md`. The operator's
rebuild and a lost recovery marker replay every fact, but an adjustment whose page
is still there does not change again, so its notice is not written again. If the
page was lost, the replay writes the notice's row again: a row already sent stays
sent, and the dispatcher does not send one whose fact is 30 days old or more.

## Differences from the incumbent

Each of these stalls the group without writing, and needs a handback to pass.
The incumbent applies the fact, except where noted.

- A payload that is not an object. The incumbent's page read refuses it itself.
- An array or object bound directly to a column.
- A notice in a currency other than the dollar, the one a wallet has. One whose
  figures are not amounts either is written as the incumbent writes it.
- A notice whose reason code has no label, or whose reversed fact names no later
  adjustment.

A display reference that another adjustment holds quarantines the stream at once.
The incumbent tries again with ten and twelve characters, in a transaction that
PostgreSQL has already aborted, so it quarantines the same stream.

## Readers

Payout checks, the wallet sweeps, liability reconciliation, checkout's balance
credit and the reconciliation dashboards read these tables, not only the wallet
pages. A stalled group or a blocked wallet stream holds those reads back too.

## Evidence and cutover

`wallet-native-runner-parity.db.test.ts` runs the example binary and the
incumbent on separate databases over the same stored facts, with Settlement's
schema applied to both. It compares every page, the outbox rows, the checkpoint,
the ledger and the quarantine over every kind of fact, repeated and late facts,
handback in both directions, a replay after a lost marker, an operator's rebuild,
throws and refusals with their retries, and the stalls with their handback.

Before a cutover, count the stored facts that would stall. A replay over a
history that holds one stops there again and needs the same handback. The cutover
also needs the runbook's readiness fingerprint and handback rehearsal. The group
is not required during bootstrap.

The native target role needs `SELECT`, `INSERT` and `UPDATE` on
`settlement_wallet_pages`, `settlement_ledger_entry_pages`,
`settlement_wallet_spend_holds`, `settlement_wallet_prepaid_items`,
`settlement_wallet_adjustment_pages` and `notification_outbox`, `USAGE` on the
outbox's id sequence, and `SELECT` on `settlement_payout_readiness_pages`.
