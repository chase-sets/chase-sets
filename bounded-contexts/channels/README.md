# Channels Bounded Context

## Purpose

Channels owns the seller-facing lifecycle for connecting an Account to a Sales
Channel, the provider-neutral contract for publishing listings through it, and
durable reconciliation state for channel exports. The connection slice keeps
setup authority injected, while the publication port and listing-composition
slice project authoritative facts into one closed, provider-neutral desired
state. The connector-client slice publishes the Chromium-observed TCGplayer
connector extension identity and callback constants to its thin deployable.
Its `createConnectorBackground` factory owns the connector lifecycle, closed
extension messages, PKCE pairing and independent work, revocation-retry and
retention alarms. Chrome adapters implement `ConnectorBackgroundPorts`; records
and revision fencing remain internal to the slice. Startup and retained install
reconcile owned records without resetting paired or paused profiles. Missing
alarms are re-created on worker start only when required by retained state;
valid existing schedules are preserved during no-op reconciliation. Cleanup
failures still schedule the existing retention retry, even when an expired alarm
is present. No alarm persistence is assumed.
The coordinator is inert unless supplied. `createConnectorOperationCoordinator`
owns the operation journal and executor registry. It uses the same
`connector-raw-exports` database, additively upgraded to v5 with
`operation-attempts`, `reservations` and `replay-receipts`. Both active stores are enumerated in one
transaction against independent counts before work; every mutation uses the
same transaction and retained revisions. Reservation executors commit all
members' dispatch intent together and return a context-free bound-run settlement;
operation executors commit each member separately. An interrupted dispatch is
never repeated. Reconciliation can supply proof, otherwise unbound operations
report unknown and bound operations retain unknown until settlement can be proven.
The canonical total report is committed before HTTP and retained unchanged on
refusal or response loss. Acknowledged rows are inert. At 64 active members,
the next claim cycle atomically replaces acknowledged batches with short receipts
indexed by connection, reservation, operation and expiry. Replay protection lasts
at least 24 hours from server acknowledgement. Only the platform's successful
claim and report timestamps advance retention, not the browser clock. Without a
trusted acknowledgement time, the first timed heartbeat starts a full window.
The 4,096 active-member limit is separate from
the per-connection budget of 160,000 active and indexed operation identities.
The indexed total is kept in a row beside the receipts and written in the same
transaction, because counting the index is slow near the limit. A missing or
impossible total is counted again.
One 100-listing batch and one pull per minute plus four daily exports would use
145,444 identities in 24 hours. A reduced claim limit keeps work within available
room; at zero capacity the connector sends only a heartbeat. The server always
retains its own lower policy limit.
The optional order-pull handoff retains allocated work and closed admission
bundles inside that journal. Sale admissions retain exact non-PII bytes;
fulfillment admissions retain only identity, status, variant and digest for a
fenced member reread. Captured 202 responses permit report-only recovery, not
an acceptance claim. Producer-owned accepted references and v2 progress keep
unread continuation, posted-but-unaccepted pending work and terminal outcomes
distinct. The existing executor registry exposes this custody boundary without
activating a provider executor or advancing a local successor.
Before dispatch, the paired connector asks the claim route for a nonce-bound
window on its in-flight reservation. Polls without the dispatch protocol header
are heartbeat-only. Window controls cannot reserve work; a blocked attempt
renews the heartbeat. One durable row per connection serializes executors
across profiles and pairing replacement. A missing grant leaves the operation
prepared. A confirmed receipt starts at least ten seconds of cooldown, or one
minute for uncertain outcomes. Order history and card reads hold the same
window, one read at a time and in turn. An answered read reopens it at once and
the connector asks for the next about a second later; one that was not answered
keeps it closed for ten seconds or longer. The connector's request budget spaces
requests to each TCGplayer host either way. Every five minutes one order read
lists only the orders waiting to ship, and their details are read before the
rest, so a sale waits for neither a long first import nor the hourly pass. A
connector that does not say `newOrders` keeps listing every order. While automatic
sales are on, no upload raises a quantity while that list is due, an order on it is
unread or its sale is being recorded, because an upload adds to what TCGplayer shows
and would put a copy sold there back on sale. Meanwhile order reads take turns with
lower quantities and prices, and delists never wait. An order read that TCGplayer
refuses waits five minutes and a sale still unrecorded after ten minutes ends this
wait. An upload claimed during it is refused when what it reads on TCGplayer would
make it a raise.

After it, raises can still be held. An automatic upload raises what TCGplayer
shows only while automatic sales are on, the orders waiting to ship were read, and
every sale found was recorded. A list counts as read for the connector that can list
those orders itself, until it is due again, and until automatic sales are turned on
anew. A sale that is not recorded holds the listings of its
own SKUs, or every listing when one of its lines names no SKU. Until then a listing
whose price changed too is sent its new price at the quantity TCGplayer shows, and
its raise waits. No time limit ends this: the raise goes out at a later claim, once
nothing holds it. The seller reads why on the sync page. A file the seller uploads
themselves is not checked. The rules are in
`tcgplayer-orders/read-model/raise-hold.ts` and `outbound-sync/api/held-raises.ts`.

