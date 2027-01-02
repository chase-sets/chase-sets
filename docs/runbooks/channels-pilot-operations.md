# Channels Pilot Operations

This runbook covers the TCGplayer phase-1 manual-sync pilot and the supported
seller connector build/load handoff. It does not restate #7031 acceptance
criteria or document order-absorption procedures, which remain owned by
reconciliation's inbound-sale work (`bounded-contexts/channels/README.md`).

## Scope

TCGplayer phase 1 is the manual-sync round trip: an operator composes a
Staged Import Batch from a claimed outbound reservation, hand-carries it
through the TCGplayer Seller Portal, and ingests the resulting Live or Staged
export. There is no automated provider call in this phase. Everything below
describes the surfaces that exist at current `main`; a route or action not
named here does not exist for this pilot.

## Evidence And Redaction Rules

For production packages, use the shared [Operator-Package Target Reachability](./operator-boundary.md#operator-package-target-reachability) gate before package READY, at host signal and at window-open re-verification. The #7728 inventory includes Account Channels, connection and publication routes, the manual-sync download route, Admin `/catalog/catalog-items/<id>`, Seller Portal entry, all sign-in hops and tooling/API calls. Never claim a reservation or send a mutating download request to prove reachability. Preserve read-only Phase A, performer/custody and no-redelivery gates; routing evidence is neither authenticated data proof nor execution GO.

Evidence for phase-1 operator actions is the `phase1WatchLog` record referenced
in #7728 and #7729. This runbook does not define its wire format; capture the
fields listed in "Evidence Capture Checklist" below and cite the issue for the
authoritative shape.

The redaction rules match
[TCGplayer Automation Operations](./tcgplayer-automation-operations.md#logging-and-retention).
Do not log or persist, in `phase1WatchLog` entries, screenshots, or launch
evidence:

- `TCGAuthTicket_Production` or complete `Cookie` headers;
- `Authorization` headers;
- seller names, seller ids, seller keys, seller email, phone, or
  account-specific marketplace identifiers;
- raw provider request bodies when they include account, seller, or listing
  controls;
- raw provider response bodies outside the bounded context's explicit
  source-payload retention policy.

Redact seller-identifying values from CSV exports and Seller Portal
screenshots before attaching them to an evidence record. Batch ids, run ids,
connection ids, and state names are not seller-identifying and may be logged.

## Where Evidence Lives

- Connection and health state: `bounded-contexts/channels/README.md` (Connection state table, Connection Health section).
- Manual-sync run state and available actions:
  `bounded-contexts/channels/features/manual-sync/domain/contracts.ts`
  (`resolveManualSyncActions`).
- Manual-sync runtime behavior:
  `bounded-contexts/channels/features/manual-sync/api/runtime.ts`
  (`buildPanel`, `assertManualRunAction`).
- Operator evidence: the `phase1WatchLog` record (#7728, #7729).

## TCGplayer Phase 1

### Seller Connector Build And Load

Register one public client per environment. The request is an ordinary `POST`
to the environment origin (the register mount does not require a seller actor):

```http
POST <origin>/channel-connector/oauth/register
Content-Type: application/json

{"redirect_uri":"https://ebnhngdhefamkdjajldafonajgkadfhh.chromiumapp.org/ucp/oauth/callback","scope":"channel-connector:claim channel-connector:report channel-connector:ingest","token_endpoint_auth_method":"none"}
```

Keep only the returned public `cc_client_<uuid>` identifier. Verify the
registration before building. The authorize route requires all six query
parameters, including a 43-character base64url challenge and state; these
literal PowerShell probes must not follow the callback redirect:

```powershell
$origin = 'https://marketplace.staging.chasesets.com'
$redirect = 'https://ebnhngdhefamkdjajldafonajgkadfhh.chromiumapp.org/ucp/oauth/callback'
$challenge = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
$state = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'
$registered = '<client-id>'
$unregistered = 'cc_client_00000000-0000-4000-8000-000000000000'
$authorize = "$origin/channel-connector/oauth/authorize?response_type=code&client_id={0}&redirect_uri={1}&code_challenge=$challenge&code_challenge_method=S256&state=$state"
(Invoke-WebRequest -MaximumRedirection 0 -SkipHttpErrorCheck -Uri ($authorize -f $registered, $redirect)).StatusCode
# Expected: 302, with Location containing error_description=authorization_refused.
(Invoke-WebRequest -MaximumRedirection 0 -SkipHttpErrorCheck -Uri ($authorize -f $unregistered, $redirect)).StatusCode
# Expected: 400.
```

Record the client id and the two status observations in the executing issue,
never in a trace or connector receipt.

Build a reproducible handoff from a clean worktree. Replace `<client-id>` with
the registered public identifier:

```powershell
pnpm --filter @chase-sets/app-tcgplayer-connector-extension run build:handoff -- --target staging --client-id <client-id>
```

Inspect `artifacts/connector-extension/handoff.json`. It binds the source
commit, target origin, public client id, pinned extension id, version, and
every emitted-file digest, and records that both builds were identical. Load
the retained unpacked directory at
`artifacts/connector-extension/<target>/` in Chromium (`chrome://extensions` →
**Load unpacked**), then reload that directory after a rebuild. Remove the unpacked
extension when the session ends. This procedure never contacts TCGplayer; only
the extension's separately governed browser flow can do so.

### Connect And Confirm Activation

Connector pairing itself is out of scope for this runbook (non-goal; owned by
the connector-client slice). `/account/channels` lists
every Channel Connection and its status. After pairing completes elsewhere,
confirm activation here: the connection's status reads `active` in the list
rendered by
`deployables/corten-pilot/marketplace/src/views/channels_page.rs`. The
only connection actions exposed on this surface are `pause`, `resume`, and
`disconnect` (the Channels API `allowedActions` response),
posted as `intent` form values to `POST /api/channels/connections/:id/pause`,
`/resume`, and `/disconnect`. There is no `connect` or `activate` action on
this route or its API — do not look for one.

### Pilot Inventory Intake

Go to `/account/inventory/imports`.
Submit the `create-batch` intent with:

- `sourceKey` = `tcgplayer-csv` (profile defined in
  `bounded-contexts/inventory/features/import-batches/domain/import-source-profiles.ts`);
- `quantityMode` = `replace` (labeled "Replace stock" in
  `deployables/corten-pilot/marketplace/locales/imports.en.json`;
  type `InventoryImportQuantityMode` in
  `bounded-contexts/inventory/features/import-batches/domain/import-source-adapters.ts`).

Replace mode sets each row's stored quantity to the imported value directly
(reason code `correction`, reason "Import exact quantity" in
`bounded-contexts/inventory/features/import-batches/api/runtime.ts`) instead
of adding a delta. Confirm this is the intended pilot behavior before
committing the batch — a replace-mode import on stock the pilot does not
fully cover will zero out anything not present in the file.

Expected state after submission: the batch appears in the batches list and
the action redirects to `/account/inventory/imports?jobId=<jobId>`. Resolve
any unresolved rows through the `resolve-row` intent before committing.

### Repricing Policy Activation

Go to `/account/repricing`. The
available actions are `refresh-recommendations`, `apply-recommendations`, and
`dismiss-recommendations`. Apply the recommendations covering pilot SKUs
through `apply-recommendations`; the action redirects to
`/account/repricing?jobId=<jobId>` and the applied recommendations move out of
the open list. There is no separate "activate policy" toggle distinct from
applying recommendations on this route.

### Repricing From A Seller's TCGplayer Sales

A policy can price each card from the seller's own TCGplayer evidence (the preset "Price from TCGplayer sales"). The
seller says what a sale costs, and TCGplayer's market price in their newest Live export bounds the result for 24
hours. Without enough recent sales the card keeps its price, and the policy's page says why.

**Before the first such policy.** Every API server and worker of the environment must run a release that knows it,
the native repricing and preview lanes included. An older worker doesn't know the floor and fails the whole round of a
card, for every seller who prices that card. It would also price with Chase Sets' fees in place of the entered cost. Check the running images, then preview the policy: a
preview that completes shows that its lane knows them.

**Before a rollback** to a release without it, in this order:

1. In a read-only session on Pricing's database, list the policies that use the floor or the cost of a sale:

   ```sql
   SELECT policy_id, seller_account_id, status
   FROM pricing_repricing_policies
   WHERE rules::text ~ '"(tcgplayer-evidence-floor|saleCosts)"' AND status = 'active';
   ```

2. Have their sellers pause them, or stop repricing for the account. Listings keep their prices.
3. Wait until no preview is open: no row of `pricing_repricing_dry_run_jobs` is `queued` or `running`. Rounds need no
   wait, because a round reads only active policies.
4. Roll back. Leave the policies paused until every server and worker runs the newer release again.

**Cards that are on eBay too** keep their price under such a policy, with the reason "this card is also on eBay".
eBay's API licence asks for its written consent before prices there follow another site's. Don't change
`EBAY_PRICES_MAY_FOLLOW_OTHER_SITES` without that consent on record.

### Inbound-Dark Clamp

The manual sync section on `/account/channels/<connectionId>` shows whether
TCGplayer sales can reach Chase Sets (`inboundCoverage`). It is `live` while the
connection has a paired extension, and `dark` otherwise.

- **Live:** downloading the file pauses nothing, because sales made on TCGplayer
  arrive on their own.
- **Dark:** a sale made on TCGplayer does not reduce Chase Sets stock, so
  downloading the file pauses its listings on Chase Sets. Treat a TCGplayer sale
  as a manual inventory correction until the extension is paired again.

To move the extension to another browser, the seller chooses Move to another browser
on that page, then opens the page in the other browser and pairs it. Coverage is dark
in between. An upload the old browser had started is recorded as unconfirmed when its
lease ends (30 minutes by default), and its listings are sent again only after a read
of the seller's Live inventory.

Pausing covers every listing of the items in the file, also those the file does not
name. It reads the listings' own history, not the listing pages, so it works while
those pages are being rebuilt. If one listing's history can't be read, the others are
paused, the file is not handed out, and the download can be tried again. Putting
listings back needs the listing pages, so during a rebuild they stay paused until it
is done.

A listing that changed just before it could be paused is paused by the next try. A
listing the seller put back on sale after the run paused it is not paused again, so
that run can't be downloaded. It ends at its "Finish by" time; the seller can then put
the other listings back and prepare a new file.

Paused listings go back on sale when the run is released or its upload is
cancelled, when the seller puts them back from the same section, or on their own
within about a minute of the run ending while a paired extension is checking in.
If the run ended while coverage was dark, first check that TCGplayer sales made
since the upload are reflected in stock, then put the listings back.

### Manual-Sync Round Trip

The Manual Sync Panel
(`ManualSync` in `deployables/corten-pilot/marketplace/src/views/channels_page.rs`)
exposes the actions gated by `resolveManualSyncActions` in
`bounded-contexts/channels/features/manual-sync/domain/contracts.ts`, keyed
on the run's current state:

1. **Prepare the file** (`compose`, no run yet): builds a new outbound
   reservation into a run.
2. **Pause listings and download the file** (`download`, run state
   `composed`): claims the
   reservation as a side effect of the download call — the run lands in
   `claimed` only afterward — and downloads the CSV export, posted to
   `/account/channels/${connectionId}/manual-sync/download`.
3. **Seller Portal Import Prices**: manual, off-platform. Upload the
   downloaded CSV in the TCGplayer Seller Portal price-import flow. Chase
   Sets has no API visibility into this step.
4. **I uploaded the file** (`record-upload-attempt`): tell the panel the
   Seller Portal import was submitted. This sets `uploadAttemptedAt` on the
   run and is irreversible for that run — see "Release, Abandon, And The
   No-Redelivery Rule" below.
5. **Import Summary receipt**: manual, off-platform. Capture the Seller
   Portal's Import Summary (success/row-error counts) as evidence.
6. **Check the update** (`verify`, run state `awaiting-verification`): record the
   Import Summary outcome against the run.
7. **Send Staged export** (`ingest-staged`) / **Send Live export**
   (`ingest-live`): ingest the resulting TCGplayer export file back
   into Chase Sets to reconcile applied prices.

Byte and row limits for downloads and ingests
(`manualSyncIngestContract` in `contracts.ts`): live probe downloads up to
16 MB, staged exports up to 32 MB, and ingest files up to 100,000 rows.

### Lease Expiry, Release, Abandon, And The No-Redelivery Rule

A claimed reservation is time-leased. `bounded-contexts/channels/features/tcgplayer-csv/domain/lifecycle.ts`
defines exactly two ways a run reaches `abandoned`:

- **Lease expiry** (`reservation-lease-expired`): from `composed` or
  `claimed`, if the lease is not acted on in time, the run auto-abandons.
- **Release** (`release`): from `claimed` only, an operator can explicitly
  release the reservation.

`release` (and `recordValidationCancellation`) in
`bounded-contexts/channels/features/manual-sync/api/runtime.ts` refuse the
action once `uploadAttemptedAt` is set on the run — this is the
release-before-submission rule. Once **I uploaded the file** has been used,
the run can only move forward through verify/ingest, never back through
release. This is the no-redelivery rule: a run that may have reached the
Seller Portal is never recomposed or reclaimed for redelivery; it is settled
forward to `applied`, `validation-rejected`, `application-unknown`,
`superseded`, or `stale-basis`, or is abandoned only before submission
(`bounded-contexts/channels/features/outbound-sync/domain/contracts.ts`, the
`toState` union).

## Procedures

### Pause And Resume The Connection

Use the `pause` and `resume` intents on `/account/channels`
(`domain.ts`, `allowedChannelConnectionActions`). Pausing sets the
connection's Channel Outbound Hold source to `seller-pause`
(`bounded-contexts/channels/features/reconciliation/api/runtime.ts`,
`readChannelOutboundHold`); resuming clears that source. Per
`bounded-contexts/channels/README.md` Invariant 9, a seller `paused` state
clears only through this seller command — Health does not write it and does
not clear it.

Pausing takes no listing down. Nothing is claimed while the connection is paused,
and a listing that sold out meanwhile is sent once it is resumed. To take listings
off the channel, withdraw them.

### Operator Kill Switch For Outbound Work

The kill switch is the `channels.outbound-kill-switch` platform policy
(`bounded-contexts/channels/features/reconciliation/domain/policy.ts`), a
closed record of `heldProviderKeys` and `heldConnectionIds` (unique,
ascending-sorted strings). Change it in the admin app under Policy Console,
with `platform-policy.manage`. To hold all TCGplayer outbound work, add the
TCGplayer provider key, `tcgplayer`, to `heldProviderKeys`; to hold one
connection, add its connection id to `heldConnectionIds`. Keep the entries
that already hold something else. To let go, save the lists without the entry.
Use status Active and a start that is not in the future: a future start only
schedules the change. Work the extension has already begun is not called back.

With no document in force, or an inactive one, both lists are empty and nothing
is held. If a process cannot read the policy, it goes on with what it last read;
if it never read it, or the value cannot be decoded, outbound work for every
connection is held. The page refuses a malformed value.

### The Pace Of Automatic TCGplayer Uploads

`channels.tcgplayer-staged-import-dispatch` is the least time between the
starts of two requests of an automatic upload. The compiled default is never
used for it: until a document is in force, the server answers
`staged-import-policy-unavailable` and nothing is uploaded.

Change it while no upload is running: a run stops when the pace changes under it.
A change counts once the `policy-channels` projection group has applied it, so
check first that this group is running and has nothing blocked.

1. To allow uploads, open the policy in the admin app under Policy Console and
   save `{ "minimumRequestStartIntervalSeconds": 60 }`, status Active, starting
   now, with no end. 60 seconds is the product's own floor, not a limit
   TCGplayer states, and a lower one needs a new decision. Values from 60 to
   600 are accepted.
2. To check it, open the policy again. Under Effective now it must show the
   value with status Active.
3. To stop every automatic upload, save it again with status Inactive, starting
   now. Then check that Effective now shows Status as Not set and Source as the
   fallback. It still shows 60 seconds there, but uploads don't use a fallback.
   Nothing may be listed under Scheduled revisions: an active one would start
   uploads again. The extension stops at its next read of the pace. A request that had
   already been given the pace may still go out, and a sent one is not called
   back, so look at Staged on TCGplayer before you start again.

This is for every seller at once. To stop one connection, use the kill switch.

The Policy Console lists Channels' other policies too, and jobs already run by
them. Drift reconciliation reads `channels.reconciliation` and the kill switch,
and reading Live exports follows `channels.connector-transport`. Saving one of
them changes running work, so open the right policy and check its key first.

### Changes That Wait For A Read Of TCGplayer Live

After Chase Sets moved a listing to Live, its next change needs a newer Live
export to work out what to add or take off. The worker asks for that export as
soon as a change waits for it, at most every 30 minutes for a connection and
once after each move. The change goes out when the export has arrived. Orders
waiting to ship are read first.

If changes stay on hold with "Chase Sets needs a recent read of your TCGplayer
Live inventory", check that the extension is open and signed in to TCGplayer,
and that Live exports finish. Don't edit these rows.

### Quantities That Wait To Go Up On TCGplayer

An automatic upload never raises a quantity on TCGplayer while Chase Sets can't
be sure that every sale there was taken out of stock. Lower quantities, delists
and price changes go on. This is not a fault to clear by hand: a raise goes out
by itself, usually within minutes of its cause ending and after 30 minutes at
most while a paired extension checks in.

The rule is checked when changes are handed out, before the upload and again
before the move to Live. A run refused at that last check stays in Staged with
all its changes, lower quantities too. They go on after the next read of Live,
usually within half an hour.

Count what waits, with a read-only query:

```sql
SELECT o.connection_id, count(DISTINCT o.channel_listing_id) AS listings,
       a.absorb_from IS NOT NULL AS automatic_sales_on,
       COALESCE(s.new_orders_read AND s.new_orders_due_at > now() - interval '15 minutes', false) AS orders_read
FROM channel_outbound_operations o
LEFT JOIN channel_order_absorption a ON a.connection_id = o.connection_id
LEFT JOIN channel_order_history_scans s
  ON s.connection_id = a.connection_id AND s.account_id = a.account_id
WHERE o.status = 'pending' AND o.last_rejection_code = 'staged-raise-held'
GROUP BY o.connection_id, a.absorb_from, s.new_orders_read, s.new_orders_due_at
ORDER BY listings DESC;
```

1. `automatic_sales_on` is false: the seller has to turn on automatic sales. The
   sync page tells them. Don't turn it on for them.
2. `orders_read` is false: the extension has not finished reading the orders
   waiting to ship, or has not read them again for a while. It must be open,
   signed in to TCGplayer and up to date. An older extension that can't list only
   those orders holds raises until it is updated.
3. Both are true: a sale is not recorded yet, or the details of an order are
   still to be read. The seller finds the order under automatic sales. The hold
   covers the listings of that sale's SKUs only, unless a line names no SKU.

Don't edit these rows. To send a raise at once, the seller can prepare a file and
upload it themselves: that path is not held.
### Degraded Manual Mode

When the connector is absent or is paired but failing, Channel Health
(`bounded-contexts/channels/README.md`, Connection Health section) reports
`degraded` or `failing` through
`ChannelsServices.connectionHealth.readConnectionHealth`. Per the Connection
state table in that README, an `active` connection in a `failing` health
state has outbound publication held; manual-sync composition and claim are
unaffected by health, since the manual-sync round trip is entirely
operator-driven (no automated provider call in phase 1). Continue the manual
round trip above during degraded/failing health; do not attempt to
troubleshoot connector-level pairing here — that is the connector-client
slice's ownership.

### Possible Submission With No Summary

If "record upload attempt" was used but no Import Summary was ever obtained
(browser crash, lost Seller Portal session, operator uncertainty), do not
release, recompose, or reclaim the reservation — the no-redelivery rule
above forbids it once `uploadAttemptedAt` is set. Verify the run
(`verify` action) with the best available evidence, which will settle it to
`application-unknown` if the outcome cannot be confirmed
(`bounded-contexts/channels/features/outbound-sync/api/runtime.ts`, the
`awaiting-verification` → `application-unknown` mapping). Check the
TCGplayer Seller Portal directly for whether the price import actually
landed before assuming it did not; record the manual check in the
`phase1WatchLog` evidence for that run.

### Evidence Capture Checklist For `phase1WatchLog`

For each manual-sync round trip, capture:

- connection id, run id, and the action taken (compose/claim/download/record-upload-attempt/verify/ingest/release);
- timestamps for claim, upload attempt, and verify;
- the Import Summary outcome (success/error row counts only — no seller-identifying values);
- the inbound-dark clamp acknowledgment for the covered period;
- any operator kill-switch or connection pause/resume action taken during the window.

See #7728 and #7729 for the authoritative `phase1WatchLog` record shape.

## Phase 2

Not yet written; see #7700 phase 2 and #7037.

## eBay

### Account-deletion receipts

Weekly, and immediately before the #8618 Production Save, a staff operator with
`support.platform.manage` opens **eBay Deletion Lookup** in admin. Look up each exact
operator-held eBay user ID separately. The page does not list or export subjects;
an empty result means only that no unexpired receipt matches that identity.
For every matching receipt, delete the corresponding tokens and usernames from
the operator store. Record completion separately in the operator's restricted
record, using the notification ID and completion time, not a copied subject.
Receipt presence is not proof of erasure or of provider acceptance.

In-platform eBay custody is handled automatically by the Channels account-deletion
consumer. Every 3600 seconds and on worker restart it scans unexpired receipts in
500-row pages, matches root-qualified fingerprints without opening subject
envelopes, and uses the shipped disconnect to remove the credential envelope and
seller identity atomically with a subject-free completion record. Completion
records expire with their receipts. An unmatched receipt remains eligible until
expiry, including for a seller connecting later. A completed receipt fences new
OAuth callbacks for that subject until expiry; it is not an Account deletion or
an eBay erasure claim. Remote revocation remains `unconfirmed`.

When a notice is refused with 412, read the API's
`provider.webhook.ingestion` line for `channels-ebay-account-deletion`. In staging the
pod's container `platform-api-native` takes the notices and writes it.
`signature_refusal` says why: `header-missing`, `header-invalid`,
`digest-unsupported`, `digest-mismatch` or `signature-mismatch`.
`authority_grant` and `authority_lookup` say how far the call for eBay's public
key got; both are `not-attempted` when the header was refused, the key was
cached, or another notice was already fetching it. eBay signs with ECDSA over SHA1, and only the digest that eBay's key names
is accepted. Never accept a notice without a valid signature. eBay calls the
endpoint down after 24 hours without an acknowledged notice.

A notice whose key could not be read is answered with 503, so that eBay sends it
again. Read `authority_grant` and `authority_lookup` on the line of the notice
that started the call; one that waited for another notice's call can show
`not-attempted` for both. At `refused`, eBay doesn't have the key or refused the
question. An API process remembers a key that eBay doesn't have for ten minutes
and asks again after that. At `limited`, five attempts had already started in
that minute, either for keys the process had not seen before or for this one
known key. An attempt counts even if its token request failed. Keys the process
has seen before don't count toward the limit for new ones. The names of the last
eight keys that signed a stored notice are in
`channels_ebay_notification_key_names`, so a new process knows them too and asks
eBay for the key itself.

Inspect `channels.ebay-deletion.unavailable` and
`channels.ebay-deletion.incomplete` counts/signals without copying subject data.
Unavailable fingerprints are retried, not treated as unmatched. Restore worker,
database or key continuity before treating an incomplete sweep as handled.
The manual lookup and deletion step above remains the owner for operator-held
data only.

Before Production Save, both displayed platform counts must be zero:
non-disconnected Production `ebay` connections and their credential envelopes.
A failed lookup/count is not zero. Stop Save on unavailable or nonzero counts;
do not copy user IDs into logs, issue comments, screenshots, or verification
artifacts. This lookup does not activate provider receipt delivery or Production
connections; the automatic consumer does not change those enablement gates.

Receipts retain encrypted subjects for 30 days from server receipt time. The
worker starts on restart, then at fixed 1800-second intervals, draining up to
500 rows per DELETE for at most 1800 seconds. `cleanup-incomplete` is a failure,
not successful expiry. Inspect subject-free reason/count/timing observations
and restore the worker/database promptly; never infer cleanup from a short
batch. An outage or backlog outside the measured operating envelope requires
an explicit host decision, not a retention waiver.

The existing `CHANNELS_CREDENTIAL_KEYRING_JSON` must retain the immutable named
root `ebay-subject-root-v1`, independent of `activeKeyId`. Keep its material and
identity unchanged across seal rotations. Keep historical seal keys while
referenced. Before installing a replacement keyring, use Channels' receipt and
subject-binding continuity checks against receipt references and subject-binding
references owned by #9299/#9304. Never remove referenced root or seal keys. A
missing key makes custody unavailable; it does not authorize overwriting a
receipt or treating a retry as a different subject. Root metadata lives in the
fingerprint, not an additional table column or keyring.

### Real eBay accounts

Production connects real eBay seller accounts. Its API and worker read
`EBAY_PRODUCTION_CONNECTION_ENABLED` and the consent address `EBAY_OAUTH_RUNAME`, which
comes from the GitHub `production` secret `EBAY_PRODUCTION_RUNAME`. The client ID and secret
are the ones account-deletion notices already use. Staging and previews never set the switch.

A release stops before it changes the runtime Secret when any of the three values is missing or
the client secret belongs to the Sandbox. The API and worker also refuse to start in that case.

To turn it off, set the switch to `"false"` under `productionEbayEnv` in
`infrastructure/helm/platform/runtime-values.json`, run
`node scripts/render-platform-helm-values.mjs`, update the script tests that pin the switch and
the digest of `values.production.yaml`, and release.

While it is off, nobody can connect an eBay account, and connected accounts stop at once: their
eBay orders are not read and their listings are not updated. eBay keeps showing the last quantity,
so an item sold elsewhere can still sell there. Tell sellers before turning it off. A rollback to a
release from before the switch does the same. Connections stay stored. A seller who disconnects
while it is off is disconnected here only: tell them to remove access on eBay too.
Account-deletion notices are still received and handled.

### Custom labels for listings made on eBay

`EBAY_LISTING_LABELS_ENABLED` lets sellers give the eBay listings they already have a custom label
(SKU) from Chase Sets. Production sets it to `"true"`; staging and previews don't. The API and the
worker each have their own, beside `EBAY_PRODUCTION_CONNECTION_ENABLED` and set in the same way:

- The API's switch shows sellers the page and takes their confirmations.
- The worker's switch is the one that lets anything go to eBay. With it off, a list is never read and
  a confirmed one is never sent.

One release can turn on both: until the worker restarts, a list a seller asks for waits. To stop, set
the worker's to `"false"` first, then the API's. A switch takes effect when its process restarts, so
sending has stopped once no worker with the old setting runs any more.

The seller reads a list, picks listings and confirms. The `channels.ebay-listing-labels` job reads
eBay and stock again, leaves out what changed, and uploads one file through eBay's
[Sell Feed API](https://developer.ebay.com/api-docs/sell/feed/overview.html). The file holds only
listing numbers and labels, so it cannot change a price, quantity or policy. A file is uploaded at
most once. If eBay's answer is lost, the job asks eBay about the task, and then looks at the listings.

Limits:

- A seller's listings are read for labels at least 12 times in 24 hours, and more often while that takes
  few calls ("How often a seller's eBay is read"). A batch usually uses up to 6:
  the list, the check before sending and up to 4 looks for the labels. A late retry or a failed
  look adds one. These reads do not use up the seller's own listing checks, but count toward the
  daily limit for all sellers together.
- A look that fails is tried again after 1, 2 and 4 hours and then once a day.
- If a try stops after the check and before the upload, the next one goes by that check's full read
  of eBay when it is at most 5 minutes old. That happens when making the task fails, when the
  seller's eBay access can't be used at that moment, or when a hold on changes to eBay appears. Stock
  and the seller's setup are always looked at again. A label the seller types on eBay in those
  minutes is not noticed, and ours replaces it.
- A confirmation older than an hour is not sent.
- The connection is looked at in the transaction right before the upload. A seller who disconnects
  in the moment between that and the upload may still get the labels they confirmed.

#### The trial on one listing

This has never run against eBay. The setting is for a whole environment, so do this while only one
seller has eBay connected there. It must have passed before a second seller connects, or before the
setting is on anywhere with more than one:

1. Choose a connected seller who agreed to it, and one listing on their eBay without a custom label.
   Note its title, price, quantity, photos, shipping and policies.
2. On the seller's **eBay listings** page, open **Add custom labels**, read the list, tick only that
   listing and confirm.
3. Wait until the page says the label is on eBay. That can take a few minutes after eBay accepts it.
4. Compare the listing in Seller Hub with the notes. Only the custom label may differ.
5. Check eBay listings again in Chase Sets. The listing must now show the item it was matched to.

The trial has to confirm what eBay's documentation leaves open. Write down each answer on
[#14261 [channels] Bring a seller's existing eBay listings into inventory without retyping them](https://github.com/chase-sets/chase-sets/issues/14261),
without the seller's data:

- **The file.** eBay takes a file without a `Header` and `SiteID`. If it does not, the page says the
  label was not sent or was refused, and the listing is unchanged.
- **The task statuses.** Each `eBay's status for a label file` log line gives the status and the
  seconds since the task was made and the upload began. Expect `QUEUED` or `IN_PROCESS`, then
  `COMPLETED`, and then **Accepted by eBay** or **On eBay** on the page. `CREATED` after an upload
  means that eBay has no file yet.
- **The upload window.** The same line shows that the file followed its task within seconds and was
  taken. That eBay takes no file more than an hour after the task was made comes from its
  documentation alone, and the job relies on it: it calls a file that has not arrived after 65 minutes
  not sent. A trial that works cannot show this, so note it as not confirmed.
- **Only the label changed.** The comparison in step 4 found no other difference.

If anything else changed, or an answer other than that last part of the window is missing, stop as
described above. Never upload a file again by hand because its outcome is unknown: read the listing in
Seller Hub first.

With both switches off, sellers no longer see the page and nothing new is sent. The worker still
follows files eBay already has. Labels already set stay on eBay, and the seller can change them in
Seller Hub.

A warning named `a step of an eBay label file did not work` gives the connection, the task, the step
and eBay's error numbers. It never contains a token or eBay's full answer.

Note of 2026-12-28: eBay will end the Trading API call this file is built on,
[ReviseFixedPriceItem](https://developer.ebay.com/devzone/xml/docs/reference/ebay/ReviseFixedPriceItem.html),
on June 30, 2027, and points to `updateListing` in its Listing API instead. We found no end date for
the feed itself. Check that page again before relying on this after that date.

### How often a seller's eBay is read

Four kinds of reading have their own number in any 24 hours: listing checks 24, labels 12, the list of
cards to add 6, and photos 20. A move and Manage are listing checks too. A seller always has that many.
While the calls of one kind stay under ten times its number, the seller has four times as many.

| Listings | Calls a check | Listing checks before the kept two | Label reads |
| -------- | ------------- | ---------------------------------- | ----------- |
| 250      | 2             | 87                                 | 48          |
| 1,000    | 5             | 35                                 | 24          |
| 6,000    | 30            | 22                                 | 12          |

- All sellers together have 2,000 calls in 24 hours, out of the 5,000 eBay allows. That doesn't change.
- The last two listing checks are kept: a check leaves room for a move and Manage, and a move leaves room
  for Manage, each with the most calls a check can take. A move reads eBay again by itself at the end, so
  Manage can follow without another check. A store so large that both readings don't fit in the calls of
  one check is asked for a new one.
- While a move would be refused, the page says why and from when it works, and doesn't offer it.
- Once a day the `channels.ebay-card-origins` job looks by itself whether the listings are still for sale that
  cards were added from ("Cards whose eBay listing sold or ended"). It has a number of its own: 2 in any 24 hours, or
  up to 8 while they stay under 20 calls together. It starts only while all sellers together have used less than half of
  the 2,000 calls, so the other half always stays for the checks that sellers ask for.

### When a listing check or a move stops

A listing check reads everything the seller has on eBay, or it ends without a result: a listing left
out could be sold twice. While the last check has no result, nothing is published for that seller.

A move into the Inventory API goes to eBay five listings at a time, one request in each pass of the
worker, so other sellers' checks go on between them. In production, five took about 15 seconds. The
page shows how many are done, and each answer is saved before the next request. A worker that is
replaced in between loses nothing: the next one goes on with the listings that were never asked for.

eBay is never asked twice for the same listing in one confirmation. When an answer is missing or
doesn't account for a listing, that listing stays open, and the move stops after the second such
request. It also stops when eBay limits requests, or when under three minutes of the check's 15 are
left. Ten seconds after the last request the same check reads the seller's listings again, which needs
no further check of the day's number. The page then shows what moved, already linked, what eBay
refused, and what it was never asked for, and the seller can move the rest from there.

Only the Inventory API shows that a listing moved. The listing search has listings of every origin,
so finding one there says nothing. A listing that may have moved and isn't in the Inventory API is
looked for up to three times, ten seconds apart. After that the page says that eBay doesn't show it as
moved yet, doesn't offer it, and keeps its stock on hold. The seller's next check decides: it links the
listing, or offers it again.

If eBay can't be read after a move, or shows such a listing nowhere at all, the page keeps the old list
and the answers it did get, offers nothing on it, and asks for a new check. Stock stays on hold as
before. The next complete check counts, as it does for any listing: one that eBay shows nowhere then has
ended, and its stock is free again. If the check before a move fails, nothing was asked of eBay:
the list stays and can be confirmed again.

A finished check stays valid when the seller's eBay token is renewed, about every 90 minutes. A new
setup, a new connection or a change of what the seller allows still asks for a new check, and so does
any change to the listings or the stock when something is confirmed.

The worker logs why a check or a move stopped. A line holds names of fields, types, HTTP statuses and
eBay's error numbers, never a listing, a price or a token:

- `a seller's eBay offers could not be read`: `part` is the field or list that stopped the check, and
  `found` is what eBay sent there. When eBay refused the read, the line has its `status` and
  `errorIds` instead.
- `a condition on eBay could not be read`: the check went on. Those listings are shown and held, and
  can't be linked until their condition is complete on eBay.
- `facts of a seller's eBay listings are missing`: the check went on. `listings` is how many live
  listings can't be managed because a fact is missing or unclear, `missing` names each fact with its
  count, and `search` says whether the listing search finished. The seller reads the reason beside the
  listing. When a quantity is not known, `quantities` says for the offer and the item whether it was
  absent or unreadable, and why the listing search's number was not used, again with a count.
  `availabilityDistributions` or `allocationByFormat` is added when the item had one; Chase Sets reads
  neither.
- `a move to eBay's Inventory API could not be confirmed`: the part of eBay's answer that left the
  outcome of at least one listing open.
- `a move eBay answered could not be recorded`: eBay answered, and saving that answer failed.
- `a seller's eBay listings could not be read`: the search over every listing, whatever made it.

eBay answers error 25713, "This Offer is not available", for an item without an offer. A check takes
that as no offer, except for a listing that is already linked here: then it stops.

A listing made elsewhere and moved can come back from the Inventory API without some of its facts:

- **Quantity.** eBay may leave it out of the offer when the item has one of its own. The check then
  takes the item's, and the smaller one when both are there, as eBay does. eBay documents that a move
  copies the quantity to both, but on 2026-12-31 one of three moved listings came back without a usable
  one. When both are absent, the check takes the listing search's number for the same listing number and
  custom label, only when it is exactly 1, the listing is active and, for a graded card, eBay says
  that none has sold (`soldQuantity` 0; the log has `sold unknown` when eBay leaves it out). The first
  change after the seller lets Chase Sets manage it then sets the quantity in both places. In every other case the listing stays on eBay unmanaged, the stored result has the reason
  `quantity-missing` (both absent) or `quantity` (there, but unreadable), and the page doesn't send the
  seller to Seller Hub, which already showed 1 for that listing.
- **Condition, grader, grade and certificate number.** Where the item lacks them, the check takes them
  from its own listing search, for the same listing number and custom label. What the item does say
  always stands. If the two differ, or the search did not finish, the listing can't be linked.

### The first change to a moved listing

Once the seller lets Chase Sets manage a moved listing, a price or stock change goes to eBay through
[bulkUpdatePriceQuantity](https://developer.ebay.com/api-docs/sell/inventory/resources/inventory_item/methods/bulkUpdatePriceQuantity),
which sends only what the change needs. A price change carries the offer number and the price. A
quantity change carries the offer number, the custom label and the quantity. One request can carry
both. The title, description, photos, item specifics, condition, certificate number, shipping and
policies are never sent, so they are not replaced. Taking a listing off sale sets its quantity to 0.

If eBay refuses a quantity of 0, the offer is withdrawn, which ends the listing, only when none of the
item is left in stock: the total less what is on hold is 0 or less. While there is stock, the listing
stays up on eBay and the change is tried again every 6 hours: when the seller paused it, is away, left it
out in their settings, or limits how many eBay may show. When the last of the item sells or goes on hold,
the change is tried again in the next pass, about a minute later, and the listing is ended. If eBay refuses
that too, it is tried in every pass for about 10 minutes and then every 6 hours. While the stock isn't
known, for example during a rebuild, the change is tried again within 10 minutes. The worker's log has
eBay's reason, in the line
"[channels] eBay refused a change to a listing". Ask the seller to change that listing in Seller Hub if it
must stop selling before that.

This has not run against a moved listing whose item lacks its condition details. Try it on one listing
of a seller who agreed, before others manage theirs:

1. In Seller Hub, note the title, description, photos, item specifics, condition, grader, grade,
   certificate number, price, quantity, Best Offer, shipping and policies.
2. Let Chase Sets manage that one listing. The quantity is sent the first time, also when it is the
   same.
3. Compare Seller Hub with the notes. Only what differed between Chase Sets and eBay, price or
   quantity, may have changed.
4. Change the price here by a small amount, wait until the page says it is on eBay, and compare again.
5. Check eBay listings again. The listing must still be managed, with its certificate number.

If anything else changed, pause publishing for that connection and record what changed on
[#14261 [channels] Bring a seller's existing eBay listings into inventory without retyping them](https://github.com/chase-sets/chase-sets/issues/14261),
without the seller's data. eBay may refuse a price beyond the listing's Best Offer limits. The listing
then keeps its old price on eBay.

### Graded cards from a seller's eBay listings

`EBAY_LISTING_STOCK_ENABLED` lets sellers add the graded cards they already sell on eBay to their
inventory. Production sets it to `"true"` for the second trial below; staging and previews don't. If that
trial fails too, turn it off again. The API and the worker each have their own, beside
`EBAY_PRODUCTION_CONNECTION_ENABLED` and set in the same way:

- The API's switch shows sellers the page and adds what they confirm.
- The worker's switch lets the `channels.ebay-listing-stock` job read the seller's listings. With it
  off, a list the seller asks for is never read.

One release can turn on both: until the worker restarts, a list a seller asks for waits. To stop, set
the API's to `"false"` first, then the worker's. A switch takes effect when its process restarts.

Nothing here changes eBay. The seller finds their listings, picks one or up to 25, chooses the
Catalog card for each and a storage location, and confirms. Each listing becomes one inventory item
of one, with its certificate number, and one request for a draft listing at eBay's price. Marketplace
makes the draft a little later, with the same certificate number. It can refuse, for example when the
card has no shipping measure; the item then stays without one. A draft is not for sale: the seller adds
photos and publishes it. Nothing is added on a title alone.

Listing checks and custom labels find a graded card by the certificate number on its draft or listing.
Some drafts have none, so a check says `Not found in your inventory` for their card:

- Drafts from an imported file, which has no certificate numbers. The seller types the number on the
  draft.
- Drafts of cards added here before the release that carries the number over. They are not changed
  afterwards: the seller types the number once on the draft and checks the eBay listings again.
- Drafts of a card whose number does not fit the grading company's format, for example a PSA number of
  seven digits. The item keeps the number, but the draft can't take it and can't be published without one.

Limits:

- Only a fixed price eBay.com listing of one card in US dollars is offered, with a grader, grade and
  certificate number Chase Sets knows. The page counts the others with the reason.
- The seller's last finished listing check must have seen the certificate for sale.
- A list can be used for one hour. A card that sells on eBay inside that hour can still be added.
  The next listing check shows it as gone.
- A certificate that an item in stock already has is refused, however that item was added. An item from
  a file imported before the import kept certificate numbers has none, so it is never recognised. The
  same goes for a row whose grader was not the grading company of the item's options.
- A graded card that was sold here is offered again when its eBay listing is still there. The listing it
  was first added from adds nothing: the page says the card is an item with none in stock and links to
  it, so the seller can raise that item's quantity instead.
- Until the seller checks their eBay listings again and lets Chase Sets manage this one, an eBay sale
  does not reduce the inventory, and a sale in Chase Sets or on TCGplayer does not end the eBay listing.
  Once the eBay listing has ended, a check no longer sees the certificate, and the seller could list the
  card on eBay again although it is gone.
- A seller's listings are read for this at least 6 times in 24 hours, and more often while that takes
  few calls ("How often a seller's eBay is read"). These reads do not use up the seller's own listing
  checks, but count toward the daily limit for all sellers together.
- eBay doesn't say what a card cost, so the item has no purchase cost until the seller fills it in.

An account has a grading company's certificate number in stock on one item only, whichever way the item
was added. Every way a card comes into stock takes its number in the same transaction, or is refused.
Do not roll the API or the worker back to a release from before 4ad787329d: its eBay file imports store
graded cards without their number, so the same card can be added a second time.

Each listing stands on its own. If the request stops part way, the cards already added stay added
and the page offers **Finish adding** for the rest. Sending the same confirmation again adds
nothing twice. Finding listings again drops the ones that were not added yet.

When such a listing sells on eBay before Chase Sets manages it, its order is the sale of that card. It
does not need a custom label. The sale is recorded and the order can be packed here if the card's open
sales take all the stock it has when the order is read. If there is less or more, or the card sold less
than a day before it was added, the seller is asked first, on the eBay orders to check. The first sale has
to be read within 90 days after the seller confirmed the listing. Later sales of that listing keep going to
the same card until the account is disconnected, as long as its orders are read. They are read while the
connection has a listing that Chase Sets manages or managed until 30 days ago, or a card added in the last
90 days. Reading starts within about ten minutes after the first card was added, and goes back to a day
before that. The card's row in `channels_ebay_sale_links` has the
variation `added` and ended in 1970, which means that it never was managed: the eBay listing itself is
never changed, and nobody is told that it ended. The first order read after this was released reads the
last 30 days once more, which `added_cards_read_at` in `channels_ebay_order_reads` marks.

#### The trial on one graded card

It ran once, on 2026-12-29, and failed at step 5: the draft had no certificate number, so the listing
was not matched to the new item. Drafts carry the number since then. Do the trial again with one
seller who agreed to it, before a second one uses it:

1. Check the seller's eBay listings and wait until the check has finished.
2. On the **eBay listings** page, open **Add graded cards from eBay** and find the graded cards.
3. Press **Add only this one** for one card. Compare its title, certificate number, grade and price
   with the listing on eBay, choose the card and add it.
4. Open the new item and its draft. There must be one item of one, one draft with the certificate
   number, and no change on eBay.
5. Check the eBay listings again. The listing must now show the new item it can be matched to, without
   the seller typing anything on the draft.
6. Go back in the browser to the confirmation. It must say that something changed after the page was
   opened, and offer no button that adds the card again. There must still be one item of one and one
   draft. This does not send the same confirmation a second time; the automated tests do that.

Write the result on
[#14261 [channels] Bring a seller's existing eBay listings into inventory without retyping them](https://github.com/chase-sets/chase-sets/issues/14261)
without the seller's data. If anything differs, turn the switches off as above.

With both switches off, sellers no longer see the page and nothing new is added. Items and drafts
already added stay: a seller removes a wrong one like any other item. A warning named
`a card from an eBay listing was not added to inventory` gives the connection, the eBay listing and
the kind of error. That listing waits, and the seller can go on with it.

### Cards whose eBay listing sold or ended

A card added from an eBay listing can sell on eBay before Chase Sets manages that listing. Two things keep it from
selling twice, with the same switch as the rest of the eBay connection:

- It can't be published here, and an offer on it can't be accepted, until its eBay listing is managed or the seller says
  that the card is still there. Publishing answers `listing_listed_elsewhere`. So does a new quantity for a listing that
  sold out, when that would put it back on sale. Nothing is stored then, the quantity included.
- When eBay reports an order for the card's listing, or a listing check has read every listing of the seller and no
  longer finds it for sale, the `channels.ebay-card-origins` job pauses whatever is for sale here of the card, however it
  came on sale. It looks every 30 seconds. The pause reason is `channel-inbound-dark`, the same as during a manual sync.

A listing can also end without an order, and a seller may not let Chase Sets read their orders, or have added the card
more than 90 days ago. So the same job looks for such listings once a day by itself. It does that for a connected seller
who has a card in stock that was added more than a day ago, whose listing is not managed and of which nothing has
changed as far as is known. Any finished listing check counts as the day's look. The look reads the listing search
alone, changes nothing that the seller sees of their own checks, and is tried again after three hours when it did not
finish. A listing that it can't find is left for the next look when a scan of the last day names it as moved.
`cards_check_due_at` in `channels_ebay_seller_bindings` is when the next one may start, and `cards_read_at` when the
last finished reading began. A warning named
`the daily look at cards from eBay did not finish` gives the connection and the reason. `census-deferred` means that
the calls for the day are used up, which needs nothing. With any other reason that returns for days, ask the seller to
check their eBay listings, because the page then says what is wrong.

A check or look that failed, stopped early or could not use the listing search changes nothing. Neither does a listing that
eBay was just asked to move. Cards whose listing is managed are never paused this way, because their sales on eBay are
counted here.

The seller finds the cards under Channels, **Cards to check from eBay**. They record the sale on the item's page, or say
that they still have the card, and then the job puts back the listings it paused. That answer is refused while the
last finished check saw the eBay listing for sale. A card is not listed there while an order of it is
still being recorded or asked about, a cancelled or refunded one included, or once none is in stock. An answer from a
page that was opened before a later sale is refused too.

After a disconnect nothing can say what became of the listings, so every card that was added from that account is
listed there. Those that were managed stay on sale, because their sales were counted until then. The others are paused.
None can be published again before the seller answers.

A warning named `the listings of a card that left eBay could not be paused or put back` gives the item and the kind of
error. The job tries again after a minute, then less often, at least once an hour.

An API of an earlier release does not refuse yet, so during a rollout a card can still be published there. The job
pauses it once its eBay listing is known to have sold or ended. A card that was paused before and is on sale again is
paused anew, five minutes after its last pause at the earliest.

When Channels can't be read, publishing and that new quantity answer 503 `listing_outside_check_unavailable`, accepting an
offer answers 503
`offer_order_admission_unavailable`, and nothing is changed.

### Photos from a seller's eBay listings

`EBAY_LISTING_PHOTOS_ENABLED` lets sellers bring the photos of their own eBay listings into the drafts of the
graded cards they added from eBay. Staging and production set it to `"true"`; previews don't. The cards come from
`EBAY_LISTING_STOCK_ENABLED`, so that one must be on too. Staging has it off, so nobody there has a card to get
photos for: staging shows only that the API and the worker run with the switch on. The trial below is for
production. The API and the worker each have their own:

- The API's switch shows sellers the page and takes their requests.
- The worker's switch lets the `channels.ebay-listing-photos` job read the listings and store the photos. With
  it off, a request waits.

Turn it on only once the release that brings it runs everywhere, on every API and worker. One release can turn on
both: until the worker restarts, a request waits.

The worker and the API keep listing photos in their environment's Catalog bucket, under `marketplace/listings/`.
Production's do so without a setting. Staging's are told to by `stagingListingPhotoEnv` in the same
`runtime-values.json`: staging's own bucket, with the Catalog keys both have anyway. The evidence files of returns and
support cases are in the same bucket as private objects, which only the API hands out. Nothing deletes the files of
support cases in staging, because its worker has no `SUPPORT_EVIDENCE_CLEANUP_BINDING_JSON`. The sample listings in
staging show broken images, because their photos were never stored in the bucket.

To turn it off, set the value to `"false"` in `infrastructure/helm/platform/runtime-values.json`, under
`productionEbayEnv` for production and `stagingEbayEnv` for staging. Then run
`node scripts/render-platform-helm-values.mjs`, update the script tests that pin the switch, and release. Each list
serves the API and the worker, so one release turns off both. A switch takes effect when its process restarts:
sellers no longer see the page, and no photo is read once no worker with the old value runs. A request that waits
stays, and goes on if the switch is turned on again.

A slab added on its own with **Add to inventory** has no row in the list. It is offered when the seller's last list
of slabs names its eBay listing, and exactly one listing here has the same grading company and certificate number, is
a draft and has the same grade. If one is missing, check these on its draft and that the seller has read a list since.
Photos can be asked for while that list is less than an hour old. An older worker removes the requests of such cards,
finished ones too, so after a release or a rollback the seller may have to ask again. Photos already in a draft stay.

A graded card can be published with two photos since that release: the front and the back of the slab. This does
not depend on the switch. A stored Listing Evidence Policy decides instead of the built-in one, and production
had none on 2026-12-29. Until every process runs the release, and again after a rollback, an older process still
asks for more photos of a graded card:

- It refuses to publish a listing with two photos. The seller tries again once the release is everywhere.
- It can pause such a listing when it judges it again, for example after a stock change. Nothing is lost: once
  the release is everywhere again, the seller opens the listing and publishes it. After a rollback that stays,
  the listing needs the photos the older rule asks for.

A policy version made with the admin form holds only what was typed there. One for graded cards without the
grading companies' certificate formats stops checking those numbers.

Nothing here changes eBay and nothing publishes by itself. The seller ticks a box while adding cards, or asks
later on **Photos from eBay** for one card or up to 25. The job reads those listings in one request, fetches each
photo from eBay's own picture servers and stores it like an upload, with the same checks. Buyers never load a
photo from eBay. The seller then says which photo shows the front and which the back.

Limits:

- Only cards added from an eBay listing in the last 90 days can get photos this way.
- The listing must still be active on eBay. Photos eBay does not store itself are left out.
- A photo that is gone, too large or damaged is named and left out; the others come in. So are photos that no
  longer fit in the draft.
- Asking again adds no photo twice. One the seller removed from the draft comes back when they ask again.
- A draft that is not there yet, or eBay not answering, is tried again after 1, 5 and 20 minutes. Then the page
  says why, and the seller can ask again.
- A seller's listings are read for this at least 20 times in 24 hours, and more often while that takes few
  calls ("How often a seller's eBay is read"). These reads do not use up the seller's own listing checks, but count toward the daily limit for all sellers together. Fetching photos counts toward
  neither.
- eBay keeps each photo in several sizes and does not document their names. The job asks for the largest one it
  knows, then for the address eBay gave.

#### The trial on one card's photos

It has never run against eBay. With one seller who agreed to it:

1. On the page that adds graded cards, open **Get photos from eBay**.
2. Press **Get photos from eBay** for one card. Within a few minutes the page must show the listing's photos in
   the order eBay has them, up to what the draft can hold.
3. Open a photo in full. It must be as large and sharp as on eBay. If it is small, the size names above changed:
   stop and report the picture's width, not its address.
4. Ask for the same card's photos again. No photo may be added twice.
5. Choose the front and the back, tick the card and save. Open the draft: it must be ready to publish with two
   photos, and must not have published itself.
6. Compare the listing on eBay. Nothing may have changed.

Write the result on
[#14635 [channels] Bring a seller's own eBay photos into the drafts of their graded cards](https://github.com/chase-sets/chase-sets/issues/14635)
without the seller's data or photos.

Two warnings name the connection and the kind of error, never an address:
`the photos of a seller's eBay listings could not be read` for the listings, and
`the photos of an eBay listing were not brought in` for one card. With the switches off, photos already in a
draft stay there. A seller removes a wrong one like any other photo.

### The daily check of every listing

`CHANNEL_LISTING_RECHECK_ENABLED` lets the worker compose each listing of each active connection again
once a day and send what is not as Chase Sets wants it. It repairs a listing whose change was missed.
It is off unless an environment sets it to `"true"` on the worker. The API has no such setting.

Turn it on only once every worker runs a release in which the desired-state reaction waits for the
publication facts. Before that, a check can compose a listing from facts that are not written yet. The first
checks then start within a minute, so the setting also serves to repair what was missed before.

The `channels.listing-recheck` job starts one connection a minute at most, the one checked longest
ago first, and none while the last one's run is still under way. Each start logs `Channel listing check started.`
with the connection and how many were due. A run that recorded nothing for an hour no longer holds back
the next connection. Look at the `channel-listing-desired-state-reaction` group then.

What it does not do:

- A listing that is as it should be gets no event, and nothing is sent for it.
- A listing its channel refused is not tried sooner than its own next try, unless what Chase Sets wants
  for it is different now. That goes out as a seller's change does.
- A connection that is paused, disconnected, still being set up or without publication settings is left out.
- It does not ask the channel what it shows.

Any run over a whole connection counts as its check, also one that a settings change asked for.
At most 1,440 connections are checked a day. To stop, take the setting away. A run already under way still ends.
### Changes sellers make on eBay itself

`EBAY_LISTING_COMPARISON_ENABLED` lets the worker read each eBay listing that Chase Sets manages
about every six hours and tell the seller when its price, its quantity or the listing itself
changed on eBay. It is off unless an environment sets it to `"true"` on the worker, beside
`EBAY_PRODUCTION_CONNECTION_ENABLED` and set in the same way. The API has no such setting.

The `channels.ebay-listing-comparison` job only reads. The seller sees what it found on the
connection's **Listings that differ on eBay** page:

- **Use Chase Sets values** queues one ordinary change to the listing.
- **Leave as is** sends nothing. The next change or sale in Chase Sets sets both values on eBay
  again, so the page tells the seller to change the price here to keep it.
- A listing that ended on eBay is no longer managed here and is never put back by itself. The seller
  lists it again from Chase Sets, or checks their eBay listings if they already did so on eBay.
- A listing that is gone while Chase Sets wants it off sale, for example because it sold out, is not
  reported: Chase Sets may have ended it itself. The seller reads that it ended once the item is for
  sale here again and eBay answers that the listing is gone.

Limits:

- A finding is shown once two looks about 15 minutes apart agree, so expect up to about six and a
  half hours between a change on eBay and the seller reading of it. A change that Chase Sets
  overwrites in between is not reported.
- A thousand managed listings take about 4,000 eBay reads a day. We could not confirm the daily
  limit of the Inventory API for our application. Look it up in the eBay developer account before
  turning this on for a seller with many listings.
- When eBay asks for fewer calls, or the seller's access can't be used, that seller's listings are
  left alone for an hour. The page then says that not everything could be checked.
- A listing whose SKU changed, that eBay put on hold, or that eBay answers for without a readable
  price or quantity is not judged. It is read again at its next look.

This has never run against eBay. Before a second seller connects, prove it on one listing whose
owner agreed to it, and write each answer on
[#4383 [channels] P1: eBay provider - OAuth, Inventory API publish, notifications + poll fallback, business policies](https://github.com/chase-sets/chase-sets/issues/4383)
without the seller's data:

1. Turn the setting on and wait for the first look. The page must say when it compared, and list
   nothing. Note whether eBay's answer still has `availableQuantity` once a listing has none left. If
   it does not, sold-out listings can't be judged and the page keeps saying some were not checked.
2. Ask the seller to change the price in Seller Hub. Note whether eBay lets them, since Chase Sets
   made or moved the listing through the Inventory API. The page must show both prices, and nothing
   may change on eBay by itself.
3. Answer **Use Chase Sets values**. The old price must be back on eBay within minutes.
4. Ask the seller to end the listing. The page must show it under **Ended on eBay**, and it must
   stay ended.
5. If the seller then uses **Relist** on eBay, nothing new may be listed for that card from Chase
   Sets until they check their eBay listings.

To stop, set the value to `"false"` and release. Nothing is read once no worker with the old setting
runs. Findings already shown stay until the seller answers them.

### Closed Chase Sets accounts

Closing a Chase Sets account ends its eBay and TCGplayer connections and removes
their private data automatically. The Channels README, under "When a Chase Sets
account closes", lists what is removed and what stays. A closed account cannot
connect a channel again.

Nothing is sent to eBay: the disconnect record says `unconfirmed` and tells the
seller to remove access on eBay. Do not report it as a revocation or as an eBay
account deletion.

Nothing is sent to TCGplayer either. The extension loses its access and gets no more
work. If it held a change at that moment, TCGplayer may or may not show it: do not
report it as made or as refused unless its record says so. Queued changes that were
never handed out are closed as not made.

A blocked `channel-account-closure` stream means the data may still be there.
Its error names the cause. `unavailable store` means this worker has no route to a
store that must confirm the change. An older worker says so during a rollout: retry
the stream through the normal blocked-stream procedure once every worker runs the
new release. If it blocks again, or the error is `unknown or old consumer store
incarnation`, that store was replaced. A retry cannot fix that, so ask engineering
for a repair. Do not delete the rows by hand.

A closure that waits for another change to the connection, or for a database that
is down, is retried by itself and blocks no stream. If it keeps failing, its
projection-group runner stays in the `error` state with the cause in `last_error`,
in Projection Operations under runners and in the worker log as
`worker.runner.failed`. Later account closures wait behind it. They also wait while
a very large TCGplayer inventory is deleted in batches; `last_error` then says
`Account closure has more TCGplayer data to delete.` and each delivery deletes more.

Any eBay disconnect also forgets the seller's unfinished eBay orders. The log line
`[channels] a disconnect forgets unfinished eBay orders` gives the connection ID,
the number of open orders and the number of sales Inventory had not recorded. The
seller finishes those orders on eBay and corrects stock here. The native
`account-closure` group forgets them too, but does not write this line.

Closure also deletes the buyer addresses of TCGplayer orders that were accepted here
and not shipped. The seller finishes them on TCGplayer. The log line
`[channels] an account closure forgets unread TCGplayer orders` gives the connection
ID and the number of orders the extension sent that Chase Sets never read.
