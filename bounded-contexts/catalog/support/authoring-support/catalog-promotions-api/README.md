# Catalog promotions API

The routes of the Catalog that decide what a promotion decides, those that start imports, and those that tell what
may run and what a provider's kept lists have, for the
[native platform API](../../../../../deployables/platform-api/native/README.md). They are a crate and a
mount of their own, because they use the rules of
[the lane that promotes](../../../features/source-observations/api/bulk-review-jobs-runner/README.md),
which itself uses [the crate of the Catalog's other routes](../catalog-api/README.md). What starts an import uses
the rules of [the lane that starts the sets of a batch](../../../features/scope-sync-batches/api/batch-runner/README.md).

The TypeScript routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `catalog-promotions`,
as staging and previews do. In staging the two routes that start imports stay with TypeScript. It can be named with
or without `catalog`. Both write the same streams, so requests may be split between them.

| Route | Handler |
| --- | --- |
| `POST /api/catalog/items/{id}/detach-promotion-target-references` | `detach.rs` |
| `POST /api/catalog/source-observations/bulk-promote/preview` | `preview.rs` |
| `POST /api/catalog/source-observations/bulk-promote/jobs` | `admission.rs` |
| `POST /api/catalog/source-observations/reapply` | `reapply.rs` |
| `POST /api/catalog/source-observations/catalog-sync-scope/runs` | `starts.rs` |
| `POST /api/catalog/source-observations/integration-jobs` | `starts.rs` |
| `POST /api/catalog/source-observations/provider-profiles/{providerKey}/{profileVersion}/activate` | `activation.rs` |
| `GET /api/catalog/source-observations/integration-control-plane/rollout-evidence` | `evidence.rs` |
| `GET /api/catalog/source-observations/integration-options` | `options.rs` |

The last two need `catalog.view`, and each other one `catalog.manage`.

**References of an item.** An operator takes references from an item, so that another item can have them. A
reference may be one the item has, one that imports count as the item's, or both. Whatever a promotion would look at to find the
item of a reference is read first, by the same search (`promotion/discovery.rs` and `postgres/targets.rs`
of the runner). `promotion/detach.rs` there decides, and everything it writes is stored at once: the
references the item no longer has, and one release on the stream of each reference that was counted. A
claim from before references had one spelling is on another stream, so it is repeated on the one where it
is released.

**A promotion of many.** An operator names observations, or a filter that finds them, and is shown how many
there are and what stands in the way of the first 100. Each is looked at as a promotion would look at it
(`promotion/preview.rs` of the runner), over the rows that the Catalog's read models show. The answer has a
token of everything that was shown (`token.rs`). To confirm it, the operator sends the same again with the
token. Then one transaction locks the observations, looks at them once more and stores the job for the
workers only if the token is still the same.

**What was promoted, once more.** After a provider's profile has changed, an operator has the workers promote
again what was promoted before: the observations of a scope, or those that are named. It goes by the
versions in force now, or with `original-source-profile` by those the observations were read with. A scope makes a
job of the lane that imports, and anything else one of the lane that reviews. The versions in force are chosen here
and kept in the job, so that a version activated later does not change what the job does.

**What is imported.** An operator has a set imported from every provider that it is mapped to. What each of them is
asked for is planned anew, and what was imported already, in the same way, is not asked for again, unless the operator
wants that. The rules are `postgres/start.rs` of the lane that starts the sets of a batch. The sync, its imports, what
the operator's browser is asked and how the set stands are stored in one transaction, which asks no provider. The
workers and the browser do that later. `integration-jobs` stores one import by itself, or has the workers read anew
what a scope finds, as `reapply` does.

**A profile version that is put in force.** A version of a provider's profile says how the Catalog reads that
provider's records. Before an operator's version replaces the one in force, it has to read every fixture of its
profile as the cases say (`activation/cases.rs`). A copy has no cases of its own, and is held to those of the
newest version with the same provider and profile key that has any. `activation/fixtures.ndjson` holds the cases and their fixtures, as
`providers/native-activation-fixtures.test.ts` writes them, and that test fails when they change. Addresses at
TCGplayer have another host there, `provider.example`. The versions are
stored by `profiles.rs` of the crate of the Catalog's other routes, in one transaction.

**What may run.** An operator checks a deployment by the controls its settings lead to, and by what each unit of
a provider may do under them (`promotion/rollout/evidence.rs` of the runner). It asks no database and no provider. A
control that waits for a signoff tells whether there is one, and never its reference.

It tells of the process that answers, as its settings were when it began, and `policyGeneratedAt` is when that was. So
this host needs all 25 settings that `EVIDENCE_SETTINGS` lists, each as the TypeScript API has it: one that is missing is
told as one that nobody set. With a setting that means nothing, the TypeScript API does not start, and this host leaves
the route to it.

**What a provider has.** An operator who chooses what to import picks from lists: a provider's languages, series, sets
or cards. The TypeScript API asks the provider for a list and keeps it in `catalog_provider_option_query_cache`. This
host tells a list that is kept and still fresh, and with `cacheOnly=true` also an older one, or 503
`catalog_provider_option_query_unavailable` where there is none. It never asks a provider and keeps nothing itself. The
whole request goes to the TypeScript API where a list is missing or too old, is wanted anew (`forceRefresh=true`), or
where a setting stops the lists of the provider or of one of its units. So it does where a version in force has no
unit of its own, because only the TypeScript works one out from the profile.

A list is found by a hash of the provider, the version, its unit, the kind of list, the language and the parent. Of a
version in force only that and the names of its lists are read, so one that is damaged elsewhere does not keep the
others from being told.

**References taken by an agent.** Agents of who operates the platform take references from an item at `/mcp`, with
`catalog.detach-promotion-target-reference` (`agents.rs`). It ends in what the route above does. What is sent is refused in
the order and the words of the tool's `mcp.ts`, and why nothing was released is told by a code, such as
`promotion-target-detach-bound-elsewhere`. So is a history that allows no decision, one of an item with an event that
cannot be read included: `promotion-target-invalid-item-history`. The host keeps the keys of these calls
([What agents find](../../../../../deployables/platform-api/native/README.md#what-agents-find), 7), so after a change that
was overtaken a new key is needed. A reference with the character NUL is refused, and damage to a row of a read model is a
failure.

## Database access

The host reads `DATABASE_URL_CATALOG`, besides what every context needs. The login needs:

1. `SELECT, INSERT, UPDATE` on `event_store_streams`, `SELECT, INSERT` on `event_store_events`, and
   `USAGE` on `event_store_events_global_position_seq`.
2. `SELECT, INSERT, UPDATE` on `catalog_provider_integration_profile_versions`, and `SELECT, INSERT, DELETE` on
   `catalog_provider_profile_version_sections` and `catalog_provider_profile_version_section_diagnostics`.
3. `SELECT, UPDATE` on `catalog_source_observations`. Nothing is written there. The lock that keeps the
   observations as they are until their job is stored needs the second right.
4. `SELECT` on `catalog_blueprints`, `catalog_categories`, `catalog_fields`, `catalog_display_templates`,
   `catalog_reference_types`, `catalog_reference_records`, `catalog_reference_record_aliases`,
   `catalog_scope_records`, `catalog_provider_scope_mappings`, `catalog_provider_scope_observations`,
   `catalog_merge_candidates`, `catalog_items`, `catalog_item_aliases`, `catalog_external_catalog_item_references`
   and `catalog_external_product_references`, on `catalog_provider_option_query_cache` and
   `catalog_scope_sync_count_history`, which hold what is known of a set that Scrydex is asked for, and on
   `catalog_merge_candidate_observations`, `catalog_scope_sync_batches` and `catalog_scope_sync_batch_units`.
5. `SELECT, INSERT` on `catalog_source_observation_bulk_review_jobs`,
   `catalog_source_observation_bulk_review_job_events` and `catalog_source_observation_bulk_review_work_units`.
6. The same on `catalog_source_observation_integration_job_events`, `catalog_source_observation_integration_work_units`,
   `catalog_set_name_request_run_links` and `catalog_sealed_request_run_links`.
7. `SELECT, INSERT, UPDATE` on `catalog_source_observation_integration_durable_jobs`, `catalog_scope_sync_state` and
   `catalog_set_name_requests`, `SELECT, UPDATE` on `catalog_sealed_request_parts`, and
   `SELECT, INSERT, UPDATE, DELETE` on `catalog_sync_fanout_leases`.

It uses the indexes and functions `catalog_promotion_*` on `event_store_events`, which the Catalog's schema
has, and refuses to search without them.

## What it refuses and what it keeps

1. The id is looked at first, then the list, then each reference in turn, all before anything is read. More
   than 50 references are 400. No reference is a change that writes nothing.
2. References that are spelled differently and mean the same count once. The answer has them in the one
   spelling that imports use, in the order they were sent.
3. Nothing is released where one of the references is counted as another item's, where an import has begun to
   write the item and has not finished, or where the item does not exist. Each is 400 with its own words, and
   the first reference that has such a reason decides which.
4. A reference that the item has cannot be taken from an item that is archived or removed. One that is only
   counted can.
5. An id that one provider gives to different cards counts as the item's that had it before.
6. A change that is overtaken by another one is 409 and writes nothing.
7. The answer's headers name every event that was stored, so that a later read can wait for them.
8. The streams it reads count toward the memory a request may use. One that needs more than there is goes to the
   TypeScript API whole, before anything is stored.
9. A preview writes nothing and locks nothing. It tells what stands in the way of an observation by a fixed
   code and fixed words. One that cannot be looked at, whatever the reason, is told as
   `runtime-preflight-failed`.
10. A preview of more than 100 observations says where it ended, and `validationAfter` goes on from there. Such
    a later page has no token.
11. A promotion without a token, or with one that no longer holds, is 409 `stale_promotion_preview` and
    stores nothing. That is also the answer where somebody changes one of the observations at that moment.
    While an import is queued or running for a set that one of the observations is in, a promotion whose token
    holds is 409 `set_import_running` and names the sets ([when a set counts as
    imported](../catalog-api/README.md#what-it-refuses-and-what-it-keeps), 60). Nothing is stored then either.
12. What stands in the way of one observation does not keep the job from being stored. The workers refuse that
    observation and go on with the others.
13. The job, its first event and its units are stored together. Its units are all that the filter finds, however
    many the preview looked at.
14. Only what is promoted, or was published before a newer reading replaced it, is promoted once more. Observations
    that are named are taken as they are, and the workers refuse the others. Where neither an observation nor a scope
    that finds some is named, it is 400 `selection_required`. A profile or unit is no such scope.
15. A scope has to lead to one version in force. Where none or several do, it is 400 `invalid_scope` with what to
    name. Observations that are named may have several, and the job then has units for each.
16. While a job of the caller's for the same scope, versions and way of choosing them is under way, the same
    request is told of that job and stores nothing. A job for named observations is always a new one.
17. A version is put in force only while no import, reading again or promotion of its provider is under way.
    Otherwise it is 409, and the caller's own jobs are named.
18. It needs the capability `source-observation-import` and a contract, and has to pass its cases. Where its contract
    reads records in another way than the version in force, somebody has to have written why. Each is 400 with
    everything that is wrong.
19. The versions of the provider are locked before they are looked at, so nobody changes one between the look and
    the change.
20. A sync whose scope names no set, or a set that no provider can be asked for, is 400 `invalid_scope` and stores
    nothing. While a sync of the caller's for the same set and plan is under way, the same request is told of that
    one. Two that are sent at the same moment may each start a sync.
21. To import a set again needs `previewedAt`, when the operator read it. What was asked for since then counts as
    imported again, so the same request twice starts one sync. Such requests take turns. One that waits for more
    than five seconds is 503 `sync_run_busy` and can be sent again.
22. A sync never asks a provider whose requests are paid for. It is 409 `credit_limit_required` and stores nothing
    unless what is paid for was imported already. A batch has limits for that.
23. An import by itself has to lead to one version in force, as a scope that is read anew does. The same import that
    the caller asked for before and that is under way answers for it. TCGplayer's is 409 `unsupported_action`, since
    only the operator's browser reads it. One from Scrydex is 409 `credit_limit_required`, as in 22.

An import that names one product by the provider's id, and a `previewedAt` in another form than ISO 8601, go to the
TypeScript API whole. So does a sync whose plan has a unit of Scrydex, once everything that is paid for was imported:
that API tells what the account has left with the plan, and nobody is asked for that here.

The routes that store a job are answered here only where no setting stops the work or binds it to a
send window, and a version is put in force here only where none stops that. The host gets the settings that
`admission.rs` lists, which must be the ones the TypeScript API has. Where one of them stops a route, that route
stays with the TypeScript API, which tells what is stopped.

What may run and what a provider has are told without waiting for a write that the caller names, because no event
changes them. The TypeScript API waits there as for any read.

These answers differ from the TypeScript API's, which is 500 to each but the last:

1. A reference whose provider or key is only blanks, and text with the character NUL, are 400
   `validation_failed` here.
2. A preview, a sync or an import whose body is `null` is answered as one that names nothing.
3. Observations named for `reapply` of which one has no version in force that could promote it are 400
   `validation_failed`.
4. A version without a contract, or with one that cannot be read, is 400 `profile_activation_blocked`.
5. A contract is read in full before the cases are tried. One is refused as well where only the expressions that
   find duplicates or fill a promotion's commands cannot be read, or what to do with a null.

Where a case checks a field that is read from an address at TCGplayer, the refusal names `provider.example` here.

Only the folders of the fixtures that the repository has can be read here. A version that names another one is told
that its fixtures cannot be read.

A database that fails while an observation is looked at is 500 here. The TypeScript API tells that observation
as one that cannot be looked at.

## Proof

`deployables/platform-api/__tests__/native-catalog-promotions-parity.test.ts`, for the references, and
`native-catalog-bulk-promotions-parity.test.ts` beside it send the same requests to the TypeScript API and to
this host in front of a second one, on two copies of the same databases. They compare the status, headers and
body of each answer, then every event, job and unit that was stored. They are run like the one for
[Collections](../../../../collections/features/saved-lists/api/collections-api/README.md#proof), on a cluster of
its own. `native-agent-catalog-references-parity.test.ts` does the same with what agents ask for, and compares what is kept of
their calls too.
