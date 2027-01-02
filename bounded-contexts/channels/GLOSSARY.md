# Channels Glossary

This glossary defines the canonical marketplace language for native and
external sales-channel connections. These terms reserve Channels ownership;
they do not imply shipped connection behavior.

## Sales Channel

A **Sales Channel** is an external or native commerce surface connected to an Account.

## Channel Connection

A **Channel Connection** is the linked relationship between a Chase Sets Account and a Sales Channel.

## Storage Location Authority

**Storage Location Authority** is the account-scoped Inventory read that proves a
Storage Location's current lifecycle and committed stream revision before a
Channel Connection binds it. An archived location is retired authority.

## Connector

A **Connector** is a client authorized for one Channel Connection through a
separate Auth-issued grant. It is neither an agent nor a seller actor. Current
pairing and connection state constrain every operation.

## Connector Pairing

A **Connector Pairing** binds one Connector grant to one Channel Connection after
a seller consumes a one-use, ten-minute pairing code. Channels owns its identity
and lifecycle. Unpairing, replacement, expiry, and disconnect invalidate authority;
closed pairing identities never reopen.

## Connector Last Failure

A **Connector Last Failure** is the closed kind and time of the last piece of work
a paired extension could not finish, or whose result was not confirmed. Only the
extension keeps it, for one connection, until a later success, the seller's own
check of an unconfirmed change, or the end of the pairing. One the seller has to
settle is kept over a later one that passes by itself. It holds nothing from a
page, a credential or an order, and it is not a sync outcome: the platform's own
records decide what happened to the work.

## Connector Raw Export Retention

`createConnectorRetentionStore` owns encrypted raw-export custody and cleanup.
`downloadedAt` is the completed download instant, frozen across retries; it
supersedes `capturedAt` for the 24-hour raw-export deadline. `cleanup-failed`
keeps the connector provider-inert until cleanup succeeds. `upgrade-required`
refuses work while preserving a newer retained schema for its owning version.

## Channel Operation Feed

A **Channel Operation Feed** admits an authorized Connector poll and serves at most
one producer-owned reservation plus its poll window. Paused connections serve an
empty reservation without calling the producer. Inbound admission is write-only
and remains available after membership loss while the pairing and grant are live.

## TCGplayer Staged Import Dispatch Policy

`TcgplayerStagedImportDispatchPolicy/v1` serves the product's minimum request-start
interval for all provider requests within a founder Staged Import Batch, including
Live, Staged and summary reads. The initial floor is 60 seconds; 600 seconds is an
engineering bound, not a provider capacity claim. A reservation that also moves its
proven batch to Live may dispatch for up to 900 seconds. A Staged Import Capture Plan
binds the complete ordered maximum request sequence and enforced durations to its
capture, executor, reservation, members and composed batch. Without that
capture-derived plan, staged-import enablement is unavailable. The guarded send
port supplies neither an executor nor provider qualification. Standalone Export
From Live is a separate executor and receives no cadence authority here.

## Staged Import Field Classification

A **Staged Import Field Classification** is the closed Channels record that
declares every staged-import envelope field and its derived source. A
`candidate-unverified` classification is a testable hypothesis, never founder-
session authority.

## Staged Readback Verdict

A **Staged Readback Verdict** is the closed, counts-only result of comparing
the worker-authorized pre/post staged exports with the composed members. It is
`applied` only when completeness, identity, member projection and non-member
stability all hold; otherwise it is unknown or basis-diverged. An upload adds to
the quantity already pending in a member's Staged row, so a member that declares a
pending basis is `applied` only when the row then shows the sum of both.

## Staged Leftover

A **Staged Leftover** is a pending quantity and price that Chase Sets' own upload
left, or may have left, in a listing's Staged row because no Live read proved the
change. Channels names a listing's leftovers from its newest Connector-Readback
Runs. A Staged row that reads exactly as one is finished by the next change: the
extension uploads only what the target still lacks and moves the row to Live. Any
other pending value is someone else's edit, and the listing is held.

## Connector Liveness Authority

**Connector Liveness Authority** is the never-deleted, lockable current row for a
connection's pairing generation and admitted heartbeat. Pairing changes clear the
heartbeat, not its monotonic revision. Missing authority admits no liveness decision.

## Connector Liveness

**Connector Liveness** is the health reason opened by one missed policy-served
poll window. Only the periodic sweep detects absence and recovery. Its series
identity is the canonical JSON tuple of producer kind, connection, pairing,
heartbeat revision and served policy identity. A close reuses the opening window,
attempt and series, with ordinals 2 (heartbeat resumed), 3 (pairing superseded)
and 4 (pairing removed), in reverse precedence order. A never-paired connection
has no liveness reason. Seller pause and disconnect freeze existing generations.

## Connector Liveness Sweep

