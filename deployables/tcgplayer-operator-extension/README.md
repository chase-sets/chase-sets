# TCGplayer Operator Extension

Thin Chrome MV3 composition root for Catalog's operator-session relay. This is
separate from the seller connector and is for Todd's normal, non-incognito
operator profile only. It relays an opaque pairing grant and never handles
provider credentials.

## Build And Handoff

`pnpm --filter @chase-sets/app-tcgplayer-operator-extension run build` emits the
load-unpacked `dist` directory. Tests bind its full file inventory and SHA-256
digests to the source head in an external handoff manifest. Only independently
reviewed bytes with that exact inventory may be installed. The public manifest
key pins `ghemdloifdkoadnapmigabiekchlholm`; it does not authenticate a download.
There is no private signing key, public ZIP, store release, remote update URL,
auto-updater, or other-user onboarding.

The hosted operator-suite job publishes only validated `summary.json` and
`scan.json`. The summary embeds the complete handoff inventory and binds the
source PR head separately from the executed checkout, run, attempt, job and
suite. Successful evidence requires identical builds and compatible/unknown
record reload proof. Failure/retry summaries never authorize installation;
independent exact-head review remains required even for successful evidence.
Raw browser profiles, traces, reports and extension bytes are never uploaded.

## Update And Offboarding

Replace only the reviewed unpacked artifact, then explicitly Reload that same
extension in Chrome. Do not create a second extension identity. Compatible
version-1 records retain their grant and revision. Unknown versions or invalid
records halt with Update required and remain byte-for-byte untouched, including
on pair/unpair. Never export or log local grant state to troubleshoot an update.

Unpair removes local grant authority before best-effort server revocation. It
does not manage browser/provider sessions. Offboarding is Unpair plus Admin
Disconnect. Uninstall cannot invoke revocation; server expiry/revocation
remains authoritative. The operator drill belongs to #8456.

## Boundaries

The trusted popup is only a message bridge. The Catalog-owned design-system UI
runs in an opaque sandbox without Chrome storage/cookie APIs. It receives only
closed status DTOs. Pairing grant input is transient and cleared on submit,
clear, environment change, Escape, and dismissal.

The Admin pair handoff is the primary pairing path; popup paste is the
fallback. After a successful mint, the Admin `/catalog/providers/tcgplayer`
page sends `{action:"pair-handoff", grant}` once and holds the grant unrendered
for at most 15 seconds. A separate external receiver takes the environment
only from the exact attested Admin origin, never from the message. That origin
is the trust principal, not proof of a recent mint. Its `paired` reply means
only that the grant was committed to local storage, not that a push succeeded.
A refusal, a missing or late reply, or no runtime leaves Admin showing the
grant as not confirmed for popup paste; that is not proof of non-receipt or a
rollback. Neither side retries or mints again, and the grant is never recorded.

The service worker uses an MV3 alarm to poll Catalog about every five minutes.
Keep the paired browser open; the popup can stay closed. Catalog selects the
product line or mapped set. Run now wakes the same poller and does not submit
a set or approve a request. The separate SetNames probe remains available for
diagnostics and does not post observations.

A failed check for work, or work that broke or whose answer Catalog did not
record, is kept per environment as a fixed code and a time
(`operatorFailureCodes` in Catalog's extension protocol), never as error text,
and is shown in the popup until the next check or recorded answer succeeds.
When the extension itself breaks during a request it answers
`extension-unavailable`, so Catalog fails that job at once instead of waiting
for its deadline. A failure never brings the next poll forward.

The worker calls only the existing SetNames, sealed search and sealed detail
endpoints, with omitted credentials, fixed timeouts, bounded reads and paced
sealed requests. It never reads or writes provider cookies or logs secrets.
Sealed Search and Detail must finish before reduced chunks and their manifest
are sent to Catalog. A verified empty result can settle without chunks;
incomplete or abandoned collections do not settle. Catalog owns job status,
counts and fixed failure receipts. A provider refusal does not unpair the
extension; confirmed Catalog grant loss requires re-pairing.

Synthetic Chromium tests replace provider and Catalog responses and block
network egress. They are not evidence about a live provider or account.

Each environment has one serialized storage boundary. Pairing and unpairing are
serialized per environment. A refused or missing handoff remains an explicit
pairing failure and is not retried or minted again.

## Platform replacement

The connector's `platform` build is the planned in-place replacement for this
operator package. It deliberately reuses this manifest key and extension ID, so
Chrome cannot install both profiles side by side. Install the reviewed platform
artifact over this extension and reload the same ID; do not create a second
identity. The platform worker boots both the seller connector and this operator
background against the same trusted storage boundary. A retained schema-version
1 operator record, including its opaque grant, is read and preserved by the
existing operator reader. Unknown or invalid records remain `Update required`
and are not silently discarded. The standalone operator package remains
available until platform parity, handoff, polling, SetNames and sealed-product
evidence are complete and an explicit retirement decision is recorded.
