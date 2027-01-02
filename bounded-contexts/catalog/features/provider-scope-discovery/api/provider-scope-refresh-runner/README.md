# Provider scope refresh

The opt-in `native-postgres` feature runs the worker's scheduled job
`catalog.provider-scope-refresh`. For the provider whose turn it is, a pass:

- asks for the languages, series and sets its active profiles list, and stores them as
  the options operators pick from;
- keeps each of them as a provider scope observation;
- proposes which scope record each new or changed one stands for. A certain match is
  accepted at once. One by a set code is certain where no other set the provider listed has
  that code and, where names are compared, its name has every word of a name of the record.
  For one that matches nothing, a scope record is proposed too;
- records on the provider's schedule row how its turn came out.

The operators' API uses it for sets that their browser extension saw at TCGplayer: `postgres::extension` keeps and
matches those in the same way, in the transaction of the request, and asks nobody.

It asks LorcanaJSON, Lorcast, MTGJSON, Scryfall, TCGdex, YGOJSON and YGOPRODeck, none of
which takes a credential. It cannot ask any other: Scrydex and TCGplayer have no turn
here and no address in this crate.

This crate selects nothing. A host runs the job by naming it. It reads the settings with
`postgres::Settings::read` and names them once with `postgres::keep` before the first
pass. A setting the incumbent refuses is refused there too, by name.

## One pass

- A pass takes the turn of one provider at most: the one that is due the longest, one that
  never ran before all others, and by name where two are due alike. The others stay due
  for later passes, so those that fall due together take one interval of the job each.
- All lists of the provider are read before anything is stored, in at most 40 seconds. Of
  one list, at most 1,250 options are kept. A series or set of TCGdex without an id is none.
- What it listed is stored 25 at a time. Each batch commits with the mappings it leads to.
  Nothing more is stored after 60 seconds, and a pass ends after 70.
- A turn that ran out of time, or whose lease was lost, is given back. The provider is due
  again, after those that were due before that turn. It is then asked again, and only what
  the first turn did not get to is proposed.
- A provider fails alone, also when one of its profiles is malformed.
- While a provider send window is armed, and after it ended, no provider is asked and no
  turn is taken. Requests of a turn that began before it was armed may still go out.

No transaction is open while a provider is asked. A pass can wait for a provider for most
of a minute, so the job belongs with those that hold back other such jobs and no
projection.

An answer may redirect only to another HTTPS address without a name or password. No list
over 128 MiB and no page over 1 MiB is read. The stops an operator sets, on every
provider, on a provider or on an ingestion unit, are read before anything is asked. A
stopped unit's queries are neither looked at nor asked. The provider's other units are
read and kept, and the run is then recorded as `failed`, with what it kept.

A pass counts the provider whose turn it was, whether it was done with it and whether it
kept its lists. A provider with no profile to ask by, one whose turn an operator took
meanwhile and one reached after a send window was armed count as done with. Any other one
is named with a code: `refresh-failed`, `out-of-time`, `record-refused` or
`record-unavailable`. Why is on its schedule row, never in the log.
`provider-send-window:in-force` means that no provider was asked because of the window.

Its host's metrics count each question in `chase_sets_catalog_integration_option_queries_total`, with the
incumbent's labels. One that got more than 50 options counts once for each 50, as the incumbent reads
them in pages. A failed question counts as a failure, or as a degraded success where operators can still
pick from the options stored earlier; its run fails either way. Alerts read both, so a worker that gives this job to its native host needs
`WORKER_NATIVE_TELEMETRY=native`.

## Behavior

Of turns and records:

- A provider's turn is taken just before it is asked.
- A run is recorded only on the turn it belongs to. When an operator's run started
  meanwhile, that one stays on record.
- A failed provider is named and the pass completes, so the runner's `last_completed_at`
  moves on whether or not every provider answered. The schedule rows, which
  `scripts/catalog-provider-refresh-status.mjs` and the admin read, say which one failed.
- Reasons are cut at 1,000 characters. Database failures, answers that are no JSON and
  answers of another shape are recorded in fixed sentences, which quote nothing. That of
  an unreadable profile begins with "An active provider profile could not be read: ".
- A failed run records how many options it had kept.

Of asking providers:

- No address is asked twice in one turn.
- All of a provider's lists share the 40 seconds.
- The English pages of TCGdex, which only add aliases, are asked for eight at a time, five
  seconds each and ten for one list. A list goes without those that could not be read.
- Every provider is told who asks.
- A failed request is recorded as failed at once.

Of reading what they answer:

- A record with a member of the wrong type, or an empty place in a list, fails its
  provider. So does a TCGdex series without a text for its name.
- A count that is no decimal number counts as none, and so does a release date that is no
  calendar date.
- A query that needs a parent, or lists product lines, is refused. No seeded profile of
  these providers has one.
- The last event of a mapping decides what may be proposed on it.

A batch and an operator extension's post on the same scopes can deadlock, and PostgreSQL
then refuses one of them. A batch is tried up to three times in all while the provider
still has time. The incumbent does so after a deadlock or a serialization failure, and
this crate after any database error that may pass, because such a batch kept nothing.

## Evidence and cutover

`../provider-scope-refresh-native-runner-parity.db.test.ts` runs the job and the
incumbent on two copies of the deployed Catalog schema with the profiles a deployment
seeds, and one stand-in on the same machine for every provider. It compares what each
asks, the options, observations, proposals, mapping events and stream heads they leave,
the schedule rows, the row count of every table and each commit wake. It also covers
refused, cut and late answers, a pass killed while a provider answers, a lost lease, a
second worker, an operator's run meanwhile, the stops and the send window. Where
the two differ on purpose it pins what each stored and asked.

The Catalog role needs:

- SELECT, INSERT and UPDATE on `catalog_provider_refresh_schedule`,
  `catalog_provider_scope_observations`, `catalog_scope_record_proposals`,
  `catalog_provider_option_query_cache` and `event_store_streams`
- SELECT and INSERT on `event_store_events`, and USAGE on its position sequence
- SELECT on `catalog_provider_integration_profile_versions`, `catalog_scope_records`,
  `catalog_reference_record_aliases`, `catalog_provider_send_windows` and
  `catalog_provider_send_authority`

The control role needs SELECT, INSERT, UPDATE and DELETE on `platform_control_leases` and
`platform_control_lease_fencing_tokens`, and SELECT, INSERT and UPDATE on
`platform_scheduled_runners`.

Before the cutover:

- Name Catalog among the contexts the host wakes readers for. Without it, the projections
  of the mappings find them at their next poll.
- Confirm that the worker's pods reach the providers directly, since the host uses no
  proxy.