The **Connector Liveness Sweep** is the periodic worker pass that observes missed
served poll windows and recovery through Connector Liveness Authority. It updates
health, not seller status; outbound admission reads the resulting system pause.

## Served Policy Identity

**Served Policy Identity** hashes the exact transport policy value and document
metadata selected for an admitted poll in the Channel Operation Feed. Here,
"served" means selected at admission, not delivered to the connector. Reservation
failure retains that snapshot; it does not prove a response carried the window.

## Connector Inbound Retention Class

A **Connector Inbound Retention Class** is the one closed retention window each
admitted inbound kind belongs to: `inventory-snapshot` (export, 604800 seconds)
or `order-observation` (order, 7776000 seconds). The payload is deleted strictly
after server admission plus the window, measured on the deleting transaction's
clock; the admitted identity, order, cursor and horizon remain and an expired
read returns `expired`.

## Operation Acknowledgement

An **Operation Acknowledgement** reports the complete producer reservation outcome
vector with unchanged attempt, generation and desired-state sequence. Only the
producer settles it; an identical replay returns the same empty success response.

## Channel Order Fulfillment Observation

A **Channel Order Fulfillment Observation** is a closed, revision-qualified
shipping observation joined to committed External Channel Sales. Admission is
transport evidence, not acceptance. Before a matching sale it waits; after 24
hours it contributes `channel-order-sale-absent` to the existing Channel Action.
An unmapped order contributes `channel-order-unmapped`. Neither is connection
health or a reason to pause other orders. Sale and mapping recovery resolve only
the affected order reasons. Accepted ship-to is immutable; subsequent status
facts contain no address, lines, or money.

**Accepted Ready to Ship membership** is the bounded connection/reference read
of the latest accepted fulfillment observation's captured provider status. Both
list and detail `Ready to Ship` qualify. It is retained with the accepted order,
not reconstructed from translated `active`, transport admission, or projections.
Older accepted rows without a retained status are unknown and excluded. Payload
and candidate expiry do not erase this PII-free fact.

### Order Fulfillment Observation

**Order Fulfillment Observation** is the event name for a Channel Order
Fulfillment Observation. Channels publishes the accepted snapshot once and
publishes later status changes without repeating the shipping address.

## Channel Order Fulfillment Observation Reference

A **Channel Order Fulfillment Observation Reference** identifies one observed
revision of an external order. `composeChannelOrderFulfillmentReference` is the
single composer: browsers import it from `@chase-sets/channels/client`, and
Channels' own server code from its slice's domain file. It consumes two
validated nonempty strings and returns `tcf.v1:` followed by lowercase SHA-256
hex of the UTF-8 compact JSON tuple
`["channel-order-fulfillment/v1", externalOrderReference, providerObservedRevisionOrDigest]`.
It preserves case, whitespace, Unicode and tuple order; it does not normalize
observations or qualify provider revisions.

The #7795 interpreter and #8613 connector producer must import this composer,
including their fixtures and seed paths, when they land. #7795 owns the digest of
the bounded, closed normalized observation when no qualified provider revision
exists: status, content and full/status-only variant participate; pull identifiers
and volatile capture times do not. Equal order/content across pulls therefore
keeps the reference; changed status/content/variant changes it. Neither a raw JSON
tuple, a bare order number nor a pull-qualified sale reference is this wire spelling.

