# eBay setup check

The opt-in `native-postgres` feature runs the worker's
`channels.ebay-seller-setup-reconciliation` job. Once a day it compares what a seller chose
when they connected eBay, three business policies and the locations stock ships from, with
what eBay says of them now. It records whether the setup still stands and tells the
Connection's health.

This crate selects nothing, and the worker's native host does not run the job yet. A host
that runs it names the eBay application and the credential keyring with
`chase_sets_channels_ebay::keep` before the first pass, and gives each pass the one
Connection to check. Without an application or a Connection there is nothing to do.

## When a pass ends early

A check only reads from eBay, so asking twice changes nothing there. An attempt has three
steps:

1. One transaction checks that the check is due and claims the attempt for 60 seconds. A
   process that dies before it ends leaves everything as it was.
2. eBay is asked for the seller's policies and locations, one request at a time, for at most
   10 seconds and 50 requests, with no transaction open. A process that dies here leaves the
   claim. No worker of either runtime makes another attempt while it lasts. After that, the
   next run records the attempt as one that found nothing out, without asking eBay, and
   another follows after the usual wait.
3. One transaction records what was found, when the next check is due and what health makes
   of it. It is kept whole or not at all. Where it fails, what was found is lost and the
   claim is left, as in step 2.

After the fifth attempt that found nothing out, the next check is due in a day.

## What it decides

- Nothing is locked while eBay is asked. This job looks again before each request instead.
  It stops, and records nothing, once the seller chose again or disconnected, or another
  policy is in force. It uses the access token that is current then.
- The first answer that cannot be used ends the attempt. The incumbent also logs which list it
  was, why, and the names of the answer's fields. This job does not.
- An answer that has half a surrogate pair in a text, or is nested more than 128 deep,
  cannot be used. The incumbent reads both. Such a seller's checks find nothing out here,
  and health pauses their Connection after enough of them.
- A Connection's history that cannot be read ends the run before anything is claimed.
- With a health policy that cannot be read, what was found is recorded and health is left as
  it is.
- Whether the policy is in force is decided for the time that is recorded.
- A result is recorded while its claim stands, though the worker lost the job's lease
  meanwhile.
- The job runs once a minute and has a row of its own in the schedule, which the incumbent
  does not.
- Requests to eBay have the incumbent's method, address, credentials and languages, without
  the headers Node adds. They use no proxy.

## Evidence and cutover

`../ebay-setup-check-native-runner-parity.db.test.ts` runs the job against the incumbent on
two copies of the deployed Channels schema, with one stand-in for eBay on the same machine.
It compares the requests eBay gets, every column of every table except ids the store decides,
and when each check is due. It ends the process and its sessions while eBay answers, takes
its lease away and locks the schedule for longer than a statement waits.

The host binds Channels and the control plane. The Channels role needs:

- SELECT on `channels_connection_credentials`, `channels_ebay_disconnect_records`,
  `channels_ebay_seller_setup` and `platform_policy_document_history`;
- SELECT and UPDATE on `channels_ebay_setup_cycles`, `channels_ebay_seller_bindings` and
  `platform_policy_documents`. The last two are only locked;
- SELECT and INSERT on `channel_health_observations` and `event_store_events`;
- SELECT, INSERT and UPDATE on `channel_connection_health`, `channel_connection_attention`
  and `event_store_streams`;
- USAGE on `event_store_events_global_position_seq`.

Before the cutover, give the host the Connection to check. Confirm that the worker's pods
reach eBay directly, and that the host has the application, keyring and environment the
TypeScript worker has.
