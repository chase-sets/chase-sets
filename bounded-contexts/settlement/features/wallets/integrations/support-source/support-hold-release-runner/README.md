# Settlement support hold release projection runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of the
`settlement-support-hold-release-projection` group (target Settlement, revision
1) under the group lease
`projection-group:settlement.settlement-support-hold-release-projection` on the
shared runner's `run_group_fenced`, `recover_group_fenced` and
`retry_group_fenced`, in manifest order:

1. Payments' disputes, fraud warnings and refunds (checkpoint
   `settlement-support-hold-release-projection:payments:v1`, order 14)
2. Settlement's settled coverages, operator releases and wallet entries
   (checkpoint `settlement-support-hold-release-projection:settlement:v2`,
   order 15)
3. Platform Operations' resolutions and released remedies (checkpoint
   `settlement-support-hold-release-projection:platform-operations:v1`, order
   82)

Its settings are checked against Settlement's worker-graph contract and
`context.json`, and its handlers against the text of
`support-hold-release-projection.ts`. The worker's native host names the group
`hold-release`; staging and production list it.

## What ends a hold

The group places no hold. It keeps what a hold waits for, what has happened,
and the releases that follow when the two meet:

| Fact | Row |
| --- | --- |
| A fraud warning, per matching sale | The hold waits for that seller to win a dispute of the order |
| A dispute the seller won, not an inquiry that closed | A fact for each matching sale |
| A refund resolution | The hold waits for the request's refund, for the cancelled order's refund if it cancels the order, and for its coverage to settle |
| A remedy without coverage | The hold also waits for the refund of the remedy, for a request that was resolved |
| A settled coverage | A fact for the request |
| A refund with an id, per order | Which refund the order's wallet debit belongs to |
| A refund debit in the wallet | That the debit is posted |
| An operator's release | Kept beside the version of the hold it was for |

After each of them the holds whose awaited fact has happened are released, for
the earliest such fact known then. A refund counts once its id and its debit are
both known. A release is never taken back or given another reason.

## Order and readers

The facts and the waits may arrive in any order, within a source and between
sources: whichever comes second releases the hold. A remedy adds its wait to
those of its request's resolution, which comes before it on the same stream. So
the group waits for no other group. Its tables are read by Settlement's hold queries and by the sweep
that releases seller funds, `wallet-sweeps-runner`. Until this group has caught
up they see fewer releases, so a sale stays held longer and never becomes
available early. A reset replays every source over the rows that are there. If a
crash emptied them, a hold may be released again for another of its facts.

## Differences from the incumbent

- Recovery is the incumbent's `replay-only` `rebuildProjectionGroup` over all
  three subscriptions, as in `support-hold-runner`.
- An operator's retry names the member by its checkpoint and retries one of
  its blocked streams, as the incumbent's retry on that subscription does.
- A payload that is not an object stalls the member without writing.
- A member bound or rendered as an array or object stalls the member rather
  than send a different text. So do `orderIds` given as a string where they
  are read, since the incumbent searches the text or reads its characters. None
  of the three sources writes one.
- A stall in a later member after an earlier member committed its page leaves
  that page, and the replay-only reset makes this harmless at handback.

## Evidence and cutover

`settlement-support-hold-release-native-runner-parity.db.test.ts` runs the
example binary against the incumbent's group runner on separate schemas of one
disposable database, with each source's facts in its own schema and role. It
compares every column of the four tables, all three checkpoints, the ledger and
quarantine through each way a hold ends, what ends none, pairs completed on
either side of a handback in both directions, a stalled member, facts that are
refused in each member, member retries, a lost marker and a rebuild.

The group is not required during bootstrap. Listing it still needs a census of
stored facts for array or object members and string `orderIds`, which would
stall the native group, and a check that no stream of the live group is blocked.
