# TCGplayer Automation Operations (Retired Server Transport)

Chase Sets does not make TCGplayer integration calls. The server transport,
credential configuration, cookie custody, and market-capture jobs are retired.
Browser extensions relay provider data and no extension code reads or pushes
TCGplayer cookies.

Catalog retains provider-neutral Source Observation and external-reference
records. Any queued TCGplayer integration job is terminally failed without a
request; new server enqueue and preview commands return an explicit retired-
provider refusal.

## Market Observation Uploads

The grant-authorized routes under `/api/public/catalog/operator-session` are
`GET /observation-requests/current`,
`PUT /observation-batches/:batchId/parts/:partIndex`, and
`POST /observation-batches/:batchId/complete`. Every route checks the paired
grant creator's live staff authority before reading a body or requesting work.
Malformed upload paths are rejected before a grant lookup. Responses are JSON
with `Cache-Control: no-store`.

`catalogMarketObservationRequests` is the C0 request-source port supplied by
platform-api. The Pricing pass supplies its implementation; without it these
routes return `503 request-source-unavailable`. Catalog never reads Pricing
capture policy and never makes a provider request. Closed bodies, C0 part caps,
the bounded body-reader deadline, and credential/seller-identity rejection
apply before any part is persisted.

Parts and admission share `catalog.operator-observation-batch-<batchId>`.
Expected-version appends enforce order and a single admission. Identical part
retries return `part-already-recorded`; identical completion retries return
`already-admitted`. Foreign or malformed history fails closed rather than
being accepted because an event type exists. Completion reassembles via C0,
checks the full digest and byte count, validates endpoint instants between
request issuance minus 120 seconds and database now plus 120 seconds, and
records grant provenance and database admission time. Refusals expose fixed
codes only, never request headers, raw errors or provider credentials.

## Secret Provisioning (Prohibited)

The extension never accepts, reads, stores, or forwards a TCGplayer cookie or
credential. Do not provision `TCGPLAYER_AUTOMATION_*` or
`CATALOG_OPERATOR_SESSION_KEYRING_JSON`; those settings are removed. Pairing
grants contain no provider credential and are used only for browser handoff.

### Pairing

