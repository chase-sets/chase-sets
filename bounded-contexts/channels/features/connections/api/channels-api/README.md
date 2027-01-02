# Channels API

Fifteen reads and twenty-five changes of a seller's sales channels under `/api/channels`, for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript routes
stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `channels`. `channels:writes` in
`PLATFORM_API_NATIVE_EXCEPT` leaves the changes to them. Both read and write the same tables and events under
the same locks, so requests may be split between them. Nothing here asks a channel for anything but this: once a
connection to eBay has ended, eBay is asked to end what its seller allowed. A seller's credential is read for that,
and before such a connection sells again.

| Route | Handler |
| --- | --- |
| `GET /connections` | `connections.rs` |
| `GET /connections/providers` | `connections.rs` |
| `GET /connections/{id}` | `connections.rs` |
| `GET /connections/{connectionId}/attention` | `attention.rs` |
| `GET /connections/{connectionId}/drift` | `drift.rs` |
| `GET /connections/{connectionId}/listing-differences` | `differences.rs`, and `ebay.rs` for eBay |
| `GET /connections/sync/holds` | `holds.rs` |
| `GET /connections/{connectionId}/outbound-operations` | `operations.rs` |
| `GET /connections/{connectionId}/automatic-sales` | `sales.rs` |
| `GET /connections/{id}/market-coverage` | `coverage.rs` |
| `GET /connections/{connectionId}/manual-sync` | `manual/panel.rs` and `inbound.rs` |
| `GET /order-history` | `history.rs` |
| `GET /publication` | `publication.rs` |
| `GET /publication/{connectionId}` | `publication.rs` |
| `GET /sale-earnings` | `earnings.rs` |
| `POST /connections` | `connections.rs` and `closing.rs` |
| `POST /connections/{id}/activate` | `connections.rs`, `closing.rs`, and `connections/ebay.rs` for eBay |
| `POST /connections/{id}/disconnect` | `connections/ending.rs`, `closing.rs`, `inbound.rs`, and `connections/revoking.rs` for eBay |
| `POST /connections/{id}/pause` | `connections.rs` and `closing.rs` |
| `POST /connections/{id}/resume` | `connections.rs`, `closing.rs`, and `connections/ebay.rs` for eBay |
| `POST /connections/{connectionId}/attention/resolve` | `attention/resolve.rs` |
| `POST /connections/{connectionId}/drift/{channelListingId}/accept` | `answers.rs` |
| `POST /connections/{connectionId}/drift/{channelListingId}/repush` | `answers.rs` |
| `POST /connections/{connectionId}/listing-differences` | `answers.rs`, and `answers/ebay.rs` for eBay |
| `POST /connections/{connectionId}/manual-sync/resume-listings` | `manual/panel.rs` and `manual/listings.rs` |
| `POST /connections/{connectionId}/manual-sync/ingest` | `manual/ingest.rs`, `manual/sheet.rs` and `manual/snapshot.rs` |
| `POST /connections/{connectionId}/manual-sync/compose` | `manual/compose.rs` and `manual/composition.rs` |
| `POST /connections/{connectionId}/manual-sync/runs/{runId}/retry-clamp` | `manual/download.rs` |
| `POST /connections/{connectionId}/manual-sync/runs/{runId}/download` | `manual/download.rs` and `manual/step.rs` |
| `POST /connections/{connectionId}/manual-sync/runs/{runId}/upload-attempt` | `manual/attempt.rs` and `manual/step.rs` |
| `POST /connections/{connectionId}/manual-sync/runs/{runId}/release` | `manual/end.rs` and `manual/listings.rs` |
| `POST /connections/{connectionId}/manual-sync/runs/{runId}/validation-cancelled` | `manual/end.rs` and `manual/listings.rs` |
| `POST /connections/{connectionId}/manual-sync/runs/{runId}/verify` | `manual/end.rs` and `manual/verify.rs` |
| `POST /order-history` | `history/upload.rs` and `history/file.rs` |
| `POST /connections/{connectionId}/automatic-sales` | `sale_changes.rs` |
| `POST /connections/{connectionId}/orders-to-check` | `sale_changes.rs` |
| `PUT /publication/{connectionId}/settings` | `configuration.rs` |
| `PUT /publication/{connectionId}/shipped-message` | `configuration.rs` |
| `POST /publication/{connectionId}/mappings/{dimension}/{sourceKey}/decision` | `configuration.rs` |
| `PUT /sale-earnings/stamp-cost` | `earnings/stamp.rs` |

