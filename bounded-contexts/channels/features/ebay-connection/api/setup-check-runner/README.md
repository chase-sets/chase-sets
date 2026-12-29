# eBay setup check

The opt-in `native-postgres` feature runs the worker's
`channels.ebay-seller-setup-reconciliation` job. Once a day for every connected seller it
looks at eBay for what they chose there: three business policies and the locations stock ships
from. It records what is wrong with them and tells the Connection's health when a problem
starts and when it is over.

Something is wrong when a policy or location is gone, a policy covers only motor vehicles, or
a location is turned off. Any other change at eBay does not matter. A list that leaves
something out does not say that it is gone, so eBay is then asked for that one policy or
location by its id. While eBay does not say, what it last said stands.

One pass checks one seller, the one who has waited longest. One whose check cannot be claimed
does not keep the next from theirs: a pass tries up to 50, and the worker's next pass goes on
behind them.

This crate selects nothing. The worker's native host runs the job when `WORKER_NATIVE_JOBS`
lists it, which is empty by default. The worker asks every five seconds whether a check is
due and runs a pass only then. Before the first pass the host names the eBay application and
the credential keyring with `chase_sets_channels_ebay::keep`. Without an application there is
nothing to do.

`problems` tells the listing check what is wrong with a seller's setup.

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

When a seller mends something at eBay while their check runs, that check may have asked too
early. Their page then makes the check due as its claim ends, which asks for one more. It
follows within a minute after the running one, whatever that one comes to.

## What it decides

- Nothing is locked while eBay is asked. This job looks again before each request instead.
  It stops, and records nothing, once the seller chose again or disconnected, or another
  policy is in force. It uses the access token that is current then.
- The first answer that cannot be used ends the attempt. The incumbent also logs which list it
  was, why, and the names of the answer's fields. This job does not.
- An answer that has half a surrogate pair in a text cannot be used. The incumbent reads it.
  Such a seller's checks find nothing out here.
- An answer cannot be used either when its JSON is nested 128 levels or deeper anywhere, which
  the parser here refuses. The incumbent's parser has no such limit, so it still reads one that
  is that deep only outside the policies and locations. Inside them both refuse a field that
  Chase Sets does not know when it is nested more than 8 levels.
- A pass that is 10 seconds old tries no further Connection, so that a check always has its
  time. The incumbent tries all 50 however long that takes.
- A Connection whose check could not be claimed for an error is named among the pass's
  failures, also where another was checked after it. The incumbent then says nothing of it.
  Where none was checked, the run is not recorded as completed, and the incumbent throws.
- With a health policy that cannot be read, what was found is recorded and health is left as
  it is.
- Whether the policy is in force is decided for the time that is recorded.
- A result is recorded while its claim stands, though the worker lost the job's lease
  meanwhile.
- The job is due every five seconds and has a row of its own in the schedule. The incumbent
  has none and looks each time the worker polls.
- Requests to eBay have the incumbent's method, address, credentials and languages, without
  the headers Node adds. They use no proxy.

## Evidence and cutover

`../ebay-setup-check-native-runner-parity.db.test.ts` runs the job against the incumbent on
two copies of the deployed Channels schema, with one stand-in for eBay on the same machine.
It compares the requests eBay gets, every column of every table except ids the store decides,
when each check is due and what a seller is told. Several sellers wait at once in some cases,
60 of them with a check that cannot be claimed. It ends the process and its sessions while eBay answers, takes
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

Before the cutover, confirm that the worker's pods reach eBay directly, and that the host has
the application, keyring and environment the TypeScript worker has. A pass checks every seller
of that environment in turn. How many sellers wait does not matter to the switch, since both
runtimes keep the same rows and the same schedule of checks. A check that is due but cannot
be claimed, or belongs to the other eBay environment, makes the worker start a pass every
five seconds that finds nothing to do, so look for such rows in `channels_ebay_setup_cycles`
first.