TCGplayer lists
three months of orders. One that sold here, left that list and was not cancelled,
delivered or completed is read by its number once a day, at most 25 in a pass,
until 120 days after its sale. While automatic
sales are on, a connector that says `shipping` also answers how a waiting order
ships and where to; one read without that answer is read once more. A letter can
carry the buyer's shipped message only to a connector that says
`letterMessages`; every other connector is handed the same letter without it and
still marks the order shipped. The message needs the public link EasyPost gave for
that label; without one, or with the message off, the letter waits with none and
the extension's report says which. If the worker crashes before completion, the
window holds through lease expiry plus at least a minute. Order rereads during
recovery need a new window. The stricter staged and per-pull request pacing
still applies within a dispatch.
The background runs retention first on boot, update, work and unpair, then calls
the supplied coordinator with current revision-qualified authority. Unpair
permits reports only and leaves both journal stores intact. Malformed claims
pause as `protocol-violation` before either journal is written; only an update
clears that pause, including after unpair/re-pair. Valid unsupported operations
are totally abandoned before `unsupported-operation` pause. No provider executor
is supplied here. The extension supplies its product executor registry; work no
registered executor selects is abandoned without a provider request.
The credential mount serves a nonce-bound staged-import dispatch policy read
without claim, heartbeat, report or ingest effects. It requires an active policy
document and current connector/reservation authority; the compiled default is
never dispatch authority. Executors declaring staged-import provider requests
receive one coordinator-owned send port. Its connection-wide journal admission,
fresh policy reads, capture-plan fit and monotonic request-start floor gate every
hop. Ambiguous intents never replay, and a new worker receives no timing credit.
The connector extension registers the staged-import executor only while the
recorded founder-session qualification decodes with its Staged read authority; a
record that does not decode registers nothing, so listing work is neither
advertised nor claimed
([#12625 Register the qualified staged-import executor and show Staged status to sellers](https://github.com/chase-sets/chase-sets/issues/12625)).
The executor names the signed-in TCGplayer seller from the `sp-api` identity
read, as a connection-salted digest, before the basis read, again after the
prior read and before the server binds the run, and again after the final read,
through the shared request budget's `session` lane. A signed-out or different
seller holds the batch for sign-in before any Staged read and before any write,
and a connection with no confirmed seller holds it without a provider request. A
Staged read is complete only by its transport framing (a declared length,
identity or gzip encoding, no range or paging), its structure and the bracket;
past the hard cap it holds as too many listings. A staged-import send handle refuses every
provider write until the composed run is bound on the server as a
Connector-Readback Run (posted to the report route as
`{ reservationId, seller, stagedRun }` after the prior read; the server refuses
a missing or different seller before binding). A bind that no longer fits
the dispatch deadline, or that the server refuses as invalid input, writes
nothing and holds the batch; any other bind failure stops outcome-unknown
([#12623 Bind connector-composed Staged runs and settle staged-import bracket decisions once](https://github.com/chase-sets/chase-sets/issues/12623)). Standalone Export From Live is unchanged.
`createConnectorRetentionStore` owns
the raw-export sweep: AES-GCM ciphertext in versioned IndexedDB, one key per
export in trusted session storage, revision-predicated cleanup and read refusal
at `downloadedAt + 24h`. Cleanup runs in pages of 32, uses the expiry index,
and preserves newer databases or records without writes. Acceptance is terminal
before deletion; failed cleanup cannot restore a read. Session-key loss after
browser restart makes ciphertext unusable until the first sweep deletes it.
Closed/sleeping browsers do not execute cleanup: the ruled ceiling is read
refusal plus first-opportunity deletion, not guaranteed wall-clock erasure.
Pause, resume and unpair messages are reserved for tests pending the product
command surface; the action click pairs or opens the platform connection page.
The connection's own page can ask for that same Pair. The manifest's
`externally_connectable` names only the build's marketplace origin (loopback
only in local builds, no extension IDs, no patterns), and the background takes
one external message, `{ type: "pair-pending-request", connectionId }`. It is
refused unless it has exactly that shape and comes from a web page that is the
active top-level document of a tab at `/account/channels/{connectionId}` on
that origin. An accepted request runs the action click's Pair and nothing else:
it still needs the signed-in member's own pairing request on the server, and
the answer is only `paired`, `failed` with the typed pairing failure,
`paired-elsewhere`, `not-started` or `refused`, never a code, token, state,
cookie or connection ID. One attempt runs at a time, a repeat for the same
connection shares its answer, and at most five start in five minutes. An
extension with a working pairing does nothing: it answers `paired` for that
connection's page and `paired-elsewhere` for any other. A page's message cannot
pause, resume or unpair the extension. A seller moves it to another browser from the
connection page, which ends the pairing it shows on the server
(`connector-pairing/unpair`); the old browser is refused at its next request.
Unpairing settles no work. What that browser had claimed keeps its lease and ends
with it, once, as if the browser had closed, and its provider window stays shut until
then for the next browser too. Tracking updates are not given out while it is, since
one whose lease ends counts as possibly sent.
Pair never replaces a pairing by itself. A pairing whose last claim or report
the platform refused (the grantor has left the account) is the one case Pair
looks at again: for that connection's page or the platform build's popup, the
background first runs one ordinary work wake. If the platform has ended the
pairing, as it does when a current member opens a pairing request from the
connection page, that wake's answer revokes it locally and Pair proceeds.
If the platform still refuses or accepts its work, or does not answer, the
pairing stays and Pair does nothing.
When the extension cannot finish its last piece of work it keeps a closed
failure kind, the time and the connection in session storage, and nothing else:
no page content, credential or order. The toolbar title says it in words, and so
does the platform build's popup. The next success of that sort ends it: any
accepted request ends "Chase Sets couldn't be reached", while a failed
TCGplayer read stays until TCGplayer answers one, and an unconfirmed change
until a later change finishes; a finished export or order pull does not end it.
A read that proves the right seller is signed in ends the sign-in and wrong
seller failures, even when that read or its work then fails. Opening the
connection page with the toolbar button also ends an unconfirmed change, since
that is where the seller checks it; looking at the title or a popup does not.
The platform build's button opens its popup, which has no link to that page, so
there an unconfirmed change stays until a later change finishes, another of the
three below replaces it, the pairing ends or the browser closes.
Only one failure is kept. An unconfirmed change, a TCGplayer sign-in and a wrong
seller account need the seller, so only another of those three replaces one.
Pausing hides it; pairing again and unpairing remove it. Recording one never
asks TCGplayer or the platform for anything sooner.
Work whose preparation fails before anything is sent is reported `abandoned`
at once, so the platform offers it again instead of waiting out its lease, and
the rest of that wake asks for no more work of that kind. A change that may have reached
TCGplayer is never handed back this way.
The extension composes the background and real retention factories with
Chrome-only adapters. The Channels manifest builder closes the MV3 graph: one module worker,
identity/storage/alarms, a pinned public key, and the configured platform host.
There is no popup, HTML page, content script, provider host, or product message
listener beyond that one pairing request. Both storage areas use trusted access before reads or writes. Builds
use explicit Vite modes: `connector-local` uses a loopback
`VITE_PLATFORM_API_URL` (default `http://localhost:6182`), while
`connector-staging` and `connector-production` bind the generated marketplace
origins and require a registered `VITE_CONNECTOR_CLIENT_ID`. `PLATFORM_API_URL`
is never a build source. An unset local ID remains empty and cannot authorize
pairing; registration and deployed cookie topology are not implemented by this
shell. Chromium coverage uses only a loopback fake, not provider traffic or a
deployed-session claim.
Outbound sync durably orders that state for provider execution, and
production composition profiles remain empty. A refused change that could be
retried is retried only while no newer change to the same listing waits;
otherwise it ends as `superseded-by-newer-desired-state` and the newer one is
sent. The TCGplayer CSV slice
composes a claimed outbound reservation into one Staged Import Batch and ingests
Live or Staged exports without making a provider call. Reconciliation compares
complete inline channel observations with expected Link state, retains seller
drift decisions, records missed external sales through Inventory, and applies
outbound-only health and operator holds. For TCGplayer it compares the listings
Chase Sets manages with the latest Live export and leaves the seller's other
rows alone, so the size of the seller's store does not limit it. A listing the
seller's extension published is compared with what Chase Sets last sent as well
as with what it wants now, so a change still waiting to be sent is not reported
as the seller's edit.

The [Order Pull Scalability Worksheet](./docs/order-pull-scalability.md) records
the governed allocation envelope and conditional intake/follow-up estimates.
It is not provider qualification or evidence that the executor has shipped.

## Test Support

`@chase-sets/channels/seed-support/channel-publication-browser` provides test-only
mapping candidate authoring and a bounded exact-row hold for local browser-e2e
composition and Channels cross-slice DB acceptance tests. It uses the existing
owned manual-sync scenario connection and the real Channels runtime. The hold
can stall the shared listing-state projection until release. Seed and bootstrap
composition never invoke this helper; it is not a production entrypoint.

## Owns

- Sales Channel and Channel Connection vocabulary
- Non-replayable Channel credential custody, canonical token envelopes, and explicit key rotation
- BYO Channel, Channel Account, authorization, credential, webhook, health,
  and mapping vocabulary
- Channel Listing Link, Channel Sync, Channel Sync Run, Channel Sync Error,
  and Channel Inventory Snapshot vocabulary
- The `channels.` stream namespace and authenticated `/api/channels/connections`
  API
- Channel Connection setup, lifecycle, projection, and account-scoped history
- Channel Publication contracts, provider capability declarations, and the
  immutable Channel Provider Registry
- Durable latest-state Channel Outbound Operations, execution admission,
  claimed reservations, provider budgets, and per-link poison isolation
- Channel Publication Facts, Profiles, Settings, Eligibility, Desired State,
  Links, and durable Reconciliation Runs
- TCGplayer Channel Export schema pins, Channel Inventory Snapshots, Channel
  Sync Runs, immutable reservation membership, and Staged Import Batches
- Provider-neutral Channel Health observations, reason generations, and system
  pause reads through the context-level `connectionHealth` service
- Channel Reconciliation Runs, Drift Classification and Decisions, Missed-Sale
  Gaps, outbound kill-switch policy, bounded health observations and metrics
- eBay Listing Looks: what someone changed on eBay itself on a listing Chase Sets
  manages, and the seller's answer to it
- Channel Action health-attention generations, independent resolution facts,
  and one shared Seller Desk contribution combining health and manual work
- The public-key-backed TCGplayer connector extension identity and callback URI
- Connector Pairing, connection-scoped operation authority, and safe connector request audit
- Custom labels (SKUs) a seller confirms for eBay listings they already have, each
  sent once in an eBay Sell Feed file and followed until the listing shows it
- Listing stock: the graded cards in a seller's eBay listings, each added to Inventory
  with a request for a draft listing once the seller confirms its card, and what became of it
- Channel Operation Feed claim/report and membership-independent write-only inbound admission

A projection rebuild keeps rows that commands write and no event carries. Tracking
write-back operations hold their claim and outcome, so `channel-tracking-writeback`
resets `replay-only`: a replay adds missing operations and leaves existing ones alone,
and a finished write-back is never offered to a connector again. Imported inventory
snapshots and the staged header pin are left out of `tcgplayer-csv-projection`'s
`ownedTables` for the same reason.

## Connector Transport

Manual Sync panels derive Channel Inbound Coverage from the connector feed's
fenced `readAuthority` on every read, composition, download and clamp retry. A live pairing
on an active or paused connection stays live after the grantor loses membership;
seller panel permission is resolved separately. Such a pairing still admits
inbound facts but is refused claims and reports, so the seller's pairing detail
reports it as `grantorActive: false` and a current member's kept pairing request
(`keepPaired`) replaces it instead of being refused. Missing authority is dark, and
known pairing removal is dark with the revoked reason. Coverage does not infer
health from claim heartbeats.

Downloading a manual sync file pauses its listings on Chase Sets only while
coverage is dark, so the same card cannot sell twice; with live coverage TCGplayer's
sales arrive on their own and nothing is paused. A run without a single row to send, because
the Staged export has every change already or every change was left out, ends as `abandoned` when
it is composed and pauses nothing; download and clamp retry end one that is still open and try to
put back what was paused for it. Resume listings is there for what stays paused. `channels_manual_sync_clamp_status`
records the pause before Marketplace is asked for it. Listings go back on sale when
the run ends without an upload (release, cancellation, or a claim that loses its
run), when the seller asks (`POST .../manual-sync/resume-listings`, which also works
on a disconnected channel), or within about a minute of the run ending while a
paired connector is checking in on time (`resumeEndedRuns`, in the
`channels-live-export-snapshots` job). A run that ended while coverage is dark keeps
its listings paused until one of those happens.

The existing sessionless `/channel-connector/oauth` mount also serves POST
`/connections/:connectionId/claim`, `/report`, and `/ingest`. Each operation uses
the connection-bound connector bearer, never seller or agent authority. Report and
ingest check that bearer before reading a body, which can be tens of megabytes; the
ingress accepts the same size on this route (`doksIngress.uploads` in the platform
Helm chart). Claim
commits its fenced last-seen and served-window observation before invoking the
producer's own reservation transaction and canonical health hold. Report preserves
the producer outcome and context-free run-settlement fields. Client-supplied
context or authority is refused, not stripped. Inside authenticated report
authority, the server adds null context; the producer resolves the retained run
origin in its settlement transaction. A nonterminal bound reservation requires
settlement through the installed run port, which production always supplies.
`./client` exports the pure `ConnectorRunSettlement` assertion and report types,
not the server-only report validator. Accepted report and ingest
replays return the same exact `{}` bytes without a duplicate signal.

The server surface also exposes the synthetic connector settlement DB fixture
and fault controls for the thin platform API composition witness. Production
composition does not invoke these test-only helpers; Channels owns their setup
and effect snapshots.

`ChannelsServices.connectorFeed` and `./server` expose Connector Liveness Authority
reads, a caller-owned READ COMMITTED transactional read, and due candidates with a
100-row maximum and `(heartbeatDueAt, connectionId)` keyset. The standalone read is
one statement; the transactional read locks connection then authority `FOR SHARE`.
Callers needing the connection stream lock must acquire it before either row lock.
No authority returns null and grants no token. An authority whose connection
projection is absent is unavailable, not never-paired.

Pairing writers retain stream serialization, then lock connection before authority.
The never-deleted authority row increments generation on each pairing mutation and
keeps a monotonic heartbeat revision. A newer admitted claim stores the exact S7
value/metadata digest, window and due time together; equal/older clocks are inert.
The response uses that selected window, but reservation failure leaves the admitted
heartbeat committed even when the response is 503 and the audit says refused.
Neither authority nor audit proves delivery. Boot and migration backfill existing
pairings without inventing a policy snapshot or copying the old last-seen timestamp.
The next newer poll completes the heartbeat. Old pairing heartbeat columns remain
for rolling-version compatibility but have no new-code writer or reader. Pairing
edits must not span a mixed-version rollout; an admitted-pairing/authority mismatch
raises a domain conflict rather than silently losing a heartbeat. The existing
transport maps that conflict to HTTP 403 `authorization-refused` without exposing
pairing state.

A claim body of `{}` is a heartbeat only. The connector advertises the exact
operation kinds its registered executors support. A Live export reserves alone
first. An order pull reserves alone if no eligible listing is older; a continuation
also yields to an equally old listing. Otherwise the oldest eligible listing
selects one advertised kind (`publish`, `update` or `delist`) for the entire
reservation. Manual and explicit server-side listing composition retain their
existing batch rules. Only a newer generation of an acknowledged pre-dispatch
abandonment can be retried after an executor upgrade.
Background schedules new idle work on its
persisted cadence boundary; the existing report transaction commits bounded
discovery/checkpoint progress and exactly one due-now successor when traversal,
unread references or a due follow-up tail remain. Claim does not schedule work.
The successor bypasses only the idle cadence: fresh authority, budget, lease,
holds and `providerNotBefore` still apply. Connector-side immediate re-claim and
provider execution belong to the consuming executor, not this server contract.

The closed `ready-to-ship-intake/v2` contract budgets allocated list/intake/follow-up
reads, not population. Frozen qualified cursor/frontier traversal reconciles an
independent total when supplied and rejects duplicate references/cursors. Discovery
chunks retain references and post progress, never an accepted-status authority.
Membership comes only from the fulfillment fact owner's bounded reader, refreshed
at claim and settlement. Both its reference and complete-input UTF-8 caps apply.
Posted-unaccepted-only work stays pending at idle cadence; it never mints a
no-progress immediate successor. `order-pull-gaps` distinguishes qualified gaps
from successful all-order intake. Attempt, generation, checkpoint, selector/policy
and digest fences protect every transition; report replay recovers the same
successor. Listing lanes and Link state remain separate. The production authority
resolver remains null, so this contract activates no provider execution.

Inbound `order` envelopes contain versioned opaque records; `export` envelopes
contain a recursively validated derived live snapshot, never raw CSV. The tuple
of connection, kind and external reference is the retained non-PII inbox identity.
Payloads are separate, atomically admitted rows. Consumers use
`connectorFeed.readAdmittedConnectorInboundEvents` with a pinned committed horizon
and independently counted total, not table access. Missing payloads remain ordered
`expired` events. Consumers own progress and interpretation; #8592 owns deletion
for the exported inventory-snapshot and order-observation retention classes.

The `tcgplayer-orders` interpreter reads only this owner interface. Its expiring
connection claim fences retained, closed sale observations and pull accounting;
unfinished work survives the forward cursor and payload expiry. Inventory remains
the sale and stock authority. Transport digests include pull membership and closed
content; Inventory keys retain connection lineage and the order/product/SKU tuple.
An indexed strict decoder joins the TCGplayer SKU component of active Links before
target validation. Connector gaps never write reconciliation findings or health.
Order-scoped Channel Action contributions preserve other order, manual and health
work. Backdated sales and cancellations stay open until the seller answers them.
A cancellation leaves stock alone and tells Inventory once per recorded sale, for
the quantity of the Listing it sold from.
The connection page lists each open order with its items and the reason. The seller
answers per order: `handled` leaves its stock to them, and `record` records a sale
made while stock was being read. An answered issue does not open again, and an
order being interpreted takes no answer. An order whose interpretation fails, for
example because its sale could not be recorded, goes behind the connection's other
orders and is tried again on a later pass, with that order's later observations
waiting behind it. One place in five of a pass is kept for these. The pass still fails, and a warning names the connection and the
provider event. After five failures the rest wait for the next pass.

Fulfillment observations use `channel-order-fulfillment-observation/v1` on the
same connector owner-reader and 90-day payload sweep. The interpreter reuses
the TCGplayer sale composer/resolver and committed Inventory sale receipts,
never an item-default ship-from. Inventory creation facts supply the canonical
product identity. Candidate state is PII-free and swept at 90 days; retained
order identity/status/digests prevent duplicate acceptance after expiry.
The worker's bounded scanner and sale/mapping reactions recover admitted input
after interruption. Publication and candidate/order changes commit together.
Order attention is reconciled with the existing sale contributions under one
order-scoped transaction fence, independently of health and seller pause.

An order-history detail hands its order to this path in the transaction that keeps
it, once its sale is recorded here: the whole order while it waits to ship, then only
its status. The accepted event carries no address. `shippingAddresses` reads the
latest one from the order's own admitted payload while it still waits to ship, and
asks eBay for the orders whose address eBay keeps. An order abroad, without a usable
address or with an unknown shipping service is accepted with `label: "channel"`:
it is packed here and its label is bought on TCGplayer. An order that ended or that
the seller settled before acceptance is refused and stops waiting.

## Does Not Own

- Account capability, standing, membership, or credential behavior (Identity)
- Inventory quantity, allocation, reservation, or fulfillment rules (Inventory)
- Listings and offers (Marketplace)
- Notification delivery channels or preferences (Notifications)
- Provider transport, OAuth, browser automation, provider-
  specific paging
- Shared Seller Desk UI (Marketplace)

## Ubiquitous Language

Channels terminology is defined in [GLOSSARY.md](./GLOSSARY.md).

## Core Aggregates and Process Managers

`ChannelConnection` is event sourced and moves through `pending-setup`,
`active`, `paused`, and terminal `disconnected` states.

`ChannelPublicationConfiguration`, `ChannelListingLink`, and
`ChannelListingReconciliationRun` are event sourced. A Link composes one
material desired-state event at a time; reconciliation runs page multi-listing
changes durably and settle only after an independent affected-count check.

`ChannelSyncRun` retains one claimed reservation's complete membership and
moves through `composed`, `claimed`, and `awaiting-verification` before one of
its retained terminal outcomes. Only a newer parsed Staged snapshot can prove
application.

`ChannelReconciliationRun` is a guarded per-connection process with `idle`,
`due`, `running`, `completed`, `bounded-unknown`, and `held` states. Its steady
state is a retained complete `in-sync` run. `ChannelDriftDecision` retains only
the accepted observed/expected fingerprint pair or a repush request.

## Incoming Dependencies

Injected setup, credential, policy, and storage-location authority resolvers.

## Credential Custody

The `connector-client` slice owns the extension's closed profile and credential
v1 records and the serialized `(revision, state, connectionId)` response fence.
One worker is the sole writer to one profile key and one credential key in
trusted `chrome.storage.local`. The storage port must successfully request
`TRUSTED_CONTEXTS` for both local and session before any owned read or write;
the Chrome adapter and actual access-level calls belong to #7921.

Credential tokens live only in trusted local storage. PKCE verifier and state
live only in trusted session storage, not in either local record. Raw retention
belongs to #7922: ciphertext in private IndexedDB, encryption keys session-only.
These records contain no file field and supply no raw-storage behavior. Secrets
never enter sync storage, messages, logs or status. The custody API accepts no
such egress port; its only log value is `stale-response-discarded`.

Callers capture the fence and stored connection before awaiting transport. They
advance it before unpair, revoke, superseding pairing or re-pair transport, then
submit outcomes under that original fence. Network awaits stay outside the
storage critical section; storage awaits stay inside. Both records are published
in one local `set`; terminal publication writes a null credential then removes
its key. A restart rejects mismatched bindings and finishes interrupted null-key
cleanup. Every owned writer shares the same in-worker local-area lock. This is
not a Chrome CAS or a cross-worker lock: the adapter must preserve one worker
and must not introduce foreign writers to these keys.

Successful exchange and refresh consume #7918's exact six-key token response.
Refresh preserves connection identity and requires rotated tokens. The worker
marks the bound credential `refreshPending` before sending the one-use request.
Pause and unpair can rebind that same pending exchange but cannot restart it.
Every revocation path waits for the replacement. If its response was lost
and the old token is refused, the connector reports `revocation-unconfirmed`
with the sign-in prompt instead of claiming successful remote unpair.
Refusal, a lost response or a restart with an unresolved exchange requires
sign-in (`re-pair-required`), not a revocation claim or a retry. Auth can commit
before the final authority check or audit fails. A late loser cannot remove a
winning rotation. An independent alarm renews access before expiry; work also
renews before the default lease would exceed remaining access. The feed checks
the actual lease plus a 30-second margin before reserving, returning an empty
claim with `X-Channel-Required-Lease-Ms` when it cannot fit. The producer
rechecks the expiry ceiling after lock and hold waits. The worker can rotate
and retry once if a fresh token would cover that window. No renewal or second
coordinator can interrupt an active dispatch; pause and unpair still fence it.
Valid v1 inspection is byte/revision preserving; malformed owned v1 produces an
advanced `re-pair-required` profile and removes the credential. Mixed newer or
unknown versions report `upgrade-required` with zero writes or deletes, without
normalizing retained bytes. Revision exhaustion refuses rather than wrapping.

The slice-owned `extension-connector-scope-separation.db.test.ts` composes the
real Auth connector OAuth service and Channels credential routes. Auth is an
existing declared dependency used by this test, not a browser-domain dependency.
It does not import a deployable or add an API/bootstrap test duplicate.

`ChannelsServices.credentials` is server-only. Callers supply their transaction
executor to create, replace, or rewrap a `ChannelCredentialEnvelope/v1`; custody
never commits the caller's transaction or emits secret-bearing events. Connections
retain only the generated reference. `ChannelOAuthTokenSet/v1` encodes explicit
refresh presence and nullable expiry, without making provider-validity decisions.

API and worker parse `CHANNELS_CREDENTIAL_KEYRING_JSON` through the same Channels
parser. Missing or empty configuration keeps credential-free TCGplayer and
migration-only bootstrap working; requested custody is unavailable. Malformed
present configuration fails runtime startup. Write uses only the active key;
read uses only the persisted key ID. A missing key or failed authentication leaves
the row intact and unavailable. Only what no key can cure is `damaged`: a ciphertext
of an impossible length, or contents that do not decode after the envelope opened.
For a damaged eBay credential the renewal job stops and the seller is asked to renew
access; for an unavailable one it keeps the attempt and asks nothing. Errors contain
bounded codes, never token bytes.

The secret resolver requires an injected object-identity capability and its exact
account/provider/environment/connection binding, plus the expected reference and
token generation. No capability is registered by either host. Metadata authority
is unchanged: readable bytes are not evidence of provider-valid `current` status.
The later authorization consumer owns that decision. Returned bytes are transient;
the server consumer must dispose of its buffer after use, not log or persist it.

Rotation is explicit: retain old read keys, restart both hosts with the new active
key configuration, switch and drain **all** old-key writers,
then keyset-page at most 100 rows per call and CAS-rewrap each row. Rewrap preserves
token generation and increments envelope revision; active-key day-after calls do
not rewrite. A conflict requires re-reading and deciding again, never replaying
stale token material. Transaction rollback leaves the old row readable; restart
after commit observes the new revision. Missing/corrupt rows are retained, not
silently skipped or deleted.

Retirement preflight requires the operator's old-writer-drain acknowledgement and
an indexed, authoritative zero-reference query. A page is never retirement proof.
Never assign different bytes to a key ID, including after process restart or key
removal; `assertKeyringContinuity` checks retained IDs when comparing configurations,
but cannot establish historical operator facts. No automatic retirement, revocation,
queue, production key provisioning, or deletion policy is supplied here.

### When a Chase Sets account closes

`channel-account-closure` reacts to `identity.account.closed` and ends every
connection of the account. It first commits that the account is closed, so nothing
new can start, then ends each live connection through the same disconnect a seller
uses. It calls no marketplace, and listings already there are not ended. eBay and
TCGplayer are cleared separately: a fault in one does not keep the other's data.

The closure runs after the transaction that delivers the event ends, because it
commits in steps; the redelivery finds the account clear. If another change holds
the connection, or the database of a store that must confirm the change is down,
the closure is delivered again until it succeeds. If this release has no route to
that store, or its identity or history does not match, only this account's stream
blocks until someone repairs it. A repeated event does nothing.

#### eBay

The closure commits the account's row in `channels_ebay_closed_accounts` and
deletes its authorization attempts, so a start is refused and a late callback finds
no attempt. The disconnect deletes the grant, refresh schedule, order reads and
lines, sale links with their listing looks, order attention and new-listing requests,
and queued outbound work fails as `connection-disconnected`. In the same transaction the closure
deletes the seller's setup and listing checks and empties the seller identity,
also for connections that were already disconnected. The custom labels a seller
asked for, the lists of graded cards they could add and the requests for photos go with the next clean-up of
`channels.ebay-listing-labels`, `channels.ebay-listing-stock` and
`channels.ebay-listing-photos`, about ten minutes later. So do the cards that were added from eBay listings,
with `channels.ebay-card-origins`. Workers write only against a current binding or a lease they still
hold, so late work changes nothing.

Any eBay disconnect, by the seller or by closure, also forgets orders that are not
finished, and the seller has to finish them on eBay. They leave the pick list. One
already accepted for shipping here can no longer get the buyer's address or send
its tracking number to eBay. A sale Inventory has not recorded yet, or that waited
for the seller's answer, no longer reduces stock. The disconnect logs how many open
orders and unrecorded sales it forgot, with the connection ID and no order details.

These eBay records stay:

| Record | Why it stays |
| --- | --- |
| `channels_ebay_closed_accounts` (account ID only) | Refuses any later authorization for the account |
| The emptied `channels_ebay_seller_bindings` row | Disconnect records refer to it |
| `channels_ebay_disconnect_records` | Shows access ended here, that eBay's side is `unconfirmed`, and that the seller must remove access on eBay |
| `channel_connections` and `channels_connection_facts` | Show the connection as `disconnected`: IDs, environment and times. Projected from connection events, and the disconnect empties the credential reference and setup |
| `channel_connection_health`, `channel_health_observations` and `channels_ebay_credential_refresh_outcomes` | Health history by connection ID: states, reason codes and times; no token |
| `channel_connection_attention` | Which health problems the seller was shown and how each ended: IDs, reason codes and times |
| `channels_ebay_setup_lifecycle` and `channels_ebay_setup_cycles` | Projected from connection events; IDs, times and results |
| `channels_ebay_listing_census_reservations` | Counts toward the shared daily eBay limit; swept after two days |
| `channels_ebay_shipments` | Order and tracking identifiers, so a rebuild neither sends tracking again nor reports a false failure |
| Finished `channel_outbound_operations` rows, with their payload | The listing title, description, price and quantity we sent or meant to send; no buyer data. Their sequence stops a replayed listing change from being queued again, and the event history holds the same content |
| `channel_outbound_lanes` | One row per listing beside those operations: IDs, and why and when its queue stopped |
| `channel_fulfillment_orders` | eBay order number, status and times; no buyer data. Stops an order from being handed to shipping twice. The disconnect empties the eBay status of open orders |
| `channels_connection_publication_settings` | The seller's title and description wording, exclusions, limits and price increase. Projected from event history, so a rebuild would bring a deleted row back |
| `channels_channel_mappings` | Category and condition matches with the listing ID behind each; projected from the same events |
| `channels_connection_shipped_message_settings` | The seller's message wording for TCGplayer orders, so an eBay connection normally has no row; projected from the same events |
| Accepted orders, recorded sales, listing links and event history | Orders, stock and the audit trail still depend on them |
| `channels_ebay_account_deletion_receipts` and completions | eBay's own notices, on their own 30-day expiry |
| `channels_ebay_notification_key_names` | The names of eBay's own signing keys, of which a process reads the newest eight per environment; nothing about a seller or buyer |

#### TCGplayer

The closure sets `closed_at` in `channel_tcgplayer_seller_binding_accounts`. From
then on the account cannot connect or activate a channel, pair an extension or
import order history. The disconnect revokes the extension's grant and closes its
pairing, so an installed extension gets no more work and nothing it sends is
accepted. The worker runs the closure and can end a grant in Auth, but not issue or read
one. The disconnect also deletes the seller's TCGplayer identity and market evidence
requests; `channel-seller-market-evidence-erasure` does the same for connections
that already ended.

The closure then deletes, for every TCGplayer connection the account ever had:

- what the extension sent, including buyer names and addresses
  (`channel_connector_inbound_payloads`);
- copies of the seller's TCGplayer inventory (`channel_inventory_snapshots`, their
  rows and `channel_export_schema_pins`);
- imported order history (`channel_order_history` and its revisions, files, members
  and scans);
- the extension's queue: order pulls, Live exports, their schedules, SKU read
  claims, dispatch windows and shipping checks.

It deletes in batches of 5,000 rows, and stops after 200 batches and asks to be
delivered again, so later closures wait behind a very large shop. A seller's own
disconnect deletes none of this. What the extension sent is still deleted after its
usual 7 or 90 days; the rest stays while the account is open.

Work still waiting when a connection ends, by the seller or by closure, is closed
by the outbound recovery pass. A listing change fails as `connection-disconnected`.
A shipped mark fails as `not-connected`, and Fulfillment asks for it to be done by
hand. Work the extension already holds keeps its lease, because it may have reached
TCGplayer and nobody can report on it any more. When the lease runs out, work that
may have been done ends as unknown; a listing change that was never uploaded is
closed like waiting work.

An order accepted here but not shipped loses the buyer's address, so the seller
finishes it on TCGplayer. An order the extension sent that was never read here is
forgotten. The closure logs how many, with the connection ID and no order details.

These TCGplayer records stay:

| Record | Why it stays |
| --- | --- |
| `channel_tcgplayer_seller_binding_accounts` (account ID and closure time) | Refuses any later connection, pairing, import or evidence for the account |
| `channel_connections`, health, attention, liveness and reconciliation rows | As for eBay: IDs, states, reason codes and times |
| `channel_connector_pairings` and `channel_connector_audit` | Closed pairings and what the extension asked for: IDs, results and times |
| `channel_connector_inbound_events` | Order number, kind and time of each message, without its content. Stops a repeated message from being read as new |
| Order observations, their lines, pull results and order attention | Order number, items, quantities, prices and status; no buyer data. Recorded sales and stock depend on them |
| `channel_fulfillment_orders` and their observations | Order number, status and times; no buyer data. Stops an order from being handed to shipping twice |
| `channel_tcgplayer_row_handovers` and `channel_order_absorption` | Decide whether a sale still waiting for the seller already left the stock count |
| Finished `channel_outbound_operations` and `channel_tracking_writeback_operations`, lanes and settlement receipts | What we asked TCGplayer to change and what came back. Their sequence stops a replayed change from being queued again |
| `channel_sync_runs` and their rows | The listing changes in each file and how each ended |
| `channels_manual_sync_clamp_status` and consumer cursors | Projection state: IDs, positions and times |
| `channel_recorded_sale_receipts` and `channel_missed_sale_gaps` | A hash of each sale's identity, with run numbers, a reason code and times. Show which sales reached stock, and stop one from being recorded or reported as missed again |
| `channel_drift_decisions` and `channel_drift_decision_operations` | Which differences between TCGplayer and Chase Sets the seller accepted or asked us to send again: listing IDs, hashes and times. The operations stop a repeated command from acting twice |
| `channel_provider_rate_state` | One row per marketplace and environment, shared by all sellers: request counts and times. It names no account or connection |
| Publication settings, mappings, message wording, listing links, recorded sales and event history | As for eBay |

## Outgoing Integration Events

- `channels.connection.connected`
- `channels.connection.activated`
- `channels.connection.paused`
- `channels.connection.resumed`
- `channels.connection.disconnected`
- `channels.connection.health-changed` (closed `ChannelHealthChanged/v1` payload)
- `channels.connection.attention-opened` (closed `ChannelAttentionOpened/v1` payload)
- `channels.connection.attention-resolved` (closed `ChannelAttentionResolved/v1` payload)
- `channels.channel-publication-configuration.settings-replaced`
- `channels.channel-publication-configuration.mapping-candidate-recorded`
- `channels.channel-publication-configuration.mapping-review-decided`
- `channels.channel-listing.desired-state-changed`
- `channels.channel-listing.publication-blocked`
- `channels.channel-listing.publication-recorded`
- `channels.channel-listing-reconciliation.run-enqueued`
- `channels.channel-listing-reconciliation.chunk-drained`
- `channels.channel-listing-reconciliation.run-settled`

## Invariants

1. Every Channels term has one defining context glossary heading.
2. Setup is resolved from the persisted provider and two-value Channel
   environment; requests cannot select an environment or replace setup on resume.
3. Inventory remains the source of stock truth; Channels owns only the
   channel-facing connection and synchronization language moved here.
4. Identity remains the source of Account capability and standing truth.
5. Marketplace Listing is the only source of the amount/currency price pair;
   incomplete historical pairs block and are never assigned a default.
6. Desired-state sequence, Marketplace listing revision, desired-state hash,
   publication operation ID, and consumer payload digest are distinct identities.
7. TCGplayer composition uses Staged state only; Live is channel truth and
   never a quantity-delta basis.
8. The policy-served batch cap is independent of unknown provider capacity,
   and every reservation member receives exactly one acknowledgement.
9. Health never writes the seller lifecycle. `failing` is a system pause read
   through `connectionHealth.readConnectionHealth`; seller `paused` clears only
   through the seller command. Verified inbound sale availability is independent
   of both pauses. `healthAvailability.pollingAllowed` describes outbound
   eligibility, not reconciliation eligibility: unknown health reports it false,
   but production reconciliation reads `systemPaused`, set only for `failing`.
10. Claimed reconciliation reads persisted snapshots through #7034; it never
    invokes a claimed provider. An incomplete source never proves absence.
    Its drift health says only whether the Live evidence is usable. A listing
    difference stays visible as attention without pausing the connection.
    An extension change is compared only once a Live readback proves it, and an
    export older than that proof never overrides it. A sale the channel shows
    before its order is imported is a difference until the import. A quantity
    the seller raises back to exactly what Chase Sets last sent is not seen.
    `readListingDifferences` lists what the last run found with the price and
    quantity on each side, and `settleListingDifferences` answers each listing
    on its own: keep leaves the channel's values until Chase Sets next changes
    the listing, restore queues Chase Sets' own. Each answer names the exact
    difference the seller saw, so it never applies to a newer one. A listing
    leaves the list and the attention count once it is answered or a change to
    it is waiting to be sent.
    An eBay connection has no such run. `channels.ebay-listing-comparison` reads each
    managed listing about every six hours instead, up to 50 of one seller a minute, and
    answers through the same two calls. Two looks in a row must agree before anything is
    shown, so an edit on eBay that Chase Sets overwrites within those minutes is not
    reported. A listing that ended on eBay is recorded as a listing check would record
    it, listed under `ended` while it is still for sale here, and put back only by the
    seller. One that is up again under another number holds its item back from new
    listings until the seller's next listing check.
    `channels.listing-recheck` looks the other way: once a day it composes each connection's
    listings again and queues only what differs from what was last wanted. It is off by default.
11. Seller, health, and operator holds block outbound provider work only;
    eligible active/paused inline reconciliation still acquires bounded sales
    through the existing recorder. Its held completion is non-clean, retains
    unobserved state drift and repush intent, and cannot supply healthy authority
    or auto-resume. Unknown sale authority and exceptions retain their failure
    paths. Held inline runs always record actual `source:sales` settlement, so a
    held sale outage may open a new drift generation where an unheld outage would
    not. Ordinary held sweeps reduce the lookback blind interval; they do not
    guarantee recovery after unavailable authority or an outage beyond lookback.
    Independent account-scoped Inventory recording and effects on other
    connections remain admitted; claimed local snapshot processing is unchanged.
    A TCGplayer health or Inventory cutover hold still admits the Live export,
    because newer Live evidence is what releases it, and a health hold also
    admits the order pull. Listing and tracking writes stay held. An operator
    stop or seller pause holds these reads too.

## Connection Health

`ChannelsServices`, exported from `@chase-sets/channels/server`, includes
`connectionHealth.submitObservation`, `readConnectionHealth`, and
`listOpenReasonGenerations`, and `sweepConnectorLiveness`. Trusted producer slices submit the recursively
closed `ChannelHealthObservation/v1` contract. An ordinary source work ID is a SHA-256
digest of immutable producer, connection, authority, operation mode, setup,
schedule and policy identities, generated by `deriveChannelHealthSourceWorkId`.
Connector Liveness instead retains the canonical JSON tuple of producer kind,
connection, pairing, heartbeat revision and served policy identity, with the
pairing ID as fingerprint. Its sweep consumes the served window, never resolves
transport policy again, and closes with the original opening work ID, attempt
and due time. Ordinals 2, 3 and 4 mean heartbeat resumed, pairing superseded and
pairing removed; removed takes precedence over superseded over resumed.
Attempt and result ordinal are separate positive integers. Each full tuple is
immutable: replay is inert and a conflicting terminal is refused. An attempt
counts at most one failure and may resolve it with a later success ordinal;
the retained opening tuple supports that resolution. A later attempt counts once.

The controller-owned `channels.connection-health/v1` policy retains `900/3/5`
for window seconds, consecutive failures, and trailing failure budget. Each
value is an integer in `1..2592000`. This is engineering law, not a provider
limit or a new approval, under #7350 comment 5483791378. Connector Liveness uses
the ruled single-failure threshold under #7328 A.7. The sweep admits that producer;
the periodic caller remains owned by #7934.

Health is `unknown` without authority, `degraded` while a reason is open, and
`failing` when any open reason reaches either threshold. `healthy` requires
closed authority for the eight baseline reasons, without requiring a liveness
reason for a never-paired connection. Partial successes do not
invent historical authority. Counters are per reason and fingerprint generation;
success resets consecutive failures while retaining distinct trailing failures.
A changed fingerprint starts a new generation. An already failing reason stays
paused until a matching success, including across fingerprint and policy changes.
After liveness recovery, a later series opens a new generation even on the same pairing.
The opening work ID, attempt and occurrence time remain available to later
liveness closure consumers.

| Connection state | Health observations | Health availability: outbound publication/polling | Inline sale reconciliation | Independently verified inbound recording |
| --- | --- | --- | --- | --- |
| pending-setup | admitted for all four health states | held | ineligible | available |
| active | admitted for all four health states | allowed only for healthy/degraded with valid policy | eligible, including outbound holds | available |
| paused | inert for all four health states | held | eligible, sale-only | available |
| disconnected | inert for all four health states | held | ineligible | available |
| absent or unrecognized | rejected | held | ineligible | unavailable |

The health availability columns describe `healthAvailability`, not a provider-call
gate. Reconciliation composes seller pause, `systemPaused` and operator holds;
provider-key/connection-ID kill switches and unavailable policy suppress inline
state work, not sales. Pending/disconnected reconciliation makes no state or sale
provider calls; that exclusion does not change independently verified recording.

Each read/intake serializes on the canonical connection stream before loading
its complete lifecycle, so a lagging connection projection cannot admit work.
The persistent health row and tuple ledger commit together with health facts.
Snapshot writes compare evaluation generation, policy revision, state, and the
entire reason vector (including every generation and fingerprint).
The liveness sweep additionally locks connection then authority rows and compares
the complete candidate snapshot plus the settled connection-projection generation
before intake. A missing authority or rebuilding projection cannot authorize a write.

Policy resolution uses the actual Platform Policy machinery with a fresh cache
inside the transaction. A shared document-table lock also protects the absent
candidate from a concurrent insert. The first read/intake that sees a changed
policy atomically activates its revision for that connection, increments the
evaluation generation and re-evaluates retained failures in the new window.
Old claims become inert; loosened thresholds never close reasons or resume a
pause. Malformed values make policy unavailable. Policy reads do not advance
the last real observation timestamp. Re-evaluation is time-bounded by the policy
window, with an index on connection and occurrence time; it has no count cap.

Reconciliation #4382 remains responsible for connecting its landed drift
producer and hold reader to this service and proving its AC5/AC6 integration.
Attention #7930 and liveness #7933 own their downstream behavior.

## Operations

The TCGplayer phase-1 manual-sync pilot operator procedures live in
[Channels Pilot Operations](../../docs/runbooks/channels-pilot-operations.md).

## Connector Pairing

Auth owns the separate public PKCE connector client and rotating grant mechanism.
Channels owns one-use, ten-minute pairing codes and the one live pairing per
connection. The seller's current membership and `channels.manage` permission
authorize pairing. Connector credentials never resolve an agent or seller actor.
The credential mount is `/channel-connector/oauth`, outside the authenticated
seller `/api/channels` mount. The existing connection detail owns code generation,
expiry, current pairing, and unpair controls.

`connectorFeed.readAuthority` returns the bound connection, pairing, grant, and
current inbound state: `absent`, `live`, or `revoked`. `withAuthority` keeps the
canonical connection stream locked while an admitted consumer runs. Both active
and paused connections retain write-only ingest authority after the grantor loses
membership; claim and report require current membership. Pending setup and
disconnected connections never admit connector operations. Claim transport records
a fenced last-seen observation and served poll window before calling the outbound
producer. Pairing itself does not reserve work or evaluate inbound coverage.

Supersession, unpair, and disconnect revoke Auth authority before closing a
pairing or publishing its replacement. Auth and Channels have separate databases:
if Channels rolls back after revocation, the old row may remain paired but its
revoked grant cannot authorize work. Repeated cleanup reconciles that state;
pairing identities are never reopened. Code consumption and cleanup serialize
on the canonical connection stream and compare pairing revision/state. Pairing
transition facts and the indexed lifecycle state commit in one Channels transaction.
If Auth commits issuance before Channels rolls back consumption, the grant has no
paired authority. Regeneration revokes by the complete pairing binding before
replacement; Auth also enforces one unrevoked grant per connection. The credential
lifecycle tables are durable state, not disposable projection caches.

The extension's own revoke request (`POST /channel-connector/oauth/revoke`) also takes an access
token that has expired, as long as it is the grant's latest and the grant has not ended. Every other
request refuses an expired access token.

One request boundary appends one credential-safe audit row. Identities are null
until resolved from owned state. Tokens, codes, verifiers, cookies, request bodies,
and exception text never enter pairing events or audit rows.

## Tests

Run `pnpm --filter @chase-sets/channels run test:watch` for the watch-mode inner
loop. Use `test:unit` for the tests that need no database and `test:db` for every
`*.db.test.ts` file, which need a disposable PostgreSQL. They include health
replay, policy revision, generation interleavings, the complete day-after state
matrix, and manual-sync projection rebuild and seed scenarios.