For production packages, use the shared [Operator-Package Target Reachability](../../.agents/skills/delivery/SKILL.md#operator-package-target-reachability) gate before package READY, at host signal and at window-open re-verification. The production inventory is Admin `/catalog/providers/tcgplayer` and the extension's unpair route `/api/public/catalog/operator-session/grant` on that Admin origin. Do not mint or revoke a grant to probe reachability. Staging remains independently gated; retired custody and server recovery are not restored, and routing proof grants no execution GO.

Pairing hands the extension one opaque grant that carries no provider
credential. It never pushes a provider session, forwards a cookie, or proves
that TCGplayer accepted anything. Pair staging first, then independently gate
production.

1. The host confirms `CATALOG_OPERATOR_SESSION_KEYRING_JSON` has been removed
   from the target environment using secret metadata only and supplies the
   independently reviewed unpacked extension artifact with its exact-head
   handoff inventory.
2. Todd uses his authorized normal, non-incognito operator browser, never the
   shared `Pokebash TCG` or work profile. In Chrome Extensions, enable Developer
   mode and choose Load unpacked for the supplied `dist` directory. Updates use
   Reload on the same extension identity, not a second installation.
3. In that browser, open Admin's `/catalog/providers/tcgplayer` in the target
   environment, then Operator session > Pair extension. Minting requires
   `catalog.manage`, the platform-admin role, and authentication within ten
   minutes; use Sign in again if prompted. Minting replaces the environment's
   previous active grant. Every later observation post rechecks the grant
   creator's live Identity Membership aggregate before reading the post body;
   authority loss revokes the grant and returns a fail-closed refusal.
4. Admin pair handoff (primary): after a successful mint, Admin sends the new
   grant once to the installed extension without displaying it, waits at most
   15 seconds, and never retries or mints again. The extension takes the
   environment from the Admin origin that sent the grant, never from the
   message. That origin is the trust principal, not proof of a recent mint.
   Paired with extension means only that the extension committed the grant to
   its local storage; it transfers no provider session and is not provider
   acceptance.
5. Popup paste (fallback): if Admin instead shows the grant with Automatic
   pairing was not confirmed, that is not proof the extension did not receive
   the grant or that anything was rolled back. Copy the once-shown grant only
   into the extension popup's Pairing grant field, choose Staging or Production
   to match Admin, and choose Pair. Dismiss grant in Admin. In either path,
   never record the grant or inspect/export extension storage.
6. Do not sign in to TCGplayer or change a provider session for this workflow.
   Refresh the popup and reload Admin. Record only extension grant metadata and
   the handoff outcome; never record cookies, grants, or provider sessions.
7. Confirm the result as described in [Verification](#verification).

### Grant Lifecycle

- A grant expires 30 days after it is minted; no route renews it. Expired or
  revoked grants cannot revive. When Admin shows the grant as Inactive, mint a
  new grant and pair that environment again.
- Each mint pairs through the Admin pair handoff first and falls back to popup
  paste only when Admin shows the grant as not confirmed ([Pairing](#pairing)).
  A not-confirmed handoff may still have been committed; neither path retries,
  mints again or rolls back automatically, and the grant is never recorded.
- Re-pair staging after every staging integration-data reset; do not assume a
  locally retained grant survived the reset. Unpair the old local pairing first.
- Disconnect in the target Admin Operator session panel revokes every active
  grant. Confirm the result and refresh grant metadata. Conflict or incomplete
  completion is not a successful clear; inspect the refreshed state before
  retrying. Disconnect does not end any browser or provider session.
- Unpair in the extension removes its local grant and then asks Catalog to
  revoke that grant; the grant is the only authority that route accepts.
- Offboarding or suspected grant exposure: Disconnect in Admin, confirm the
  refreshed metadata shows no active grant, and Unpair that environment in the
  extension. Uninstall alone cannot revoke a grant. Any provider-side sign-out
  is the operator's own browser action, never a Chase Sets step; never test
  live logout or expiry on the seller session.
- There is no keyring or server custody to rotate or recover. A
  `custody-unavailable` response from an operator-session route means grant
  storage could not be read; hold, confirm the retired keyring remains absent,
  and retry the Admin action later. Never restore a key or export grant storage.

Never commit cookies, copied request headers, local `.env` overrides, grant
values, screenshots containing values, or raw provider request captures.

## Boundary

- Chase Sets never contacts TCGplayer servers and never stores or uses a
  TCGplayer cookie, session, or credential. Any TCGplayer request must happen
  in the operator's own browser, never from a Chase Sets server.
- The Catalog operator-session routes are only Admin grant metadata, mint and
  Disconnect, plus the extension's grant-authenticated unpair and set-name
  observation post. None accepts or returns a provider credential; the set-name
  post accepts only the closed SetNames contract and refuses any other key.
- Catalog credential readiness reports TCGplayer as `not-required`, with source
  kind `none`, state `unknown`, diagnostic `provider-retired`, and evidence
  `transport: browser-extension-only`; transport diagnostics report
  `provider-retired`. TCGplayer readiness is never `configured`, and neither
  that readiness nor an active grant proves that TCGplayer accepted anything.
- Retired provider hosts and domain keys are history only; see the
  [TCGplayer Automation Client Contract](../../bounded-contexts/catalog/docs/tcgplayer-automation-client-contract.md).

## Logging And Retention

Logs and operator-facing job status may include provider key, domain key, HTTP
status, retry count, scope, checkpoint counts, durable job id, and sanitized
provider diagnostic text.

Do not log or persist these values in logs, events, job payloads, Source
Observations, Price Signals, screenshots, or launch evidence:

- `TCGAuthTicket_Production` or complete `Cookie` headers;
- `Authorization` headers;
- seller names, seller ids, seller keys, seller email, phone, or account-specific
  marketplace identifiers;
- raw provider request bodies when they include account, seller, or listing
  controls;
- raw provider response bodies outside the bounded context's explicit
  source-payload or Price Signal retention policy.

Catalog Source Observations may retain product and SKU provider payload evidence
needed for review. Catalog observation hashes must exclude price, latest sales,
listing, seller, seller quantity, and other Pricing or Inventory signals.
Pricing may retain price-point, sale, listing, and price-history payloads in
Pricing-owned tables. Keep only redacted diagnostic previews of rejected
provider payloads.

Metrics labels must stay bounded: provider, context, job type, and status
class. Never use product ids, SKU ids, seller ids, account ids, job ids, or
request URLs as metric labels.

## Verification

After pairing, Disconnect or Unpair, staging first and then production:

1. Reload Admin's Operator session panel. Below its fixed Operator session
   unavailable notice it shows only Revision and the Extension grant state
   (Active, Inactive or No grant), plus Created, Last used and Idle expiry when
   a grant exists. A failed read shows that notice without Revision. Record
   that metadata and the handoff outcome only.
2. Confirm Admin Provider setup or Integration health still reports TCGplayer
   credential readiness `not-required` with diagnostic `provider-retired`.
   Neither an active grant nor that readiness proves that TCGplayer accepted
   anything.
3. Do not deploy, restart, edit secrets, reset state, query grant storage, or
   start any import or capture to produce evidence. An unavailable observation
   remains `unknown`.

Fixture-backed Catalog, Inventory, and Pricing checks remain the automated
proof; CI must not depend on live TCGplayer availability.

## Founder staged-import qualification probe (#9976)

This is a one-time path for one founder session. Chase Sets servers never contact TCGplayer and the probe is never shipped to sellers. The load-unpacked MV3 probe at `deployables/tcgplayer-qualification-probe/` attaches Chrome's `debugger` Network domain to the one open `https://store.tcgplayer.com/` tab, watches the founder's own canary import there, and then sends one compensation batch from its service worker: a Staged read, initialize, upload, finalize and a second Staged read.

The probe reads the page's three import forms and their answers, and the founder's baseline export, in memory only, to check them against the product's candidate classification. It never reads cookies, and of the request headers it reads only the content type. The receipt holds only form-field key names, status, content type, body size, a closed top-level JSON shape, the Staged header's column names, a digest of each Staged read and UTC timings. The batch writes nothing but its one-batch latch to extension storage.

Do the steps in this order. Each one is a single attempt; only a batch that stopped before it sent any mutation may be run again (step 8).

1. Make a fresh baseline export from the Staged view and keep it outside the repository. Run `node --import tsx deployables/tcgplayer-qualification-probe/make-canary.mjs baseline.csv canary.csv`. It selects rows `8527463` and `8527473` when both are eligible, otherwise the first two eligible rows, and must report `canary=written; rows=2` with `quantity=-1` and `priceDelta=+0.01`. Give the canary file a name with no spaces, because the product builder refuses a file name that contains whitespace. The two marked rows must have `Add to Quantity` of `0` in the baseline.
2. Run `node build.mjs` in the package and load its `dist/` directory unpacked; the build is what bundles the product runtime the worker imports. Open the probe's options page in its own tab and keep that tab open until the batch result appears. The page holds a port to the service worker and pings it every 20 seconds, and while the batch runs the worker also makes an extension call every 20 seconds, so it stays alive through the one-minute waits and a slow Staged read. Closing or reloading the page stops a running batch and ends the request in flight.
3. Have exactly one store tab open, signed in, then press "Attach to the store tab". The probe refuses with `one-store-tab-required` for zero or several store tabs. Chrome shows its debugging banner on that tab; cancelling the banner detaches the probe.
4. In the attached store tab, import `canary.csv` through the normal page, once. Do not use Move To Live. The probe needs to see exactly one initialize, upload and finalize from the page, in that order.
5. On the options page, choose `baseline.csv`, type `RUN ONE BATCH` and press "Run the one batch". Leave the store tab alone until the result appears: an import from the page during the batch stops it. The five requests start at least one minute apart, so the batch takes a little over four minutes, and up to about nine when Staged is slow. Each request has a time limit from its start to the last byte of its answer: 180 seconds for a Staged read, which has taken about two minutes to export on the page, and 20 seconds for initialize, upload or finalize. Chrome ends a service worker 30 seconds after its last event or extension call even with a request in flight, which is why the worker holds itself alive for the batch.
6. Before anything is sent, the probe compares the observed page forms, key for key and value for value, with what the product builder derives for the two marked baseline rows at quantity -1 and price +$0.01. A mismatch returns `page-origin-fields-mismatch` or `page-origin-values-mismatch` with the key names that differed. Nothing was sent and nothing is latched, but the candidate classification is then wrong for this page: do not edit and retry in the session. Go to step 10 with the canary still pending and leave an open hold.
7. The first request reads Staged. The batch goes on only if that read equals the baseline on every row except the two marked rows, and those show exactly total -1, `Add to Quantity` of `-1` and price +$0.01. The upload then returns each marked row, as read, to its baseline quantity and price. It is never a second forward canary.
8. Read the result. `batch-complete` with `restored=yes` means the final Staged read equals the baseline in every seller column. `pageAcknowledgements` says per hop whether the worker's answer was compared with the page's (`matched`) or the page's answer could not be read (`not-captured`). Anything else is a STOP with a closed `reason`, the `lastHop`, `mutationSent` and `stop`. `mutationSent=no` means the worker changed nothing and the canary is still pending. `stop=retryable` comes only with `mutationSent=no` and a `lastHop` of `priorRead` or none: type the phrase again on the same options page to run the batch again, after fixing the cause when the reason names one (`canary-delta-refused`, for example, means Staged does not show exactly the canary). The next Staged read starts at least a minute after the last one. Every other stop is `stop=latched`. `mutationSent=yes` with `outcome=outcome-unknown` means a mutation request left the worker and its effect is not known. A request that ran out of time stops the batch with `<hop>-timed-out`; for a mutation that is `outcome-unknown`, and for the first Staged read it is retryable. Never retry a latched stop.
9. "Stop and detach", the debugger detaching, the store tab closing or the options page closing all stop a running batch: no later request starts, and the request in flight is ended at once, even if it is hung. A mutation ended that way was already sent, so the result is `outcome-unknown` with `mutationSent=yes`. An import from the page stops the batch too, but lets the request in flight finish within its time limit. There is one batch per install: the latch is kept in `chrome.storage.local`, so once a mutation may have been sent a worker restart, a browser restart or an extension reload cannot run a second batch. A worker that ended mid-batch comes back as a STOP with `batch-interrupted`: latched if it ended from initialize on, retryable if it ended at or before the first Staged read. The page observation lives only in the worker's memory, so after a restart the probe cannot be armed by the canary already in Staged: compare and restore as in steps 11 and 12, then start again from step 1.
10. Press "Download closed receipt" while the options page is still open, because the receipt lives only in the worker's memory. For a complete batch, run `node --import tsx deployables/tcgplayer-qualification-probe/capture-to-qualification.mjs capture.json qualification.json`. The converter re-decodes the candidate against `decodeTcgplayerStagedImportQualification` and refuses unknown members, values, credential-shaped keys, malformed timing, and worker hops whose sent keys differ from the page-origin forms. The same receipt always converts to the same qualification: `recordedAt` is the receipt's own capture time unless `--recorded-at <UTC instant>` states a later one, and the converting machine's clock is never read. The probe cannot observe the portal's build identifier, so the receipt carries `providerBuild: null` and the qualification carries `providerBuild: "unobserved"`; the converter prints `review=required`, and the reviewer decides whether a qualification without an observed build is acceptable. A receipt from a stopped batch is partial evidence and may not convert.
11. Detach and remove the probe. Then, from a fresh tab, take a current Staged export and run `node --import tsx deployables/tcgplayer-qualification-probe/compare-staged.mjs baseline.csv current.csv canary.csv`. It compares every seller column of every row with the baseline and leaves out only the provider's market columns. Only `equal=yes` closes the run, whatever the probe reported.
12. If the comparison is unequal, run `node --import tsx deployables/tcgplayer-qualification-probe/make-restore.mjs baseline.csv current.csv canary.csv restore.csv` once. It refuses any difference the canary does not explain: a changed, added or missing row other than the two canary rows, or a canary row changed in a column other than quantity, pending delta or price. A `restore=written` file holds the two canary rows with their baseline values and the quantity delta that returns them. The script writes at most one restore for a baseline and its two canary rows: it leaves a `staged-restore-<digest>.used` marker beside the baseline file, named for the baseline's bytes and those rows, and refuses with `one-shot-marker-present` afterwards whatever output path is named. Keep the baseline file and the marker in place and do not delete the marker. Import a `restore=written` file through the page once, export again from a fresh tab and compare again. Leave an open hold for `restore=refused` or any final mismatch.

Preserve the closed receipt, the private UTC timestamps, the batch result, and the attestations that the canary was imported before the batch was run, that no other store tab was open, and that the probe was removed before the final export. The operator runs the product executor and verdict only after the converted qualification has been reviewed.

### Read-only run 7: seller binding, completeness and sign-out facts

Run 6 qualified the Staged write hops. Run 7 sends no write: it observes what the executor needs to bind a Staged read to one seller, to tell a complete export from a partial one, and to recognize a signed-out read. It needs neither the canary nor the debugger. It can never send a write, so no stop is final: its own record in `chrome.storage.local`, separate from the batch's latch, only keeps the one-minute spacing across a worker restart and holds the batch off while it runs.

The run makes three GET requests from the service worker, at least one minute apart: the seller identity read `/account/auth-detail?api-version=1.0` on the seller API host (the same read the seller connector's market evidence read makes), one Staged export read with the same path and 180 second bound as the batch's prior read but with `redirect: "manual"`, so a redirect is recorded and never followed, and the identity read again. The Staged read is compared with the page export the operator chooses, exactly as the batch's final read is: same header, same row IDs once each, and every seller column equal.

The receipt holds closed classes only. `contentType` is always one of `json|csv|text|html|other|absent` (`application/json` and any `+json` type are `json`, `text/csv` and `application/csv` are `csv`, `text/plain` is `text`, `text/html` is `html`), never the provider's own media type. For each identity read: `status`, `contentType` and `sellerKey: present|absent`, plus `sameSeller: yes|no|unknown`, compared in memory; no key or digest of one is emitted. For the Staged read: `status`, `responseType`, `redirected`, `finalUrl: same|different`, `contentType` (the run goes on only for `csv`), `headerNames` (allowlisted lower-case names, `x-other` and `unlisted`; any credential-shaped name such as `set-cookie`, `cookie` or `authorization` makes the field `refused`), `contentLength: absent|equal|different`, `contentEncoding: absent|identity|gzip|br|other`, `contentDisposition: absent|attachment-timestamp-name|attachment-other-name|other` (the file name is matched against the portal's timestamped export name and never echoed), `contentRange` and `link` as `absent|present`, `terminator: crlf|lf|none`, `rows`, `pageRows`, `equalsPageExport` and `durationMs`.

1. Take a fresh Export From Staged on the pricing page and keep it outside the repository. Change nothing in Staged until the run ends.
2. Rebuild the probe from main with `node build.mjs` in the package, load `dist/` unpacked and open the options page in its own tab. Do not press "Attach to the store tab": the read-only run does not use the debugger. The seller must be signed in to the seller portal in the same browser profile.
3. Under "Read-only run", choose the export from step 1, type `RUN READ ONLY` and press "Run read only". Keep the options page open. The run takes a little over two minutes, up to about five when Staged is slow.
4. `read-only-complete` means both identity reads answered 200 with a seller key, the same seller both times, and the Staged read equalled the export. Anything else is a STOP with `run: "read-only"`, a closed `reason`, the `lastHop`, `readSent`, `mutationSent: "no"` and `stop: "retryable"`. Any non-200 answer, a redirect, a Staged read that differs from the export, a missing seller key, a different seller or a request that runs out of time stops the run. Every read-only stop is retryable, including a signed-out identity read, a mismatch and a timeout: fix the cause the reason names (sign in again, or take a fresh export when Staged changed), choose the export and type the phrase again on the same page. The next request still starts at least a minute after the last one, and after a worker or browser restart at least a minute after the probe loaded. A worker that ended mid-run comes back as `run-interrupted`, also retryable, and an unreadable stored record is treated the same way; neither needs a reinstall. A completed run may also be run again. The batch's latch and its rules are unchanged.
5. Press "Download read-only receipt" while the options page is still open; the receipt lives only in the worker's memory. It is saved as `tcgplayer-staged-read-only-observation.json`.
6. Press "Stop and detach", then switch the probe Off in `chrome://extensions`.

Record the receipt and the result on [#9976 Capture worker-origin staged-import authority in one founder session](https://github.com/chase-sets/chase-sets/issues/9976). The seller binding, completeness discriminator and signed-out shape go into the qualification record only through their own reviewed change ([#12625 Register the qualified staged-import executor and show Staged status to sellers](https://github.com/chase-sets/chase-sets/issues/12625)).

### Move to Live run 8: the move form, its answer, Live visibility and exclusivity

Run 8 completed on 2026-12-22 and its record is `recordedTcgplayerMoveToLiveQualification`. The window sent one canary move of two rows and one restore move per row. Every request answered 200, every move was proven on Live and in Staged, moved rows left Staged, and both rows ended at their baseline. A connector build that contains the record moves each proven Staged batch to Live and proves it with a fresh Live export, for listings the seller has chosen to keep in sync. The evidence is on [#12495 Move proven staged changes to Live and verify the Live result](https://github.com/chase-sets/chase-sets/issues/12495). Do not repeat the window for the same grammar versions; the rest of this section is for a new one, which a changed move form, answer or Staged qualification needs.

The connector does not use every measured number as a limit. The move may take the probe's 30 seconds, export reads may use time the reservation can spare up to 180 seconds, and a Live export and the move's answer are bounded by the product's own ceilings instead of sizes estimated from this window.

Runs 6 and 7 qualified the Staged write hops and the Staged read. Run 8 records what the Move to Live stage needs before any seller's extension may move a proven Staged upload ([#12495 Move proven staged changes to Live and verify the Live result](https://github.com/chase-sets/chase-sets/issues/12495)): the move form and the shape of its answer, how long Live takes to show a move, that Live after a move is Live at the move plus the upload's delta, that a Staged total with nothing pending equals Live, and that a move publishes only the upload it names. Unlike runs 6 and 7 it changes live listings: two rows go to quantity -1 and price +$0.01 on Live and are then returned to their baseline. Todd pre-approved these live price and inventory edits with restore. The run needs neither the debugger nor an import from the page.

Staged on the pricing page is a sparse list of staged rows, not a copy of Live. The founder's page exports on 2026-12-21 held 28,061 Live rows and 34 Staged rows: 31 with a waiting price that differed from Live, 2 equal to Live and 1 that Live did not hold, all with `Add to Quantity` of `0` and, where Live held the row, the Live quantity as their total. The rows Staged holds before the window are the foreign rows. They are somebody else's staged changes: the run never stages over them, never names them in a move and checks them at every step. The canary rows are Live rows that Staged does not hold. When the window starts, Staged must hold at least one row that Live also holds: the export of an empty Staged list is not accepted as a read, and a Staged total can only be compared with a Live quantity on such a row.

The window is four armed steps on the options page. Each step reads Live and Staged from the service worker first and writes only when both show exactly what that step expects. The Live read is the product's own Live readback, a GET of `/Admin/Pricing/DownloadMyExportCSV?type=Pricing` parsed under the pinned Live header; the Staged read and the three staging hops are the ones run 6 qualified; the move is a form POST to `/admin/pricing/movetolive` with `scope=3`, an empty `connectionId`, the `stagedPricingUploadId` that initialize issued and `type=Pricing`, which is the form the founder's production app sends.

1. `STAGE CANARY` stages one upload holding both canary rows at quantity -1 and price +$0.01. The rows are `8527463` and `8527473` when both are eligible in the Live export, otherwise the first two rows with a quantity of at least 2. A row that Staged holds is never eligible.
2. `MOVE CANARY TO LIVE` sends the one move for that upload, then reads Live until both rows show the new quantity and price, then reads Staged.
3. `STAGE RESTORE` stages what returns the rows: one upload per row whose canary is on Live (+1 at the baseline price), to be moved, and one compensation upload, never moved, for rows whose canary is still only in Staged.
4. `MOVE RESTORE TO LIVE` sends the one move for the next restore upload and proves it the same way. It is armed once per row, so a clean window has three moves. The first restore move is the exclusivity observation among the run's own uploads: the other row's restore upload must still be waiting in Staged afterwards. Every move is also an exclusivity observation on the foreign rows: each must still be waiting in Staged and unchanged on Live.

What the worker guarantees, whatever the operator does:

1. A step sends nothing unless its own phrase was typed for that press. No phrase arms another step, and the batch and read-only phrases arm none.
2. No write is sent twice. Each upload is initialized, uploaded, finalized and moved at most once. The journal in `chrome.storage.local` records a write before it is sent, so a worker restart, a browser restart or an extension reload cannot send it again. The journal holds each upload's purpose, its row positions, the identifier initialize issued, its staging and move state, the last stop and the receipt. The identifiers stay in the journal and never reach a result, the status or the receipt.
3. An answer that is not 200, a redirect, an unexpected shape or a mismatch stops the step before its next write. A write that ran out of time, was stopped or lost its connection counts as sent, with an unknown outcome.
4. Requests start at least 2 seconds apart, and 10 seconds after a stop, a worker restart or any answer that is not 200. These are the founder app's production store throttle values as `tcgplayer-scheduler.ts` mirrors them. A read may take 180 seconds, a staging hop 20 and the move 30.
5. No step writes unless Staged holds exactly the foreign rows of `staged-baseline.csv`, custom listings included, each with the same seller columns, beside the run's own two rows, and Live holds those foreign rows as `live-baseline.csv` does. A lower Live quantity is a sale and passes, and the row's Staged total must follow it. Only a price may be waiting for a foreign row: no step writes while one has a quantity delta in `Add to Quantity`, whatever its total shows, so a lower Live quantity can only ever be a sale. Nor does a step write while a foreign row that Live holds shows a Staged total that is not its Live quantity. Before it sends a move, the run therefore knows every row that move could publish besides its own. No upload of the run ever names a foreign row.
6. After every move the run compares the foreign rows on Live with its Live read from just before the move. A foreign row that now shows the price or the delta Staged held for it, or a row only Staged held that now reads on Live, stops the step with `other-upload-moved`. That upload's move is never sent again, and every later step stops before writing because Live no longer holds the foreign rows as the baseline does. The run never restores a foreign row; see the manual path.

Do the steps in this order. Agents perform them through computer use in Todd's browser.

1. Make sure nothing else stages or moves during the window. The founder's automation app must not be publishing, and nobody imports a file or presses Move To Live on the pricing page until the window is closed.
2. On the pricing page of the signed-in seller portal, take a fresh Export From Live and a fresh Export From Staged. Keep them outside the repository as `live-baseline.csv` and `staged-baseline.csv`. Run `node --import tsx deployables/tcgplayer-qualification-probe/make-canary.mjs live-baseline.csv canary.csv staged-baseline.csv` only to name the two rows; never import that file. With the third file it leaves out every row Staged holds and prints how many rows that is as `stagedRowsExcluded`. Then run `node --import tsx deployables/tcgplayer-qualification-probe/compare-staged.mjs --sparse live-baseline.csv staged-baseline.csv staged-baseline.csv canary.csv`, naming the Staged export twice. It must print `admissible=yes` and exit 0. `admissible=no` means the worker would stop `STAGE CANARY` before any write: `canaryRowsNotOnLive` or `canaryRowsInStagedBaseline` above 0 (a canary row is not on Live, or is waiting in Staged), `foreignRowsPendingQuantity` above 0 (a foreign row has a quantity delta waiting, or its `Add to Quantity` cannot be read), `foreignTotalsNotLive` above 0 (a foreign row's Staged total is not its Live quantity), `foreignRowsOnLive=0`, or `headerChanged=yes`. Do not start the window then; record the printed counts on the issue. `foreignRows` is the number of rows waiting in Staged and `foreignRowsPendingPrice` how many of them hold a price that is not their Live price: those are the rows a move that published too much would show on Live.
3. Run `node build.mjs` in `deployables/tcgplayer-qualification-probe` from current main. In `chrome://extensions`, with Developer mode on, load `dist/` unpacked. If the probe is already listed, switch it On and press its reload button instead. There is one window per install: if the status at the bottom of the options page shows a `moveToLive.uploads` list that is not empty, an earlier window ran in this install. Remove the probe and load it again only after that earlier window was closed by step 12, because removing it erases the journal. A journal written by a build from before the sparse Staged change is not read by this one: every step is refused with `latch-unavailable`. That build stopped its first step before any write on an account whose Staged list is sparse, so it staged nothing; confirm that from the result it showed (a refusal, or a stop with `writeSent: "no"`), then remove the probe and load the new build.
4. Open the probe's options page in its own tab and keep it open. Do not press "Attach to the store tab". The seller must be signed in to the seller portal in the same browser profile. Closing or reloading the options page during a step stops the step and ends the request in flight; a write ended that way counts as sent.
5. Under "Move to Live run", choose `live-baseline.csv` in the Export From Live field and `staged-baseline.csv` in the Export From Staged field. Choose the same two files for every step: the worker refuses another one with `baseline-changed` once an upload exists. Neither file is stored; the journal keeps one digest over both.
6. Type `STAGE CANARY` and press "1. Stage canary". Wait for the result. Expect `state: "step-complete"`, `rows: ["canary-pending", "canary-pending"]`, `uploadsStaged: 1` and `next: "move-canary"`.
7. Type `MOVE CANARY TO LIVE` and press "2. Move canary to Live". Expect `rows: ["canary-live", "canary-live"]` and `next: "stage-restore"`. The two listings are now live at quantity -1 and price +$0.01. Go straight on.
8. Type `STAGE RESTORE` and press "3. Stage restore". Expect `rows: ["restore-pending", "restore-pending"]`, `uploadsStaged: 2` and `next: "move-restore"`.
9. Type `MOVE RESTORE TO LIVE` and press "4. Move restore to Live". Expect `rows: ["clean", "restore-pending"]` and `next: "move-restore"`.
10. Type `MOVE RESTORE TO LIVE` again and press "4. Move restore to Live" again. Expect `rows: ["clean", "clean"]`, `next: null`, `unresolvedUploads: 0` and `window: "restored"`.
11. Press "Download Move to Live receipt". It is saved as `tcgplayer-move-to-live-capture.json`. The receipt is kept in the journal, so it can still be downloaded after a worker restart.
12. Close the window with the page's own exports, whatever the probe reported. From a fresh tab take a new Export From Live and Export From Staged as `live-closing.csv` and `staged-closing.csv`. Run `node --import tsx deployables/tcgplayer-qualification-probe/compare-staged.mjs live-baseline.csv live-closing.csv canary.csv` for Live and `node --import tsx deployables/tcgplayer-qualification-probe/compare-staged.mjs --sparse live-baseline.csv staged-baseline.csv staged-closing.csv canary.csv` for Staged. Only `equal=yes` from both closes the window. For Staged that means every foreign row is still there with unchanged seller columns (`foreignRowsDiffering=0`), no row came or went (`rowsAddedOrMissing=0`), and each canary row either left Staged (`canaryRowsInStaged=0`) or is there with nothing pending and its baseline quantity and price (`canaryRowsNotSettled=0`). A foreign row that sold a unit during the window shows as `otherRowsDiffering` on Live and `foreignRowsDiffering` in Staged; record it as a sale once the two exports show that only its quantity dropped. When any result showed `unresolvedUploads` above 0, take the closing exports at least five minutes after the last request, since an upload with an unknown outcome may reach Staged late.
13. Run `node --import tsx deployables/tcgplayer-qualification-probe/move-to-live-capture-to-qualification.mjs tcgplayer-move-to-live-capture.json move-to-live-qualification.json`. It prints `review=required`. Do not put the record into product code during the window.
14. Switch the probe Off in `chrome://extensions`. Tell Todd the window is closed so the founder's app may publish again.

A step takes about as long as its reads. Staged has taken about 20 seconds to export from the worker and up to two minutes on the page, so allow one to three minutes per step and about ten minutes for a clean window. Each step waits for Staged, and each move for Live, with at most four reads.

Reading a result:

1. `state: "step-complete"` names the row states, the uploads the step staged, `unresolvedUploads`, `window` and `next`, the step to arm next. `window: "restored"` means both rows read at their baseline price on Live, Staged holds them with nothing pending or not at all, Staged and Live hold the foreign rows unchanged, and no upload has an unknown outcome.
2. A result with `state: "stopped"` and no `step` is a refusal: nothing was sent and nothing changed. Its `reason` says why, for example `confirmation-required`, `baseline-required`, `staged-baseline-required`, `staged-baseline-unreadable` (the Staged export is not one under the qualified header, or has no row), `two-eligible-rows-required` (fewer than two Live rows with a quantity of at least 2 that Staged does not hold), `baseline-changed`, `canary-already-staged`, `canary-already-moved`, `canary-not-movable`, `no-restore-upload-ready`, `move-run-in-progress` or `latch-unavailable`.
3. A result with `state: "stopped"` and a `step` is a stop: `reason`, `lastHop`, `writeSent`, `outcome` and the last row states read. `writeSent: "no"` means this step sent no write. `writeSent: "yes"` means a write of this step was sent and its outcome is unknown or was refused.
4. Reasons that name a read (`live-read-refused`, `staged-read-redirected`, `live-read-unreadable`, `staged-read-timed-out` and the like) mean the read was not a complete export under the expected header; a redirect or an HTML answer usually means the seller is signed out. Sign in again and arm the step again.
5. `live-baseline-mismatch` means a canary row on Live is no longer what `live-baseline.csv` holds. Nothing was staged: take new exports and start at step 2. `staged-not-clean` means a canary row is waiting in Staged, which it was not in `staged-baseline.csv`: somebody staged it since. `foreign-rows-changed` means Staged no longer holds exactly the foreign rows of `staged-baseline.csv` with their seller columns: one left, one changed, or another row was staged. `foreign-live-rows-changed` means a foreign row on Live is no longer what `live-baseline.csv` holds, other than by a lower quantity; a foreign row that sold out and left the Live export reads this way too. `foreign-quantity-pending` means a foreign row has a quantity delta waiting in Staged: the window does not run while one does, because a move that published it would read as a sale or a restock afterwards. `staged-row-unreadable` means a foreign row's total or `Add to Quantity` could not be read, and `staged-total-unobservable` that no foreign row is on Live, so no Staged total can be compared with a Live quantity. Nothing was sent in any of these cases. Before the first upload, take new exports and start at step 2. With an upload staged, something else is staging or publishing during the window: stop it and arm the step again, and if Staged and Live cannot be brought back to what the two exports hold, use the manual path. `staged-total-not-tracking-live` means a foreign row that Live holds shows a Staged total that is not its Live quantity; a sale between the two reads does this once, so arm the step again. If the same step stops this way three times running, Staged totals are not following Live on this account: record that on the issue and, if an upload exists, use the manual path. `staged-read-unreadable` is also what a Staged list that has become empty reads as, because an export with no row is not accepted as a read.
6. Reasons that name a staging hop (`initialize-refused`, `upload-acknowledgement-refused`, `finalize-timed-out`, `canary-not-visible-in-staged`, `restore-not-visible-in-staged` and the like) mean an upload was not proven staged. It is never moved.
7. `move-redirected`, `move-refused`, `move-acknowledgement-refused` and `move-timed-out` mean the move's answer was not the expected outcome lists. `live-not-visible` means Live did not show the move within four reads, `live-mismatch` that Live shows something other than the upload's values, `staged-not-tracking-live` that the moved rows neither all left Staged nor all stayed there with nothing pending, `other-row-changed` that the other canary row changed, and `other-upload-moved` that the move published something it did not name: the other canary row's restore upload, or a foreign row, which now shows on Live what Staged held for it. After a move, `foreign-rows-changed` means a foreign row is no longer waiting in Staged as it was, and `foreign-live-rows-changed` that one changed on Live in some other way. That upload's move is never sent again.

After a stop:

1. If no upload exists yet (the stop was in `stage-canary` with `writeSent: "no"`), fix the cause and arm `STAGE CANARY` again.
2. In every other case arm `STAGE RESTORE`. It reads Live and Staged again and stages only what returns the two rows, then follow `next`: `move-restore` once for each restore upload, until a result shows `next: null`. Then do steps 11 to 14. A window in which a step stopped after sending a write does not convert to a qualification, but its receipt is still evidence.
3. `STAGE RESTORE` itself stops, without writing, when it cannot tell what a second upload would do: `move-outcome-unknown` (a restore move was sent and Live does not show it), `restore-outcome-unknown` or `compensation-outcome-unknown` (an upload was sent and Staged does not show it), `restore-pending-unverified` and `restore-state-unrecognized`. Wait five minutes and arm it once more: an upload that has reached Staged by then is recognized and the path continues. If it stops again, use the manual path below.
4. After `other-upload-moved` for a foreign row, and after a `foreign-rows-changed` or `foreign-live-rows-changed` that does not go away, the armed path is over: every step stops before writing, because the foreign rows are no longer what the two exports hold, and the run never restores a foreign row. Tell Todd at once and use the manual path below.

Manual path, only when the armed path cannot finish or the closing comparison is unequal. Each page action is done once. It is not known that the page's Move To Live publishes only one upload: while a foreign row holds a price or a delta in Staged that is not its Live value, pressing it may publish that row too. Todd decides before it is pressed in that state; without his decision, leave an open hold instead.

1. Take fresh Live and Staged exports from a fresh tab as `live-closing.csv` and `staged-closing.csv` and run both comparisons of step 12.
2. A row that differs on Live only in quantity, by the units sold during the window, is a sale and not something to restore. Record it.
3. Run `node --import tsx deployables/tcgplayer-qualification-probe/make-restore.mjs --sparse live-baseline.csv live-closing.csv staged-baseline.csv staged-closing.csv canary.csv restore.csv` once. It plans the restore from all four exports and writes only rows of `live-baseline.csv` with a delta and the baseline price. `compensationRows` are canary rows whose delta is still waiting in Staged while Live shows the baseline price; each gets the delta that cancels it. `canaryRestoreRows` are canary rows that are on Live at quantity -1 and price +$0.01 with nothing waiting; each gets `Add to Quantity` of `1`. `foreignRestoreRows` are foreign rows that now show on Live the price Staged held for them, which is what a move that published them leaves; each gets `Add to Quantity` of `0` and its `live-baseline.csv` price. `restoresWaiting` are canary rows whose restore is already waiting in Staged: nothing is written for them and they only need their move. `rowsSold` are rows whose Live quantity dropped and nothing else changed: a sale is never put back.
4. The script re-stages nothing. The price that was waiting in Staged for a restored foreign row is not put back: after the restore the row is on Live at its baseline price, and Todd or his app stages the change again when he chooses. Record how many rows that is.
5. `restore=refused` means something is not explained by the window: a Live row that changed in another way (`live-row-changed-unexplained`), a row that came to or left Live (`live-rows-added-or-missing`), a row somebody staged since (`staged-rows-added`), a foreign row whose seller columns in Staged are no longer the baseline's other than by a lower total (`staged-rows-changed`, for example a newer price staged for it, which the restore must not write over), a foreign row that left Staged while Live does not show the price Staged held for it (`staged-rows-missing`), a foreign row that had a quantity delta waiting before the window (`foreign-quantity-pending`), a canary row that Staged held before the window (`canary-row-not-admissible`) or one in a state the canary does not leave (`canary-row-unrecognized`, `canary-row-unrelated-column-diff`). Nothing is written. Leave an open hold.
6. The script writes at most one restore for a pair of baselines and their canary rows: it leaves a `staged-restore-<digest>.used` marker beside `live-baseline.csv` and refuses with `one-shot-marker-present` afterwards. Keep the marker.
7. Import a `restore=written` file through the page once. With `move=not-needed` it holds only compensation rows: do not move it to Live. With `move=needed`, from the restore file or from `restore=not-needed` with `restoresWaiting` above 0, take a new Staged export, check which rows are waiting, and press the page's Move To Live once, under Todd's decision above when a foreign row is still waiting with a value that is not its Live value.
8. Export Live and Staged again from a fresh tab and compare again. After a foreign row was restored, the Staged comparison stays unequal for that row, because its waiting price is gone; record the counts. Leave an open hold on [#12495 Move proven staged changes to Live and verify the Live result](https://github.com/chase-sets/chase-sets/issues/12495) for a refused restore or any other final mismatch.

The receipt holds closed classes only: for each request its step, hop, upload purpose, status, a content type class of `json|csv|text|html|other|absent`, whether it was redirected, body size, record count of a readable export, a closed outcome and UTC timings; for each move the answer's status and size, the names of the outcome lists with item counts and the member names and value kinds of their items, the name of the member that carries the SKU, the Live verdict with the number of reads and the time from the acknowledgement to the Live read that showed the move, how many Live rows outside the canary changed, what became of the other row's pending upload, how many foreign rows Staged held and how many of those held a price or a delta that was not their Live value, whether the foreign rows were unchanged on Live and in Staged afterwards, and whether the moved rows left Staged or stayed there tracking Live; and the Staged total comparison before the first write, over the foreign rows that Live holds. A member name is recorded only when it is a plain identifier that is not credential-shaped; an answer that is not lists of objects under such names leaves no name behind. No row, price, quantity, SKU, upload identifier, file name, cookie or header value is recorded.

The converter refuses anything but the designed window: it ended restored, every recorded answer was 200 and as expected, the requests are exactly that window's in its order (so a step repeated after a write, a compensation upload or a move without its staged upload does not convert), the canary's one move and then one restore move per row were each proven on Live and in Staged, the first restore move left the other row's upload in Staged, every move left every foreign row waiting in Staged and unchanged on Live, the moved rows stood in Staged the same way after every move (all left it, or all stayed with nothing pending), and the Staged totals of the foreign rows equalled Live before the first write. The record states which of the two it was as `stagedAfterMove`: `rows-leave-staged` or `rows-stay-tracking-live`. The converter prints `foreignRows` and `foreignRowsWaiting`, the fewest foreign rows at any move that held something a move would have shown on Live; with `foreignRowsWaiting=0` the foreign rows add nothing to what the window's own second restore upload shows about exclusivity. A step that its fresh reads stopped before any write may have been armed again, up to three times per step; the converter prints how often as `stepsArmedAgain`. It derives the record's limits by stated rules: the longest move and Live read measured, the time from an acknowledgement to the start of the Live read that showed the move, Live read limits of twice the largest read, and an acknowledgement size from the largest answer and its bytes per item for 500 members. Every outcome list that no proven move filled becomes a refusal list, so the reviewer should look at `listsNeverFilled`; `rowsChangedElsewhere` above 0 means a row outside the canary changed across a move, which a sale explains. The record carries `providerBuild: "unobserved"`. It reaches `recordedTcgplayerMoveToLiveQualification` only through its own reviewed change, never during the window, and that change replaces the earlier record.

The window cannot show a Staged total following a Live sale unless a sale happens in it, and it sees the answer's failure lists only if a move fails. It shows a move leaving foreign rows alone only for the rows that were waiting during it, and it does not show what the page's own Move To Live button publishes. Record the receipt, the results of every step and both closing comparisons on [#12495 Move proven staged changes to Live and verify the Live result](https://github.com/chase-sets/chase-sets/issues/12495).
