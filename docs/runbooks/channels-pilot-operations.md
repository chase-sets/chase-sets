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

For production packages, use the shared [Operator-Package Target Reachability](../../.agents/skills/delivery/SKILL.md#operator-package-target-reachability) gate before package READY, at host signal and at window-open re-verification. The #7728 inventory includes Account Channels, connection and publication routes, the manual-sync download route, Admin `/catalog/catalog-items/<id>`, Seller Portal entry, all sign-in hops and tooling/API calls. Never claim a reservation or send a mutating download request to prove reachability. Preserve read-only Phase A, performer/custody and no-redelivery gates; routing evidence is neither authenticated data proof nor execution GO.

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

### Inbound-Dark Clamp

The manual sync section on `/account/channels/<connectionId>` shows whether
TCGplayer sales can reach Chase Sets (`inboundCoverage`). It is `live` while the
connection has a paired extension, and `dark` otherwise.

- **Live:** downloading the file pauses nothing, because sales made on TCGplayer
  arrive on their own.
- **Dark:** a sale made on TCGplayer does not reduce Chase Sets stock, so
  downloading the file pauses its listings on Chase Sets. Treat a TCGplayer sale
  as a manual inventory correction until the extension is paired again.

Paused listings go back on sale when the run is released or its upload is
cancelled, when the seller puts them back from the same section, or on their own
within about a minute of the run ending while a paired extension is checking in.
If the run ended while coverage was dark, first check that TCGplayer sales made
since the upload are reflected in stock, then put the listings back.

### Ready to Ship Founder Canary

**Live no-go.** The package for [#11555 Intake a qualified Ready to Ship canary through the claimed connector](https://github.com/chase-sets/chase-sets/issues/11555)
does not authorize launch or intake. Do not open Chrome or sign in until the
exact head has passed independent review and the founder window is separately
admitted. A qualified receipt is not sale authority. Real sale effects require
Todd to separately authorize that exact opaque page claim for the already-paired
connection, after teardown and before the handoff expires. Require hosted
exact-head DB proof for the owner claim before lifting this no-go. Never
substitute a scheduled pull, generic connector claim, or direct ingest.

1. In a clean Windows checkout of the independently reviewed head, confirm the
   previous isolated profile is gone. Use the already-paired connection and
   pairing IDs from its private Chase Sets pairing detail, not a new pairing.
   Set `$t0` to the UTC start of the admitted window, before launching the
   profile. Use a new run name. Preparation grants no extension of the 15-minute
   window and does not start Chrome. Run from the repository root:

   ```powershell
   $probe = 'bounded-contexts/channels/features/connector-client/integrations/order-authority-probe/package.mjs'
   $run = Join-Path (Get-Location).Path 'artifacts/9115/<new-run-name>'
   node $probe --prepare-founder-canary --out $run --t0 $t0 --reviewed-head $reviewedHead `
     --connection-id $connectionId --pairing-id $pairingId --cadence-ms 30000 `
     --cadence-source 'https://github.com/chase-sets/chase-sets/issues/8607#issuecomment-5983720229'
   node $probe --verify --out $run
   ```

   Stop on any refusal. The packager creates the root with a non-inherited
   ACL granting full control only to the current Windows user, before creating
   the key or any child directories. Do not elevate or try to fix a denied run.

2. Only after the no-go is lifted, use the exact `launchCommand` from the
   private `preparation.json`. Todd signs in privately in that isolated profile;
   do not copy cookies or use another profile. Set Downloads inside that profile
   and enable **Ask where to save each file**. In `chrome://extensions`, load
   only `<run>/package` unpacked, confirm the recorded `extensionId`, and open
   the recorded `captureUrl`. In that helper console only, invoke
   `await orderAuthorityCapture.run()` once, with no arguments. Do not open the
   portal console or capture screenshots, traces, raw responses, or identifiers.

3. Attest the same seller and isolated session throughout. For both brackets,
   confirm the fixed **Last 2 years** range before reading the count. Transcribe
   the **Ready to Ship** quick-filter label, then the adjacent count once after
   the display settles. The after-count must come from a fresh, settled Orders
   view after the worker responds. Stop on any range change, stale count, label
   mismatch, missing detail, or refusal. The worker requires one closed first
   page and requests at most three matching details; there is no range
   correction, fallback, pagination, or retry.

4. Save `ready-to-ship-handoff.json` only in `<run>/custody` and the two scrubbed
   files, `selector-receipt.json` and `selector-inventory.json`, only in
   `<run>/receipt`. A refused run has no handoff. Do not move a download from
   an unprotected location, export the handoff or key, or copy the whole run.
   Verify the export with `node $probe --verify-export --out $run`.

5. Remove the extension from that exact profile, confirm absence and record its
   actual UTC time, close the isolated browser, and dispose of only that
   profile. Confirm there are no processes for it and the directory is gone.
   Record the observed removal and verify the two-file export again:

   ```powershell
   node $probe --record-removal --extension-absent --extension-absent-at $observedUtc --out $run
   node $probe --verify-export --out $run
   ```

   The CLI checks directory absence and records the attestation; it cannot
   verify the operator actually removed the extension or that Chrome exited.
   Share only the verified receipt pair. Stop on decline, expiry, missed
   teardown, or absent authorization; do not reopen or retry the page. The
   earlier of five minutes after capture and the run deadline ends custody.

6. Only in a separately authorized intake window, enable the platform API's
   `CHANNELS_READY_TO_SHIP_CANARY_OWNER_USER_ID` for Todd's user. Leave it unset
   otherwise. With the same pairing still active and the connector idle, Todd
   separately approves the exact `canary.pageClaim` from the verified receipt:

   ```powershell
   node $probe --release-founder-canary --out $run --page-claim $approvedPageClaim `
     --connection-id $connectionId --pairing-id $pairingId
   ```

   In the existing Chase Sets owner session, submit the private
   `<run>/custody/ready-to-ship-owner-request.json` as the JSON body of one
   `POST /api/channels/connections/<connectionId>/connector-pairing/ready-to-ship-canary`.
   Do not put the body, credentials, or key on a command line, in logs, or in
   evidence. Remove the private request file after submission or refusal.
   The server checks the digest of the released sale bytes, claim, pairing
   and expiry. The digest detects changes to this request; the founder session
   supplies authority. A `204` confirms arming or acknowledges an identical
   request without arming again. The paired connector's next eligible claim
   gets one lease capped by the handoff deadline; it does not access TCGplayer.
   Do not create a second release after a lost reply or expiry. A post or report
   acknowledgement is transport evidence, not Inventory acceptance.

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

### Operator Kill Switch For Outbound Work

The kill switch is the `channels.outbound-kill-switch` platform policy
(`bounded-contexts/channels/features/reconciliation/domain/policy.ts`), a
closed record of `heldProviderKeys` and `heldConnectionIds` (unique,
ascending-sorted strings). Set it through the platform policy mechanism
(`definePolicy`/policy store), not through a dedicated admin UI — none exists
for this policy. To hold all TCGplayer outbound work, add the TCGplayer
provider key to `heldProviderKeys`; to hold one connection, add its
connection id to `heldConnectionIds`.

`readChannelOutboundHold` fails closed: if the policy value cannot be
decoded (`killSwitch === null`), outbound work for every connection is held,
not released. A malformed policy write is safe; a missing or corrupt policy
read is not silently permissive.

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
`provider.webhook.ingestion` line for `channels-ebay-account-deletion`.
`signature_refusal` says why: `header-missing`, `header-invalid`,
`digest-unsupported`, `digest-mismatch` or `signature-mismatch`.
`authority_grant` and `authority_lookup` say how far the call for eBay's public
key got; both are `not-attempted` when the header was refused, the key was
cached, or another notice was already fetching it. eBay signs with ECDSA over SHA1, and only the digest that eBay's key names
is accepted. Never accept a notice without a valid signature. eBay calls the
endpoint down after 24 hours without an acknowledged notice.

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
(SKU) from Chase Sets. It is off unless an environment sets it to `"true"`. The API and the worker
each have their own, beside `EBAY_PRODUCTION_CONNECTION_ENABLED` and set in the same way:

- The API's switch shows sellers the page and takes their confirmations.
- The worker's switch is the one that lets anything go to eBay. With it off, a list is never read and
  a confirmed one is never sent.

To turn it on, set the worker's first and then the API's. To stop, set the worker's to `"false"`
first, then the API's. A switch takes effect when its process restarts, so sending has stopped once
no worker with the old setting runs any more.

The seller reads a list, picks listings and confirms. The `channels.ebay-listing-labels` job reads
eBay and stock again, leaves out what changed, and uploads one file through eBay's
[Sell Feed API](https://developer.ebay.com/api-docs/sell/feed/overview.html). The file holds only
listing numbers and labels, so it cannot change a price, quantity or policy. A file is uploaded at
most once. If eBay's answer is lost, the job asks eBay about the task, and then looks at the listings.

Limits:

- A seller's listings are read for labels at most 12 times in 24 hours. A batch usually uses up to 6:
  the list, the check before sending and up to 4 looks for the labels. A late retry or a failed
  look adds one. These reads do not use up the seller's own 24 listing checks, but count toward the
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

### Graded cards from a seller's eBay listings

`EBAY_LISTING_STOCK_ENABLED` lets sellers add the graded cards they already sell on eBay to their
inventory. It is off unless an environment sets it to `"true"`. The API and the worker each have
their own, beside `EBAY_PRODUCTION_CONNECTION_ENABLED` and set in the same way:

- The API's switch shows sellers the page and adds what they confirm.
- The worker's switch lets the `channels.ebay-listing-stock` job read the seller's listings. With it
  off, a list the seller asks for is never read.

To turn it on, set the worker's first and then the API's. To stop, set the API's to `"false"` first,
then the worker's. A switch takes effect when its process restarts.

Nothing here changes eBay. The seller finds their listings, picks one or up to 25, chooses the
Catalog card for each and a storage location, and confirms. Each listing becomes one inventory item
of one, with its certificate number, and one draft listing at eBay's price. A draft is not for sale:
the seller adds photos and publishes it. Nothing is added on a title alone.

Limits:

- Only a fixed price eBay.com listing of one card in US dollars is offered, with a grader, grade and
  certificate number Chase Sets knows. The page counts the others with the reason.
- The seller's last finished listing check must have seen the certificate for sale.
- A list can be used for one hour. A card that sells on eBay inside that hour can still be added.
  The next listing check shows it as gone.
- A certificate that is already in the seller's inventory is refused, also when that item is sold
  out. Stock added elsewhere in the last moments may not be seen yet.
- A seller's listings are read for this at most 6 times in 24 hours. These reads do not use up the
  seller's own 24 listing checks, but count toward the daily limit for all sellers together.
- eBay doesn't say what a card cost, so the item has no purchase cost until the seller fills it in.

Each listing stands on its own. If the request stops part way, the cards already added stay added
and the page offers **Finish adding** for the rest. Sending the same confirmation again adds
nothing twice. Finding listings again drops the ones that were not added yet.

#### The trial on one graded card

This has never run against eBay. Do it with one seller who agreed to it, before a second one uses it:

1. Check the seller's eBay listings and wait until the check has finished.
2. On the **eBay listings** page, open **Add graded cards from eBay** and find the graded cards.
3. Press **Add only this one** for one card. Compare its title, certificate number, grade and price
   with the listing on eBay, choose the card and add it.
4. Open the new item and its draft. There must be one item of one, one draft, and no change on eBay.
5. Check the eBay listings again. The listing must now show the new item it can be matched to.
6. Go back in the browser to the confirmation and press **Add to inventory** again. Nothing may be
   added.

Write the result on
[#14261 [channels] Bring a seller's existing eBay listings into inventory without retyping them](https://github.com/chase-sets/chase-sets/issues/14261)
without the seller's data. If anything differs, turn the switches off as above.

With both switches off, sellers no longer see the page and nothing new is added. Items and drafts
already added stay: a seller removes a wrong one like any other item. A warning named
`a card from an eBay listing was not added to inventory` gives the connection, the eBay listing and
the kind of error. That listing waits, and the seller can go on with it.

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
