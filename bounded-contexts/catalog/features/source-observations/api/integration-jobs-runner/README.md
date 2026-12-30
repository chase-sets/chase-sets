# Catalog provider imports

The opt-in `native-postgres` feature runs one leased pass of Catalog's durable job lane
`catalog.source-observation-integration-jobs`, on the shared runner's `postgres::lane`. An
operator, or the sync of a scope, asks a provider for a set, and each of its cards becomes a Source
Observation.

It is not finished. It serves imports from Scryfall, and of the rest of the lane nothing yet:

- the other providers: an import fails its set with "Imports from '...' are not served here."
- `reapply` jobs and their units
- the step before each turn that hands out the units of scope sync batches
- the aliases TCGdex's cards bring
- provider send windows

A native lane replaces the incumbent's for all of these, so no host can have it: the only way to run
it is `run_served`, which the parity fixture calls. It takes the incumbent's lease,
`job:job:catalog.source-observation-integration-jobs.lane-1`, so the two never work at once.

## One pass

A pass takes the lease, claims the lane's row in `platform_scheduled_runners` and works on one job
after another for up to five seconds. A pass ends within 70 seconds.

1. The version of the provider's profile is the one the job was queued with. A job without one goes
   by the version that is active now.
2. Each set is taken once per job. The first one without an outcome is next, and a job whose sets
   all have one completes. A turn that ends a set and leaves others gives the job back and sets its
   attempts to none, so only ten turns in a row without progress fail it.
3. All pages of the set are asked for before anything is recorded. One that cannot be read fails the
   set.
4. The cards are read one at a time. The observations go to their streams 25 at a time, each batch in
   one transaction that renews the claim first. A card that cannot be read, and one whose observation
   refuses to be recorded, fail the set. Those before it stay.
