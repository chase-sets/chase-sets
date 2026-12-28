# Google Shopping jobs

The opt-in `native-postgres` feature runs the worker's Google Shopping work: two
scheduled jobs that queue syncs, and the three durable job lanes that carry them out.

This crate selects nothing. A host runs a job or a lane by naming it. The worker's native
host does so when `WORKER_NATIVE_JOBS` lists it, which is empty by default.

## Scheduled jobs

Neither reaches Google. Each queues at most one job for the lanes.

- `discovery.google-shopping-maintenance` queues an incremental sync of the listings
  Google still has and should not, then of those it will soon forget.
- `discovery.google-shopping-diagnostics` queues a diagnostics refresh when there is any
  row Google was sent and still has.

The host gives both their settings with `postgres::keep` before the first pass. The mode is
part of what a job is queued with, so a host in dry-run mode queues dry runs only.

## Lanes

- `job:discovery.google-shopping-full-sync-jobs.lane-1` goes through every feed row and
  sends, deletes or leaves it.
- `job:discovery.google-shopping-incremental-sync-jobs.lane-1` does so for the listings its
  job names. When no job waits, it first queues one for up to 100 changes that are due.
- `job:discovery.google-shopping-diagnostics-jobs.lane-1` asks what became of each row
  Google was sent and still has.

