# Catalog provider imports

The opt-in `native-postgres` feature runs one leased pass of Catalog's durable job lane
`catalog.source-observation-integration-jobs`, on the shared runner's `postgres::lane`. An
operator, or the sync of a scope, asks a provider for a set, and each of its cards becomes a Source
Observation. Or the promoted observations of a scope are brought up to date with their Items.

It serves imports of sets from Scryfall, TCGdex, MTGJSON, YGOPRODeck, YGOJSON, Lorcast, LorcanaJSON and
Scrydex, and every `reapply`. An import from another provider fails its set with "Imports from '...' are not
served here.", and one that names no set fails its job where the profile lists the provider's sets.

Before each job it claims, it sees to the scope sync batches and the requests for the operator's browser
extension (`scope-sync-batches/api/batch-runner`), as the incumbent does. That crate builds on this one,
so the worker's host joins the two and hands the lane what it is to do first (`run_imports`). With
`CATALOG_INTEGRATION_WORKER_MODE=disabled` a pass sees to the batches alone: requests and jobs wait.

The worker's host has the lane, off by default. It takes the incumbent's lease,
`job:job:catalog.source-observation-integration-jobs.lane-1`, so the two never work at once. The worker
keeps the lane to itself, logs why, and its host starts with all its other groups and jobs:

- where the host cannot keep the cards' pictures as the worker does (`catalog-pictures`), which
  `nativePictures` decides, as for the bulk review lane