The inbox identity remains `(connectionId, inboundKind, externalReference)`;
the reference does not replace connection isolation or kind separation. There is
no legacy spelling fallback. Actual legacy fulfillment admissions require a
bounded migration before introducing a writer. Manual-kind ingress (#7031) is
not a fulfillment consumer. This encoding changes no sale identity, observation
schema, join, status, currency or retention contract.

## BYO Channel

A **BYO Channel** is an account-supplied Sales Channel connection that Chase Sets supports without owning the external storefront.

## Channel Account

A **Channel Account** is the external account identity linked to a Chase Sets Account for a Sales Channel.

## Channel Authorization

A **Channel Authorization** is the consent that allows Chase Sets to act with scoped access on a Sales Channel.

## Channel Credential

A **Channel Credential** is the secret or token reference used to access a Sales Channel.

Channels owns encrypted, non-replayable custody separately from the connection's
reference and from captured provider authorization. `ChannelCredentialEnvelope/v1`
authenticates the immutable account, provider, environment, connection and row
identity together with both counters and key metadata. Token generation changes
only with token material; envelope revision changes on every actual rewrite.
`ChannelOAuthTokenSet/v1` is the closed canonical plaintext format. Readability does
not establish provider-valid authority.

## eBay Account-Deletion Receipt

An **eBay Account-Deletion Receipt** is a 30-day, encrypted record of one admitted
eBay account-deletion notification. Its root-qualified subject fingerprint is
stable across seal-key rotation. A duplicate never extends expiry or rewrites
the envelope. A receipt is not evidence that operator-held data was erased.

## Account Closure

**Account Closure** is what Channels does with a seller's channel connections when
their Chase Sets account closes. It ends every connection here and removes the
private data behind it. It is not a deletion of the seller's eBay or TCGplayer
account, and not evidence that eBay withdrew its grant. The README lists what is
removed and what stays.

## Channel Webhook

A **Channel Webhook** is the inbound event subscription configured for a Sales Channel.

## Channel Health

**Channel Health** is the account-visible operational state of a Sales Channel connection.
It is separate from the seller-owned connection lifecycle: `unknown` has no
complete healthy authority, `healthy` has every reason closed, `degraded` has an
open reason below its failure thresholds, and `failing` is a system pause.
Reason generations bind a fingerprint and retain their opening work lineage.
System pause holds outbound publication and channel-state polling, not bounded
inline sale acquisition for eligible active or paused connections. Independently
verified inbound sale recording remains available; neither path clears a seller
pause. Sale-only reconciliation is partial observation, never clean or healthy
authority. Unknown health is not itself the reconciliation system-pause predicate.
For TCGplayer, an open `drift` reason means the Live evidence is missing, stale or
unreadable, and a newer usable Live export closes it. Listing differences are
Channel Drift attention and never pause the connection by themselves.

## Channel Action

A **Channel Action** is the single shared Seller Desk item for a connection's
unresolved health attention and independently owned manual sync work. Resolving
a health generation neither closes its health reason nor ends manual work.

## Channel Sale Observation

A **Channel Sale Observation** is a closed, PII-free set of captured external
order line facts. Channels interprets it through Inventory's external sale
recorder; it is not an Order or a stock authority. Pull membership and transport
revisions do not change its immutable per-product-and-SKU sale identity.

## Sale Absorption Cutoff

The **Sale Absorption Cutoff** is the instant, kept per TCGplayer Channel
Connection, from which order-history details become Channel Sale Observations.
The seller sets it by turning automatic sales on. It is fixed once at the later
of that moment and the capture of the connection's newest Live Channel
Inventory Snapshot whose capture the Connector measured or the operator
declared. Repeating the command does not move it. Without a cutoff, order
history is kept and no sale is recorded.

An order sold at or after the cutoff records its sale once per order, product
and SKU. An order sold in the **Snapshot Capture Interval**, from six minutes
before that capture up to the cutoff, may or may not already be counted in the
snapshot: it contributes `tcgplayer-order-in-snapshot-interval` to the Channel
Action and never records a sale. Earlier orders stay history only.

A first-seen cancelled order records nothing. A later read of an absorbed order
that differs in its sale facts never rewrites the recorded sale: a cancellation
contributes `tcgplayer-order-cancelled` without putting stock back. It also tells
Inventory, once per recorded sale, so the units count toward their Listing's
quantity again. Once any
line of an order began recording, a read that shows other lines, such as an
added line or a replaced product or SKU, records no sale for any line: it is a
retried gap that contributes `tcgplayer-order-recording-refused`.

## Seller Market Evidence

**Seller Market Evidence** is TCGplayer market prices one seller's paired
Connector read for that seller's own pricing. Channels issues each request to
one connection, pairing and grant, naming the products, the endpoint policy and
the currency, and admits one answer to it under that grant before it expires.
The Connector removes the seller's own listings before numbering the other
sellers, so the admitted fact carries no seller identity. A token refresh keeps
the grant, so outstanding requests stay answerable; a replaced or revoked grant
cannot answer them. The connection's **TCGplayer Seller Binding** is shared with
the order history import: whichever reports first binds the connection to one
connection-salted seller digest, and either path refuses another signed-in
seller, recording the mismatch for the seller's status view; the binding is the
only stored copy of that digest. Channels publishes
`channels.seller-market-evidence.admitted` under a random per-connection
**Seller Market Evidence Subject**, never the account, connection or user, and
Pricing resolves the subject through Channels and keeps the rows out of every
shared estimate. Disconnect deletes the requests, subject and binding and
queues the subject alone; a later worker pass publishes
`channels.seller-market-evidence.withdrawn` for queued subjects in its own
transaction. Account closure is terminal: it deletes them all and the account
is never issued, admitted, bound or imported again. One lock row per account
serializes issuance, binding, history settlement, disconnect and closure.

Requests are issued from the Connector's idle claim, never on a seller click.
Once the seller grants TCGplayer read access (one browser prompt shared with
order history), a claim with nothing else to do may receive one request for
in-stock items linked to a TCGplayer product and SKU, never while an earlier
request is still answerable. During a long import of orders or card details, one
goes out every five minutes, after any new order. A **full read** takes one item
with up to 100 of its latest sales; it is an item's first read, and is repeated
every 90 days or when sales may have been missed. A **later read** takes up to three items with
only the newest page of 25 sales each. The two take turns while both are due, so
new items never hold up known ones. First reads start with items on sale, then
the most recent stock change; later reads start with items whose stock changed
since their last read, as a sale changes it, then the longest unread, each no
sooner than 20 hours after its last read. The wait for the next request counts
from the answer, not from the request: twice the time its pages take at the
Connector's starting pace, or fifteen minutes when any item's read failed or
contradicts itself, which also leaves that item unread. A request without an
answer expires fifteen minutes after it was issued. All these numbers are in
`connector-feed/domain/seller-market-evidence-pace.ts`. The Connector reads the
signed-in seller from TCGplayer, stops if it is not the bound seller, then reads
recent sales and the cheapest live asks without the TCGplayer session; price
history is never requested. Its own spacing, limits and stop on a refusal or
slow-down apply on top.

## External Order Reference

An **External Order Reference** identifies a provider order within one immutable
Channel Connection. Order contributions to a Channel Action retain this reference
and a reason independently of health and manual work. Mapping repairs resolve
only the affected gaps; backdated sales and cancellations remain visible.

## Channel Mapping

A **Channel Mapping** is the account-owned configuration that maps channel fields, SKUs, locations, or policies to Chase Sets terms.

## Channel Listing Link

A **Channel Listing Link** is the association between a Chase Sets Listing or Inventory Item and an external channel listing.

## Channel Publication

**Channel Publication** is sending a Channel Listing Link's current state to a Sales Channel.

## Channel Publication Facts

**Channel Publication Facts** are Channels-owned projections of authoritative Marketplace, Catalog, Inventory, and Channels streams used to compose publication without request-time cross-context reads.

## Channel Composition Profile

A **Channel Composition Profile** declares which provider-neutral publication draft dimensions Chase Sets supplies for one provider and environment, with explicit bounds and derivation evidence.

## Channel Publication Settings

**Channel Publication Settings** are the account-owned title, description, category, and listing-exclusion choices for one Channel Connection.

Nothing is published to a connection without them. Starting to sync a channel saves the defaults:
every category, no limits and no exclusions. `categoryAllowlist: string[] | null` is every category
when `null` and none when empty.

A **Channel Publish Quantity Cap** on Channel Publication Settings bounds every listing's published quantity on that connection.

A **Channel Low-Stock Withhold** on Channel Publication Settings keeps low-stock listings off that connection.

A **Channel Price Increase** on Channel Publication Settings raises every listing's price on that connection.

## Channel Low-Stock Withhold

**Channel Low-Stock Withhold** is a connection-wide threshold that withholds a listing
in shared-pool mode when Available Quantity (total minus active holds, before buffer
or caps) is at or below it. `lowStockWithholdUnits: number | null` is off when `null`,
otherwise an integer `1..1000`. Partitioned allocation ignores it. Other connections
and the Chase Sets marketplace are unchanged. Withheld stock is not sold out:
`low-stock-withheld` blocks new publication and requests delisting of published links.
Recovery retains the external identity. Synchronization is asynchronous, not a stock
reservation or a guarantee against overselling.

## Channel Price Increase

**Channel Price Increase** is a whole percent added to each listing's Chase Sets price on one connection,
rounded to the nearest cent, so a channel with higher fees can cost buyers more.
`priceIncreasePercent: number | null` publishes the same price when `null`, otherwise an integer `1..100`.
It only raises: a channel never publishes below the seller's Chase Sets price, and Chase Sets itself is unchanged.
It is not added to a price the Listing names for the channel.

## Channel Price

**Channel Price** is the price a Listing names for one channel, in `channelPrices` on Marketplace's listing events.
The channel publishes exactly that amount. `channelPrices` names one channel as the `reference`, whose price the seller
or repricing sets, and always a price for both TCGplayer and eBay. Without it every channel starts from the Chase Sets
price. An amount that can't be read leaves that channel without a price, never with the Chase Sets price. Releases read
it, but Marketplace does not write it yet. It is not an Accepted Target Price, which belongs to a channel-only Listing.

## Channel Minimum Price

**Channel Minimum Price** is the lowest final price a connection publishes. `minimumPriceAmountMinor` is absent while
off, otherwise whole cents. Releases read it, but nothing saves or applies it yet.

## Channel Unmatched Condition

**Channel Unmatched Condition** says what a connection does with a card in a condition its channel has no name for:
`state`, `near-mint` or `skip`. `unmatchedCondition` is absent for `state`. Releases read it, but nothing saves or
applies it yet.

## Channel Publish Quantity Cap

**Channel Publish Quantity Cap**: max units per listing, per connection, with the per-item Inventory partition as the only override.

`publishQuantityCap: number | null` — `null` means no cap; otherwise an integer `1..1000`.

## Channel Publication Eligibility

**Channel Publication Eligibility** is the complete fail-closed decision that a Channel Listing Link can publish, update, or delist from current facts, settings, mappings, references, and profile.

## Channel Publication Blocking Reason

A **Channel Publication Blocking Reason** is a closed code naming one unmet condition of
Channel Publication Eligibility for a Channel Listing Link. Configuration reasons name an
account or profile condition and short-circuit before listing reasons. The codes recorded on
a blocked Channel Listing Link are account-readable on the Channel Publication detail surface.

## Channel Listing Desired State

**Channel Listing Desired State** is the closed, versioned publish, update, or delist intent composed for one Channel Listing Link.

## Channel Listing Reconciliation Run

A **Channel Listing Reconciliation Run** durably pages every listing affected by a multi-row fact or configuration change and records complete or failed settlement.

## Channel Provider Registry

The **Channel Provider Registry** is the account-independent, immutable table of provider descriptors keyed by provider and environment.

## Channel Provider Descriptor

A **Channel Provider Descriptor** declares one provider's identity, setup requirements, and optional publication capability.

## Channel Sync

**Channel Sync** is the Channels workflow that reconciles Inventory stock facts with an external Sales Channel.

## Channel Sync Run

A **Channel Sync Run** is the execution record for one Channel Sync attempt.

## Connector-Readback Run

A **Connector-Readback Run** is a Channel Sync Run composed by the seller's
paired extension from its own prior Staged read instead of a Snapshot Basis. The
extension binds it on the server, through the connector report route, after the
prior read and before its first provider write. The server rebuilds the run from
its own claimed operations and the seller's current links, recomputes the batch
digest, and records the upload attempt at binding, so a lost response settles
from `awaiting-verification`. The run id is deterministic from the batch digest;
an identical replay returns the same run and any other binding for the
reservation is refused. It settles only as itself and only as an unknown Staged
outcome: a Staged observation is never a publication result, and it never feeds
the applied membership that snapshot reconciliation reads.

## Channel Sync Error

A **Channel Sync Error** is the actionable failure captured during Channel Sync.

## Channel Inventory Snapshot

A **Channel Inventory Snapshot** is channel-reported quantity state captured for reconciliation; Inventory remains the source of stock truth.

## Snapshot Staleness

Claimed TCGplayer reconciliation reads persisted Live snapshots and authoritative applied batch membership.
It compares present listings and warns about stale captures and quantity drops not explained by recorded original sale facts.
Recent sales coverage remains unverified: a listing-settled run can close drift attention and recover drift health,
but never records a clean run, last-clean time, or a connection-level In sync result. Ready to Ship intake is unchanged.

**Snapshot Staleness** is the age of an attributed (operator-declared or connector-captured) Live capture relative to
the reconciliation run clock. Age strictly beyond the configured window is stale;
missing, unattributed, invalid, future, or non-increasing capture evidence is unknown.
Both require Channel Action attention. Fresh age never proves snapshot completeness.

## Channel Outbound Operation

A **Channel Outbound Operation** is one durable instruction Channels issues against a Channel Connection's provider. A listing-subject operation is a publish, update, or delist for one Channel Listing Link and is the only kind that enters Outbound Operation Lanes, listing supersession and Link writers; a connection-subject operation (below) targets the Channel Connection itself.

## Tracking writeback

A **Tracking Write-Back** is a connection-subject Channel Outbound Operation that submits one purchased parcel's carrier and tracking identifier for one external order. Its settled fact records the applied, rejected, or outcome-unknown result without changing listing publication state.

## Connection-Subject Channel Outbound Operation

A **connection-subject Channel Outbound Operation** is a Channel Outbound Operation whose subject is the Channel Connection itself, not a Channel Listing Link. It carries no listing identity, revision or desired-state sequence, never enters an Outbound Operation Lane, listing supersession or Link writer, and shares the claimed reservation, lease, attempt, generation and settlement receipt fences. Contract: `features/outbound-sync/domain/contracts.ts`.

## Channel Live Export

A **Channel Live Export** (`tcgplayer-live-export`) is one connection-subject
Channel Outbound Operation requesting one Export From Live capture and its derived
Channel Inventory Snapshot. Channels schedules at most one unsettled export per
paired connection on a boundary-anchored cadence. A capable connector reserves it
alone. Complete, unknown and abandoned reports are terminal; the next due boundary
has a new export identity. An expired unreported attempt retains its identity under
a new claim fence. HTTP 202 proves admission only, not consumer acceptance.

A **Live Export Handoff** is the connector journal's durable record of one claimed
export's sealed raw file: its raw export identity, file digest, download instant,
byte length and single derived post (`tcgx.v1:` reference; planned, dispatched,
captured202; the parsed row count from dispatch onward). It is journaled before
parse, so recovery resumes or reports unknown and never refetches; a same-operation
re-claim carries it unchanged. The worker GET is bound by the closed
`TcgplayerLiveExportAuthority/v1` constant. Owners:
`features/connector-client/domain/tcgplayer-live-export-executor.ts` and
`features/connector-client/domain/live-export-authority.ts`.

## Channel Order Pull

An **Order Pull Handoff** is the connector journal's durable allocation and
required-admission plan for one claimed Channel Order Pull. It closes each
member's immutable bundle before its first post, retains unread work, and
distinguishes captured admission responses from producer-owned acceptance.
Fulfillment bytes remain volatile; recovery rereads the member and must match
the retained identity, status, variant and canonical digest.

A **Channel Order Pull** (`tcgplayer-order-pull`) is the connection-subject operation
that advances Ready to Ship intake under `ready-to-ship-intake/v2`. `nIntakeReadMax`,
`nListReadMax` and `fMax` bound a job's allocated reads, never account population.
The six governed timing/post ceilings budget that allocation inside the unchanged
deadline and lease. Chunk and traversal codec bounds are not governed numeric fields.

A **burst** freezes selector/policy and session/frontier traversal across jobs.
Its **checkpoint** records bounded traversal progress, qualified gap count and
remaining work; its digest binds the predecessor's attempt and claim generation
to one successor. `continuation-required` advances pages, unread references or a
due follow-up tail without waiting for the next idle poll. The successor is
claimable at commit but cannot execute before `providerNotBefore` or bypass fresh
budget, lease and connection authority. A posted-unaccepted-only burst stays
`order-pull-pending` at idle cadence, never complete or immediately spinning.

`order-pull-complete` requires exhausted qualified traversal and owner-accepted
members. `order-pull-gaps` instead records explicit qualified unresolved gaps;
neither transport admission nor a local/projection record establishes membership.
`order-pull-unknown` retains committed work under the existing error policy, and
`abandoned` returns the same pull for a fresh claim. Contract:
`features/outbound-sync/domain/order-pull.ts`.

## Outbound Operation Lane

An **Outbound Operation Lane** is the per-connection, per-link ordering and isolation boundary that holds at most one pending and one in-flight operation.

## Outbound Operation Attempt

An **Outbound Operation Attempt** is one fenced execution of an operation under a unique attempt identity and increasing claim generation.

## Claimed Operation Reservation

A **Claimed Operation Reservation** is an atomic, leased, disjoint assignment of claimed-mode operations to one connector or manual claimant.

## Staged Import Batch

A **Staged Import Batch** is the ordered TCGplayer CSV payload composed for one Channel Sync Run against one Snapshot Basis.

## Snapshot Basis

A **Snapshot Basis** is the immutable Staged Channel Inventory Snapshot used to calculate quantity deltas and preserve provider-authored listing fields.

## Channel Export Surface

A **Channel Export Surface** identifies whether a channel export reports Live truth or Staged composition state.

## Mapping Bootstrap Candidate

A **Mapping Bootstrap Candidate** is a real category, condition, or attribute source-key discovery submitted for Channel Mapping review; a local sync refusal is not a candidate.

## Manual Sync Panel

The **Manual Sync Panel** is the authorized Channel Connection surface for composing, downloading, recording, and verifying one manual Staged Import Batch round trip.

## Channel Inbound Coverage

**Channel Inbound Coverage** states whether a Sales Channel currently supplies authoritative inbound sales visibility; missing or unknown authority is dark.

## Channel Inbound Clamp

A **Channel Inbound Clamp** is the Marketplace-owned, revision-fenced pause of every active account Listing represented by a genuine Channel Sync Run while Channel Inbound Coverage is dark.

## Channel Drift

**Channel Drift** is a divergence between a Channel Listing Link's expected material state and qualified channel-reported state. Inline comparison uses complete channel-state authority. Claimed Live comparison uses present-row source authority: a current, uniquely identified USD row from one bound snapshot, fully read within local bounds, with authoritative applied membership. Provider census remains unverified; local row counts, quantity sums and all-applied presence never establish it. An absent applied claimed row is `source-unavailable`, even at expected zero, not structural or inferred zero. A present row that Chase Sets applied but no longer links retains structural attention until its quantity is zero; a row Chase Sets never applied is the seller's own listing, not drift. Revisionless rows never authorize automatic repair. Exact accepted observed/full-expected pairs can remain in-sync, but clean still requires the full expected set applied, present and in-sync, current capture, independently complete sales authority and no unresolved findings. A seller's own TCGplayer price edit stays visible as drift until the seller decides or a later Chase Sets change replaces it; quantity writes are still checked against the Live basis before they leave.

## Channel Drift Decision

A **Channel Drift Decision** is the durable account decision to accept a foreign Channel Drift fingerprint or request a repush of the expected state.

## Drift Classification

**Drift Classification** is the closed `in-sync`, `repairable`, `foreign-edit`, `structural`, or `source-unavailable` result of comparing expected and observed Channel Listing state.

## Channel Reconciliation Run

A **Channel Reconciliation Run** is the bounded, per-connection process that observes channel state, classifies Channel Drift, records missed external sales, and retains guarded counts.

## Missed-Sale Gap

A **Missed-Sale Gap** is a returned external sale line whose exact external Channel sale key has not yet been recorded by Inventory.

## Channel Outbound Hold

A **Channel Outbound Hold** is the outbound-only admission result composed from seller pause, failing Channel Health, an Inventory cutover, and the operator kill switch. A health or cutover hold still admits the TCGplayer Live export, whose newer evidence releases it, and a health hold also admits the TCGplayer order pull; neither admits a write. Eligible inline reconciliation continues bounded sale acquisition and verified recording while suppressing its own channel-state reads and repair/repush work. Independently verified inbound sale recording remains admitted.

## `channels.receipt.lookup`

`channels.receipt.lookup` is the Channels permission carried by the staging receipt
lookup service actor for the bounded eBay account-deletion receipt lookup operation.
It authorizes only that operation; human sessions and cookies never satisfy it.

## Versioned Connection Authority

**Versioned Connection Authority** captures an active, owned Channel Connection
from its complete canonical stream, never a projection or client label. It binds
Account, provider, environment, status and Owner-Stream Seal version to a class-C
grant. Connection writers commit CLOSING before waiting for every registered
consumer's CLOSED-THROUGH receipt, then install the next epoch with the change.
Pre-enrollment connections are OPEN at creation epoch zero. A disconnected
identity never reopens; reconnect uses a new connection identity.

## `ebay-listing-check`

An **eBay Listing Check** is one seller-requested background comparison for a
connection. Completion prompts publication reconciliation even when the scan
is unchanged; incomplete scans keep publication paused.

## `ebay-listing-scan`

An **eBay Listing Scan** records which stock an existing Inventory API offer
reserves or leaves unresolved for one seller binding, connection and setup
generation. A complete scan releases unrelated stock for normal publication
only when its eBay Listing Census is also complete. Only the seller's management
confirmation installs a publication identity. A complete rescan ends links to
absent offers without implying a sale.

## eBay Listing Census

An **eBay Listing Census** is the complete read of a seller's active eBay
listings through the Listing API, including listings made in Seller Hub, the
Trading API or other tools that the Inventory API cannot see. Each such
**legacy listing** holds the stock and eBay products it could be, never links
or ends anything, and disappearing from the census never implies a sale. A
grant without the census scope leaves the census as needs-access, which keeps
unmanaged stock held until the seller reconnects. An answer in a shape Channels
does not read leaves it unreadable, and a check that runs out of its reserved
census calls leaves it deferred; both hold stock like needs-access and move nothing.

## eBay Listing Census Budget

An **eBay Listing Census Budget** reserves a check's worst-case Listing API calls
before the check starts, per seller (a cooldown between scans and a daily number
of checks) and across the application (a daily call total well under eBay's
documented limit). Each request spends one call; the check settles its
reservation to what it used. A check the budget refuses does not start, and the
seller sees the last results with the reason. Reading listings to add custom labels
has its own small daily number per seller, so it never uses up the seller's checks,
and counts toward the same daily total for the application.

## eBay Listing Stock

**eBay Listing Stock** is the graded cards a seller already sells on eBay and can add to
inventory from there. Channels reads the live listings into a list that is good for one
hour, and offers only listings of one slab whose certificate number the last eBay listing
check saw for sale and inventory does not know. The seller chooses the Catalog card for
each; the title only suggests it. Inventory then adds one item of one and asks Marketplace for a
draft listing at eBay's price. The eBay listing stays the source, so adding it again finds the same item.
Nothing changes on eBay, and matching the listing to the new item is still a separate step.

## eBay Card Origin

An **eBay Card Origin** is the eBay listing that a graded card in inventory was added from. That
listing can still sell the card, so the card may not go on sale here, and no offer on it can be
accepted, until Chase Sets manages the listing (there is an eBay Sale Link for the card, other than the one
that only records its orders) or the
seller says that the card is still there. When eBay reports an order for it, or a listing check that read every
listing of the seller no longer finds it for sale, Channels pauses whatever is for sale here of the card, however it
came on sale, and asks the seller. A check that failed or
stopped early says nothing. Only an order changes the stock; without one the seller records the sale or keeps the card. A
disconnect ends the management, so the seller is asked about all of these cards. Those managed until then stay on sale
meanwhile, and the others are paused.

## eBay Listing Photos

**eBay Listing Photos** are the photos of a seller's own active eBay listing, brought into the draft
listing of the graded card that was added from it. The seller asks for them, Channels reads the
listing and fetches each photo from eBay's picture servers, and Marketplace stores it like an upload.
A photo that is already in the draft is not added again. The seller then names which photo shows the
front and which the back; nothing publishes by itself and nothing changes on eBay.

## eBay Listing Move

An **eBay Listing Move** is the seller's confirmed, one-way request that eBay's
bulkMigrateListing convert an eligible legacy listing (fixed price, eBay US,
one item with a custom label, not on hold) into Inventory API objects without
relisting it. Chase Sets offers a move only when the listing names exact Catalog
stock in the listed quantity, condition and grade and no other live eBay listing carries the
same custom label, eBay product or copy. The scan records moved listing IDs so their offers can link
despite the location eBay created for the move. A confirmation covers up to 50 listings, which go to
eBay five at a time in the background, and every answer is kept as it comes. A listing whose outcome is
uncertain is never asked for again automatically. The same check reads eBay up to three more times at the
end: one that the Inventory API has by then did move, and any other stays open until a later check.

## eBay Sale Link

An **eBay Sale Link** says that sales of one eBay listing leave one Inventory
item, and from when. The listing check that confirmed the stock began at
`countedFrom` and had read eBay's quantities by `salesFrom`: earlier sales are
already in the confirmed count, later ones are recorded, and one in between is a
question only the seller can answer. An ended listing keeps its link, because
the order that ended it may still have to be read.

## eBay Sold Count

An **eBay Sold Count** is how many units eBay says a listing has sold. eBay lowers
its own quantity the moment something sells, before Channels has read the order.
Each time Channels changes a listing it compares that count with the order lines
read so far. Units no recorded or handled order explains are **unread sales**:
Chase Sets' stock still includes them, so Channels offers that many fewer and
compares again later. A difference no order ever explains is accepted after seven
days. If eBay stops reporting the count, Channels only lowers the quantity.

## eBay Listing Look

An **eBay Listing Look** is one read of a managed eBay listing to notice what someone
changed on eBay itself. It compares the listing with what the next send would leave
there, so an unread sale is no change. A finding counts once two looks in a row, about
15 minutes apart, agree. Another price or quantity is then a listing difference the
seller answers, as for Channel Drift. A listing that ended, or that is up again under
another number, is recorded as ended: Chase Sets stops managing it and never puts it
back by itself. One that is gone while Chase Sets wants it off sale is as expected, and
is recorded as ended once Chase Sets wants it for sale again and eBay no longer has it.

## eBay Order Line

An **eBay Order Line** is one line of an eBay order that sold a listing with an
eBay Sale Link. Channels keeps only what the sale needs, never anything about the
buyer. Inventory records each line once, by the seller binding, order and line,
so a reconnected account does not count it again. Lines Channels cannot settle
(`unmapped`, `refused`, `in-check`, or changed after recording) are **orders to
check** until the seller answers them. A recorded line that is cancelled or
refunded in full asks once what to do with its stock, and nothing is restocked by
itself. A cancelled line also tells Inventory, so its units count toward their
Listing's quantity again. A refund in part does not ask: eBay reports only its amount, and the buyer
usually kept the card.

## eBay Seller Setup Selection

An **eBay Seller Setup Selection** is the current choice of one fulfillment,
payment and return policy and one or more Chase storage location / eBay inventory
location pairs for one connection. `SelectEbaySellerSetup` replaces the
whole selection with a generation-fenced command and activates through the
connection setup guard. Reselection on an active connection replaces its bindings.
Paused connections must be resumed before reselection; disconnect is terminal.

Each `setupGeneration` binds the selected items' `materialFingerprint` values to
the command's complete provider read. A fingerprint is `v1:` plus SHA-256 of
canonical UTF-8 JSON, with sorted object keys and retained array order. All fields
admitted by the closed item parser are material; list metadata is not. Raw provider
items are not persisted. `channels.ebay-seller-setup.selected` publishes the closed
`EbaySellerSetupSelectedV1` payload and selection instant in envelope `occurredAt`.
Recurring observation consumes that baseline; it never creates one retroactively.

## eBay Seller Setup Eligibility

`ChannelSellerSetupEligibility/v1` records what the daily check of the current
selection found on eBay. `current` means a new listing can use everything the
seller chose. `attention-required` names each problem: a chosen policy or
location is gone, a policy covers only motor vehicles, or eBay has turned a
location off. Other edits on eBay, such as a new name or handling time, are not
problems. `unknown` means eBay did not answer in full; it keeps the problems of
the last full answer and is never a problem itself. A list that leaves out a
chosen policy or location is `unknown` too: only eBay's own "not found" answer
for that one item says it is gone.

The check runs for every connected seller of the configured eBay environment,
one connection per worker pass, longest waiting first. When the seller opens the
eBay setup page and eBay lists a recorded problem as working again, the check is
due at once, or once more after a check that is already running. A policy
problem stops every new eBay listing and a location problem stops new listings
from that location; listings the seller already asked for wait. Neither stops price, stock or end updates or changes the seller
lifecycle. Saving a new selection leaves the last listing check behind, so the
save also starts a new one when the seller had asked for a check before.
Connection Health hears of a problem once, when it starts, and again when it is
gone, so the seller's attention item opens and clears with it.