They ask through the account the host named with `chase_sets_google_merchant::keep`. The
[client's README](../../../../../../infrastructure/google-merchant/native/README.md) says
who may send. A dry run asks nothing and writes to no feed row, and a job whose mode is
neither `dry-run` nor `live` fails before anything is asked.

A `body` anywhere in what Google answered is kept as `[omitted]`. When the database is what
failed, a row or a job says that its sync failed and nothing of why.

A pass is one of the shared runner's `postgres::lane`: it holds the incumbent lane's lease
and works for up to four seconds, on one job after another. A claim lasts 120 seconds. It
is renewed before each question to Google, and no transaction is open while Google answers.
What became of a row is written as soon as it is known. The job's progress is saved with it
when the incumbent would save it, and when the pass ends.

A pass has 70 seconds in all, and one question can take 41 of them. So six seconds after it
began a pass asks nothing more: it saves how far it came and leaves the rest to the next
one. A statement may take two seconds, or four when it reads the feed. That leaves time to
write down the last answer, whatever the database refuses of it.

A question may be asked twice: when a worker dies or loses its claim, the rows after the
last saved one are done again. Each question says how an offer is now, so Google is left as
if it had been asked once.

## Behavior

Of the scheduled jobs:

- When another worker takes the lease, or the process dies, before the job is stored,
  nothing is queued and the next interval does it.
- A statement may take ten seconds, a wait for a lock included. After that the pass fails.
- A refresh window of more than 36,525 days counts as that many.

Of the lanes:

- They also run while the sync is off. Due changes then become dry runs, and a live job
  writes `google_merchant_sync_disabled` to each row it would have sent.
- A job that takes longer than a pass is parked and goes on in the next one, after the last
  row, on the same attempt. Its readers can get one more status event for each pause.
- A job that another worker picks up goes on after the last saved row.
- A worker that is told to stop gives its jobs back with the attempt refunded.
- When another worker takes the lease while Google is asked, the answer is still written to
  the row and nothing more is asked.
- When the database refuses the outcome of one row for good, that row says that its sync
  failed and the lane goes on. If the row does not take that either, the job fails.
- What stops the whole lane fails no row: a lost connection, or a statement that ran out of
  time. Its job is tried again, up to ten attempts in all, and Google is asked about that
  row once more.
- A delete whose answer no worker recorded is sent again.
- A job that fails keeps the progress it last saved.
- Changes that are due are taken in the transaction that stores their job. If the database
  does not take the job, for good or for now, all of them wait on and the lane rests for 30
  seconds. Its pass then names `incremental-sync`, with `record-refused` or
  `record-unavailable`.
- A change without a reason this lane can read still syncs its listing, in full.
- U+0000 in an answer is kept as U+FFFD.
- `GOOGLE_SHOPPING_DIAGNOSTICS_PREVIOUS_ISSUE_CHUNK_SIZE` changes nothing here. It only
  sets how many of a row's known issues the incumbent reads at a time.

No scheduled job looks whether an earlier one still waits. If the lanes are off, each
interval queues another.

A pass counts the jobs it queued or claimed, and names by their ids those that failed for a
reason of its own or wait for another attempt. A failure says no listing, no address and
nothing of what the database or Google wrote.

## Evidence

Two opt-in specs run each job against the incumbent, over two copies of the deployed
Discovery schema:

- `../sync-job-native-runner-parity.db.test.ts` compares the queued jobs, their events and
  notifications, the feed rows, the row count of every table and the schedule. It covers
  which rows are due and in which order, limits, windows, refused reads and writes, a lost
  lease, a crash, a held lock, two passes at once and a handover in both directions, and
  the incumbent's lanes finish what the native jobs queued.
- `deployables/platform-worker/__tests__/native-google-shopping-lanes-parity.db.test.ts`
  stands in for Google on the same machine. It compares each request and sign-in, the jobs,
  events and notifications, the feed rows, the changes that wait and the row count of every
  table. It covers every mode against every setting, which rows are sent and how, payloads,
  answers, retries, sign-ins, issues that come and go, spent attempts, refused writes, lost
  claims and leases, stops, crashes, pauses, two lanes at once, and jobs handed over in each
  direction. Where the two differ on purpose it pins what the native lane did. It also
  checks that no row, job or event holds the account, the credential or a token, and that
  the question the worker asks before it gives the host a pass finds work exactly when the
  lane does.

## Cutover

The worker schedules the two jobs only while `GOOGLE_MERCHANT_SYNC_ENABLED` is on and the
job's own interval is set. The mode is live only when `GOOGLE_MERCHANT_DRY_RUN` is `false`.
A listed job this worker would not schedule runs in neither runtime, and the worker logs
`native-job-host.not_composed`.

It runs the lanes whatever those settings say, so it hands them over on every setting and
tells the host how far they may go:

- `off` while the sync is off, with no account
- `dry-run` while `GOOGLE_MERCHANT_DRY_RUN` is on, with the account but no credential
- `live` otherwise, with the approval reference and the service account

The host checks all of it again and starts with nothing it would not accept. The worker
checks first, so that only the lanes are refused, with the reason `google-merchant`, and
stay with the incumbent. Beside what `infrastructure/google-merchant/config.ts` refuses,
that happens when:

- a live sync has no service account
- its key is no RSA key of 2,048, 3,072 or 4,096 bits in the PKCS#8 form Google hands out
- the account, the data source or the feed label has a character other than a letter, a
  digit, `-` or `_`

Two more things change with the lanes:

- A pass can wait on Google for most of a minute. Until it ends it holds back the other
  native jobs that are long or wait on another service, on every worker, but no projection.
  The incumbent's lanes run beside each other.
- A job the native lane parked and the incumbent then takes is started over by the
  incumbent, on another attempt.

The host binds Discovery and the control plane. For the scheduled jobs the target role
needs:

- SELECT on `discovery_google_shopping_feed_rows`
- SELECT and INSERT on `discovery_google_shopping_sync_jobs`
- INSERT on `discovery_google_shopping_sync_job_events`

For the lanes it needs:

- SELECT and UPDATE on `discovery_google_shopping_feed_rows`
- SELECT, UPDATE and DELETE on `discovery_google_shopping_incremental_sync_requests`
- SELECT, INSERT and UPDATE on `discovery_google_shopping_sync_jobs`
- SELECT and INSERT on `discovery_google_shopping_sync_job_events`

The control role needs what every native job does: the lease grants, and SELECT, INSERT and
UPDATE on `platform_scheduled_runners`. The specs run with exactly these.