The host relays every other request under `/api/channels`. `LEFT` in `incumbent_tests.rs` names the
context's reads among them, but for how a connector is paired, which is a mount of its own and told of
[below](#pairing-the-sellers-extension). These are the reasons:

1. One connection to eBay tells how the TypeScript API is configured.
2. The setup, listing labels, listing matches, listing stock and new listings of an eBay connection use its
   credential, and `/ebay/consent` is part of signing in.
3. The count for staff reads the table that keeps the credentials.
4. The cards that may have sold on eBay stay beside the answer to them, which is a change.

Every other change stays there too. Of eBay's these are answered here: the answer to a difference, and a connection
that pauses, begins to sell, sells again or ends. The last three, and the channels there are to connect, are handed on
by their routes until `NATIVE_EBAY_ENVIRONMENT` is [set](#the-settings-of-ebay). Whoever may not connect a channel is
told of none either way.

A read the TypeScript gains fails that test until it is added here or there. What the seller's extension takes, reports
and sends, and what channels send, have prefixes of their own and stay with the TypeScript API.

The [seller desk](../../../../../marketplace/features/seller-desk/api/seller-desk-api/README.md) of
Marketplace asks `attention.rs` for all connections of an account that wait for something, with the
answer that the route of one connection gives.

## What agents read

At `/mcp`, `agents.rs` answers `channels.get-sale-earnings` with what `GET /api/channels/sale-earnings` finds, and says
whose it is. The [host](../../../../../../deployables/platform-api/native/README.md#what-agents-find) decides who
may call it, and answers it only while that route is native. It needs `orders.view`, `inventory.view` and `payouts.view`.
The route also needs `channels.view`, for which there is no scope an agent could be granted; the tool does not ask for it.

## Who may read and change what

1. Every read needs `channels.view` and tells only of the session's account. Another account's connection
   is not found.
2. `automatic-sales` needs `orders.view` too, `order-history` needs `orders.view` and `listings.view`, and
   `market-coverage` needs `inventory.view`. `sale-earnings` needs `orders.view`, `inventory.view` and
   `payouts.view`, because costs and fees together show a seller's margins. As in the TypeScript API, the handler asks for these, so a
   caller without one is refused after the wait for what it named.
3. Every change needs `channels.manage`. The two of sales need `orders.view` and `orders.manage` too, and
   what a stamp costs needs what `sale-earnings` does. An uploaded history needs `orders.view`,
   `orders.manage` and `listings.view`. A connection of another account is not found, and
   neither is one to another channel than TCGplayer where the change is of its sales or its message.
4. Where a credential is kept is no part of any answer. A connection is told without it.

What somebody changed on eBay itself, and the listings that ended there, are read from what the last looks at
each listing found, and an answer is to that look. Nothing here looks at eBay, and what was found before is told
whether or not the workers still look.

One connection is told from its events, because a caller may ask right after a change. Every other read is
of the pages the projections write. The shapes of those events are `connection-runner`'s and are not
written twice. How health is stored is `connection-health-runner`'s.

What a sale earned is worked out from what the channels told and what Fulfillment, Inventory, Ordering and
Settlement keep of the same sale: its labels, its cost, and what was sold on Chase Sets itself. Each is
read by the statements of the context that owns it, which `incumbent_tests.rs` compares with its source.

## What a change does

1. Settings, the message for a shipped order and the decision on a mapping are events of
   `channels.channel-publication-configuration-{connectionId}`. The caller names the version they have seen,
   and any other is 409 `stream-version-conflict`. What is said again as it is stores nothing and is
   `unchanged`. A decision the mapping's state does not allow is 200 with `refused` and its code. The whole
   history is read first, and one that holds an event nobody can read is 500 and stays as it is.
2. Turning automatic sales on fixes from when they count: now, or the time of the newest live export where
   that is later and known. It is one transaction under the advisory lock that whatever settles the
   connection's history takes. Sales already read since then are marked to be read once more, and the
   orders that wait to ship are listed again from the start. Turning them on again keeps the time.
3. An answer for an order closes what is open of it, under the lock of the connection's row in
   `channel_order_consumer`. An order that is being worked on is 409 `order-busy`. `record` closes only what
   was sold while stock was read, and lets the workers record it.
4. What a stamp costs is an event of `channels.stamp-cost-{accountId}`, stored only where the figure differs.
5. An answer to a difference is one transaction: the event of
   `channels.channel-drift-decision-{connectionId}-{channelListingId}`, the row of `channel_drift_decisions`
   that says the same, and the name the caller gave it. The same name with the same answer is answered as before
   and stores nothing twice; with another answer it is 409 `operation-reused`. The caller names how many
   answers they have seen, and what the channel showed and Chase Sets wanted. An answer to anything else is 409
   `stale-decision`, `stale-fingerprints` or `ineligible`.
6. To keep a difference stores that the seller accepts it. To restore a listing queues what Chase Sets wants
   once more in `channel_outbound_operations`, in the same transaction and under the lock of the listing's lane.
   Where something is still on its way to the channel, nothing is stored and the answer is 503 `unavailable`.
   The workers and the seller's connector send what is queued.
7. `listing-differences` takes up to a page of keys. Each is answered in a transaction of its own, so one that has
   moved on keeps no other from being settled, and the answer counts both.
8. For eBay an answer is kept with the look it is for, and says `sending` where something was queued. A listing
   that ended there can only be marked as seen. What is to be sent is queued before the answer is kept, each in
   a transaction of its own. The same answer again finds what was queued and queues nothing twice.
9. A file of past orders adds those nobody has told of: neither an earlier file, nor a connector, nor a sale that
   was read. It is one transaction under the lock of the account's row in `channel_tcgplayer_seller_binding_accounts`,
   which an account that closes takes too, and is 409 `attempt-conflict` after that. The caller names an upload
   by a random UUID in `Idempotency-Key`. The same name with the same orders is answered as before, and with
   others it is 409 too. No stock changes, and nothing is an event.
10. Marketplace puts a listing on sale by a grant that rests on the connection. Before a connection changes, the
    grants of its configuration epoch end: `closing.rs` stores that the epoch is closing, has Marketplace record
    that it takes none of it any more, and keeps the receipt. The event and the next epoch are then one
    transaction. Where Marketplace cannot be asked, the answer is 409 `connection-change-pending`, no event is
    stored, and the same change asked for again goes on with the closing, at either host. A change that comes
    too late, because another one was stored after it had looked, closes nothing.
11. A connection ends with all it had, in one transaction: the pairing of the seller's extension is closed, what the
    extension told of the market and which seller it saw are deleted, and the event is stored. The withdrawal of
    what was told is queued in `channel_seller_market_evidence_pending_withdrawals` by its pseudonym alone. The grant
    of the pairing is revoked in Auth first, once Marketplace has recorded that it takes none of the epoch, and with
    no transaction open here. A host that stops between the two leaves a pairing without a grant, and the same
    request asked again ends both. One that ended before is told as it is and stores no event of its own, but loses a
    pairing it still has. The receipt names the event of the connection and not that of the pairing. One to eBay also
    gives up its credential, what was read of its orders and its listings there, and its seller's binding, which the
    next connection of the same seller takes up again. `channels_ebay_disconnect_records` keeps that it ended and that
    eBay did not confirm it. After the transaction eBay is asked once to end what the seller allowed. That takes at
    most 20 seconds, in which nobody can sign in as this seller, and it is finished even if the caller leaves. Where
    the seller has signed in again before it begins, or no usable token is left, eBay is not asked. The answer is the
    same whatever came of it, and the log says why it was not asked or not accepted.
12. A connection is made for TCGplayer alone, and one to eBay by signing in there. It is to the channel's own
    environment that belongs to `DEPLOYMENT_ENVIRONMENT`, and is told with 201. An account that has closed gets
    none.
13. A connection that is made, begins to sell, is paused, sells again or ends is an event of `channels.connection-{id}`, and the answer
    tells the connection as it is after it, with the receipt of that event. One that is paused already stores
    nothing. One that never sold can be neither paused nor sell again, which is 409 `invalid-transition`, and one
    that ended can only be ended again: the rest is 409 `connection-disconnected`.
14. One begins to sell from up to 200 storage locations that the seller names, each of them theirs and in use, and
    the event keeps the version of each. One sells again only while none of them has changed since. For both the
    policy for imports to TCGplayer has to be readable. The rest is 409 and says which. One to eBay begins to sell by
    saving its setup, so this route answers 409 for it. It sells again only where sellers sign in at its environment
    here, its credential is current and can be opened, and its setup is chosen. eBay is not asked.
15. An answer to what waits for the seller is two transactions. The first judges the connection's health by the
    policy in force, as every look at it does, and stores what that changes. The second stores the answer, and
    only while the reason is as it was: otherwise it is 409 `stale`. A reason that was answered already is
    `inert`. That something has mended itself only the workers say.
16. A file of TCGplayer's that the seller sends is kept as a snapshot of the list it is of, live or staged. One
    transaction under the lock of that list numbers it, stores its rows a megabyte at a time, and locks the stream
    of the connection last, so that nothing is kept of one that ended meanwhile. The first staged file of a
    connection says which columns every later one has. A file that is no such list is 200 with `refused` and its
    reason, and nothing of it is kept. No event tells of a file, and nothing is asked of TCGplayer.
17. What a seller says of their own upload is an event of `channels.tcgplayer-sync-run-{runId}`. It is taken once,
    of a run that was downloaded by hand, at the revision the caller names and until its lease ends. The run is
    then awaiting verification. The event and what the projection makes of it are one transaction.
18. A run ends once, at the revision the caller names. One that was downloaded and not uploaded is released, or
    its file was refused by TCGplayer, and one that was uploaded is verified. One transaction stores the event of
    the run, settles each change it was made of in `channel_outbound_operations`, tells the listing's link what
    came of it, and keeps the receipt in `channel_outbound_reservation_settlements`. It is the code by which the
    workers end a run whose claim ran out, `outbound-operations-runner`.
19. A run is `applied` where the staged file the seller sent after the import has every card the run changed, with
    the quantity and the price it was to have, and TCGplayer's own summary names the same file and as many
    products. Otherwise it is `application-unknown`. A file that is not staged, not of this connection or not
    whole is 409 `staged-basis-unavailable`.
20. What a run held paused goes back on sale once it has ended, by `inbound-clamp-releaser`, each listing in a
    transaction on Marketplace. What Marketplace cannot do then stays on record in
    `channels_manual_sync_clamp_status`, and the seller can ask for it again. It never changes the answer.
21. What a seller asks to put back on sale is every listing that an ended run of the connection still holds. The
    answer is the panel as it is after that, whether or not all of them could be put back.
22. A sync by hand tells whether sales on TCGplayer reach Chase Sets by themselves. They do while the seller's
    extension is paired and the grant it was given in Auth is good. Asking is not only a read: a pairing whose
    code ran out, whose grant ended or whose connection does ends then, by the code that ends one with its
    connection, `ebay-client`. The grant is revoked in Auth first, and then one transaction under the lock of the
    connection's stream closes the pairing, stores its event and moves its liveness on. A host that stops
    between the two leaves a pairing without a grant, and who asks next closes it. `channels:writes` does not
    leave this to the TypeScript API, because the panel is a `GET`.
23. The file of a composed run is given once, at the revision the caller names, and the run is then `claimed`. The
    answer's `x-channel-sync-run-revision` is the revision after it. The file has a row for each card that changes,
    under the headings of the seller's own staged file. A file whose answer was lost is not given again: the run is
    released, and another one composed.
24. While sales on TCGplayer do not reach Chase Sets by themselves, every listing on sale of the items in a run is
    paused before its file is given, and stays so until the run ends. What is to be paused is recorded in
    `channels_manual_sync_clamp_status` first, so that a pause which outlives its request is found and undone. Where
    one listing could not be paused the answer is 409 `inbound-clamp-recovery` and no file is given. `retry-clamp`
    does the same without giving the file, and answers with the panel. A run that ended meanwhile gives its listings
    back.
25. A sync by hand is composed of the changes that wait for TCGplayer: the oldest of each listing, up to the most
    that `channels.tcgplayer-staged-import` allows. It rests on the newest staged file, which must be whole and newer
    than the one that verified the run before. One transaction under the connection's lock takes the changes, as the
    workers take theirs, finds the row of the file that each listing is linked to, and stores the run with a row for
    each. A change that no row can take stays in the run with the reason. Another run under way is 409
    `run-outstanding`. Where nothing waits, or the connection's changes are held, the answer is 400 `invalid-action`,
    and what the connection's health was found to be is stored even so. The seller has the changes for as long as
    `channels.tcgplayer-manual-claim-lease` says, and the run keeps what that policy was, with its digest.
26. A change waits for nothing the caller names, and no other answer carries a receipt of what was stored, as in
    the TypeScript API.

## Pairing the seller's extension

`channel-connector` is a second mount of this crate and no context. The host answers it only where
`PLATFORM_API_NATIVE_CONTEXTS` names it, whether or not that names `channels`.

| Route | Handler |
| --- | --- |
| `GET /api/channels/connections/{id}/connector-pairing` | `connector/pairings.rs` |
| `POST /api/channels/connections/{id}/connector-pairing/code` | `connector/pairings.rs` |
| `POST /api/channels/connections/{id}/connector-pairing/unpair` | `connector/pairings.rs` |
| `POST /channel-connector/oauth/register` | `connector/grants.rs` |
| `GET /channel-connector/oauth/authorize` | `connector/pairings.rs` and `connector/grants.rs` |
| `POST /channel-connector/oauth/token` | `connector/grants.rs` and `connector/pairings.rs` |
| `POST /channel-connector/oauth/revoke` | `connector/pairings.rs` |
| `GET /channel-connector/oauth/tcgplayer-staged-import-dispatch-policy` | `connector/policy.rs` and `connector/basis.rs` |
| `POST /channel-connector/oauth/connections/{id}/claim`, without order pulls | `connector/claims.rs`, `connector/work.rs`, `connector/taken.rs`, and the `due.rs` of `history`, `evidence` and `skus` |
| `POST /channel-connector/oauth/connections/{id}/ingest`, up to 1 MiB | `connector/ingest.rs`, `connector/skus.rs`, `connector/history.rs` and `connector/evidence.rs` |
| `POST /channel-connector/oauth/connections/{id}/report` | `connector/report.rs`, with a run also `connector/runs.rs` |

What the extension relies on, and so what a change here must keep:

1. It deletes its access when a revoke answers `{"error":"invalid-credential"}`. That is told only of a token that
   has nothing to end: one nobody has, one that was replaced, and one whose grant has ended. Access that has expired
   still ends its pairing, and does nothing else. A database that does not answer, a lock that is not given up and
   a row that cannot be read are 503 `{"error":"unavailable"}`, and it asks again.
2. Its pairing is over when a refresh answers `invalid-request`, `invalid-credential`, `authorization-refused` or
   `connection-not-found`. So none of these four may be told at `/oauth/token` for a problem that can pass. After any
   other answer, or none in 30 seconds, it asks again with the same token, after 30 seconds and then ever later, up to
   every 5 minutes. Older builds ask once, and after anything but new tokens the seller has to pair again. So an
   exchange is never handed on, and it is made in this order:
   1. Look the code or the refresh token up in Auth. Change nothing.
   2. In one transaction of Channels, lock the connection, check that the pairing lets this grant in and that the grant
      is still at the revision of step 1, and release the work that waited for it. So an exchange whose token another
      one has used up meanwhile releases nothing.
   3. In one transaction of Auth, check the code or the refresh token again under its lock and replace it with the new
      tokens. If more than 20 seconds have gone by, stop before this.

   Whatever fails before the third step is committed leaves the old token good, and the answer is 503
   `{"error":"unavailable"}`. An extension that asks again then keeps its pairing. Once the third step is
   committed the old token is used up. Who gets no answer after that, 503 because the commit was not confirmed, or 500
   because the audit could not be stored, has to pair again.
3. New tokens are exactly `access_token`, `refresh_token`, `token_type`, `expires_in`, `scope` and
   `connection_id`, with the three scopes in their order.
4. The browser is sent back to the extension's own address with `code` and `state`, or with
   `error=access_denied`, `state` and one of `authorization_refused`, `pairing_code_missing` and
   `pairing_code_ambiguous`. A request that is not known to be the extension's is sent nowhere.
5. Every answer of this mount is `no-store`, and an error is one word.
6. Before it uploads it asks how long to wait between two requests to TCGplayer, for the changes it has taken. It
   gets that only from a policy document that is in force, and uploads nothing while the answer is 503
   `{"code":"staged-import-policy-unavailable"}`. A refusal is 400 `{"code":"invalid-input"}` or 403
   `{"code":"authorization-refused"}`, and anything else that went wrong 503 `{"code":"unavailable"}`.
7. With `basis` it is also told of each listing it took, and with `sparse-staged` how that stands in the seller's
   last Live export. An export older than seven hours, one that a move of ours came after, and a row longer than the
   12,288 bytes the extension reads are `stale`. With `staged-leftovers` it is told what our last eight uploads may
   have left there. It knows only the fields of what it asks for, so none gets more.
8. A claim says what the extension can take and read, or it is a whole `providerWindow`, with which the extension
   begins or ends its turn to send something to TCGplayer. `{}` says only that it is there. One that is not as
   agreed, and one that names `tcgplayer-order-pull`, go on as they came, before anything is looked up. Only access
   that is no good is 401 `{"code":"invalid-credential"}`. A claim without any is that too, whatever else it says.
9. A turn is given for something the same pairing has taken and may still send, to one at a time. It ends when the
   extension says so, and the next one may begin ten seconds after that, or later if either end of it asked for more.
   One that is never ended keeps the next from beginning for at least a minute longer than what it was for may be
   sent. An answer without `X-Channel-Provider-Window` means that there is no turn.
10. With `{}` it learns in `X-Channel-Connection-State` whether its connection works, and in
    `X-Channel-Required-Lease-Ms` how long work lasts, if its access ends before that. `pollWindowSeconds` tells when
    to come again. All of that follows the policy `channels.connector-transport`; while that cannot be read the answer
    is 503. A new connection whose row is not written yet is told that there is nothing for it, which is logged, and
    the extension comes again. Whatever is answered as `unavailable` is logged as
    `channel-connector.unavailable` with the route and the connection, where that is known. What failed is logged
    before that as `channel-connector.failed`, without any value from a request or a row.
    Where a request went well and only its audit row could not be stored, the log has `channel-connector.not-noted`
    instead of both.
11. An order, how one is sent, and an export are kept once for each connection, kind and `externalReference`, as they
    came. The answer is 202 `{}`, also for one that was brought before, whatever it says now. A worker reads them in
    the order of `admitted_sequence`, so each of a kind waits for the one before it to be committed. They are taken in
    a pause too, and after the person who paired has left the account. What is not whole is 400
    `{"code":"invalid-input"}`, as is an export of a day there is none, and no good access is 403
    `{"code":"authorization-refused"}`, for which nothing is read.
12. What a SKU is (`sku-facts/v1`) it says only when asked, in work a claim gave it. Each question is answered once,
    by the pairing and the grant it was given to, before its lease is over, and while the connection is active and
    the person who paired is of the account. Answers of which none was asked for are 403
    `{"code":"authorization-refused"}`. After an answer about any SKU the next turn may begin at once, after none in
    ten seconds, and after TCGplayer asked for a wait when that is over, within an hour.
13. Channels takes the answers first, in one transaction, and Inventory then keeps each in its own. Where that fails
    the answer is 503, those before it are kept, and the others are asked for again once their lease is over. The
    same answers sent again are 403.
14. The history of the seller's orders (`order-history/v1`) it also reads only when asked, a page of the list or one
    order for each lease. The answer ends the lease, and is 403 `{"code":"authorization-refused"}` where the lease
    is over, was given to another pairing or asked for something else. What was read is stored in one transaction
    with what follows from it, so after a 503 nothing of it is kept and the same answer may be sent again.
15. A pass reads the list, 25 orders a page with a few of them twice, and then each order that looks otherwise than it
    did. The next pass is due in an hour, and the orders that wait to ship have a list of their own in between. An
    order that sold here and is on the list no more is asked for again once a day, 25 in a pass, for 120 days. A
    page or an order that was not there three times, or that nobody can read, is passed by, and the pass ends with
    `gaps`. Without an answer of TCGplayer's nothing is asked for in five minutes.
16. The first read tells whose orders they are. Those of another seller are never kept, and the seller is told.
17. An order becomes a sale where the seller wants that, by the time it was sold at, and is told again only once what
    it sold is another. A sale that waits to ship is handed to packing whole, with its address, and how it stands
    after that. A worker reads both afterwards. An order that cannot be packed here holds up no other.
18. What cards sell for (`seller-market-evidence/v1`) it reads only when asked too, the sales and the listings of a few
    cards for each request. The answer is one text that repeats what was asked, and is 400 where anything in it is
    not as agreed, among that a status or a coverage that is no text. It is taken once, from the pairing and the grant
    that were asked, within the 15 minutes the request lasts. The same answer sent again is 202 and changes nothing;
    any other is 403. Of another seller's it is only kept that they were signed in, and the answer is 403.
19. Pricing is told of it by `channels.seller-market-evidence.admitted`, under a name of the connection that only
    Channels can resolve: in one event, or in as many as hold the cards whole. In the same transaction Channels
    remembers the newest sale of each card. A read of the newest sales alone tells those from a day before that one
    on. Where it does not reach back to it, and 90 days after the last full read, the card is read in full again.
20. After a whole answer the next request waits 20 seconds for each page of sales, and 15 minutes after any other.
21. A body of more than 1 MiB or of a length that is not said goes on as it came, before the connection is held. So
    does one that would need more memory than one request may have, one that only JavaScript reads as JSON, an order
    that was sold on the last day of the year 9999, and a sale before the year 1000.
22. A report says what became of everything that one reservation gave it: listings, an export and orders that were to be
    marked shipped. It is settled whole in one transaction or not at all, and is 200 `{}`, with the time in
    `X-Channel-Server-Time` where that header asks for it. The same outcomes in the same order may be sent again, also
    to the other runtime, and change nothing.
23. What is not as agreed is 400 `{"code":"report-refused","reason":"invalid-input"}`. A report of other work than the
    reservation holds, and one that says something else than before, is 409 with the reason
    `reservation-membership-mismatch`. All of it held for too long is `reservation-expired`, and a listing that
    something else has stopped meanwhile `stale-fence`. No good access is 403 `{"code":"authorization-refused"}`, for
    which nothing is read.
24. A listing that was changed or refused is told to its link, and any end but a change stops its lane. One that
    nothing was sent for waits again, or is dropped where a newer change waits. Where TCGplayer's Staged inventory was
    the reason it comes again after 5 minutes, and later each time the reason is the same: an hour for what is not
    linked or already there, a day for a full file, within six hours, or a week for that file. Such a reason holds for all
    listings of a report. It is forgotten where the seller signed in again while the extension had them. One that is
    already there is done as if it had been changed once the newest Live export shows it just as it is wanted. That
    export is at most seven hours old, its time comes from the extension or the seller, and no run wrote anything for
    the listing since, with five minutes allowed for the extension's clock.
25. An export ends with any report of it. An order that was not tried waits again behind the others, and any other end
    is told to Fulfillment by `channels.tracking-writeback.reported`.
26. By the same route an extension says what it is about to upload, with how TCGplayer shows each listing and the digest
    of it all, before it writes any of it. What is wanted of each listing is read here, and only where the file is
    that, and every listing is still taken and linked as it was, a run is made that waits for its end. The same words
    again change nothing. A connection has one such run at a time. Where the extension is signed in as another seller,
    or the file says something else, it is 400 `invalid-input`, and 409 `stale-fence` where something has changed
    since.
27. A quantity does not go up while a sale may be missing: while sales of the connection are not read, or an order of
    that SKU is not recorded yet. Then nothing is begun, what TCGplayer shows is kept for the next claim, and the
    answer is 400 `invalid-input`.
28. What was uploaded is put on sale once, after the extension asked. It may where it found everything in the Staged
    inventory, the lease of the run is not over, every listing is still wanted just so, and no quantity has to wait.
29. A run ends with the report of its listings: as `staged-applied` where all of it was found in the Staged inventory
    but not put on sale, as `applied` where all of it was found on sale, and as `application-unknown` after any other
    reading, or without one once its lease is over. What was found has to be of as many listings as the run has, or it
    is 400 `invalid-input`, and every listing has to be told as the run's end says, or it is 503 `unavailable`. The
    receipt keeps the digest of what was found.
30. A report about an order pull goes on as it came. So does one for a reservation that holds one, one without its run
    for a reservation that has a run, the end of a run that was made of an imported file or has anything of one, one
    about an export or an order that is not stored as it was made, one with a time that not every year has, and one
    that point 21 would hand on.
31. Work is only for an extension that waits for its turns, which `X-Channel-Dispatch-Protocol: 1` says, on a
    connection that works, and while its access lasts for 30 seconds longer than the work. Where it does not, the
    answer names `X-Channel-Required-Lease-Ms` and nothing else is looked for.
32. A claim is given one reservation or something to read, and never both. A reservation is one export of Live, one
    order that has shipped, or up to 4,096 changes of one kind, fewer where the policy or the claim says so. An order
    waits while an earlier pairing may still be sending.
33. What there is to read comes in headers: `X-Channel-History`, `X-Channel-Sku-Reads` and
    `X-Channel-Market-Evidence`. While the seller has not let the extension read it, the same name with `-Access`
    says `required`, as `X-Channel-Buyer-Messages-Access` does where buyers are to be told of a shipment.
34. While an order of the last minutes may still be unread or unrecorded, no quantity goes up, and orders take turns
    with the other changes. What is no longer for sale never waits. Otherwise orders and SKUs take turns, and prices
    have one every five minutes during a long import, but not before new orders.
35. An extension that saw the seller signed in says when, in `X-Channel-Seller-Sign-In`. What had waited for that
    since before then is tried again, at most once in five minutes for a pairing.
36. An answer without a reservation says in `X-Channel-Inventory-Hold` what keeps the seller's changes back most, and
    of how many listings, to an extension that can send changes.
37. Which SKUs to read is asked of Inventory between two transactions of Channels'. Where Inventory fails the claim is
    answered without any, and a SKU it gave out comes again when its lease of two minutes is over. This is not
    logged here; the TypeScript writes a warning.
38. A claim of changes for which there is no room in memory goes on as it came. By then only how many wait has been
    counted, and nothing has been changed.

A pairing goes through both runtimes as it likes, since neither keeps anything of it in memory:

1. The seller's code, the code of a grant and both tokens are random, and only their SHA-256 is stored. No key is
   shared.
2. Whoever changes a pairing locks the stream of the connection, the connection and its last pairing, in this order,
   and asks Auth after that. Auth commits first. What fails afterwards leaves a pairing whose grant has ended, or a
   grant that no pairing names. The next look closes the first, and the next code ends the second.
3. An exchange looks at the pairing before Auth gives the new tokens, and never leaves two that are good. It holds
   nothing of Channels while it waits for Auth. A pairing that ends in between ends its grant, so Auth then refuses.
4. The `GET` of a pairing closes one that is over. Each revision of a pairing is an event of
   `channels.connector-pairing-{pairingId}`.
5. Each request is one row of `channel_connector_audit`, with the connection and the pairing it turned out to be
   about. Where that row cannot be stored the answer is 500, whatever came of the request, and 503 for a claim, for
   what is brought, for a report and for the pace of uploads. What was brought or reported is kept even then. A
   request that is handed on is noted by the TypeScript API alone.

Where it differs from the TypeScript:

1. A request whose caller cannot be looked up, and a read that waited in vain for what it named, get the host's own
   answer, which is `private, no-cache`, and no row in the audit.
2. `HEAD` on `authorize` is handed on.
3. Whether the person who paired is still a member is not asked in an exchange, because nothing depends on it there.
   For a code, the TypeScript gives the tokens in Auth before it asks Channels. So where the pairing is over already, it
   has used up the code when it refuses, and this has not. Both answer 400 `invalid-credential`. For a refresh token
   both ask Channels first. An exchange stops here when Auth has not been asked for the tokens after 20 seconds, and
   waits up to 20 seconds for a statement in Channels and 5 for one in Auth. The TypeScript has no such limits.
4. A body that holds half a surrogate pair is 400 `invalid-request`, and a claim with one is handed on.
5. A claim, what is brought and a report read the policy each time, and are 503 while they cannot.
6. A connection whose history cannot be read is 503 for a claim, for what is brought and for a report.
7. A card whose newest remembered sale is from before the year 1000 is 503 when its prices are brought.

It needs `DATABASE_URL_CHANNELS`, `DATABASE_URL_AUTH` and `DATABASE_URL_INVENTORY`, and the TypeScript API's settings
`UCP_OAUTH_ACCESS_TOKEN_TTL_MS`, `UCP_OAUTH_REFRESH_TOKEN_TTL_MS` and `UCP_OAUTH_AUTHORIZATION_CODE_TTL_MS`. While
one of them is out of its bounds no tokens and no code of a grant are given, and the answer is 503. Its login needs:

1. In Channels, `SELECT`, `INSERT` and `UPDATE` on `channel_connector_pairings` and
   `channel_connector_liveness_authority`, `INSERT` on `channel_connector_audit`, `SELECT` and `UPDATE` on
   `channel_connections` and `channel_outbound_operations`, `SELECT` on `channel_tcgplayer_seller_binding_accounts`,
   which tells whether the account closes, and what an event needs, above. For a read after a write it needs what
   the reads of Channels need for one. For the pace of uploads it needs `SELECT` and `UPDATE` on
   `platform_policy_documents`, which it locks against changes, and `SELECT` on `platform_policy_document_history`,
   `channel_tcgplayer_seller_bindings`, `channels_channel_listing_links`, `channel_inventory_snapshots`,
   `channel_inventory_snapshot_rows`, `channel_sync_runs` and `channel_sync_run_rows`. For claims it needs `SELECT`,
   `INSERT` and `UPDATE` on `channel_connector_dispatch_windows`, `SELECT` on `channel_order_pull_operations`,
   `channel_live_export_operations`, `channel_tracking_writeback_operations` and
   `channels_connection_shipped_message_settings`, `UPDATE` on the second and the third of these, and `INSERT` on
   `channel_order_history_scans`, `channel_seller_market_evidence_requests` and
   `channel_connector_sku_read_claims`, whose rows it also changes. What keeps the work of a claim back is the
   connection's health, for which it needs `SELECT`, `INSERT` and `UPDATE` on `channel_connection_health` and
   `channel_connection_attention`, and `SELECT` on `channel_health_observations`. For what is brought it needs
   `INSERT` on `channel_connector_inbound_events` and `channel_connector_inbound_payloads`, `SELECT` on the first,
   and `SELECT` and `DELETE` on `channel_connector_sku_read_claims`. For the history of orders it needs `SELECT` and
   `UPDATE` on `channel_order_history_scans`, `SELECT`, `INSERT`, `UPDATE` and `DELETE` on
   `channel_order_history_members`, `SELECT`, `INSERT` and `UPDATE` on `channel_order_history`,
   `channel_tcgplayer_seller_bindings` and `channel_tcgplayer_seller_binding_accounts`, `SELECT` and `INSERT` on
   `channel_order_history_revisions` and `channel_order_observations`, and `SELECT` on `channel_order_absorption`.
   For the prices of the market it needs `SELECT` and `UPDATE` on `channel_seller_market_evidence_requests`, and
   `SELECT`, `INSERT` and `UPDATE` on `channel_seller_market_evidence_subjects` and
   `channel_seller_market_evidence_products`. For reports it needs `SELECT`, `INSERT`
   and `UPDATE` on `channel_outbound_reservation_settlements`, `UPDATE` on `channel_live_export_operations` and
   `channel_tracking_writeback_operations`, `DELETE` on `channel_outbound_operations`, and what the
   [runner of wishes](../../../listing-composition/integrations/desired-state-runner/README.md) needs in Channels for
   `record_outcome`, which tells a listing's link how its change ended. For an upload it needs `INSERT` and `UPDATE`
   on `channel_sync_runs`, `INSERT` on `channel_sync_run_rows`, `UPDATE` on `channels_channel_listing_links`, which
   are only locked, and `SELECT` on `channel_order_attention`.
2. In Auth, `SELECT` and `INSERT` on `auth_connector_clients`, `SELECT`, `INSERT` and `UPDATE` on
   `auth_connector_grants`, and `SELECT` on `auth_first_contact_proofs`. While Channels' locks are held these
   statements have no limit of their own. The transaction in Channels is ended when it has been idle for
   `DATABASE_POOL_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS`.
3. In Inventory, what the worker's
   [rematch](../../../../../inventory/features/channel-sku-links/api/channel-sku-rematch-runner/README.md) needs for
   the same rules: `SELECT` and `UPDATE` on `inventory_channel_sku_links` and `inventory_catalog_items`, `SELECT`,
   `INSERT` and `UPDATE` on `inventory_channel_sku_form_assertions`, and `SELECT` on
   `inventory_catalog_external_product_references`, `inventory_catalog_external_catalog_item_references` and
   `inventory_items`. A claim also reads `inventory_switch_cutover_baselines`.

Unlike the reads above, this mount does need the hashes in `channel_connector_pairings` and
`auth_connector_grants`. No answer tells one.

## Database access

The host reads `DATABASE_URL_CHANNELS`, `DATABASE_URL_AUTH`, `DATABASE_URL_FULFILLMENT`, `DATABASE_URL_INVENTORY`,
`DATABASE_URL_MARKETPLACE`, `DATABASE_URL_ORDERING` and `DATABASE_URL_SETTLEMENT`, besides what every context needs, and
[what eBay needs](#the-settings-of-ebay). Its login needs `SELECT` in Channels on:

1. The columns `connection_id`, `account_id`, `provider_key`, `environment`, `status`, `created_at`,
   `created_at_instant` and `bindings` of `channel_connections`, and `connection_id`, `pairing_id` and
   `state` of `channel_connector_pairings`. Do not grant either table as a whole: the others include where
   a credential is kept, and the code and grant of a pairing.
   `channel_connector_liveness_authority`, `channel_tcgplayer_seller_bindings` and
   `channel_seller_market_evidence_requests` are read as a whole.
2. `channel_reconciliation_state`, `channel_reconciliation_items`, `channel_reconciliation_findings`,
   `channel_drift_decisions`, `channel_outbound_lanes` and `channel_outbound_operations`.
3. `channel_order_absorption`, `channel_order_attention`, `channel_order_history`,
   `channel_order_history_members`, `channel_order_history_scans`, `channel_order_lines`,
   `channel_order_observations`, `channel_fulfillment_orders`, `channels_ebay_order_lines`,
   `channels_ebay_sale_links` and `channels_ebay_listing_looks`.
4. `channel_inventory_snapshots` and `channel_inventory_snapshot_rows`.
5. `channel_connection_attention`, `channel_connection_health`, `channel_live_export_operations`,
   `channel_order_pull_operations`, `channel_sync_runs` and `channels_manual_sync_clamp_status`.
6. `channels_channel_listing_links`, `channels_channel_mappings`, `channels_connection_facts`,
   `channels_connection_publication_settings`, `channels_connection_shipped_message_settings`,
   `channels_external_catalog_item_reference_facts`, `channels_external_product_reference_facts`,
   `channels_inventory_item_facts` and `channels_listing_publication_facts`.
7. `event_projection_blocked_streams`, `event_projection_group_generations`,
   `event_projection_group_revisions`, `event_projection_poison_events`,
   `event_projection_recovery_markers`, `event_store_events`, `event_subscription_applications` and
   `event_subscription_checkpoints`. The events of a connection name where its credential is kept, never
   the credential, and no answer tells it.

The panel of a sync by hand needs these too:

1. `SELECT` on the columns `account_id`, `code_expires_at`, `created_sequence`, `grant_id`, `revision` and
   `user_id` of `channel_connector_pairings`, `SELECT` on `channel_sync_run_rows`, and `UPDATE` on
   `channel_connections`, whose row it only locks.
2. `UPDATE` on `channel_connector_pairings`, and `INSERT` and `UPDATE` on
   `channel_connector_liveness_authority`, to end a pairing, with what an event needs, below.

The changes need these too:

1. `INSERT` and `UPDATE` on `channel_order_absorption`, `channel_drift_decisions`, `channel_outbound_lanes`,
   `channel_outbound_operations` and `channels_ebay_listing_looks`.
2. `UPDATE` on `channel_order_attention`, `channel_order_history_scans` and `channel_order_observations`, and on
   `channel_reconciliation_state`, `channel_reconciliation_items` and `channels_channel_listing_links`, whose
   rows an answer only locks.
3. `SELECT` and `INSERT` on `channel_drift_decision_operations`, and `SELECT` and `UPDATE` on
   `channel_order_consumer`, whose row is only locked, and on `channel_order_history_members`.
4. `INSERT` on `channel_order_history`, `SELECT` and `INSERT` on `channel_order_history_revisions`, and
   `SELECT`, `INSERT` and `UPDATE` on `channel_order_history_files` and `channel_tcgplayer_seller_binding_accounts`.
5. `INSERT` and `UPDATE` on `channel_connection_health` and `channel_connection_attention`, `SELECT` on
   `channel_health_observations` and `platform_policy_document_history`, and `SELECT` and `UPDATE` on
   `platform_policy_documents`, which an answer only locks.
6. `SELECT` and `INSERT` on `event_configuration_store_identity` and `event_configuration_guard_history`, and
   `SELECT`, `INSERT` and `UPDATE` on `event_configuration_journal_heads`, here and in Marketplace.
7. `INSERT` on `channel_inventory_snapshots` and `channel_inventory_snapshot_rows`, `SELECT`, `INSERT` and
   `UPDATE` on `channel_export_schema_pins`, whose row a file only locks, `SELECT` on `channel_sync_run_rows` and
   `UPDATE` on `channel_sync_runs`.
8. `DELETE` on `channel_outbound_operations`, `SELECT` on `channel_tracking_writeback_operations`, `SELECT` and
   `INSERT` on `channels_channel_publication_operations` and `channel_outbound_reservation_settlements`, and
   `UPDATE` on the latter, and `INSERT` and `UPDATE` on `channels_manual_sync_clamp_status`. `INSERT` on
   `channel_sync_runs` and `channel_sync_run_rows`.
9. `DELETE` on `channel_seller_market_evidence_requests` and `channel_tcgplayer_seller_bindings`, `SELECT` and
   `DELETE` on `channel_seller_market_evidence_subjects`, and `SELECT` and `INSERT` on
   `channel_seller_market_evidence_pending_withdrawals`, to end a connection.
10. `SELECT`, `INSERT` and `UPDATE` on `event_store_streams`, `INSERT` on `event_store_events`, and `USAGE`
    on `event_store_events_global_position_seq`.
11. Where `NATIVE_EBAY_ENVIRONMENT` is set, for a connection to eBay that sells again or ends: `SELECT` on
    `channels_ebay_seller_bindings`, `channels_ebay_seller_setup`, `channels_connection_credentials`,
    `channels_ebay_credential_refresh`, `channels_ebay_order_reads`, `channels_ebay_new_listings` and
    `channels_ebay_listing_stock`, `UPDATE` on `channels_ebay_seller_bindings` and `channel_fulfillment_orders`,
    `DELETE` on `channels_connection_credentials`, `channels_ebay_credential_refresh`, `channels_ebay_order_reads`,
    `channels_ebay_order_lines`, `channels_ebay_sale_links`, `channels_ebay_new_listings` and
    `channel_order_attention`, `SELECT`, `INSERT` and `UPDATE` on `channels_ebay_disconnect_records` and
    `channels_ebay_card_origins`, and these with `DELETE` on `channels_ebay_account_deletion_leases`.

In the other contexts it needs `SELECT` on:

1. Auth: `auth_connector_grants` but for its hashes, and `UPDATE` to end a grant.
2. Fulfillment: `fulfillment_postage_label_operations` and
   `fulfillment_channel_fulfillment_record_tenant_resolutions`.
3. Inventory: `event_store_events`, `inventory_holds` and `inventory_switch_cutover_baselines`.
4. Ordering: `ordering_order_pages` and `ordering_order_line_pages`.
5. Settlement: `settlement_ledger_entry_pages`, `settlement_marketplace_label_postage` and
   `settlement_order_fulfillment_sources`.

In Marketplace it also needs what
[the inbound clamp releaser](../../../../../marketplace/features/channel-inbound-clamp/api/inbound-clamp-releaser/README.md#grants)
names.

## The settings of eBay

`NATIVE_EBAY_ENVIRONMENT` is `sandbox` or `production` where sellers sign in at that eBay, and `off` where they sign in
at none. Without it the TypeScript API answers what rests on it, and the rest is not read. With it the host also reads
`EBAY_APPLICATION_CLIENT_ID`, `EBAY_APPLICATION_CLIENT_SECRET`, `EBAY_OAUTH_RUNAME`,
`EBAY_PRODUCTION_CONNECTION_ENABLED`, `DEPLOYMENT_ENVIRONMENT`, `CHANNELS_CREDENTIAL_KEYRING_JSON` and, for tests,
`EBAY_STAND_IN_ORIGIN`, as
[`ebay-sellers`](../../../ebay-connection/api/ebay-seller-api/README.md#settings) does. It starts only where they can be
used and come to the eBay that is named. So real sellers' eBay is asked in production alone, and only by a host that
was told so by name.

## What it refuses and what it keeps

1. The list of connections takes `limit` from 1 to 100, 50 unless asked, a `status` and a `cursor`, each
   once. Anything else is 400 `invalid-page`, and so is a cursor of another account or another status.
   Connections that ended are only told to who asks for that status.
2. A page of a comparison that has moved on is 200 with `stale-page`, whatever its cursor holds.
3. The times of the outbound log, in `from`, `to` and its cursor, end in `Z` or an offset such as
   `+01:00`. Any other form is 400 `invalid_request`. The TypeScript route also takes other forms that
   `Date.parse` reads.
4. A mapping page takes any `limit` and `cursor`: a limit is held between 1 and 200, and what is no
   number is 50. What is no cursor is the first page.
5. What needs the seller tells at most 100 orders and goes on after `orderCursor`. What is no cursor is 400
   `invalid-attention-contract`, and so is work of the connector that ended for a reason nobody knows. An id
   no connection can have, and health that cannot be read, are 400 `invalid-health-contract`.
6. What sales earned takes `days` of 7, 30 or 90, 30 unless asked, and an `offset` up to 10,000. Any other is
   400 `invalid-input`. A sale of which a part is not known is told with what is missing, and is left out of
   the totals.
7. A database that fails is 503 for the two reads of a comparison and the three answers to one, and 500 for
   every other. So is a row
   that cannot be read. No answer says a reason. The TypeScript puts `no-store` on a failed
   `automatic-sales`, `order-history`, `sync/holds`, `market-coverage` and `sale-earnings` too, where this
   host says what it says of every failure, `private, no-cache`.
8. A read that names the writes it must see waits for the projections in `routes.rs`. One connection and
   one publication wait for their own alone.
9. A change whose words hold the character NUL or half a surrogate pair is 400 `invalid_input`. The
   TypeScript takes them and answers 500 when the database refuses them, or 503 for an answer to a difference.
   There half a surrogate pair is `invalid-command`, also in a key, which the TypeScript finds nobody has.
10. A change asks for the connection alone, where the TypeScript reads a page of its publication first. So
    rows of that page that cannot be read do not stop a change here.
11. A file of past orders is `text/csv` of at most 262,144 bytes, 500 lines and 100 orders. Any other kind is
    415, and more bytes are 413, where the TypeScript answers 500. What is wrong with a file is 400
    `invalid-history-file` with the reason, the row and the column. The name of a column is told up to 80 UTF-16
    units, and one that would end in half a character ends before it. The TypeScript tells the half.
12. A pause, and a connection that is to sell again, are looked at once more where somebody changed the
    connection between the look and the event, and the answer is what it is then, as in the TypeScript. It is the
    same where somebody else has just finished the closing this one waits for. One that is overtaken a second
    time is 500.
13. Why a quantity may not go up on TCGplayer is read as `sync/holds` is asked, per connection. The first of
    these that is true is told: automatic sales are off, the orders that wait to ship were not read or are due
    for 15 minutes, a sale is not recorded. It comes after what the seller has to clear and before the rest. When
    none is true any more, the changes that still wait are not told.
14. A file of a sync by hand is left to the TypeScript API where it is larger than 8 MiB (more on a host
    with more memory) or does not say how large it is, has more than 1,000 columns, has a row or a line of headings of more than 64 KiB, or has long headings
    over very many rows. A large file needs most of the room one request may hold, so one with more than about
    50,000 rows is left there too, however idle this host is. So is a time that neither has the form
    `2026-07-01T10:00:00Z` nor is plainly none.
15. A run that somebody else ends between the look and the transaction is 409 `stale-fence`. The TypeScript answers
    that or 500, depending on how far the other was.
16. The listings of an ended run are put back one after another, and none is begun after 12 seconds, so that the
    caller has their answer in time. The rest stays on record as paused. What puts one listing back is one
    transaction, where the TypeScript commits each part by itself.
17. It is the same with pausing them. No listing is begun after 12 seconds either: the answer is then 409
    `inbound-clamp-recovery`, and asked again it goes on with the rest.
18. The panel of a sync by hand is 503 `manual-sync-unavailable` where the pairing or its grant cannot be read or
    ended, and `resume-listings` is 400 with the same code, as in the TypeScript API. Whether the person who gave the
    grant is still a member is not asked here, because no answer tells it.
19. Whether Inventory holds the seller's changes is asked before a run is composed, not within its transaction, so
    that no connection is held while another is waited for. An Inventory that cannot be asked is 500 whatever else
    would have been refused.
20. An Inventory whose storage locations cannot be read is 500 where a connection is to sell, or to sell again. The
    TypeScript says 409 `binding-not-current`.
21. A connection that is to sell is looked at once. One that somebody else changes meanwhile is 500, and asked again
    the answer is what it is then. One that is to end is looked at up to four times.
22. A connection to eBay whose events name another credential than the one kept for it does not sell again: 409
    `credential-not-current`. The TypeScript looks only at the one kept. Nothing stores such events.

## Proof

`deployables/platform-api/__tests__/native-channels-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It compares
the status, headers and body of each answer. It is run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof), on a
cluster of its own.

`native-ebay-connections-parity.test.ts` beside it does the same for connections to eBay, with a stand-in for eBay on
this machine. It also compares what eBay was asked.
