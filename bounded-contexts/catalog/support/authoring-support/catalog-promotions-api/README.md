# Catalog promotions API

The routes of the Catalog that decide what a promotion decides, for the
[native platform API](../../../../../deployables/platform-api/native/README.md). They are a crate and a
mount of their own, because they use the rules of
[the lane that promotes](../../../features/source-observations/api/bulk-review-jobs-runner/README.md),
which itself uses [the crate of the Catalog's other routes](../catalog-api/README.md).

The TypeScript routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `catalog-promotions`.
It can be named with or without `catalog`. Both write the same streams, so requests may be split between
them.

| Route | Handler |
| --- | --- |
| `POST /api/catalog/items/{id}/detach-promotion-target-references` | `detach.rs` |
| `POST /api/catalog/source-observations/bulk-promote/preview` | `preview.rs` |
| `POST /api/catalog/source-observations/bulk-promote/jobs` | `admission.rs` |
| `POST /api/catalog/source-observations/reapply` | `reapply.rs` |

Each needs `catalog.manage`.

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
`POST /api/catalog/source-observations/bulk-promote` stays with the TypeScript API.

**What was promoted, once more.** After a provider's profile has changed, an operator has the workers promote
again what was promoted before: the observations of a scope, or those that are named. It goes by the
versions in force now, or with `original-source-profile` by those the observations were read with. A scope makes a
job of the lane that imports, and anything else one of the lane that reviews. The versions in force are chosen here
and kept in the job, so that a version activated later does not change what the job does.

## Database access

The host reads `DATABASE_URL_CATALOG`, besides what every context needs. The login needs:

1. `SELECT, INSERT, UPDATE` on `event_store_streams`, `SELECT, INSERT` on `event_store_events`, and
   `USAGE` on `event_store_events_global_position_seq`.
2. `SELECT, UPDATE` on `catalog_provider_integration_profile_versions`. Nothing is written there. The lock
   that keeps those versions as they are until the change is stored needs the second right.
3. `SELECT, UPDATE` on `catalog_source_observations`, for the same reason: nobody changes the observations
   while their job is stored.
4. `SELECT` on `catalog_blueprints`, `catalog_categories`, `catalog_fields`, `catalog_display_templates`,
   `catalog_reference_types`, `catalog_reference_records`, `catalog_reference_record_aliases`,
   `catalog_scope_records`, `catalog_items`, `catalog_item_aliases`, `catalog_external_catalog_item_references`
   and `catalog_external_product_references`.
5. `SELECT, INSERT` on `catalog_source_observation_bulk_review_jobs`,
   `catalog_source_observation_bulk_review_job_events` and `catalog_source_observation_bulk_review_work_units`.
6. The same on `catalog_source_observation_integration_durable_jobs`, `catalog_source_observation_integration_job_events`
   and `catalog_source_observation_integration_work_units`.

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

The routes that store a job are answered here only where no setting stops the work or binds it to a
send window. The host gets the settings that `admission.rs` lists, which must be the ones the TypeScript API
has. Where one of them stops promotions, or what was promoted before, that route stays with the TypeScript
API, which tells what is stopped.

These answers differ from the TypeScript API's, which is 500 to each:

1. A reference whose provider or key is only blanks, and text with the character NUL, are 400
   `validation_failed` here.
2. A preview whose body is `null` is answered as one that names nothing.
3. Observations named for `reapply` of which one has no version in force that could promote it are 400
   `validation_failed`.

A database that fails while an observation is looked at is 500 here. The TypeScript API tells that observation
as one that cannot be looked at.

## Proof

`deployables/platform-api/__tests__/native-catalog-promotions-parity.test.ts`, for the references, and
`native-catalog-bulk-promotions-parity.test.ts` beside it send the same requests to the TypeScript API and to
this host in front of a second one, on two copies of the same databases. They compare the status, headers and
body of each answer, then every event, job and unit that was stored. They are run like the one for
[Collections](../../../../collections/features/saved-lists/api/collections-api/README.md#proof), on a cluster of
its own.
