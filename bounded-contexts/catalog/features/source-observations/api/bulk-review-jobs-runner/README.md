# Catalog bulk review jobs

The opt-in `native-postgres` feature runs one leased pass of a lane of Catalog's durable jobs
`catalog.source-observation-bulk-jobs`, on the shared runner's `postgres::lane`. An
operator queues a job for the many Source Observations or Catalog Merge Candidates they
chose, and each record is one work unit of it.

It serves these kinds:

- `reject` and `defer`: the observation is rejected or deferred, for the job's reason.
- `merge-candidate-defer`: a candidate that is stale or has conflicts is deferred.
- `promote`: one observation by itself becomes a Catalog Item or a set, or joins the Item that is
  already its card. See [One observation by itself](#one-observation-by-itself).
- `reapply`: what a promoted observation became is made what a version of its profile makes of it.
- `merge-candidate-promote-application-v1`: an approved candidate becomes a Catalog Item, or
  joins the one that is already its card. See [Promotion](#promotion).
- `merge-candidate-promote`, which nobody can queue any more: each unit fails and asks for
  a new scope promotion job.

These are all the kinds of the lanes. This crate selects nothing. The platform worker's native host
knows two lanes, and no environment lists either.

### Two lanes

`job:catalog.source-observation-bulk-jobs.lane-1` and `.lane-2` (`BulkReviews<1>` and `<2>`) do the
same work, one unit at a time each. The worker leases a runner under `job:` and its name, so a lane
takes the lease of the incumbent's lane of the same number, as
`job:job:catalog.source-observation-bulk-jobs.lane-1`, and the two never work at once. Lanes of
different numbers do, whichever runtime has them:

- A unit is claimed in one statement that skips those others hold, so no two lanes have the same
  one. `Settings::claims` says how many units all lanes of both runtimes may have claimed, of all
  jobs and of one, and is the worker's own `SOURCE_OBSERVATION_BULK_JOB_WORKFLOW_MAX_ACTIVE_CLAIMS` and
  `SOURCE_OBSERVATION_BULK_JOB_MAX_ACTIVE_CLAIMS_PER_JOB`. With 1 a lane takes nothing while another has
  a unit.
- Two cards of one set, one Item or one new record meet as two workers always could: one of them
  plans anew on what the other stored.
- A job's progress is counted in the transaction that ends a unit, which has the job's row. The lane
  that ends the last one completes the job. A cancelled job and a stop hold for both.
- While those who show a set's cards are far behind, neither takes another card (`src/wait.rs`, after
  [`promotion-reader-wait.ts`](../promotion/promotion-reader-wait.ts)). The host says how to read how
  far they are (`Settings::brake`), and both lanes of a process share one read and one decision.
- Both lanes of a process share one `Studio`, which makes one picture at a time. A lane that waits for
  it goes on with the picture once the other's is made. That counts as part of its picture's 45 seconds.
- The worker asks whether a unit waits, not whether a lane may take it. While the limits are reached or
  the readers are waited for, each lane makes a pass a second that claims nothing.

The [provider imports](../integration-jobs-runner/README.md) use two parts of it by themselves:
`postgres::provide` finds or writes the reference data an observation belongs to, and
`postgres::keep_aliases` keeps the other names that observations give.

## One pass

A pass takes the lease, claims the lane's row in `platform_scheduled_runners` and then
works for up to five seconds, on one unit after another. Units of observations go before
units of candidates. A claim lasts 120 seconds, as the incumbent's does.

- A reviewed record's event, its unit and its job's progress are one transaction, which renews
  the claim before it writes. A promotion takes several, and the last one ends its unit.
- Each unit that ends adds one to what its job counts. Only the one that leaves no other open
  reads them all, and writes what became of every record as the job's result. Until then the job
  has none.
- What a job's readers are told while it runs leaves out the observations it was asked for. The
  first and the last they are told, and the job itself, have them.
- If a stream moved after it was read or a database error may pass, a review ends its attempt, as
  the incumbent's does.
- A job that no unit is left to end is ended by a pass that finds nothing to claim. One
  whose units all ended completes, and says what became of them. One that has fewer units
  than it was asked to review fails with "Source Observation bulk job is missing enumerated
  work units." or "Catalog Merge Candidate bulk job is missing enumerated work units." once
  it is five minutes old.
- A candidate that was worked on while an operator cancelled its job still counts in what
  the cancelled job says of itself.
- Where provider send windows may be armed (`CATALOG_PROVIDER_SEND_WINDOW_ENABLED`),
  `postgres::keep` refuses the settings: a promotion asks providers for pictures, and
  this lane does not count them against a window. In the fixture, a unit whose job is not bound
  to the window it was asked in fails with "Catalog provider-send window stopped
  (stale-binding)."

What a pass may promote and where it keeps pictures is told once per process, with `postgres::keep`,
before the first one. The stops are read then and not again, so changing one takes a restart. Without
that call a pass answers `Error::Session`.

A pass counts the claims it took, those it was done with and those that wrote, and names
the jobs whose claim failed. Logs hold ids and fixed codes only.

Its host's metrics count each unit that ended or was given back, and each job that a pass ended, in
`chase_sets_catalog_integration_jobs_total`, and each `promote` unit that ended in
`chase_sets_catalog_control_plane_events_total`, with the incumbent's labels. They are counted once that
is stored. A unit counts as given back (`released`) also where its worker stops or its claim is gone;
none is counted as `cancelled`. Alerts read the failures, so a worker that gives this lane to its native
host needs `WORKER_NATIVE_TELEMETRY=native`.

## Behavior

Of its records:

- A record whose stream moved while it was reviewed is decided again on the next attempt, on what
  the stream says then. A stream whose head is not at its last event counts as one that moved.
- A candidate that the same job deferred before counts as deferred, and no second event is
  stored.
- A stream with a gap, an event this port does not know and one too large to store fail
  their record with "Rejection failed.", "Deferral failed." or "Catalog Merge Candidate bulk
  review failed."
- The parts of a large observation are counted and checked against their header. What they
  hold is not read.

Of its jobs:

- A worker that is told to stop gives its unit back with the attempt counted. One that finds its
  lease or its claim gone writes nothing more. Until it finds the lease gone, which it learns when
  it renews it, the claim on its unit still keeps others away from that unit.
- A database error that passes puts the unit back for a while: a second at first, and a
  minute at most. The rest of its job waits for it meanwhile, and other jobs do not. An
  observation to reject or defer that is still in the way on its fifteenth attempt, nine minutes
  after the first, fails. A candidate fails on its fifth, and so does an observation to promote or
  bring up to date. Then the job goes on.
  A database that is away, as during a restart, spends no attempts: no unit can be
  claimed then.
- Such a unit, and at once one with an error that does not pass, fails with "Rejection failed.",
  "Deferral failed." or "Catalog Merge Candidate bulk review failed.", and a promotion of one
  observation with "Bulk review job failed."
- A unit fails with the same words once its claim was lost ten times in a row, as when its
  work ends the worker each time.
- A deferral of candidates that carries the version of a promotion fails its units, which
  say that the job is malformed. The jobs behind it go on.

## Promotion

`src/promotion` decides and `src/postgres/promotion.rs` reads and writes. One unit goes through
these steps:

1. The types, records and links that its plan needs of reference data are created, each in a
   transaction after which the unit begins once more. A set or an expansion gets a key no other
   has, under the lease that every creation of one takes
   ([set keys](../../../reference-data/api/set-keys-native/README.md)).
2. If the Item needs a picture, it is fetched, cut and stored while nothing is locked. A new or
   refreshed Pokemon card goes without one that TCGdex answers 404 for. Where its record names no
   picture and the import worked the address out, any other answer without a picture counts as that
   too, such as a 403 or a page. An English card may have its picture from pokemon-tcg-data instead. That
   host may be gone for good, so whatever it does not send counts as no picture at once, also when it does
   not answer. If TCGdex cannot answer just
   now (408, 429, 5xx, no whole picture in 15 seconds, or a connection that fails or ends early), the
   attempt ends, and the next one comes after a growing pause. The fifth one fails the unit. Anything
   else that is wrong with its picture fails it at once, but for an address that is refused, which
   it goes without.
3. The Item's events, the keys it is known by, the approval, the plan, the candidate's application
   and the end of the unit are one transaction. It checks the version of every stream that the plan
   rests on, and that the profiles of its records are still allowed. If a stream moved, or the set of
   a record would be another one now, none of it is stored and the next attempt plans anew. A profile
   that was withdrawn fails the unit, and none of it is stored either.

A key is bound once, by the transaction that first writes the Item for it. Of the plans that are made
now, only that of a new Item is kept with its keys. One that an earlier release stored is kept with all
of them when it is finished. The promotion of one observation by itself that finds its keys bound and
its Item up to date adds no event to either.

A step locks the streams it decided on with one statement, in the order of their names, and gives
them up again if one has moved. So the waits for all of them share one time limit. The functions and
indexes that find what a card is known by are checked before a search, at most once a minute in one
process. A check that failed is not kept. So for up to a minute after someone replaced one of these
functions under its name, searches still go by it. An index that is gone only makes them slower.

A candidate that has a plan but was not applied, as from an earlier release, goes on with that one:
the Item's events that are still missing are stored together, or none. A unit that ended early, as
when its worker died, is taken up by the next claim, which finds what is stored and does the rest. A
unit that has gone on for 30 seconds is given back once a step has stored all it did. A step that leaves
something to the next one, as before a picture, is followed by it in the same pass, unless the
worker is stopping. A picture may take 45 seconds, and a pass 70. So a unit that waited for others
to create their sets is given back before a picture, or another such wait, that might outlast the
pass. That does not count, and the next pass finds the sets. A pass that ends before its unit does,
as in a picture after a very slow first step, leaves the claim to run out. The next claim begins the
unit once more, and the tenth that ends like this fails it.

The promotion or the update of one observation ends by comparing what it applied with what the record
says now. If an import has recorded something else since, the unit fails with "An import changed this
source observation while it was being applied. Apply it again." The observation stays open, and its
Item or set keeps what it was given. The next promotion refreshes an Item that was made, all of it, by a plan from
before the record changed. An Item that has only a part of that plan is refused. A record has changed
when the hash of its content, its profile, the version of that or its mapping is another. One that
only has a newer date from its provider is the same, and the plan is completed.

A candidate that is applied already gets what its Item still lacks, as a picture or a card's
variant, and the facts that its records state differently now, unless somebody set or reviewed them.
A picture is only looked for while the Item has none, not even one by its address alone, and never
had one that a promotion or an operator took away. One that cannot be had then is told in the
outcome and not waited for, and the rest is added. An address that was worked out is asked only when
the records have no later one.
A Magic card whose title and name are both still a printed name that Scryfall's record has since
set aside as unreadable gets the name the record has now. The other corrections come first, then the
title, the name and what readers are shown, all in one append. An Item that never had a display
identity is shown by its own words. One that had gets its template's, and keeps its old name while
that template lacks something.
A card whose name TCGdex's record states differently than the approved one, such as one whose name the
import corrects now, gets the name of the record in the same way, while its title is still its card
name and nobody set or reviewed either. It can go back to the approved name too.
A Pokemon card whose finish TCGdex states differently now gets that one, and the same append unlinks
the products that TCGdex named for the other finish only. The next import links those of the new one.
Its finish stays when somebody set or reviewed it, when the card is still printed in the approved one,
when nobody knows the new one and when another candidate holds it. The record's
other facts count with a corrected finish and with an unknown one.

### What follows for a Japanese Pokemon card

Two more steps follow once a candidate of a TCGdex card in Japanese is applied, also when another job
or the same unit comes to it again. Each is a transaction of its own, so a unit that ended before one
does it when it is claimed again. An Item that was only linked is left alone. A unit that changed the
Item in either says that it promoted.

1. `src/promotion/apply/backfill/rarity.rs`: a Japanese TCGdex card that was approved without a rarity
   gets the one its record states since, also when the record states another finish of the same card. If
   it still states none and the card is of the sets in `src/promotion/artwork.rs`, it gets the one of
   the English print of the same artwork. Every card of the
   English set has to be stored, the prints that match have to agree, and nobody may have set, cleared
   or reviewed the rarity. The event names the English record. The card's own rarity replaces it once
   its record has one, and is not replaced by an English one after that. A card count written as text
   counts as none.
2. `src/promotion/apply/english.rs`: a card whose record settles its species, and nothing else but a
   suffix such as "ex", gets the species' English name as an accepted alias, and is shown by it with the
   Japanese name behind. The alias, its candidate row and what readers are shown are one
   transaction. A name that the record does not settle any more is taken back. One that a person took back is
   not proposed again, and an Item that somebody retitled keeps its title. An Item shown by its
   template keeps the template's words, and stays as it is while they are not whole. An Item that moves
   meanwhile is read again, three times in all.

`species.json` has the names. It is a copy of
[`pokemon-species-names.json`](../providers/tcgdex/pokemon-species-names.json), because an image is
built from the crates alone, and a test holds the two together.

### One observation by itself

A `promote` job goes through the same steps for each observation. `src/promotion/single.rs` says
what its Item gets and `src/promotion/apply/alone.rs` how it comes to it:

1. A record that is not of a card or a sealed product becomes a set, or is refused.
2. The Item is the one the observation was promoted to before, or one that has its references, or one
   whose fields are the same card, or a new one. An Item that was made before promotions said what
   they bind is taken up only when all it holds is what an observation made of it.
3. The other names that the observation found for the card and its set are proposed, accepted or
   taken back, as they were reviewed.
4. The Item's events, its keys, the names, the observation's own events and the end of the unit are
   one transaction. If an import has recorded something else since the unit read its record, it fails
   before that, with the reason above. If someone else wrote the Item or its record meanwhile, or the
   set of the record would be another one now, it fails with "This item changed while it was being promoted.
   Promote it again."

Each of the Item's events names the observation in its metadata. An event that would change nothing is
left out if the last one for the same value names this observation too, or if nobody ever gave that
value. So doing the same again adds nothing, and a value that somebody else gave is given anew. The
address of a picture and its sizes are written both or not at all.

An observation that someone else promoted while its unit was at work counts as promoted.

A `reapply` job goes through the same steps for each observation that is promoted, and skips the
others. Three things differ:

- Its job says which version of the profile it goes by: the one that promotes such a record now, the
  one that did when the job was asked for, or the one that the record was read with. The last two
  need not be active any more. The version has to be as it was when the unit writes.
- The Item is the one the observation became. No other one is looked for by its fields.
- The observation keeps its promotion, and a plan is recorded with it each time.

### Pictures

A process of its own, `chase-sets-catalog-picture-maker` in
[`seeding/picture-maker`](../seeding/picture-maker), makes a picture's sizes with the libvips that
sharp ships with, so the bytes and their names are those the incumbent stores. The process has 384
MiB for everything, its program and the library included, and makes one picture. The largest
pictures providers send, Lorcana's of 1468 by 2048 pixels, took at most 156 MiB, and pictures of 8
megapixels at most 323 MiB, in eleven formats and several shapes. A picture with more pixels is
refused before it is decoded, and its card fails with "The picture has more than 8 million pixels,
the most Catalog makes." One that ends the process or exhausts its memory all the same could not be
made either: its card fails, and the worker goes on. The host names the program, the library and an
S3 bucket in `StudioSettings`. Without them a card that needs a picture fails with the incumbent's
"Catalog asset storage is required to promote source observation image assets."

A picture and its six sizes are uploaded together, and so are the six where only they are made again.
Meanwhile the worker holds a second copy of what it uploads, 42 MiB at most, and the process that
made it has ended. The first upload that fails fails the picture, once the others have ended. What
they stored stays: its names come from its bytes, so a later attempt stores the same again.

A picture that the Item has already, or that a plan which was begun gives it, is not made or uploaded
again. What the Item has is read from its stream, as its row may be behind. Such a picture is known by
the hash of its source, which is that of the file as it came or of its WebP copy. Only the picture of a card of
TCGdex is not looked for. TCGdex's own is kept as it came, and one of pokemon-tcg-data as its WebP copy.

Only the hosts in [`picture-hosts.ts`](../providers/picture-hosts.ts) are asked for a picture, each
for its own provider's records, and TCGplayer has none. Every address is looked at before it is
asked, also those that a host sends the worker on to, which are three at most. Yugipedia keeps its
files at `img.yugipedia.com`, which is asked only when `ms.yugipedia.com` leads there: a record that
names it is refused. A card whose picture is refused is promoted without one, and an Item that has one
keeps it. The log then has the code `picture-host-refused`.

Where a host leads to an address that is not followed, or leads on a fourth time, the picture fails with
the code `redirect-refused`, except for TCGdex's cards and Lorcana: there the first is a refused picture too.
A card that is complete but for its picture tells the operator why there is still none, in the words
of `Why` in `src/promotion/pictures.rs`, which name no address.

One observation by itself that names no picture is promoted without one if there is none at the address
that was worked out for it. A new Item then shows no address, and one that has a picture keeps it. A
plan that was bound like this is finished like this, even if TCGdex has the picture by then. The next
refresh adds it. At an address that the record names, a 404 fails it.

An Item keeps the address that an operator gave it, and stays without one that an operator took away:
neither a refresh of one observation nor the plan of a candidate asks for a picture then. The events
of an Item do not say who wrote them, so `src/promotion/operator.rs` goes by what they hold. An
address is a promotion's if it is one of a picture that the Item was given or if a record of the Item
named it. A promotion that takes the address away takes the sizes away right after. A plan that was
begun is finished with the picture it has.

### Differences

- A review appends its event before it ends its unit. The incumbent does so after, in the one
  transaction too.
- A job whose unit waits for its next attempt stays `running`. The incumbent's is `queued` meanwhile.
- Errors of Zod, the database, the network and the storage SDK are told in fixed words.
- The incumbent stores the creation and the publication of a type or a record each on their own, and
  so the names and the promotion of one observation after its Item. Here a type or a record is created
  and published in one append, and the rest is one transaction. The events and their order are the
  same.
- A category that a repricing request still has reserved, and a set lease that a TypeScript worker
  holds for over 30 seconds, end the attempt, and the next one comes after a growing pause. The
  fifth one fails the unit and keeps nothing of its plan or its approval. A native holder has the
  lease row locked until its transaction ends, and a wait for that ends the attempt after five
  seconds.
- A database error while reference data is written ends the attempt too, and it counts.
- The set lease is held within the one transaction that creates the set. Before it looks for who
  has the key, that transaction waits for every append in progress, and so does each later look for
  a set that is not projected yet. It does so before it locks or writes a stream, and a step that
  created a type or a record ends first, so it holds no stream that such an append may wait for.
  After five seconds the wait ends the attempt, which counts.
- A stored profile version without an ingestion unit, in its column and in its contract, is
  refused.
- Reasons for a refusal that no application can come to are left out.
- A promotion or an update of one observation is tried again if its own stream moved after the events
  of its Item were written, if that of a name moved, or if it met a database error that passes.
- A record without a member that its kind always has, such as an option of a product that names no
  dimension, is refused with "The command of a plan cannot be read."
- A name whose source is of no known category never counts as official.
- An Item with contents to promote is refused before anything is written. No import records any.
- A card whose picture at pokemon-tcg-data is over 10 MiB, or too small to be cut (less than 3 by 3 pixels), goes
  without one.
- A picture is asked for over HTTPS only and as `ChaseSets/1.0`, and may have 10 MiB. The
  operator of a TCGdex card with a larger one is told that its file is too large. The 15 seconds hold for the whole
  picture, with every address it leads to. A call to the bucket ends within 10 seconds, its repeats included. A
  picture that has over 8 megapixels, or that takes over 45 seconds or 384 MiB to make, fails and is
  not tried again. The 45 seconds are from the first request to the last upload, and the wait while
  another lane's picture is made is among them. In a comparison of 114 pictures in four shapes each,
  the only one that differed was of 49 megapixels and made to exhaust memory.

## Evidence and cutover

`../merge-candidate-promotion-jobs-native-runner-parity.db.test.ts` does for promotions of
candidates what the last spec here does for the rest, with loopback stand-ins for the providers and the bucket. Its cases
include Items that Catalog has and has not, candidates that cannot be promoted, plans that the
incumbent began, histories that a plan does not go on from, stopped promotions, workers that die,
stop or lose their lease, two at once, candidates and profiles that others change, reserved
categories, provider send windows, jobs that end early, pictures that can and cannot be made or
kept or that an operator chose, finishes and names that TCGdex corrects, sets whose keys others hold, published cards whose printed names
nobody can read, and Japanese cards that get an English name or the rarity of an English print.
`src/promotion/text.rs` pins the TypeScript that all this follows.

`../observation-promotion-jobs-native-runner-parity.db.test.ts` does so for `promote` and
`reapply`, over the checked-in record of every provider's profile. Its cases also include Items of
the time before promotions said what they bind, promotions that the incumbent left at any of their
steps, other names that are found, reviewed, revoked and found again, pictures that an operator
chose, and each version of a profile that a `reapply` job can go by.

`../bulk-review-jobs-native-runner-parity.db.test.ts` runs the example binary and the
worker's own runner on two copies of the deployed Catalog schema, for PostgreSQL 18 and 16.
It compares the events with their contexts, the stream heads, the jobs, their units, what
their readers were told, the commit wakes and every row of every other table. Its cases
include each kind of record in each status, every refusal, malformed jobs, provider send
windows, jobs out of attempts, units whose claims were all lost, jobs without units left to
do, streams that move meanwhile, a cancelled job, a stop, a worker that dies, a claim and a
lease taken over, database errors that pass and that do not, two lanes at once and a job
handed over in each direction. Where the two differ on purpose it pins what each stored.

The Catalog role needs:

- SELECT on `catalog_source_observations`, `catalog_provider_send_job_bindings`,
  `catalog_scope_records`, `event_subscription_checkpoints`,
  `event_projection_recovery_markers`, `event_projection_group_generations`,
  `event_projection_blocked_streams`, `catalog_dimensions`, `catalog_fields`,
  `catalog_components`, `catalog_blueprints`, `catalog_categories`,
  `catalog_admin_category_list_pages`, `catalog_reference_types`,
  `catalog_reference_records`, `catalog_reference_record_aliases`, `catalog_items`,
  `catalog_item_aliases`, `catalog_admin_catalog_item_list_pages`,
  `catalog_admin_catalog_item_detail_pages`, `catalog_external_product_references`,
  `catalog_external_catalog_item_references` and `catalog_display_templates`
- SELECT and UPDATE on `catalog_provider_integration_profile_versions` and
  `event_owner_stream_reservations`
- SELECT, INSERT and UPDATE on `event_owner_stream_invalidations`
- SELECT, INSERT, UPDATE and DELETE on `catalog_sync_fanout_leases` and
  `catalog_source_observation_alias_candidates`
- SELECT and UPDATE on `catalog_source_observation_bulk_review_jobs` and
  `catalog_source_observation_bulk_review_work_units`
- SELECT and INSERT on `catalog_source_observation_bulk_review_job_events` and
  `event_store_events`, and USAGE on the sequence of the events' position
- SELECT, INSERT and UPDATE on `event_store_streams`

The control role needs SELECT, INSERT, UPDATE and DELETE on `platform_control_leases` and
`platform_control_lease_fencing_tokens`, and SELECT, INSERT and UPDATE on
`platform_scheduled_runners`. The Marketplace role needs SELECT on
`event_configuration_store_identity` and SELECT and UPDATE on `event_request_terminals`.

Before the cutover:

- No environment may list a lane before both of these hold there: the host it runs in reads how far
  behind the pages are, and where another lane works beside it, in either runtime, the two limits of
  claims are 2.
- By its limits the worker needs up to 448 MiB for one lane beside what it uses already: 384 for the
  process that makes a picture, 32 for a kept picture whose sizes it makes again (10 for a new one),
  and 32 for what comes back. A second lane adds up to 96 while it uploads what it made: the picture,
  its sizes, and a copy of what is on its way. So both need up to 544 MiB. Production's worker may use
  1.5 GiB in all, so it has to stay below 0.96 GiB without the two lanes. It was at most at 884 MiB
  (0.86 GiB) on 2027-01-01.
- The import lane adds another 96 MiB where it is listed too. All three leave 896 MiB for the rest of
  production's worker, hardly more than it has used, so measure before listing them together.
