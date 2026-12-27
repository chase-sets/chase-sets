# eBay credential refresh

The opt-in `native-postgres` feature runs the worker's `channels.ebay-credential-refresh`
job. It has eBay give a new access token for each seller's credential half an hour before
the old one ends, stores what eBay gives and tells the Connection's health how that went.

This crate selects nothing. The worker's native host runs the job when
`WORKER_NATIVE_JOBS` lists it, which is empty by default. The host names the eBay
application and the credential keyring with `chase_sets_channels_ebay::keep` before the
first pass. Without an application there is no job, as in the incumbent.

## When a pass ends early

A refresh token is used for every refresh of its credential, until eBay gives another
one in its place. It is only ever in the sealed credential and in this process: no log,
error or receipt has it. An attempt has four steps:

1. One transaction checks that the refresh is due, that the Connection is not paused and
   that the credential opens, and claims the attempt for 60 seconds. A process that dies
   before it ends leaves everything as it was.
2. eBay is asked, once, for at most 20 seconds, with no transaction open. It is not asked
   later than 20 seconds into a pass, so the claim outlasts the answer. An attempt whose
   claim took until then is used up without a request. A process that
   dies here leaves the token it asked with, and the claim. No worker of either runtime
   asks for this seller while the claim lasts. After that, this job counts the attempt as
   one that got nothing and makes the next one after the usual wait. It never sends an
   attempt again.
3. One transaction stores eBay's tokens, tells health and sets when the next refresh is
   due. It is kept whole or not at all. Where it fails it is tried again after 1, 3 and 6
   seconds, on a new session if the old one is gone, and whether or not this worker still
   holds the job. An answer that was stored after all is recognised and not stored twice.
4. Where all four tries fail, the pass ends, names the Connection with `answer-lost` and
   asks for no other seller.

A pass that was lost with its process is due again within a minute.

An answer that is never stored is gone with its process. That costs an access token,
which the next attempt replaces. If eBay also gave another refresh token, that one is
lost as well, and only the earlier one is left to go on with. If eBay no longer takes it,
the attempts run out and the seller has to sign in again. Nothing can store an answer
that the database never took, so the tries above are what keeps this rare.

## What it decides

- Tokens that eBay gave are stored in every case but two: the seller disconnected, or
  signed in again and has newer ones. Where health was not told, another refresh is due
  at once, to tell it.
- An attempt whose claim lapsed counts as one that got nothing, and the next follows
  after its wait.
- Refreshes of paused Connections, and of those in eBay's other environment, are not
  claimed. A claim that was left on a paused Connection counts as an attempt that got
  nothing once the seller resumes.
- With a health policy that cannot be read, eBay is not asked.
- A credential that does not open, or whose key is not here, uses no attempt, as in the
  incumbent: eBay was not asked, so it says nothing about what the seller granted. Its
  refresh stays due, each pass reports it, and every other seller has their turn.
- A damaged credential, which opens and holds no tokens or has an impossible length, is one
  that no key cures. eBay is not asked for it. As in the incumbent, its attempt is recorded
  as the last, health asks the seller to renew access and no other refresh is due until
  they have.
- A pass reaches every seller who is due, a page of 100 at a time. It begins none after
  15 seconds, and what is left is due within a minute.
- Requests to eBay have the incumbent's method, address, credentials and body, without
  the headers Node adds. They use no proxy.

A pass names the Connections that need another pass or someone to look, with a short
code. `answer-lost` and `record-unavailable`, where the database could not be asked, are
due again within a minute. The host logs at most eight of them by name, as errors:

- `credential-unreadable`: the key is not here, or the credential does not open with it.
  It waits for the next run.
- `credential-damaged`: health asks the seller to renew access. Only the pass that records
  it reports it, and nothing else is due for that seller until they have. The incumbent
  only warns.
- `record-refused`: a stored record is not what the incumbent writes, or the health
  policy cannot be read. It waits for the next run.

## Evidence and cutover

`../ebay-credential-refresh-native-runner-parity.db.test.ts` runs the job against the
incumbent on two copies of the deployed Channels schema, with one stand-in for eBay on the
same machine. It compares the requests eBay gets, every column of every table except ids
the store decides, what each credential holds once it is opened, and when each refresh is
due. It ends the process and its sessions while eBay answers, takes its lease away and
locks the credentials for longer than a statement waits.

The host binds Channels and the control plane. The Channels role needs:

- SELECT and UPDATE on `channels_connection_credentials`, `channels_ebay_seller_bindings`
  and `platform_policy_documents`. The last two are only locked;
- SELECT on `channels_ebay_disconnect_records` and `platform_policy_document_history`;
- SELECT and INSERT on `channel_health_observations` and `event_store_events`;
- INSERT on `channels_ebay_credential_refresh_outcomes`;
- SELECT, INSERT and UPDATE on `channels_ebay_credential_refresh`,
  `channel_connection_health`, `channel_connection_attention` and `event_store_streams`;
- USAGE on `event_store_events_global_position_seq`.

Before the cutover, confirm that the worker's pods reach eBay directly, and that the
host has the application, keyring and environment the TypeScript worker has. Look for
refreshes whose last outcome is `exhausted` or `terminal`: neither runtime makes another
attempt at those, and the seller has to sign in again.