5. Of an import that belongs to a sync run, the observations become Merge Candidates. See
   [Merge Candidates](#merge-candidates).
6. The outcome of the set, the progress of the job, what its readers are told and the state of the
   scope that asked for it are one transaction.

A provider may send 64 MiB for a set and take 40 seconds. Only addresses below
`https://api.scryfall.com/` are asked: the next page's too, and each one a redirect leads to. A
redirect to any other is not followed, and its status is the answer. A request that did not come
through is repeated once, as the incumbent's client does.

A set that was interrupted is asked for again. Of its cards, those that an earlier pass of the job
recorded, or an import of the same sync run, are counted and not recorded once more.

A name printed in a language other than the eleven that `src/scryfall.rs` lists is kept apart, and the
card goes by its English one. A card with two printed sides has its front's pictures as its own. The day of a card's last change is left out if no calendar has it.

What the provider sent of earlier revisions stays in the database. Of a large observation, the parts
of what was sent are counted, and what was made of it is read.

A pass counts the claims it took, those it was done with and those that wrote, and names the jobs
whose claim failed. Logs hold ids and fixed codes only.

## Size

Measured with the release build, one CPU, generated cards and PostgreSQL 18 on the same machine:

| Set | From the provider | Time | Peak memory |
| --- | --- | --- | --- |
| 602 cards | 3.0 MB | 3 s | 56 MiB |
| 602 cards, 2 ms added to each question to the database | 3.0 MB | 44 to 78 s, in one or two passes | 90 MiB |
| 5,000 small cards | 26 MiB | 16 s | 342 MiB |
| 600 large cards | 55 MiB | 4 s | 110 MiB |
| 125 cards, each with the number the next one had, 2 ms added | 0.1 MB | 9 s | 60 MiB |
| 2,000 cards, where the numbers of two and two are exchanged, 2 ms added | 1.0 MB | 158 s, in four passes of at most 46 s | 166 MiB |
| 600 larger ones, over the limit | 72 MiB | fails after 0.2 s | 114 MiB |

A set of 5,000 cards that was recorded before, with 38 seconds to read it and 2 ms added, ends each
pass after 46 seconds and has written at least 25 candidates more.

While 125 candidates exchange cards in one transaction, another append of Catalog may wait 4 seconds
with 2 ms added. It holds the lock that appends share, and a reader of the newest position asks for
that lock alone. The time grows with the number of candidates: 500 took 16 seconds.

Memory grows with the number of cards, because the Merge Candidates of a scope are decided together.

## Merge Candidates

`src/candidates` decides which observations are one card and `src/postgres/candidates.rs` reads and
writes. The scopes an import touched are looked at whole: with the observations of the set, those that
their open candidates have.

1. A candidate that is new is created, and one that changed is refreshed. Nothing is written if only
   the times of its members would differ.
2. One whose observations have all moved to others is superseded. Candidates that give or take
   observations, directly or through others, change in one transaction. The others are written 25 at
   a time.
3. One that a reviewer promoted, ignored or split stays as it was decided. References that it did not
   have before are linked to the Item it became, and the outcome says how many.
4. Where this would take an observation from a reviewed candidate, or give one candidate two
   identities, the set fails and no candidate is written. So it does where more than 125 candidates
   would have to change in one transaction.

An observation belongs to the set that a mapping names it by, its id or its name. A series or product
line of the mapping has to match too where both have one, but places nothing by itself. The outcome
says how many products got no candidate, and why.

A review that comes in between, or a database error that passes, has all of it decided again, three
times at most and not after 45 seconds. Then the job is given back and the attempt counts. The next
one records nothing twice and writes what is still missing.

## Interruptions

- A worker that is told to stop gives its job back with its attempt, once the page or the batch it
  is at is done. One whose lease or claim is gone writes nothing more.
- A batch that met a database error that may pass, or whose streams moved, is tried three times.
  Then the job is given back and the attempt counts. On its fifth attempt or a later one the set
  fails with "Catalog's database did not take what the provider sent."
- An error that does not pass fails the set at once, with "Provider adapter import failed."

## Differences

- A turn that has written something new and still has more to do after 45 seconds leaves the rest to
  the next pass.
- One that is still recording after 45 seconds, and has recorded nothing new but 25 or more cards
  again whose facts changed since the job or its sync run recorded them, ends there too, and its
  attempt counts. On the job's fifth attempt or a later one the set fails with "Too many cards
  changed while the set was recorded."
- Exchanges between candidates that have nothing to do with each other are separate transactions, and
  one of more than 125 candidates is refused.
- A database error that passes is tried again before the set fails.
- Errors of the database are told in fixed words.
- What an earlier attempt recorded is read from the streams, and for a job without a sync run too.
- The time a job's observations were made is never before the job started.
- A provider that writes the same time of a card's last change in another way changed the card.
- A job that does not say who asked for it fails at once.
- A `rarity` of `true` is refused by name.
- Text with half of a surrogate pair or a NUL character is refused.
- A job of several sets tells its readers of its progress once more between them.
- A sync run's unit without one of the facts that a scope's state requires leaves the state as it is.
- No telemetry is sent.

## Evidence and cutover

`../integration-jobs-native-runner-parity.db.test.ts` runs the example binary and the worker's own
runner on two copies of the deployed Catalog schema, for PostgreSQL 18 and 16. A loopback stand-in
answers for the provider, with generated cards. It compares what was asked, the events with their
contexts, the stream heads, the jobs, what their readers were told, the commit wakes, the states of
scopes and every row of every other table. Its cases include sets of several pages, every finish,
languages, missing and very long texts, changed cards in each status, single cards and pictures, a
provider that refuses, breaks off or sends something else, malformed jobs, each setting that stops
an import, sync runs, jobs that hold outcomes, a stop, a worker that dies, a claim and a lease taken
over, database errors that pass and that do not, two lanes at once and a job handed over in each
direction. For Merge Candidates they include several languages and records of one card, scopes that
are placed twice, not at all or anew, cards that trade places, sealed products, reviewed candidates
of each kind, references that are linked, there already or refused, and each reason not to write
any. A worker also stops, dies and loses its claim between two commits of one set's candidates, stops
and dies between two exchanges, and a reviewer approves a candidate meanwhile.
`src/tests/text.rs` pins the TypeScript that all this follows.

The Catalog role needs:

- SELECT on `catalog_provider_integration_profile_versions`, `catalog_provider_scope_mappings`,
  `catalog_provider_scope_observations`, `catalog_merge_candidates` and
  `catalog_source_observations`
- SELECT and UPDATE on `catalog_source_observation_integration_durable_jobs`
- SELECT and INSERT on `catalog_source_observation_integration_job_events` and
  `event_store_events`, and USAGE on the sequence of the events' position
- SELECT, INSERT and UPDATE on `catalog_scope_sync_state` and `event_store_streams`

The control role needs SELECT, INSERT, UPDATE and DELETE on `platform_control_leases` and
`platform_control_lease_fencing_tokens`, and SELECT, INSERT and UPDATE on
`platform_scheduled_runners`.

Before the cutover:

- Serve everything that the first section lists as missing.
- Decide whether 125 candidates are enough for one exchange. The number keeps the shared append lock
  short, and it can grow once a transaction appends its streams with fewer round trips.
- Measure where the lane is to run how long such an exchange keeps other appends of Catalog waiting.
