# Settlement payment source projection runner

The opt-in `native-postgres` feature runs one leased pass of
`settlement-payment-input-projection` (source Payments, target Settlement,
subscription `settlement.payment-input-projection` version 3, revision 1,
checkpoint `settlement-payment-input-projection:payments:v3`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Settlement's worker-graph contract and `context.json`, and its
rules against the incumbent's text. This crate has no worker selection, grant,
readiness, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger and
quarantine. Each fact runs the statements of the incumbent's
`buildSettlementPaymentInputProjectionHandlers` over its four owned tables, and a
new payment also records its orders' trust signals and refreshes its sellers'
countable reviews. Some facts move money:

- A capture spends the wallet credit the buyer held, credits each seller their
  proceeds and their shipping, credits the authenticity fee to the platform, and
  records each order's contribution to the protection reserve. Of the money the buyer
  added by card it spends what the hold set aside, and what it needs past the hold
  comes from added funds nothing set aside, then from available balance and then from
  added funds that [have to wait](../../fulfillment-source/fulfillment-source-runner/README.md).
  Payments is asked about them on the pass's own session there, so a table locked for
  longer than that read may take also holds up the capture, which the next pass posts. The
  payment is captured, so its debit is recorded whatever is left: what a hold that
  ended no longer covers is a negative balance of the buyer.
- A failure or a cancellation releases the buyer's held credit, each lot of added
  funds included.
- A refund debits its sellers. One with an authorization is paid as it says: the
  sellers' part from their wallets and the platform's from its reservation in the
  protection reserve. The sellers' part is at most what the same refund without an
  authorization would debit them, shared the same way, and the row keeps the cents that
  were posted. One whose evidence disagrees with its authorization, or whose sellers'
  part no refunded order can take, moves nothing and is kept as `quarantined` with its
  reason, for an operator.
- A debit that brings an order's refunds up to everything the seller was credited for it
  first clears what is still pending of those credits and refunds, in the same append. So a
  whole refund is paid from its own sale. Only the balance after the append decides
  whether the wallet owes money.
- The reservation is read from the reserve's own events, and from the coverage's row only
  when those neither reserve nor refuse it. A refund whose coverage has neither yet waits
  for up to 15 minutes from when the refund was recorded, and the group's later facts wait
  behind it. Each pass rolls the refund back and asks again, so a restart does not begin
  the 15 minutes anew. After them the refund is decided without a reservation.
- A refund that names a part of it as wallet balance credits that part to the buyer,
  once for each refund, and gives each lot of added funds back what the capture took.
  The sellers' part is still worked out from the whole refund.
- A dispute debits its sellers, and a dispute that is won credits each what the events of
  their wallet say it took, whatever amount the last report names. An inquiry, which is a
  bank's question before a dispute, moves nothing. When it closes in the sellers' favour,
  each gets back what was taken for it, and nothing when none was or when the debit is of
  a later time than the report. The same goes for a dispute whose report says that nothing
  was withdrawn for it (`fundsWithdrawn: false`), however it ends. Any other report of a
  dispute debits.

`src/liability.rs` decides a refund's allocation. The wallet comes from the label
postage runner and the reserve's settlement from the coverage command runner, so
each rule has one native copy. That includes how a wallet takes back a lost card
dispute, which any of these postings can do in its own append. A wallet nobody opened
is opened by an append of its own before a posting or a capture. A release and the
return of a refund's wallet part do not open one.

The appends commit with the fact's rows, its ledger row and the checkpoint. Its
ledger row records no output position, because the incumbent registers a projection
and not a reaction. The commit wakes are sent only when the host names Settlement.

## Grants

- Payments source: SELECT on the event store and its position sequence, on
  `platform_policy_documents` and on `payments_wallet_funding_creation_reservations`.
- Identity: SELECT on `event_store_events`.
- Settlement target: SELECT, INSERT and UPDATE on `settlement_payment_sources`,
  `settlement_refund_sources`, `settlement_protection_reserve_facts`,
  `settlement_refund_liability_allocations`, `settlement_order_trust_signal_sources`
  and `settlement_account_risk_sources`; SELECT on `settlement_account_review_sources`,
  `settlement_protection_coverage` and `settlement_protection_coverage_rejections`;
  SELECT and INSERT on `event_store_events`;
  SELECT, INSERT and UPDATE on `event_store_streams`; USAGE on
  `event_store_events_global_position_seq`; and the group's lease, checkpoint,
  ledger, cascade progress, quarantine, generation, revision and marker tables.

## Differences from the incumbent

Each of these stalls the group at its fact, so it needs a handback to pass:

- a payload that is not an object, which the incumbent's page read refuses itself
- a `paymentId` or an account id that is not text where one is needed
- an array or object where the incumbent binds a scalar
- order amounts or caps that are not a list
- a missing time on a fact that posts or releases money. A capture without its time that
  credits a seller is refused by both sides instead.
- a time outside the ISO forms `toISOString` writes, where the incumbent gives it to
  `Date.parse`
- a member of a stored wallet or reserve fact in a shape Settlement never writes

Payments and Settlement write none of them.

One race ends better here. When another command moves a wallet's or the reserve's
stream between the read and the append, this runner rolls the page back and decides
the fact again in the same pass, up to the shared runner's limit.

A staging proof credit's receipt in a wallet's history is not checked here, as the
label postage runner's README says.

## What an operator sees

These throws quarantine the payment on both sides, and roll back everything the fact
wrote or appended:

- payouts that do not add up, fee lines that do not give the fee, or an amount that is
  not text
- a posting in another currency than US dollars. A fact that posts nothing is not
  refused for its currency.
- an order's contribution that is already recorded with other evidence
- a release from a wallet nobody opened
- a refund with a wallet part that has no refund id, that was returned before with
  another amount, whose payment applied no balance, or that would bring a payment's
  refunds above the balance it applied
- a reservation the protection reserve does not know
- a value a column cannot hold, such as a payment without its buyer

The next three behave the same on both sides:

- A payment told twice with different payouts keeps the later ones, and a refund that
  names no payouts reads them from that row. A replay over the kept rows then shares
  the refund by the later payouts, and can post a debit to a seller the first pass did
  not debit.
- An entry's id includes the version of its fact. A second `payment-refunded` for the
  same authorized refund therefore debits the seller again, while the reserve settles
  that refund only once.
- A refund that is kept as `quarantined` still reverses its orders' contributions to
  the protection reserve.

## Replay

The group's reset is replay-only, as `context.json` declares. A replay re-applies
every payment and refund fact over the kept rows and, apart from the first case above,
posts nothing again. The rows end with the values they had, except that the
`revision` of a seller's risk row goes up.

Most of these tables are UNLOGGED, so a server crash empties them. A replay rebuilds
them, finds each entry in its wallet and posts nothing.

## Evidence and cutover

`payment-source-native-runner-parity.db.test.ts` runs the crate's example binary
against the incumbent's own subscription on separate schemas of one disposable
database. It compares every column of the owned and shared tables, the appended wallet
and reserve events, stream heads, ledger, quarantine and the row count of every table
through:

- captures, refunds, disputes, failures and cancellations
- inquiries that close or become a dispute, with and without an earlier debit
- disputes whose reports name different amounts, and an inquiry told of after its dispute
- added funds spent, released and taken back for a lost dispute
- a capture after its hold ended and its balance was spent, and refunds that return
  applied balance
- refunds that are taken from pending money, from available money or from both
- refunds paid as they were authorized, and each reason one is quarantined
- refunds of a whole sale, at once and in parts, that take its pending money, with
  wallets that owe for something else, one a cent short of the sale, and ones whose
  earlier part is still pending
- a refund that waits for its coverage until that is reserved, is refused or the 15
  minutes are over
- handback in both directions with increasing fencing tokens, and the commit wakes
- a replay with the rows kept and with the rows lost, and an operator's rebuild
- a wallet that moves under its posting, and a failure after the appends
- the stalls above, the throws and their retries
- a replay with blocked streams

Cutover still needs the runbook's readiness fingerprint and handback rehearsal, a
census of stored payment and refund facts and of wallet and reserve events for the
stalling shapes above, and a check that no stream is blocked and that the group's
generation is `active`. The census has no protection coverage rows unless the
projection that owns them is named before this group, so without it a refund the
platform pays for is kept there as `quarantined`, or stops the census when it is less
than 15 minutes old.
