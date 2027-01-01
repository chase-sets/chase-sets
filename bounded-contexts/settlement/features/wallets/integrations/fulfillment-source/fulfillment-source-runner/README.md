# Settlement fulfillment source projection runner

The opt-in `native-postgres` feature runs one leased pass of
`settlement-fulfillment-source-projection` (source Fulfillment, target Settlement,
subscription `settlement.fulfillment-source-projection` version 2, revision 1,
checkpoint `settlement-fulfillment-source-projection:fulfillment:v2`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Settlement's worker-graph contract and `context.json`, and its
rules against the incumbent's text. This crate has no worker selection, grant,
readiness, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger and
quarantine. Each fact runs the statements of the incumbent's
`buildSettlementFulfillmentSourceProjectionHandlers` over
`settlement_order_fulfillment_sources` and `settlement_marketplace_label_postage`.
Two of them also move the seller's money:

- `fulfillment.shipment.label-attached` records the label once, as
  `recordLabelAttached` does, and debits its postage from the seller's wallet. A
  label from before the activation, without an amount, without a provider id, with
  an invalid amount or in another currency than the wallet moves no money and
  keeps the reason. A second fact that disagrees with the recorded label only
  marks it for an operator.
- `fulfillment.shipment.label-refund-status-recorded` keeps the refund's status,
  as `recordLabelRefundStatus` does, and credits the postage back once it is
  `refunded`. The credit is linked to the label, so a repeat posts nothing.

A label's void changes nothing on either side.

`src/wallet.rs` folds the seller's whole wallet stream for each label that can
still move money, and takes the `OpenWallet` and `PostLedgerEntry` branches a
posting reaches: the entry, and the `negative-balance-entered` or
`negative-balance-recovered` it causes. A wallet nobody opened is opened by an
append of its own, as the incumbent's two commands do. An entry's id is a digest of
the shipment and the provider's label id, so the wallet refuses a second posting
even when the label's row is gone.

One posting brings more: a refund debit that completes the refund of an order's sale first
clears what is still pending of that sale, its credits and then the refunds against them. The
wallet's standing is then decided once, by the balance after the whole append.

A refund debit can be pending with its sale. It is never made available by itself: when a
pending sale or rebate credit becomes available, every pending sale and rebate credit of that
order and payment does, and the pending refund debits with them, in one append. An
availability fact says `"direction": "debit"` where it takes its amount from the available
balance, and one that says nothing is of a credit. An amount with a sign of its own stops the
wallet.

A refund of a part is pending as far as the sale's own pending money covers it, less what is
pending against that money already. Only the rest comes from the available balance, and only the
rest can be refused or change the wallet's standing. Where there are both, they are two entries
of one append: the pending one is named like the refund with `_pending` after it, and the rest
keeps the refund's name.

Money a seller added by card is kept apart from what they earned, in a lot for each
funding. `src/wallet/prepaid.rs` has its rules for every native group and job that
moves a wallet:

- A label's debit takes it first, from the oldest lot on, and the rest from available
  balance. It leaves what a hold or a refund to the card has set aside.
- Money that was just added can have to wait before it is spent
  ([the limits](../../../../../../payments/features/wallet-funding/domain/native-account-limits/README.md)).
  No new hold takes it. A debit for something already done takes what waits after the
  available balance that no other hold set aside, and only then goes below zero.
- A purchase first spends what its own hold set aside, as it was set aside. Payments and
  Identity are asked when money can be spent only for an amount that no hold covers, and
  only about lots with money left. While one of them cannot say, all added money waits,
  and a line on stderr says which did not answer. Nobody is asked while an earlier fact
  of the page holds Settlement's append lock: the page's facts are then applied again, each in
  a transaction of its own.
- A label's credit gives each lot back what the label took from it.
- A lost card dispute closes its lot to new spending. The next command on that wallet
  that finds nothing set aside in the lot takes the disputed amount back in its own
  append: from that lot, then from the open ones, then from available balance. The
  dispute's fee is a debit of available balance.
- A refund to the card takes its money from its lot once it is paid. One that fails
  after that puts the money back.

`src/wallet/refund.rs` has what Payments' wallet funding job asks of a wallet for such a refund:
to set its money aside, take it, free it or give it back, each once however often it is asked.
`src/wallet/outside.rs` takes refunds that somebody made at Stripe off a lot, and ends the refund that was held for them
in the same commit. An operator asks for that through the native API.

`src/wallet/payout.rs` decides what a payout takes: what is sent and then its fee, both or neither, and only from
available balance that no active hold reserves. The native API stores that with the payout.

`src/wallet/shown.rs` tells an account and an operator what became of that money, lot by lot, for the
[native API](../../../../payouts/api/settlement-api/README.md). It moves none.

`SETTLEMENT_PREPAID_BALANCE_ENABLED` decides whether such money can be added, refunded
or disputed. Neither side reads it for the rules above.

An append commits with the label's row, the fact's ledger row and the checkpoint.
Its ledger row records no output position, because the incumbent registers a
projection and not a reaction. The commit wake is sent only when the host names
Settlement.

## Grants

- Fulfillment source: SELECT on the event store and its position sequence.
- Payments: SELECT on `platform_policy_documents` and
  `payments_wallet_funding_creation_reservations`.
- Identity: SELECT on `event_store_events`.
- Settlement target: SELECT, INSERT and UPDATE on
  `settlement_order_fulfillment_sources` and `settlement_marketplace_label_postage`;
  SELECT on `settlement_marketplace_label_postage_activation`; SELECT and INSERT on
  `event_store_events`; SELECT, INSERT and UPDATE on `event_store_streams`; USAGE on
  `event_store_events_global_position_seq`; and the group's lease, checkpoint,
  ledger, cascade progress, quarantine, generation, revision and marker tables.

## Differences from the incumbent

Each of these stalls the group at its fact, so it needs a handback to pass:

- a payload that is not an object, which the incumbent's page read refuses itself
- an array or object where the incumbent binds or renders a scalar
- a posting's time outside the ISO forms `toISOString` writes, where the incumbent
  gives it to `Date.parse`
- a member of a stored wallet fact in a shape Settlement never writes, such as an
  amount of added funds without its two decimals or a second credit of one funding
- a missing or different activation row. The incumbent's worker refuses to start
  without it, and here only this group stops.

Fulfillment and Settlement write none of the first four.

One race ends better here. When another command moves the wallet's stream between
the read and the append, this runner rolls the page back and decides the fact again
in the same pass, up to the shared runner's limit.

The incumbent starts a wallet command from the stream's aggregate snapshot where it has
one, and stores one with its next command once the stream is a hundred events past the
last. The native groups and jobs that move a wallet always read the whole stream and
store none. A snapshot is a cache: the incumbent goes on from the last one, whoever
wrote the events after it.

A staging proof credit's receipt in a wallet's history is not checked here. The
incumbent validates it on every fold, so a receipt that no longer matches its
constants would quarantine that seller's labels there while this runner posts them.
Settlement validates a receipt before it stores one, and only staging has them. Hand
this group back before changing those constants.

These throws quarantine the shipment on both sides and matter to an operator: a
label whose shipment has no row, a refund for a label nobody recorded, a refund
without its time, a refund status that contradicts the recorded one, and a refund
that Settlement cannot match to its own entry. A label in another currency than its
seller's wallet is not one of them: it is refused and marked for review. A label in
the currency of a wallet that does not hold US dollars is one, and Settlement opens no
such wallet.

## Replay

The group's reset is replay-only, as `context.json` declares. A replay re-applies
every shipment fact over the kept rows and posts nothing again.

Both owned tables are UNLOGGED, so a server crash empties them. A replay then
rebuilds the shipments and labels, finds the labels' entries in the wallets and links
them without posting. Until that replay, a label of a lost shipment and a refund of a
lost label are quarantined.

## Evidence and cutover

`fulfillment-source-native-runner-parity.db.test.ts` runs the crate's example binary
against the incumbent's own subscription on separate schemas of one disposable
database. It compares every column of both owned tables, the wallets' appended
events, stream heads, ledger, quarantine and the row count of every table through:

- labels debited, refunded, skipped, refused and told again
- added funds spent, given back and taken back for lost disputes
- handback in both directions with increasing fencing tokens
- a replay with the labels kept and with the labels lost, and an operator's rebuild
- a wallet that moves under its posting, and a failure after the appends
- the stalls above, the throws and their retries
- a replay with blocked streams

The worker inserts the activation row when it starts. That insert has to move to a
migration or the bootstrap before the TypeScript worker is removed.

Cutover still needs the runbook's readiness fingerprint and handback rehearsal, a
census of stored shipment facts and wallet events for the stalling shapes above, and
a check that the activation row is there, that no stream is blocked and that the
group's generation is `active`.
