# Catalog providers API

The routes of the Catalog that tell how its providers stand, those that plan and store a batch of syncs, quote
its counts and pay for them, the one that creates proposed sets with what TCGdex says of them and the one that
refreshes what a provider lists, for the
[native platform API](../../../../../deployables/platform-api/native/README.md). They are a crate and a mount
of their own, because they ask a provider, which none of [the Catalog's other routes](../catalog-api/README.md)
do.

The TypeScript routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `catalog-providers`. It can be
named with or without `catalog`.

| Route | Handler |
| --- | --- |
| `GET /api/catalog/source-observations/integration-control-plane/readiness` | `routes.rs` |
| `GET /api/catalog/source-observations/integration-control-plane/overview` | `overview.rs` |
| `GET /api/catalog/attention-queue` | `queue.rs` |
| `GET /api/catalog/source-observations/workbench-surfaces/governance` | `workbench.rs` |
| `GET /api/catalog/source-observations/workbench-surfaces/health` | `workbench.rs` |
| `GET /api/catalog/source-observations/workbench-surfaces/daily` | `daily.rs` |
| `GET /api/catalog/source-observations/workbench-surfaces/daily/source-options` | `daily.rs` |
| `GET /api/catalog/source-observations/workbench-surfaces/daily/import-preview` | `preflight.rs` |
| `POST /api/catalog/scope-sync-batches/preview` | `batches.rs` |
| `POST /api/catalog/scope-sync-batches/confirm` | `confirm.rs` |
| `POST /api/catalog/scope-sync-batches/counts/quote` | `counts.rs` |
| `GET /api/catalog/scope-sync-batches/counts/quote/{quoteId}` | `counts.rs` |
| `POST /api/catalog/scope-sync-batches/counts/acquire` | `counts/acquire.rs` |
| `POST /api/catalog/provider-scope-discovery/canonical-scope-record-proposals/create` | `scopes.rs`, `tcgdex.rs` |
| `POST /api/catalog/provider-scope-discovery/refresh-schedule/{providerKey}/run` | `refresh.rs` |

Each `GET` needs `catalog.view`, and each `POST` `catalog.manage`. The attention queue, the workbench and a quote that is
read again wait for every projection of the Catalog, the others for none.

**What each unit of a provider can do.** An operator is told, for every unit, whether it may be asked for
options, may import and has what it needs, what the settings of this process stop, and what is left of the
credits of the one provider whose requests cost some, Scrydex.

1. The words of the adapters and what they make of their fixtures are in `src/readiness/units.ndjson`.
   `source-observations/api/governance/native-readiness-units.test.ts` writes that file, and fails when an
   adapter says something else.
2. The units of TCGplayer are the versions of its profile that are stored, whatever state they are in. The unit
   of TCGdex tells the version in force. Both are read each time.
3. The rest is said by the crate of the readiness document,
   `source-observations/read-model/control-plane-readiness-native`, and by the rollout controls of
   [the lane that promotes](../../../features/source-observations/api/bulk-review-jobs-runner/README.md).

**The account of Scrydex.** `scrydex.rs` asks `GET https://api.scrydex.com/account/v1/usage`, with the key and
the team. `usage.rs` keeps the answer for 15 minutes, a failed one too, and everybody who asks meanwhile is told
the same or waits for the check under way. `ledger.rs` then keeps the check in the ledger by which the
Catalog's paid requests are admitted, once for each request that was made.

**All of it on one page.** The overview holds that document, and beside it:

1. The caller's own last fifty imports by unit, and the first fifty that are open, each with why it failed. Keys, tokens and
   what an address carries are taken out of a reason, which is cut to 240 characters.
2. What each provider can do, with the credits of Scrydex and the last fifty requests that some were spent on.
3. What became of the profile versions and the imports, newest first.

`audience=daily` leaves out the third, for which nothing is read then, and tells ten imports of each unit.

**What waits for an operator.** The attention queue counts and lists seven kinds of work:

1. Mappings of a provider that nobody has decided about.
2. Merge candidates with a conflict, or that are out of date.
3. Units of a provider that cannot work, as the readiness document says it.
4. The caller's own open imports that failed, did a part or stand still. At most fifty are looked at. With more,
   the count is a lower bound and says so.
5. Other names that nobody has decided about.
6. Sets that were not refreshed for 14 days.
7. Drafts that lack a field they need, by the rules of publishing, counted by set and field.

`kind` asks for the items of one of them, `limit` for 1 to 200 of each kind (20 without one), and `offset` for
what follows. All seven are counted either way. What somebody put aside is left out as long as it is. The part of it that is the Catalog's alone is in
`attention_queue.rs` of [the Catalog's other routes](../catalog-api/README.md).

The imports and the profiles are read by [the Catalog's other routes](../catalog-api/README.md), and the crate of
the readiness document puts the page together.

**Two pages of the workbench.** `governance` tells the admin's page of the integration settings: which
version of a profile is chosen, who may do what to it and what stands in the way, and what happened. `health`
tells a provider's page: the same, and beside it the providers to choose from, the sections of the version, how
far it is proven and what can be done to it. `location` is the page's own address, a path below `/catalog/` with
its query.

1. A page is put together by a crate of its own, `source-observations/read-model/workbench-native`, from the
   scopes that were imported, the overview and the profiles.
   `source-observations/ui/primary-workbench-native-governance-cases.test.ts` and `...-health-cases.test.ts` write
   what the TypeScript makes of some fifty and sixty addresses and stores, and the words of a provider's page. The
   crate's tests hold both pages to them.
2. Scopes, overview and profiles are read each by itself. One that cannot be read is named in
   `readModelFailures`, and the page is told without it. Without the profiles there is no overview either.
3. Where the address names one version, by its unit or its profile if several have that name, the page also has
   whether it can be activated and the impact of the four operations. What the four impacts are made from is read
   at once: if that fails, all four are left out, and each operation then says that it needs its own. If what activation needs cannot be read, the answer is 500.
4. `catalogSyncScope` is null, which only the daily page has.
5. Where the path of a `health` location names a provider, `providerRefreshSchedules` has when that provider is
   asked what it offers. Reading that brings the stored schedules up to what the code says, as the Catalog's own
   route does. It is null where it cannot be read, and empty for every other location.
6. `operatorSession` is true on the page of TCGplayer, for a member of the platform's staff.

**The daily page of the workbench.** `daily` tells the page on which an operator takes a set from what providers
say of it to items: what to sync, which imports go on, the observations and candidates to look through, what a
promotion would do and what came of one. It is put together by the same crate, which
`primary-workbench-native-daily-cases.test.ts` holds to the TypeScript.

1. A location below `/catalog/scopes/` is the page of a Scope Record. The record then says which game, series and
   set are selected, whatever the address says of them. A line break in a stored name is one space there. A record
   that does not exist is 404.
2. The selection says what else is read: up to 100 observations of its provider, the first 25 candidates, the
   result of the caller's own promotion, and for who may promote, the preview of one. The lists are named in
   `readModelFailures` if they cannot be read. Without a result or a preview, the page says that there is none.
3. Where the selection is a set, a series or a game to sync, the page has what each provider would be asked for,
   by the mappings that were accepted and the counts that are kept. Nothing is stored for that. For a set, that
   has the unit that asks the operator's extension for its cards too, as optional.
4. A unit whose requests cost credits is only selected if an earlier import of it was settled. Otherwise an
   operator has to set a limit first. If it cannot be read which these are, none of them is selected.
5. `catalogSyncScope` is what the page's own sync posts.
6. A provider's unit without a name is left out of the page's units, which are then `degraded`.
7. An address with `evidenceRef` is left to the TypeScript API, before anything is read.

**What a scope is chosen from.** `daily/source-options` tells the languages, series, sets and the like that a
provider has, which the daily page asks for once it is drawn, with the fields to choose them with.
`primary-workbench-native-options-cases.test.ts` holds it to the TypeScript.

1. The same location as the page's says which provider and version is meant, and what is chosen so far. A list
   under a parent that is not chosen yet is not read, and says what to choose first.
2. A list is read from `catalog_provider_option_query_cache`, as
   [the route of one list](../catalog-promotions-api/README.md) reads it. An older one is told as such. Of a list
   that is not kept, cannot be read or has more than 20,025 options, the answer says why, and the sets that were
   imported stand in for a list of sets. A list that is larger than what the host has room for is left to the
   TypeScript API with the whole request.
3. No provider is asked. `sourceOptionAction=force-refresh` with the kind of a list, and `force-refresh-all`, ask
   for lists as the provider has them now. That is left to the TypeScript API whole, and so is a provider or a unit
   whose lists a setting stops.
4. An option is called by its English name if that can be trusted, with the provider's own behind it. What else a
   provider says of an option is not told.

**What an import would ask for.** `daily/import-preview` tells what an import of the set that is chosen on the daily
page would ask its provider for, which that page asks for after the rest. The steps and the estimate are made by
`preview.rs` of [the planner](../../../features/source-observations/api/providers/sync-scope-planner-native/src/lib.rs).

1. The same location as the page's says which provider, unit and set are meant. Without all three, and where the
   provider, its unit or the settings allow no import of it, the answer is null. TCGplayer has none.
2. For a set of Scrydex, the account is asked for as it is now, once for each request, and the check is kept in the
   ledger. The number of requests is known if the set was counted. No other provider is asked.
3. After 2.5 seconds the answer is `unavailable`.
4. One product, and a provider that would have to be asked which sets it has, are left to the TypeScript API.

**A batch of syncs.** An operator chooses Scope Records, by their ids or by game, kind and language, and is told
what a sync of each would ask of its providers. That is the preview. The confirmation names the preview by its
`planFingerprint`, and is stored for [the lane of batches](../../../features/scope-sync-batches/api/batch-runner/README.md)
if the scopes still come to the same. `src/batch.rs` has the rules, and
`src/batch/cases.ndjson` what the TypeScript makes of a number of plans.

1. A scope is planned by its accepted mappings, the versions of the profiles in force and the counts that are kept.
   One that is not active, has no mapping or nothing to ask for is named among those left out, with the reason.
2. No provider is asked for cards, sets or counts. Scrydex is asked how the account stands, by the cache above
   where a plan has a unit of it, and once more where a request that costs credits is planned. That second check
   is not kept in the cache, but in the ledger like every other.
3. A confirmation whose plan has changed since, or that something blocks, is 409 with the preview as it is now.
   Nothing is stored.
4. The same confirmation again is told the batch of the first one while that waits or runs, and after it if that
   has ended with all it had to do and nothing it asked for can have changed. `importAgain` with `previewedAt`
   starts another one, once for each preview.
5. A batch is stored under the lock of the ledger, and only while no other work holds the account's credits and
   every count it was planned by is still the one that is kept. Otherwise it is 409 `count-acquisition-refused`.
6. A set is imported from Scrydex by one batch at a time. While another batch, of any operator, holds the same unit
   of a set and has not ended, or an import it started has not, it is 409 `scope_sync_batch_overlap` with its
   `batchId`.
7. One batch is planned at a time in each process. Others wait for it, also while it waits for Scrydex.

A batch of more than 250 scopes is left to the TypeScript API, before a provider is asked. One for which the host
has no room is left to it as well, as long as nothing was stored. That may be after the check, so that API may ask
Scrydex as well.

Each process that answers has a cache of its own, which these routes share. So with these routes native, every
replica of the host asks up to four times an hour while somebody looks, as every replica of the TypeScript API
does without it.

**A quote of counts.** How many cards a set of Scrydex has costs a credit to find out. A quote says, for the scopes that
were chosen, which of their sets were counted in the last 15 minutes, which would have to be, and what that takes. It is
kept in the ledger for 15 minutes, and [the count crate](../../../features/scope-sync-batches/read-model/count-quote-backend)
has its rules. Scrydex is not asked for it.

1. Only an administrator of the platform is told of counts, and only the admin's own page may ask for a quote or
   pay for one: its `Origin` has to be the site that was asked, and the request may not come from another site.
   Nothing of it is cached.
2. `selection` chooses scopes as a batch does. All of them have to be there and active. `cap` is the most that may be
   spent, a whole number up to 10,000. A quote never says more than what is to be counted, and what the account has.
3. A set is counted by the accepted mapping of a unit of cards or sealed products, and by the one version in force
   that lists them. Where that cannot be done, the answer is 409 `count-acquisition-refused` with a `reason`.
4. The quote names everything it was made from by one fingerprint, and has one of itself. Both are those that the
   TypeScript makes, so either runtime reads the quotes of the other.
5. Only the person who asked for a quote, in the same account, can read it again. One of somebody else, one that is not
   there and one that is not as it was stored are the same 409.
6. Read again, it has the counts that are there now. `view=preparation` adds what the account has left, whether the
   quote holds credits, and the requests that were made for it.

A selection of more than 250 scopes is left to the TypeScript API, and so is one with a unit that a setting stops.

**Paying for a quote.** Each set of a quote that has no count is asked for at Scrydex, one after another:
`GET https://api.scrydex.com/<game>/v1/cards`, or `.../expansions/<set>/sealed`, with the first page alone. That page says
how many there are. A request costs a credit whatever comes of it, so these rules are about never asking twice.

1. Whoever pays sends the id of their quote, its fingerprint and `periodReserve`: what else the account owes in its
   billing period. Without a reserve that can be read the answer is 409 `usage-period-cap`, and nothing is read.
2. The quote has to be the caller's own, as it was stored and no older than 15 minutes, and what it was made from
   has to be as it was. What the account was seen to have may not have changed either.
3. What the quote may still cost has to fit under the 50,000 credits of the period, with what was used, what is
   reserved and what was asked since. Each single request is looked at again. A refusal says what was decided.
4. `admission` `whole-quote` holds the credits of all of its sets before the first request, or refuses. It can be asked
   for once. Otherwise the sets are asked for as far as the cap and the credits go.
5. A request is stored under the lock of the ledger, and committed, before it is sent. Where that cannot be known, it is
   not sent. A set with a request that nobody knows the end of is not asked for again, by this host or the other API.
6. A request is sent once. It has 30 seconds and 16 MiB. Without an answer that arrives whole it is `uncertain`. One
   that is refused, or whose page does not add up, has `failed`. Either ends the quote with what was counted until then.
7. A set that somebody else counted meanwhile is taken from there.
8. What came of a request is stored after it. Where that fails, the request stays open, as in rule 5.

**What a provider lists, asked for now.** An operator has one provider asked which series and sets there are. The
worker does the same on a schedule, and
[its lane](../../../features/provider-scope-discovery/api/provider-scope-refresh-runner/README.md) has the rules: what is
asked, what of it is kept and what is proposed.

1. Lorcast, Scryfall, TCGdex and YGOPRODeck are asked here. They cost nothing and list their sets by themselves.
   LorcanaJSON, MTGJSON and YGOJSON have one file with all they know, for which this host has no room. They and every
   other name are handed to the TypeScript API before anything is stored.
2. It takes the provider's turn, also where the schedule is paused or the turn has not come. So the worker does not ask
   the same provider meanwhile, and not before the next turn.
3. The lists have 40 seconds, and 2 MiB each. A refresh that needs more of either has failed, and the next turn comes
   after the usual time. Nothing more is stored after 60 seconds. What was kept until then stays, and the turn is given
   back, so that the worker goes on at its next pass, unless the schedule is paused.
4. It goes on when whoever asked has left. No connection is held while a provider is asked. It takes 16 MiB of the
   host's room, so two are not begun while both callers wait. The one that finds no room in time is handed over.
   The refresh of a caller who has left goes on without that room, at most one for each provider.
5. The body is not read. `failed` is 502, and its `errorMessage` says why, as the schedule's row does. What a provider
   wrote is in neither.

**Proposed sets.** One request creates a Scope Record of each of 1 to 50 proposals, one after another, and accepts
what providers call the set where no other set can be meant. `creating.rs` of
[the Catalog's other routes](../catalog-api/README.md) does that by the rules of its one acceptance. Here TCGdex
is asked first for what the proposals lack.

1. `GET https://api.tcgdex.net/v2/{language}/sets/{id}`, as the one version of TCGdex's profile in force has it,
   tells the code of a set, the day of its release and its series. A proposal of Pokemon that nobody decided about
   is looked up by the set it is named after, or by the only one that was seen for it.
2. Five sets are looked up at once. Each has 8 seconds, its answer included, and is not asked for again. No look
   starts more than 10 seconds after the request came.
3. What the caller sends counts first, then what the proposal says, and then TCGdex.
4. A set of the series `tcgp` was never printed, and is refused. So is one that TCGdex gives no usable answer for,
   and each one while a setting stops `provider-option-query` of TCGdex. That does not keep the others from being
   created, and they need not have been looked up.
5. The lease that every creation of a set takes is had before the first of them. While others have it for 5 seconds
   the answer is 409 `scope_record_proposal_creation_busy`, and nothing is changed. It is given back after each set
   and taken again for the next.
6. `outcome` says what became of each: `created`, `already-created`, `refused` and `failed`, both with their
   `error`, or `not-started`. A failure leaves the rest not started. So does a lease that is not had again, and the
   end of 25 seconds. A set for which there was no time left to look it up is not started either, and the others
   are. Who sends the same proposals again finishes the rest.
7. `mappingsNeedingReview` has each mapping that an operator has to decide about, with the reason. `otherNames` are
   other sets that a provider gives the same code.

## What agents take from it

`catalog.create-scopes-from-proposals` at `/mcp` is that route for agents of who operates the platform
(`src/agents.rs`). Proposals that mean nothing, and a lease that others have, are refused by their code alone. A text
with the character NUL is refused. The host keeps the keys, so the same key is told the same answer, and what was not
started is asked for with another one.

What the other three call is in `src/agents/syncs.rs`. Each ends in what its route does, and shares the check of Scrydex's
account with the routes.

1. `catalog.preview-scope-sync-batch` stores nothing of a batch and needs no key.
2. `catalog.confirm-scope-sync-batch` is confirmed with the plan's own fingerprint. Where the plan has changed or is held
   back, the refusal is JSON as text, with the plan as it is now. The same plan under another key is told the batch that is
   under way.
3. `catalog.run-provider-refresh` tells a provider that did not answer in the same way as one that did, with `failed` as
   its status.

A call that its route would hand over goes to the TypeScript API before its key is used. To know that of a
confirmation, its sets are read twice. If they change in between so that only the TypeScript API can plan them, nothing is
stored, and the call ends like one whose outcome is unknown. Where the routes are handed over whole, as below, these three
are not offered here.

## When the TypeScript API answers

The route of proposed sets, and its tool, are handed over unless the last of these holds when the host starts.
Every other route is handed over whole, and nothing is asked here, unless all of them do:

1. `SCRYDEX_API_KEY` and `SCRYDEX_TEAM_ID` are set and can be sent, or `NATIVE_SCRYDEX_CREDENTIALS` says that there are
   none ([below](#without-a-key)).
2. With a key, `DEPLOYMENT_ENVIRONMENT` is `staging` or `production`. The native writer of the ledger keeps
   what Scrydex says of the account in no other environment.
3. Every setting of the rollout controls means something.

`NATIVE_SCRYDEX_ACCOUNT_BASE_URL` is for tests: a plain HTTP address on this machine that is asked instead of Scrydex.
`NATIVE_TCGDEX_API_BASE_URL` is the same for TCGdex, where proposed sets are looked up. For a refresh it is
`NATIVE_CATALOG_PROVIDERS_BASE_URL`: what would be asked at `https://host/path` is asked at `<address>/host/path`.
With any other address the routes are handed over.

The host has to have the settings that `EVIDENCE_SETTINGS` of the lane that promotes lists, each as the TypeScript
API has it. One that is missing is told as one that nobody set. `CHASE_SETS_TRUST_FORWARDED_HEADERS` has to be the same
as well, or a quote is refused to the admin's own page.

An environment lists `catalog-providers` only once its APIs and workers all run a release with point 6.

One refresh is always handed over: that of a provider whose requests cost something.

## Without a key

`NATIVE_SCRYDEX_CREDENTIALS` says whether the TypeScript API has a key for Scrydex, and holds no key itself:

| `NATIVE_SCRYDEX_CREDENTIALS` | This host has a key and a team | The routes of this mount |
| --- | --- | --- |
| unset or `present` | yes, and the three points above hold | native, and Scrydex is asked |
| `missing` | no | native in every environment; the key is `missing` and nobody is asked. Point 3 has to hold |
| anything else | | the TypeScript API answers |

1. `present` without a key leaves them to the TypeScript API: whether a key is good is only known to who asks with it.
   This host never tells a key as `configured` that it does not have, or that Scrydex refused at the last check.
   Only the last one counts, as in the TypeScript API: where it failed for another reason than the key, such as a
   server that is down, a key that is set is `configured`. What is told is about the key of this host, which has to be
   the one the TypeScript API has.
2. `missing` with a key contradicts itself, and leaves them to the TypeScript API too. One of key and team without
   the other is no key.
3. Without `NATIVE_SCRYDEX_CREDENTIALS` a missing key is no answer, since the TypeScript API may have one.
4. `missing` has to be taken back when the TypeScript API is given a key. Until then that key is told as missing.
5. Without a key no set of Scrydex can be imported, and no count can be paid for. Quotes are still made and read.

## The connections to providers

`GET /api/platform/provider-connections` tells operators of every connection the platform has. Its route is in
[the reads over several contexts](../../../../platform-operations/features/projection-operations/api/platform-control-api/README.md),
and `connections.rs` has the Catalog's part of it, from the same readiness document and the same check of the
account. So the key stays with this mount, and both pages of one process
share one check.

That part is told natively wherever the routes of this mount are, [without a key](#without-a-key) too.

An environment that names both `platform-control` and `catalog-providers` turns this route on, and naming only one of
the two does not.

## Database access

In the Catalog's database:

1. `SELECT` on `catalog_provider_integration_profile_versions`, and for the overview on
   `catalog_source_observation_integration_durable_jobs` and `catalog_source_observations`. For the pages
   of the workbench also on these three, on `catalog_source_observation_integration_scope_summaries` and on
   `catalog_source_observation_bulk_review_jobs`. For the attention queue also on
   `event_projection_blocked_streams`, `event_projection_group_generations`,
   `event_projection_poison_events`, `event_projection_recovery_markers`, `event_store_events`,
   `event_subscription_checkpoints`, `catalog_attention_dismissals`,
   `catalog_provider_scope_mappings`, `catalog_merge_candidates`, `catalog_merge_candidate_observations`,
   `catalog_source_observation_alias_candidates`, `catalog_item_aliases`, `catalog_reference_record_aliases`,
   `catalog_scope_records`, `catalog_items`, `catalog_admin_catalog_item_list_pages`, `catalog_blueprints`,
   `catalog_fields`, `catalog_reference_records`, `catalog_external_product_references` and
   `catalog_external_catalog_item_references`. For the daily page also on the tables of the queue that hold
   mappings, candidates, records, items, blueprints, fields, names and references, and on
   `catalog_provider_scope_observations`, `catalog_scope_sync_state`, `catalog_provider_option_query_cache`,
   `catalog_source_observation_bulk_review_job_events`, `catalog_categories`, `catalog_display_templates` and
   `catalog_reference_types`.
2. `SELECT, INSERT` on `catalog_scope_sync_count_history`, and to pay for a quote `SELECT` on
   `catalog_scope_sync_count_capture_history`.
3. `SELECT, INSERT, UPDATE` on `catalog_scope_sync_count_usage_authority` and, for a provider's page, on
   `catalog_provider_refresh_schedule`.
4. For a batch, `SELECT` on `catalog_scope_records`, `catalog_provider_scope_mappings`, `catalog_scope_sync_state`,
   `catalog_merge_candidates`, `catalog_provider_option_query_cache`,
   `catalog_source_observation_integration_durable_jobs` and `catalog_provider_scope_observations`, and
   `SELECT, INSERT` on `catalog_scope_sync_batches` and `catalog_scope_sync_batch_units`.
5. For proposed sets, what [the Catalog's other routes](../catalog-api/README.md) need to accept one: `SELECT` on
   `catalog_scope_records`, `catalog_reference_records` and `catalog_provider_scope_mappings`, `SELECT, UPDATE` on
   `catalog_scope_record_proposals`, `SELECT, INSERT, UPDATE, DELETE` on `catalog_sync_fanout_leases`, and what an
   append to the event store needs.
6. To refresh what a provider lists, the same append, `SELECT, INSERT, UPDATE` on `catalog_provider_scope_observations`,
   `catalog_provider_option_query_cache`, `catalog_scope_record_proposals` and `catalog_provider_refresh_schedule`, and
   `SELECT` on `catalog_scope_records` and `catalog_reference_record_aliases`.

## What it promises

1. Neither the key, the team nor anything that Scrydex wrote is told or logged. A refusal is told by its status.
2. A redirect is not followed.
3. A check goes on when whoever asked for it has left, so that it is kept.
4. A check that cannot be kept is 500 for who waited for it. Whoever asks next is told what was seen.
5. Without exactly one version of TCGdex in force that may import, the answer is 500, and nobody is asked.
6. An overview, a queue or a page of the workbench with a stored import that lacks a part it is told by, or with
   a reason that is cut within a character, is left to the TypeScript API. That is seen after the check, so that
   API may ask Scrydex as well.

These answers differ from those of the TypeScript API:

1. Scrydex has 20 seconds to answer, and 1 MiB to do it in. After that the check has failed, with
   `provider-degraded`.
2. `Retry-After` is read as a number or as a date as HTTP writes one, and not as any other date.
3. Of the versions that are stored, only what is told of them is read. One that is damaged elsewhere does not keep
   the readiness from answering, nor the daily overview.
4. A version whose unit is neither stored nor in its contract is 500. The unit is not worked out from the profile.
5. The address of a sample product of TCGplayer, which the evidence of a unit and a provider's page name, has
   `provider.example` for its host. This crate holds no host of TCGplayer.
6. A provider's page cuts a long text of a mapping. A character that the cut would halve is U+FFFD there, and
   not a half of it.
7. The daily page's plan of a sync does not ask Scrydex what is left of the account. The page does not tell it.
8. All of a kept list is read at once and counted once in `chase_sets_catalog_integration_option_queries_total`,
   and not a page of it at a time. It has no limit of 2.5 seconds of its own.
9. A promotion that cannot be previewed, because something it is made from cannot be read, is told as none on the
   daily page. It is not told as one whose observations are all blocked.
10. A batch whose choice, limits or confirmation mean nothing is 400 `validation_failed`, with what is wrong. The
    TypeScript API answers 500.
11. Planning a batch asks Scrydex at most once for the check that is not taken from the cache, and not once for
    each of its scopes.
12. A preview or a confirmation whose check of the account cannot be kept is 500, and not told with that as a
    blocker.
13. A `previewedAt` in a form that is not ISO 8601 with a zone is left to the TypeScript API.
14. A quote for a selection that means nothing, or of scopes that are not all there and active, is 400
    `validation_failed`, with what is wrong. The TypeScript API answers 500.
15. Whoever pays for a quote is answered within 60 seconds or not at all. The sets that are left are asked for all
    the same, and the quote, read again, says what came of them.
16. The lease for proposed sets is taken for each of them and not for all at once, so somebody else may create one in
    between. Each set looks at what there is by then. A new record and the acceptance of its proposal are one
    transaction.
17. What TCGdex says of a set is read up to 1 MiB, and only from `https://api.tcgdex.net/`. A longer answer is none, and
    neither is one that a profile or a redirect looks for elsewhere.
18. Who has a provider refreshed is answered within 60 seconds or not at all. The refresh goes on, and the schedule says
    what came of it.
19. A refresh that fails for what the database, a stored profile or an answer that is no list says is told in fixed
    sentences. The TypeScript API tells the error itself.
20. `HEAD` of a quote is answered as `GET` is. The TypeScript API holds it to the origin of the page, as a change.
21. `chase_sets_catalog_integration_option_queries_total` does not count what a refresh that is asked for here asks a
    provider. The schedule tells how each ended.
22. Where there is no key, a plan that would ask how the account stands keeps nothing of it. The TypeScript API keeps a
    check that failed each time, although nobody was asked. So a quote made after it can have another fingerprint of its
    authority there, and tell no headroom where the native one still tells what was known before the key went. Nothing
    can be bought with either.

## Proof

`cargo test` runs the rules, the requests to a stand-in, and pins on the TypeScript that this follows.
`deployables/platform-api/__tests__/native-catalog-providers-parity.test.ts` sends the same requests to the
TypeScript API and to the native host, which both ask the stand-ins of `native-parity/scrydex.ts`, and compares the
answers, what was asked and what was kept. `native-parity/agent-catalog-scopes.ts` does so for proposed sets, by the
route and by the tool, with the stand-in of `native-parity/tcgdex.ts`. `native-agent-catalog-providers-parity.test.ts` does the same for
the other three tools, and `native-provider-connections-parity.test.ts` for the connections to providers.