- where the worker has an account at Scrydex (`SCRYDEX_API_KEY` and `SCRYDEX_TEAM_ID`) and runs elsewhere
  than in staging or production (`catalog-imports`), because the checks of that account are kept from
  those two alone; see [Scrydex](#scrydex)

## One pass

A pass takes the lease, claims the lane's row in `platform_scheduled_runners` and works on one job
after another for up to five seconds. A pass ends within 70 seconds.

1. The version of the provider's profile is the one the job was queued with. A job without one goes
   by the version that is active now.
2. Each set is taken once per job. The first one without an outcome is next, and a job whose sets
   all have one completes. A turn that ends a set and leaves others gives the job back and sets its
   attempts to none, so only ten turns in a row without progress fail it.
3. All pages of a Scryfall set are asked for before anything is recorded. One that cannot be read
   fails the set. So are those of YGOPRODeck. MTGJSON, YGOJSON, Lorcast and LorcanaJSON send a set in one
   file, and TCGdex card by card. See [MTGJSON](#mtgjson),
   [YGOPRODeck and YGOJSON](#ygoprodeck-and-ygojson), [Lorcast and LorcanaJSON](#lorcast-and-lorcanajson),
   [Scrydex](#scrydex) and [TCGdex](#tcgdex).
4. The cards are read one at a time. The observations go to their streams 25 at a time, each batch in
   one transaction that renews the claim first. A card that cannot be read, and one whose observation
   refuses to be recorded, fail the set. Those before it stay.
5. Of an import that belongs to a sync run, the observations become Merge Candidates. See
   [Merge Candidates](#merge-candidates).
6. The outcome of the set, the progress of the job, what its readers are told and the state of the
   scope that asked for it are one transaction.

A provider may send 64 MiB for a set and take 40 seconds, LorcanaJSON 30. Scrydex may send 16 MiB. Only
addresses below `https://api.scryfall.com/`, `https://api.tcgdex.net/`, `https://mtgjson.com/`,
`https://db.ygoprodeck.com/api/v7/`, `https://api.lorcast.com/v0/`,
`https://lorcanajson.org/files/current/en/`, `https://api.scrydex.com/` and
`https://raw.githubusercontent.com/iconmaster5326/YGOJSON/refs/heads/v1/` are asked, each for its own sets:
the next page's too, and each one a redirect leads to. A redirect to any other is not followed, and its
status is the answer. A request to Scryfall that did not come through is repeated once, as the
incumbent's client does. One to MTGJSON, YGOPRODeck, YGOJSON, Lorcast, LorcanaJSON or Scrydex is not
repeated. TCGdex is [asked again](#when-tcgdex-cannot-answer) after a pause.

A set that was interrupted is asked for again. Of its cards, those that an earlier pass of the job
recorded, or an import of the same sync run, are counted and not recorded once more.

A Magic World Championship deck is some of the cards of a Scryfall set and a set of its own here. See
[Provider Integration Profiles](../../../../docs/provider-integration-profiles.md#scryfall-world-championship-decks).
The refresh of set options and the preview of an import go by the same list, which is in
[sync-scope-planner-native](../providers/sync-scope-planner-native/src/championship.rs).

A name printed in a language other than the eleven that `src/scryfall.rs` lists is kept apart, and the
card goes by its English one. A card with two printed sides has its front's pictures as its own. The
day of a card's last change is left out if no calendar has it.

What the provider sent of earlier revisions stays in the database. Of a large observation, the parts
of what was sent are counted, and what was made of it is read.

A pass counts the claims it took, those it was done with and those that wrote, and names the jobs
whose claim failed. Logs hold ids and fixed codes only.

## MTGJSON

The file of a set is asked for by the set's code, or its name where the job gives no code. One unit records
each card of it, once for each finish it is printed in, and the other the set itself. A record keeps
what identifies the set and the version of the file, and not the set's other cards, tokens or products.
Those are not read either, so nothing wrong in them fails the import.

MTGJSON is not asked for one card by its id. Such a job fails its set with "MTGJSON import planning
requires setCode."

## YGOPRODeck and YGOJSON

YGOPRODeck is asked for the cards of a set by the set's name. Where the job gives only a code, the name is
looked up in the list of all sets. Each rarity of a card's number in the set is a record of its own. A row
whose rarity is only a note about the print counts where no other row has the number. Prices are left out.
A card has its picture if all pictures YGOPRODeck lists for it are the same. YGOPRODeck does not say which
print of a card with several artworks shows which, so such a print has the scan that YGOJSON names for its
card's name, code and rarity, or none. Those scans are in `src/ygoprodeck/ygojson-pictures.json`, a copy of the
incumbent's list that a test holds equal to it. The other unit records the set itself, as it is on the list.

YGOJSON is asked for a set or a sealed product by its id. A set's name alone is refused, because YGOJSON
has no file under it.

## Lorcast and LorcanaJSON

Both are asked for a set by its code. One unit records the cards, and the other the set itself. Neither is
asked for one card by its id: such a job fails its set, because it says no code.

Lorcast is asked for the cards of a set or for the set. A set's name alone is refused.

LorcanaJSON has a file for each numbered set, `12` or `Q1`. Its cards are recorded without the promo cards
that were printed in it. Any other code is that of a promo grouping, whose cards are picked from the file of
all cards. A card that is printed both foil and not is recorded twice, and several foils of one card count as
one.

An outcome of either provider says what an import was planned to ask and how many addresses its records came
from (`providerUsageEvidence`), also of one that failed after it was planned. That of another provider is null.

## Scrydex

Scrydex has One Piece and Lorcana, each with a unit for the cards of a set, for its sealed products and for
the set itself. Each request but the check of the account costs a credit.

1. The account is asked first what it used. What it says is kept as the incumbent keeps it
   (`catalog_scope_sync_count_history`, `catalog_scope_sync_count_usage_authority`), and with it the import
   is estimated: by the number of cards or products Catalog counted of the set, where it did.
2. Before each further request the claim is renewed, and the batch that pays for the import is looked up. Once
   that was cancelled the set fails with "The batch of this import was cancelled.", and nothing more is asked.
3. A set that Scrydex does not know by the id it is asked for is looked for in the list of all its sets.
4. What was read of a whole set is kept as the options of the set too, with the number of its cards
   (`catalog_provider_option_query_cache`).
5. Every page is read before the first card is recorded. Each whole answer is kept in memory until the set
   has its outcome, so a turn goes on at the page where the last one ended, whether its time was up or Catalog's
   database failed, and also where the worker took up other jobs between them. A page that was cut off is asked
   for again, and may cost a second credit. An answer is not used any more 10 minutes after the last turn that
   did, nor where the sets of several jobs together need more than 32 MiB: those that were taken up last stay.
   Another worker asks again, and so does one that was restarted.
6. A page is only asked for with 20 seconds of the turn left. A page that does not come in time ends the turn
   if an earlier one came in it, and fails the set otherwise.
7. A turn that asked and then gives its job back counts as an attempt, although the next turn goes on with what
   was answered. The limits of a batch reckon what was planned for each attempt, so a batch that is near its
   limit may refuse its next set for it. On its fifth attempt such a set fails with "Scrydex was asked for the
   set too often."

The limits of a batch and of the month are checked when its import is queued; see
`scope-sync-batches/api/batch-runner`.

## TCGdex

The set is asked for first and then each card on its list, one after another.

1. In the first 20 seconds of a turn nothing is recorded, so a set that is read in that time and has
   a card that cannot be read leaves none of them. After that the cards are recorded as they come,
   25 observations at a time and all variants of a card in one transaction.
2. Before the first card is recorded, its series, set and the other reference data it belongs to are
   found, or written where they are missing. Someone else who creates sets is waited for, 30 seconds
   at most. Then the job is given back and the attempt counts, and on its fifth attempt or a later
   one the set fails with "Other sets are being created right now. Try again shortly."
3. After 40 seconds the turn ends and the job keeps its attempt. The next one asks for the set again,
   but only for those cards that the job, or an import of the same sync run, has not recorded with
   this version of the profile. The last of those it has is asked for once more, because a worker of
   another kind may have left some of its variants out. A turn that recorded no card anew fails the set.
4. Once all cards are recorded, the names they give themselves, their set and their series are kept
   for a reviewer in one transaction, if the profile has the capability `alias-candidate-extraction`.
   A name that was matched to a record before stays matched.
5. Of a set in another language, English is asked for the same ids: each card once, and the set and
   the series once in a turn. What English calls them, and the species of a Pokemon, is kept in the
   transaction that records the card. An id that English does not have, or takes longer than five
   seconds for, has no English name. Where the answer for the set or the series is lost, the next card
   asks for it again, three cards at most in a turn.

A set ends as failed when it is not whole, though what it has is recorded, counted as observed and
grouped for review like the cards of any other set. Its reason says that TCGdex lists fewer cards
than it says the set has (`cardCount.total`, or `cardCount.official` without that), or none at all,
and how many cards have no collector number. Such a card, whose `localId` is missing or blank, is left
out. Each turn asks for it again, so a set of several turns knows of all of them at its end. A set whose
cards without a number take a turn all of its 40 seconds fails for that and does not name them. A
`cardCount` that is written as text is not compared.

`src/tcgdex/variants.rs` puts right what TCGdex is known to say wrongly of a card's printings. A card it
knows no version of has the finish TCGplayer sells it in, else the one its name, number and rarity
tell or that is listed there by number, else the variant "Unclassified Variant - Unknown Finish".
In some Asian sets its mark for an ordinary card is not relied on where no price confirms it: the card
is a foil in the Japanese sets listed there, and has the unknown finish elsewhere. The printed count
that tells which cards these are comes from the card, or from its set where the card leaves it out.
The holos of seven Japanese sets, listed there by number, become foils in the same case and keep the
reverse foils they have.
Seven English cards listed there by set and number get another name or rarity. The observation and its
hash have the corrected name, and the payload keeps what TCGdex sent.

### When TCGdex cannot answer

A list of sets, a set or a card is asked for again after a status of 429, 502, 503, 504 or 520 to 524,
and where the connection was refused or ended before the whole answer came. Anything else is the answer
at once. An English name is asked for as step 5 says.

1. The pauses are 1, 4 and 15 seconds, so an address is asked for four times at most. `Retry-After`, in
   seconds or as a date, makes a pause longer. TCGdex is not asked again if it wants more than 30 seconds.
2. All pauses of a set together are 120 seconds at most. After that, or after the fourth time, the set
   fails with the last answer. The list has 120 seconds of its own while the job works on one set, and
   the job fails with its last answer.
3. The claim is renewed every two seconds of a pause. A job or a worker that is stopped ends it.
4. A pause that does not fit into the 40 seconds of a turn ends the turn, which keeps what it read and
   its attempt. The next turn waits for the rest of the pause, asks nobody and ends, and the one after
   goes on. A turn that waited, for the list too, does not fail the set for having recorded no card.
5. The worker keeps how often and how long it waited between the turns, in memory. One that takes the
   job over begins to count anew, so it may ask up to four times more. A job that is cancelled in such
   a pause and asked for once more goes on counting.

An import that names no set means every set of its series, or of its language, but for those that are
listed without an id. Each turn asks TCGdex
for that list and takes the first set that has no outcome yet. The list and the set share the 40
seconds, so a slow list leaves less for the set. A list that cannot be read fails the job, and the
outcomes it has stay.

What a card says of its product ids on marketplaces is read as text. Nobody is asked about them.

Cards of six gallery sets, such as `swsh12.5gg`, of `sm3.5` and `sm7.5`, of the promo sets `svp` and `mep` and
of six Japanese sets, such as `S8b`, may name no picture. TCGdex keeps those of a gallery under the main set it
was packed with, those of `sm3.5` and `sm7.5` in `sm35` and `sm75`, and the others in the set's own folder, so that address is recorded. A promotion finds out whether there is a picture.

Before that, an English card without a picture is looked up in
[`src/tcgdex/pokemon-tcg-data-pictures.json`](src/tcgdex/pokemon-tcg-data-pictures.json) by set, number and exact
name. If it is there, the address of the file at pokemon-tcg-data is recorded, as it is. A test holds the list to
that of the TypeScript.

TCGdex has one picture for a card, whatever prints it has. A print of an English card that is listed in
[`src/tcgdex/scrydex-print-pictures.json`](src/tcgdex/scrydex-print-pictures.json) by set, number and variant gets
the picture of it at Scrydex, or that of the print most like it, which its record then says. A test holds this list
to that of the TypeScript too.

A card marked in reverse foil has no plain reverse foil if all the reverse foils on its detailed list,
jumbo ones aside, are ball or Team Rocket patterns without a stamp and TCGplayer's prices, as
TCGdex tells them, name none. If that mark was the card's own, no other variant takes its key.
If none of its other reverse foils is a plain one, the card's reverse foil is named by their look: energy
symbols, fireworks or the set's logo, and `Parallel Set` for any other. Beside a plain one, a look with a name is a
variant of its own. The cards of five English galleries get their gallery's rarity by number.

A card that details an ordinary print with one 1st Edition stamp was also printed in the 1st Edition,
whatever its mark says: TCGdex leaves that mark out for most Japanese sets that have one. The stamp counts
as `1st-edition` or `1st edition` in any letter case. One that says more, such as `1st-edition-error`, is another.

Japanese cards of sixteen sets that TCGdex has no rarity for, or says `None` of, get the printed one
that is listed by number in `src/tcgdex/variants.rs`. A rarity TCGdex states stands.

In the Japanese sets `SM8b` and `SM12a` each card printed without a rarity symbol also has a mirror, which
is a reverse foil. TCGdex marks none, so both prints are recorded whatever its marks and TCGplayer's prices say.
It also has the rarity and the finish of cards 11 and 12 of `SM12a` the wrong way round, and they are put right.

The word `None` is no rarity. Any other card gets `No rarity mark` if its `localId` is a plain number
from 1 to the `cardCount.official` in its own record, and no rarity otherwise. A count written as text
is none. The ACE SPEC cards of `SV7`, `SV7a`, `SV8` and `SV8a` get no rarity either where that list is
not for their language, and a promo is `Promo` whatever TCGdex says.

## Reapply

A `reapply` job is about the promoted observations of its scope, by provider, language, product line,
series and set. Whoever asks for the job has a unit written for each of them. A unit is what a
`reapply` job of the [bulk review runner](../bulk-review-jobs-runner/README.md) has: the same code
brings its observation up to date, by the version of the profile that the job says, in the same steps
and with the same pictures, refusals and repeats. The job then counts its units and completes with the
last one.

A job without open units, because none were written or because one ended and left it no outcome, is
looked at by itself. What its scope selects now and has no outcome yet becomes units of it, and once
that is nothing the job completes. One that somebody has claimed is left alone. One that was just
asked for may still be getting its units, so unless it says that it has none, it is left alone until
it is five minutes old. A job for one unit of a provider that goes by the active version takes only
what the version it was queued with maps. The state of a scope is told of imports only.

The lane takes an import before it takes a unit.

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
4. So does any candidate with a review when TCGdex states another finish for its Pokemon card now. It
   keeps the finish it was reviewed in. A new record of TCGdex's in that finish gets no candidate.
5. A marketplace product is of one finish. The Item of a TCGdex card is linked to one only while it has
   the finish that the record states. Once a promotion corrected the Item's finish, or while its
   candidate keeps another one, that goes for every product of the record that nobody else unlinked,
   not only for new ones. The Item is read in the transaction that links it, five times at most.
6. A card whose finish nobody knows has the blocking conflict `unknown-finish`.
7. Where this would take an observation from a reviewed candidate, or give one candidate two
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
- Another import of a TCGdex set in the same sync run asks only for the cards that are missing and the
  last one.
- A TCGdex set that fails later than 20 seconds into its turn, the list of sets included, keeps the cards
  before that.
- English is waited for five seconds for each name. A slower one is left out, and the set is imported.
- English is asked once for the variants of a card, and what it calls a card is kept with that card,
  whether or not the rest of the set can be recorded. A card that a worker of another kind recorded
  before this lane took the job over has no English name until its set is imported anew.
- A set that takes several turns has its outcome only after the last. If TCGdex leaves it out of a later
  list of a language or a series, the import ends without it. Its cards stay as observations, without
  Merge Candidates or names of their own until the set is imported again.
- An import of every set of a language or a series does not ask what English calls the sets on the
  list. That is asked with the cards of each set.
- A set or card of TCGdex that is not written as one fails the set by its address, and so does one
  that a redirect leads elsewhere. An entry of `variants_detailed` that is no version, such as a number,
  names none and the card goes on, as the incumbent has it. A card whose `localId` is an object or a list,
  or whose set has a list as its `releaseDate`, counts as no card, where the incumbent makes a text or a year of it.
  A list of sets that is not written as one fails the job so.
- An MTGJSON file that is no JSON, or whose `cards` are no list, fails the set with "MTGJSON set '...'
  cannot be read." A card that is null, or whose `finishes` are neither a list nor a text, fails it with
  "MTGJSON card payload cannot be read." A Scryfall card with such `finishes` fails its set with
  "Scryfall card payload cannot be read."
- An answer of YGOPRODeck, YGOJSON, Lorcast or LorcanaJSON that is no JSON, or holds something else than
  sets, cards or a product, fails the set in words of its own. So does a next page of YGOPRODeck's at another address.
- The incumbent waits 60 seconds for MTGJSON, and for YGOPRODeck, YGOJSON and Lorcast without a limit of
  its own. It takes an answer of any size, and follows a redirect to any address.
- MTGJSON, YGOJSON, Lorcast and LorcanaJSON are asked with the headers that YGOPRODeck is asked with.
- Scrydex is asked for 40 seconds at most in one turn, in which the check of its account is included, and a set
  has five turns at most. The incumbent has no such limits.
- An answer of Scrydex that is no JSON, and a connection that breaks off, fail the set in words of its own.
- A key or a team that cannot be sent as a header counts as missing. The incumbent's request fails.
- TCGdex is asked under the name that the native refresh of provider scopes uses.
- The time a job's observations were made is never before the job started.
- A provider that writes the same time of a card's last change in another way changed the card.
- A job that does not say who asked for it fails at once.
- A `rarity` of `true` is refused by name.
- Text with half of a surrogate pair or a NUL character is refused.
- A job of several sets tells its readers of its progress once more between them.
- While it works on a set, a job tells its readers the name of the set, not that of the card it is at.
- A sync run's unit without one of the facts that a scope's state requires leaves the state as it is.
- A `reapply` job without units is given them and works each as such, where the incumbent works such
  a job a few observations at a time without units.
- A `reapply` job whose units have all ended, but which lacks an outcome, goes on the same way until
  it completes.
- A unit fails once its claim was lost ten times in a row. Its outcome then names the provider of the
  version its job was queued with, and no language.
- A unit is told as it ended, also where no version of a profile imports anything now.
- No telemetry is sent.

## Evidence and cutover

`../integration-jobs-native-runner-parity.db.test.ts` runs the example binary and the worker's own
runner on two copies of the deployed Catalog schema, for PostgreSQL 18 and 16. A loopback stand-in
answers for the provider, with generated cards. It compares what was asked, the events with their
contexts, the stream heads, the jobs, what their readers were told, the commit wakes, the states of
scopes and every row of every other table. Its cases include sets of several pages, every finish,
languages, missing and very long texts, changed cards in each status, single cards and pictures, a
provider that refuses, breaks off or sends something else, files of MTGJSON with cards of every finish and
with what cannot be read, cards of YGOPRODeck in every rarity it writes, over two pages and by name or code,
sets and sealed products of YGOJSON, sets of Lorcast and LorcanaJSON with every
finish and promo groupings, cards, sets and sealed products of Scrydex with what its account says, what it
refuses, a batch that was cancelled before or between two pages and a set that takes two turns, malformed jobs, each setting that stops
an import, sync runs, jobs that hold outcomes, a stop, a worker that dies, a claim and a lease taken
over, database errors that pass and that do not, two lanes at once and a job handed over in each
direction. For Merge Candidates they include several languages and records of one card, scopes that
are placed twice, not at all or anew, cards that trade places, sealed products, reviewed candidates
of each kind, references that are linked, there already or refused, finishes that TCGdex learns after
the review, and each reason not to write any. A worker also stops, dies and loses its claim between two commits of one set's candidates, stops
and dies between two exchanges, and a reviewer approves a candidate meanwhile. For TCGdex they include
each way a card says what variants it was printed in, what it cannot be read from, English names that
are lost once, late or not there, answers that are refused for a while or break off, a pause that
lasts longer than a turn, a worker and a job that are stopped in one, every set of a language and of a
series, sets that take several
turns, with a sync run and without, another holder of the lease on creating sets, and a worker that
dies between two cards.

`../integration-reapply-jobs-native-runner-parity.db.test.ts` does the same for `reapply`, with a
stand-in for the pictures and their bucket. Its cases include what each kind of scope selects,
observations in every state, jobs that cannot be done as they say, each setting that stops a
`reapply`, jobs without units, with some of their outcomes and of a sync run, workers that die, stop
or lose their lease, a job handed over in each direction, observations that others change, database
errors that pass and that do not, reserved categories, and an import that waits beside a `reapply`.
`src/tests/text.rs` pins the TypeScript that all this follows.

The Catalog role needs:

- SELECT on `catalog_provider_integration_profile_versions`, `catalog_provider_scope_mappings`,
  `catalog_provider_scope_observations`, `catalog_merge_candidates`,
  `catalog_source_observations`, `catalog_scope_records`, `catalog_reference_types`,
  `catalog_reference_records`, `event_subscription_checkpoints`,
  `event_projection_recovery_markers`, `event_projection_group_generations` and
  `event_projection_blocked_streams`
- SELECT and UPDATE on `catalog_source_observation_integration_durable_jobs`
- SELECT and INSERT on `catalog_source_observation_integration_job_events` and
  `event_store_events`, and USAGE on the sequence of the events' position
- SELECT, INSERT and UPDATE on `catalog_scope_sync_state` and `event_store_streams`
- SELECT, INSERT and UPDATE on `catalog_source_observation_integration_work_units`
- SELECT, INSERT, UPDATE and DELETE on `catalog_sync_fanout_leases` and
  `catalog_source_observation_alias_candidates`
- for Scrydex, SELECT on `catalog_scope_sync_batches` and `catalog_scope_sync_batch_units`, SELECT and INSERT
  on `catalog_scope_sync_count_history`, and SELECT, INSERT and UPDATE on
  `catalog_scope_sync_count_usage_authority` and `catalog_provider_option_query_cache`
- for `reapply`, also what the bulk review runner lists for its promotions, and its role in
  Marketplace

The control role needs SELECT, INSERT, UPDATE and DELETE on `platform_control_leases` and
`platform_control_lease_fencing_tokens`, and SELECT, INSERT and UPDATE on
`platform_scheduled_runners`.

Before the cutover:

- Decide whether 125 candidates are enough for one exchange. The number keeps the shared append lock
  short, and it can grow once a transaction appends its streams with fewer round trips.
- Measure where the lane is to run how long such an exchange keeps other appends of Catalog waiting.
- Measure how long it takes to keep the names of a large TCGdex set.
