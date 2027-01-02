# Catalog API

The 189 routes operators author Dimensions, Fields, Components, Blueprints, Categories, Catalog items,
display templates, reference data and what a sealed product holds with, read what waits for them and
what providers said in, put aside what can wait with, decide about that, other names, mappings and proposed sets with, follow, stop
and repeat imports of one set and of many with, give products their sizes with, and keep the versions of how each provider is
read with, under `/api/catalog`, for the
[native platform API](../../../../../deployables/platform-api/native/README.md). The TypeScript routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `catalog`. Both write the same streams,
so requests may be split between them.

| Route | Handler |
| --- | --- |
| `GET` and `POST /dimensions` | `dimensions.rs` |
| `GET` and `PUT /dimensions/{id}` | `dimensions.rs` |
| `POST /dimensions/{id}/activate`, `/deprecate` and `/archive` | `dimensions.rs` |
| `POST /dimensions/{id}/options` | `dimensions.rs` |
| `PUT /dimensions/{id}/options/order` | `dimensions.rs` |
| `PUT /dimensions/{id}/options/{optionId}` | `dimensions.rs` |
| `POST /dimensions/{id}/options/{optionId}/deprecate` and `/reactivate` | `dimensions.rs` |
| `GET` and `POST /fields` | `fields.rs` |
| `GET` and `PUT /fields/{id}` | `fields.rs` |
| `POST /fields/{id}/activate`, `/deprecate` and `/archive` | `fields.rs` |
| `GET` and `POST /components` | `components.rs` |
| `GET` and `PUT /components/{id}` | `components.rs` |
| `POST /components/{id}/field-rules` and `/dimension-rules` | `components.rs` |
| `DELETE /components/{id}/field-rules/{fieldId}` | `components.rs` |
| `DELETE /components/{id}/dimension-rules/{dimensionId}` | `components.rs` |
| `POST /components/{id}/activate`, `/deprecate` and `/archive` | `components.rs` |
| `GET` and `POST /blueprints` | `blueprints.rs` |
| `GET` and `PUT /blueprints/{id}` | `blueprints.rs` |
| `POST` and `DELETE /blueprints/{id}/components/{componentId}` | `blueprints.rs` |
| `PUT /blueprints/{id}/fields`, `/dimensions` and `/product-resolution-rules` | `blueprints.rs` |
| `POST /blueprints/{id}/publish`, `/deprecate` and `/archive` | `blueprints.rs` |
| `GET` and `POST /categories` | `categories.rs` |
| `GET` and `PUT /categories/{id}` | `categories.rs` |
| `POST /categories/{id}/publish`, `/deprecate` and `/archive` | `categories.rs` |
| `GET` and `POST /items` | `items.rs` |
| `GET /items/gtin-lookup/{gtin}` | `items.rs` |
| `DELETE /items/{id}` | `items.rs` |
| `GET /items/{id}` and `POST /items/{id}/publish` | `publishing.rs` |
| `POST /items/{id}/blueprint` and `/archive` | `items.rs` |
| `PUT` and `DELETE /items/{id}/fields/{fieldId}` and `/image-fallback` | `items.rs` |
| `POST` and `DELETE /items/{id}/categories/{categoryId}` | `items.rs` |
| `PUT /items/{id}/metadata`, `/tags` and `/image-urls` | `items.rs` |
| `PUT` and `DELETE /items/{id}/external-product-references/{providerKey}/{externalKey}` | `items.rs` |
| `PUT` and `DELETE /items/{id}/external-catalog-item-references/{providerKey}/{externalKey}` | `items.rs` |
| `PUT` and `DELETE /items/{id}/gtins/{gtin}` | `items.rs` |
| `POST /items/bulk-edit/preview` and `/confirm`, `/items/bulk-remove-drafts/preview` and `/confirm` | `items.rs` |
| `POST /items/bulk-publish/preview` and `/confirm` | `publishing.rs` |
| `GET /product-contents/content-types` and `/inclusion-policies` | `contents.rs` |
| `GET`, `PUT` and `DELETE /product-contents/containers/{id}` | `contents.rs` |
| `GET /product-contents/containers/{id}/authoring` | `contents.rs` |
| `GET /product-contents/contained/{id}` | `contents.rs` |
| `GET` and `POST /display-templates` | `templates.rs` |
| `GET` and `PUT /display-templates/{id}` | `templates.rs` |
| `POST /display-templates/{id}/publish`, `/deprecate` and `/archive` | `templates.rs` |
| `GET` and `POST /reference-types`, `/reference-records` | `references.rs` |
| `GET` and `PUT /reference-types/{id}`, `/reference-records/{id}` | `references.rs` |
| `POST /reference-types/{id}/publish`, `/deprecate` and `/archive` | `references.rs` |
| `POST /reference-records/{id}/publish`, `/deprecate` and `/archive` | `references.rs` |
| `POST /{kind}/bulk-lifecycle/preview` and `/confirm`, for each kind but display templates | `bulk.rs` |
| `GET /scope-records`, `/scope-records/{id}` and `/scope-records/{id}/journey` | `scopes.rs` |
| `GET /provider-scope-discovery/refresh-schedule` | `schedule.rs` |
| `POST /provider-scope-discovery/refresh-schedule/{providerKey}/pause` and `/resume` | `schedule.rs` |
| `GET /alias-review` | `aliases.rs` |
| `POST /alias-review/commands` | `reviews.rs` |
| `GET /provider-scope-mappings/inbox` | `mappings.rs` |
| `GET /provider-scope-mappings/coverage/{scopeRecordId}` | `coverage.rs` |
| `POST /provider-scope-mappings/commands` and `/propose` | `reviews.rs` |
| `GET /provider-scope-discovery/scope-observations` | `discoveries.rs` |
| `GET /provider-scope-discovery/canonical-scope-record-proposals` | `discoveries.rs` |
| `POST /provider-scope-discovery/canonical-scope-record-proposals/{proposalId}/accept` | `acceptance.rs`, `repointing.rs` |
| `GET /bulk-authoring-jobs/active` and `/bulk-authoring-jobs/{jobId}` | `jobs.rs` |
| `GET /source-observations`, `/source-observations/{id}` and `/source-observations/{id}/evidence` | `observations.rs` |
| `GET /source-observations/merge-candidates` | `observations.rs` |
| `GET /source-observations/merge-candidate-bulk-jobs/failed` | `observations.rs` |
| `GET /source-observations/bulk-jobs/active`, `/bulk-jobs/{jobId}`, `/bulk-jobs/{jobId}/events` and `/bulk-jobs/{jobId}/outcome` | `observations.rs` |
| `GET /source-observations/scopes/{scopeRecordId}/promotion` | `scope_promotion.rs` |
| `GET /source-observations/integration-jobs/active`, `/integration-jobs/{jobId}` and `/integration-jobs/{jobId}/events` | `imports.rs` |
| `GET /source-observations/catalog-sync-scope/runs/{syncRunId}` | `imports.rs` |
| `POST /source-observations/integration-jobs/{jobId}/cancel`, `/retry` and `/resume` | `import_changes.rs`, `import_unit.rs` |
| `POST /source-observations/{id}/reject` | `observation.rs` |
| `POST /source-observations/admin/merge-candidates/{candidateId}/promote`, `/split`, `/update`, `/ignore` and `/defer` | `reviewing.rs`, `candidate.rs`, `revised.rs` |
| `POST /source-observations/bulk-defer/jobs`, `/bulk-reject` and `/bulk-reject/jobs` | `review_jobs.rs` |
| `POST /source-observations/merge-candidate-bulk-jobs` and `/merge-candidate-bulk-jobs/{jobId}/cancel` | `review_jobs.rs` |
| `GET` and `POST /product-measure-profiles`, `POST /product-measure-profiles/preview` | `measures.rs` |
| `PUT /product-measure-profiles/{id}` and `POST /product-measure-profiles/{id}/archive` | `measures.rs` |
| `GET /source-observations/provider-profiles` | `profiles.rs` |
| `POST /source-observations/provider-profiles/{providerKey}/{profileVersion}/clone`, `/rollback`, `/retire` and `/deprecate` | `profiles.rs` |
| `PATCH /source-observations/provider-profiles/{providerKey}/{profileVersion}/sections/{section}` | `profiles.rs`, `profile_edit.rs` |
| `GET /source-observations/provider-profiles/{providerKey}/{profileVersion}/lifecycle-impact` | `impact.rs` |
| `POST /source-observations/reapply/preview` and `/reapply/impact` | `impact.rs` |
| `POST /source-observations/catalog-sync-scope/state` | `scope_states.rs` |
| `GET /bulk-authoring-jobs/{jobId}/events` | `jobs.rs` |
| `POST /attention-queue/commands` | `attention.rs` |
| `GET /scope-sync-batches/{batchId}`, `POST /scope-sync-batches/{batchId}/cancel` and `/resume`, and `POST /scope-sync-batches/{batchId}/units/{scopeRecordId}/retry` | `batches.rs` |
| `POST /scope-sync-batches/resolve-held-sets` | `held.rs` |

Two other crates answer under names of their own:

1. [The crate of the routes that decide what a promotion decides](../catalog-promotions-api/README.md): taking
   references from an item, promoting many observations and what that would do, promoting again what was
   promoted, activating a profile version, what the settings let run, and the options of a provider that are kept.
2. [The crate of the routes that ask a provider](../catalog-providers-api/README.md): the attention queue
   itself, how the providers stand, and the pages of the workbench.

The host relays everything else under `/api/catalog`, but for `/operator-session`, which has
[a mount of its own](../../../features/operator-session/api/operator-session-api/README.md). That includes
the generation of merge candidates.

A read needs `catalog.view`. A change needs `catalog.manage`, and so does a preview, which changes
nothing.

A change reads the whole stream of its record, decides on what the record is then, and appends one
event at the version it read (`command.rs`). It answers with the record as the change left it. The
read model follows later, when the workers have applied the event. `authored.rs` has what
Categories, display templates and reference data have in common, and `structure.rs` what Components
and Blueprints do. `item.rs` has the commands on a Catalog item. A reference to an item that is there
already appends nothing. What an edit, a removal or a publication of many items would do is decided
by [the runner that does it](../bulk-authoring-jobs-runner/README.md).

An item is published by the rules of that runner too (`publishing.rs`). What the item is shown as is
resolved the way
[the projection](../../../features/catalog-items/read-model/admin-catalog-item-runner/README.md) does
it. When what is stored differs from that, publishing first stores it again, unless the item or what
it is shown as changed in between.

A new key of a set or an expansion is looked for and written in one transaction (`keys.rs`). It has
[the lease](../../../features/reference-data/api/set-keys-native/README.md) that everyone takes who
creates such a record.

What a container holds is changed at the version its caller last saw. The change appends two events,
what was asked for and the lines as they were resolved (`lines.rs`), and then writes the rows of
those lines itself, with the statements of
[the projection](../../../features/product-contents/read-model/product-contents-runner/README.md).
Lines that say what the last ones about the same options said append nothing, and only write those
rows again. A command that stops between its events and its rows leaves the rows to the projection.
The answer names no written events in its headers, as the TypeScript route's does not.

Each decision about a name or a mapping is one such change. One that was already made appends nothing.
A request about many decides about one after the other, in the order they were named in, and what was
decided before one that is refused stays (`reviews.rs`). A mapping an operator proposes is known by the
set, the provider and the unit it is for. It is proposed, and with `autoAccept` accepted, in one change,
also where another mapping of that unit was decided about before. Proposing what is there already appends
nothing.

A set that was proposed because the Catalog had no record of it is accepted onto a record there is, or
onto a new one (`acceptance.rs`). A new record gets its id from the proposal, and its key is looked for
under the same lease. It is created, published and accepted in one transaction, so one that somebody
else decided about first leaves nothing behind. The TypeScript route does these one after the other.
Then what providers call the proposed set is carried over, unit by unit (`repointing.rs`): each mapping
is proposed for the record before the old one is retired. Asking again answers the same and finishes
what an earlier request did not. When someone else writes to one of the streams meanwhile, all of it is
looked at once more before the answer is 409 `conflict`.

A change of many records that is confirmed is a job for the workers (`queue.rs`). The job, its first
event and, where each item is a unit of work of its own, its units are stored in one transaction, which
also tells whoever listens on `durable_job_events`.
[The runner](../bulk-authoring-jobs-runner/README.md) or the TypeScript worker carries it out.

What providers said is read with two crates that have the statements and the shapes of the answers:
[one for observations and what they were joined to](../../../features/source-observations/read-model/source-observation-list-native/src/lib.rs),
and [one for the jobs about many of them](../../../features/source-observations/read-model/bulk-review-status-native/src/lib.rs).
`observations.rs` gives them a connection, the caller and the English texts.

What an operator decides about one merge candidate is one event of its stream too (`reviewing.rs`), and
a promotion only approves it: the workers apply it. A split appends one event to the candidate and
creates the other one, in one transaction. The review of many observations, or of what a set has, is a
job (`review_jobs.rs`) in the tables of
[the runner](../../../features/source-observations/api/bulk-review-jobs-runner/README.md) that carries
it out, stored with its first event and its units in one transaction. That runner reads streams and
counts units with the code of this crate.

An import is a job as well, and the sync of a set is one that has an import for each of its providers.
Both are read with [the crate that says how such a sync stands](../../../features/source-observations/read-model/sync-run-status-native/src/lib.rs)
(`imports.rs`). An import that was asked for another unit than the one it is linked to counts as failed
and is not told. What its operator does about an import (`import_changes.rs`) is one transaction that
holds the job: the job, the event that tells its followers, what the sync state of the set says of it
(`import_unit.rs`) and, for what the browser extension is asked for, the request.
[The runner](../../../features/source-observations/api/integration-jobs-runner/README.md) or the
TypeScript worker finds its claim gone and ends its turn.

How a provider is read is a profile version (`profile.rs`), a row and no stream. It is told with what it
lacks (`profile_rules.rs`) and with a fingerprint of each section an operator may edit
(`profile_sections.rs`). A command reads the versions of the provider, decides and writes in one
transaction, under the advisory lock the TypeScript store takes. With the version it writes the rows of
its sections and of what they lack.

A size, and which products have it, is a Product Measure Profile (`measures.rs`). A change of one appends
to its stream and writes the row every reader of a size uses, in one transaction under the advisory lock
the TypeScript command takes, so there is no projection to wait for. The answer says what the change does
to the active items (`measure_impact.rs`): which Products a Blueprint allows is worked out by
[the reaction that gives them their sizes](../../../features/product-measures/read-model/measure-resolution-runner/README.md).
What a request says is read in the words of the TypeScript schema (`measure_sent.rs`). The workers'
`catalog.product-measure-sweep` job publishes a new size.

Agents of who operates the platform read some of it at `/mcp` too. `agents.rs` offers 24 tools, after the `mcp.ts`
of each feature. Each asks what its route asks and reads the same. A few tell it in another way: a Category
with how many items are in it, a set without the languages there are to choose from, an observation with `syncRunId`
besides, and the jobs about a set in one list, those under way before those that failed. What is not there is refused
in the words of the tool. Whether somebody operates the platform the host asks of Identity before each call
([What agents find](../../../../../deployables/platform-api/native/README.md#what-agents-find)).

They change single Categories, Blueprints, Reference Records and items the same way, with 35 tools in
`agents/changes.rs`. Each ends in the command of its route, which asks of the relationships of a Reference Record what
[the routes ask](#what-it-refuses-and-what-it-keeps) (2). Arguments that do not fit are refused before that, in the
words and the order of its `mcp.ts`. The refusal to publish an item says what the item lacks. The host keeps the keys of
these calls ([What agents find](../../../../../deployables/platform-api/native/README.md#what-agents-find), 7). A text that holds the
character NUL, which PostgreSQL cannot store, is refused, while the TypeScript API answers that something failed.

Ten more tools in `agents/many.rs` publish, end or edit many items at once, or publish or end many Blueprints or
Categories. A preview stores nothing. What an agent confirms becomes the job that the route adds, and `catalog.get-authoring-job`
tells how far it is. A filter of Blueprints or Categories is refused where it matches more than 10,500, and the refusal
asks for a narrower one or for ids.

Thirteen more in `agents/upkeep.rs` change what a shipped item measures and what a product holds, pause a provider's
refresh and let it go on, propose and review which set of a provider is which, and stop or repeat work on many sets or
merge candidates. A mapping is refused by its code, as its route names it.

The tool that takes references from an item belongs to [the routes of promotions](../catalog-promotions-api/README.md).
What asks a provider or plans its work is in
[the crate of the providers](../catalog-providers-api/README.md#what-agents-take-from-it): a refresh that is run now, sets made
from proposals, and a batch of sets that is previewed or confirmed.

## Database access

The host reads `DATABASE_URL_CATALOG` and `DATABASE_URL_MARKETPLACE`, besides what every context needs.
The login of the first needs:

1. `SELECT` on `catalog_dimensions`, `catalog_dimension_options`, `catalog_fields`,
   `catalog_components`, `catalog_admin_component_detail_pages`, `catalog_blueprints`,
   `catalog_admin_blueprint_detail_pages`, `catalog_categories`,
   `catalog_admin_category_list_pages`, `catalog_admin_category_detail_pages`,
   `catalog_display_templates`, `catalog_reference_types`, `catalog_reference_records`, `catalog_items`, `catalog_item_gtins`,
   `catalog_admin_catalog_item_list_pages`, `catalog_admin_catalog_item_detail_pages`,
   `catalog_external_product_references`, `catalog_external_catalog_item_references`,
   `catalog_item_aliases`, `catalog_reference_record_aliases`, `catalog_product_content_types`,
   `catalog_product_content_inclusion_policies`,
   `catalog_scope_records`, `catalog_source_observation_alias_candidates`,
   `catalog_merge_candidates`, `catalog_merge_candidate_observations`,
   `catalog_source_observations`, `catalog_provider_scope_mappings`,
   `catalog_provider_scope_observations`,
   `catalog_source_observation_integration_scope_summaries`, `event_projection_blocked_streams`,
   `event_projection_group_generations`, `event_projection_poison_events`,
   `event_projection_recovery_markers` and `event_subscription_checkpoints`.
2. `SELECT, INSERT` on `catalog_authoring_bulk_jobs`, `catalog_authoring_bulk_job_events`,
   `catalog_authoring_bulk_work_units`, `catalog_source_observation_bulk_review_job_events`,
   `catalog_source_observation_bulk_review_work_units` and
   `catalog_source_observation_integration_job_events`, and `SELECT, INSERT, UPDATE` on
   `catalog_source_observation_bulk_review_jobs`.
3. `SELECT, UPDATE` on `catalog_item_display_identities`, `catalog_scope_record_proposals`,
   `catalog_source_observation_integration_durable_jobs`, `catalog_sealed_request_parts`,
   `catalog_scope_sync_batches` and `catalog_scope_sync_batch_units`, and
   `SELECT, INSERT, UPDATE` on `catalog_provider_refresh_schedule`,
   `catalog_provider_integration_profile_versions`, `catalog_product_measure_profiles`,
   `catalog_set_name_requests` and `catalog_scope_sync_state`.
4. `SELECT, INSERT, DELETE` on `catalog_provider_profile_version_sections` and
   `catalog_provider_profile_version_section_diagnostics`, and `SELECT, INSERT, UPDATE, DELETE` on
   `catalog_resolved_product_contents` and `catalog_sync_fanout_leases`.
5. `SELECT, INSERT, UPDATE` on `event_store_streams`.
6. `SELECT, INSERT` on `event_store_events`, and `USAGE` on `event_store_events_global_position_seq`.
7. `SELECT, INSERT, UPDATE` on `event_owner_stream_invalidations`, and `SELECT, UPDATE` on
   `event_owner_stream_reservations`.
8. For the host's command `seed` alone: `SELECT, INSERT, UPDATE` on `catalog_item_display_identity_recompute_work`,
   `catalog_product_content_types` and `catalog_product_content_inclusion_policies`.

The login of the second needs `SELECT` on `event_configuration_store_identity`, and `SELECT, UPDATE` on
`event_request_terminals`.

## What it refuses and what it keeps

1. What a rule of the Catalog does not allow is 400 `validation_failed`, with the reason. The path
   is looked at before the body, except for a `fieldId` and the key of a reference, and the shape of
   the body before the record. A record nobody created is 404 to a read and 400 to a change. The
   reads of `/product-contents` say of an item that is not there what they say of one that holds
   nothing.
2. In a body, `key`, `typeKey`, `code`, `valueType` and `titleTemplate` are text, `numericValue` is a
   number or null, and `behavior` says true or false for `filterable`, `searchable` and `sortable`.
   Each of `attributeKeys` is text, and each of `relationships` has a `relationshipType` and a
   `referenceId`. No text holds a NUL. Anything else is 400. `priority` is read as JavaScript reads a
   number, without its fraction: what is no number is 0, and one that does not fit 32 bits is 400.
   `attributeKeys`, `relationships` and `attributes` of another shape are empty, and a
   `subtitleTemplate` that is no text is none.
3. The rules of a Component or a Blueprint name a Field or a Dimension by its id, and `required` is
   true or false. A Dimension rule lists `allowedOptionIds`, which only a Component may leave out, and
   may say in `appliesWhen` which Options of other Dimensions it is for, each with its `dimensionId`
   and `optionIds`. `canonicalDimensionOrder` is a list of Dimension ids. `displayOrder` is a whole
   number of 32 bits, or null. Anything else is 400. Whether a named record is there is not checked.
4. A revision that leaves out `description` keeps a Component's, and empties that of any other kind.
   One that names no `displayOrder` or no `marketplaceFacts` keeps the Category's, and `{}` empties
   the latter. They are an object with nothing but `ebay`, which holds nothing but `gameName`, a text
   of 1 to 80 UTF-16 units once trimmed. A Category is not its own parent, and its parent is not
   below it. What each one is under is read from the streams, so two changes made at the same moment
   do not see each other and can still close a loop.
5. A Blueprint in use only takes `fields` that make a Field optional and change nothing else, and
   `dimensions` that allow more Options of its Dimensions and change nothing else. It is published
   once its order names each of its Dimensions and each allows an Option. One published before that
   was asked may have a list without Options. That list stays without.
6. When someone else changed the record first, the change is 409 `conflict` and nothing is written.
   A revision of an Option may say in `expected` what its caller read: `code`, `label`,
   `numericValue` and `appliesWhen`. If the Option says anything else by now, that is 409 `conflict`
   too. The order of clauses and of ids does not count, and no number is the same as null.
7. A name needs an English text. A language is written as a BCP 47 tag, in ASCII letters. One that
   is none is refused, unless its text is blank: then it is left out like any blank text.
8. A display template that is published, or revised while it is in use, may only name Fields,
   reference types, their attributes and relationships that are active in the read model. One that is
   not in use may name anything.
9. A list has 1 to 500 rows, 50 unless asked, and starts at row 10,000 at most. A number out of
   range is held within it. 0, an endless number and what is no number are as if nobody had asked.
10. A database that fails, a row that cannot be read, and a stream whose events are unknown here, hold
    a rule of another shape or do not follow each other are 500. An append whose outcome is unknown is
    500 too.
11. A read that names the writes it must see waits for every projection in `routes.rs`. When it waited
    in vain, the 503 names those that are behind, in the order the workers run them. The reads of
    `/product-contents/containers/{id}` and `/contained/{id}` wait for the lines alone, and the list
    of items for the projections of items and Blueprints. The read of one item waits for those of items,
    Fields, display templates and aliases.
12. A line of a container names a content type that is in use, and may name an item, one of its
    products by `containedSelectedOptions`, an inclusion policy that is in use, a `quantity` and a
    `provenance`. A quantity is read as JavaScript reads a number. It is a whole number from 1 that
    fits 32 bits, or null for one nobody knows. `provenance` of another shape is empty. No line is
    there twice, and a container with its chosen options does not hold itself, at any depth. Anything
    else is 400.
13. Chosen options are a list, or the text of one, and have to be one product of the item's Blueprint.
    Without `containerSelectedOptions`, or with anything that is no list, the lines are about every
    product of the container. The ids of its Dimensions are printable ASCII. A text that is JSON but
    holds a value that cannot be kept, such as a number without end, is 400.
14. `expectedVersion` is a whole number from 0. When the container's stream is at another version, the
    change is 409 `conflict`, whatever its lines say. What cannot be read is 400 before that: a
    `containedCatalogItemId` that is an id of another kind, a Dimension that
    `containerSelectedOptions` names twice, chosen options that cannot be kept.
15. A draft item takes a Blueprint or is removed, and a draft or an item in use is archived. One that
    is archived or removed takes no change. An item in use keeps a value that its Blueprint requires, and
    `requiredFieldIds` has to be there to clear another.
16. An item has an English `title`. That one, `subtitle` and `description` are text, or a
    `defaultLocale` with `values`, a text for each locale. A `subtitle` that is false or 0 is none. `languageCode` is text,
    `tags` and `imageUrls` are lists of texts, and a field takes any `value` that is JSON. Anything
    else is 400. A revision keeps the language and the description it leaves out, and drops the
    subtitle. A fallback picture has a `url` and an `alt`, both text. Its `usage` is `permanent`
    unless it says `loading-only`, and a size without a picture is left out.
17. The provider and the key of a reference are kept in small letters. Each of `selectedOptions` has a
    `dimensionId` and an `optionId`, one for a Dimension. A new reference whose provider and key, joined
    by a colon, read like those of another one is 400, and the answer names that one.
18. A barcode has 8, 12, 13 or 14 digits, of which the last follows from the others. What else is in it
    is left out, and it is kept as 14 digits. No other is linked, and a lookup of one finds nothing.
19. A draft is published with a Blueprint in use, a value for each Field that one requires, and what it
    is shown as resolved from what it is now. Otherwise it is 409, and `error.code` says why:
    `publication-precondition` with `missingFieldIds`, whose names the message lists, or `display-identity-degraded`, `-outdated` or
    `-unavailable` with `missingTokens`. An item that is no draft is 400. One whose title is still its
    own ID takes the title and subtitle it was resolved to: `display-identity-resolved` is appended
    just before `published`, in one step.
20. `expectedVersion` of a publication is a whole number from 0, `any` or `no_stream`, and may be left
    out. Anything else is 400, and so is a body that is null. Another version is 409 `conflict`.
21. The read of an item and the preview of a publication say what stands in the way of it. What it is
    shown as is `unavailable` when it cannot be worked out, and the rest is answered all the same. The
    preview reads the items and what is stored of how they are shown together, so without either it is
    500. For a draft the read also has `precondition`: null, or the `code` of what publishing would
    refuse first and the `missing_fields` with their names.
22. A draft Category, Blueprint or item is archived unless something published uses it (`uses.rs`).
    The refusal names up to three of those. It reads what the projections have applied, so one that was
    published a moment ago may be missed. A change of many leaves drafts as they are.
23. A list of Categories, Blueprints or items leaves out the archived ones, unless `status` asks for
    them.
24. A `set` or an `expansion` has a page whose address is made from its key. One that is created, or
    revised to another address, is 400 when any other record of the two types has that address, also
    one no read model shows yet. The answer names that record, before anything else that is wrong
    with the change. A record that keeps its address is not looked at. A change that waits 5 seconds
    for other sets to be created, or 20 for what is being appended just then, is 400 too, and writes
    nothing. The TypeScript API waits for the second as long as it takes.
25. A `release-date` among the attributes a change of a reference record brings is a day that exists,
    from the year 1000 on, as `2024-01-26` or `2024/01/26`, or a time of such a day in ISO 8601.
    Anything else is 400. That is told once the shape of the body and the address of 24 are fine, and
    before anything else. A blank one and one that is no text are kept as they are. What a record
    already has is not looked at.
26. A list of sets has 1 to 200 rows, 50 unless asked, and starts at row 10,000 at most. Its numbers are
    read as far as they are digits, so `7rows` is 7. A `productDomain`, `scopeKind` or `status` that
    there is none of is as if nobody had asked. A set says `stale` when it did not change for more than
    14 days.
27. The journey of a set counts its cards without those that were superseded and the one that is the set
    itself. A set in more than one language also has its names in each, from the 200 newest there are.
    When those cannot be read, `languageEditionReviewFailed` is true, the rest is answered all the
    same, and the host logs a warning with the ids and the reason.
28. The review of other names has the 200 newest, and 1,000 at most. What was decided about a name takes
    the place of what it was taken in with. A `targetKind` holds the review only together with a
    `targetId`. A name whose source no policy is known for makes the whole answer 500.
29. The inbox of mappings has the 1,000 oldest unless asked, and shows each under the set it is proposed
    for. What providers offer and the sets proposed from it have 500 rows, and 2,000 at most. A
    `limit` or `offset` that is no whole number above 0 is as if nobody had asked, and one past 63 bits
    is held within them, where the TypeScript API answers 500. A search looks for its first eight words,
    in the name or the code of a set. Of a set, `mappings` has those of a provider in every status, by unit
    and then id, and `unitsWithoutMapping` the units the set needs of it that none of them names.
30. A job is told only to the user who queued it, in the account it was queued in. To anyone else it is
    404. `active` looks through the 50 oldest jobs that have not ended, whosever they are, and has the
    caller's. A job has its result once it ended. Its events are a
    [stream](../../../../../deployables/platform-api/native/README.md#streams), which stays with the TypeScript
    API unless the host is told where streams are counted (`PLATFORM_CONTROL_DATABASE_URL`).
31. A day without a time, such as the release date of a set, is told as the midnight it begins with, in
    UTC. The TypeScript API uses the time zone of its host, which is UTC where it runs.
32. A decision is to `accept`, `reject` or `revoke`, and only the first needs no `reason`. What it is
    about has to be proposed. An accepted one is revoked, and one that waits, was rejected or was
    revoked is accepted. A name can be rejected at any time, a mapping only while it waits.
33. `aliasHashes` is a text with commas, and nothing is decided unless it is known what each name is of.
    `eligibleOnly` accepts only those that need no review, and `skipped` lists the others.
    `mappingIds` is a list, of which only texts count. With `waitingOnly`, `true` or `false`, an
    acceptance leaves a mapping that was rejected or revoked as it is, and tells its status and version.
34. A mapping has at least one of `productLineId`, `seriesId`, `setId` and `setName`, or the
    disposition `no-equivalent` with its reason and none of those. A `confidence` there is none of
    is `manual`. Whether the set is there is not checked, but one that is only proposed is refused.
    `autoAccept` is `true`, `false` or null. Where a mapping is in use, another one takes its place only
    with `autoAccept`. A product line that is not sent, and the language, stay those the unit had. Where a
    mapping has both `setId` and `setName`, one of the two that is the same does not do for both. The
    answer says whether anything `changed`, whether a mapping was `replaced`, and then how many items that
    came from the set have an id of the provider, which stay as they are.
35. Where these three routes take a text, a number or a list is read as JavaScript writes it. A body
    that is null, and a value JavaScript cannot write as text, are 400. The TypeScript API does so for
    decisions about mappings, and answers 500 for names and for a proposal.
36. An acceptance says either `bind` with a `scopeRecordId`, or `create` with any of
    `parentScopeRecordId`, `releaseDate` as `2024-01-26` and `officialSetCode`. Anything else is 400,
    and so is a value of `create` that is there and is no text. A refusal has its own `error.code`, and
    `error.details` with what it is about. A proposal that was rejected, or accepted onto another record,
    is 409.
37. A proposal is bound to a draft or an active record of its game and kind that has its languages. A
    record without languages has all of them, but for Pokemon only English. Any other record is 422.
38. Only a series, and the kind of set a game has, can be created. `releaseDate` and `officialSetCode`
    only say what the proposal does not, and a set needs both and a language. The parent is an active
    product line or series of the game, or its product line when none is named.
39. A new record is 409 when a record of the game and kind may be the same one: when one of its ids, its
    key or its code is the code or a provider's id of the proposal, or when both are English and have one
    name. Records that no read model shows yet count too. The answer lists them.
40. The key of a new record is its code, or its name, with its languages. When a set of another game has
    that key, the game is put before it. A key that is taken all the same, or has no letter, is 409.
    While others create sets for 5 seconds, a creation is 409 too, and writes nothing.
41. What an earlier request left of the new record is used if it is what this one would write. Otherwise
    it is 409.
42. The answer lists the mappings that were carried over, those the record already had one for, and those
    that were decided about before and stay where they are. When several sets of a provider were seen for
    one proposal, the one with its name counts. A mapping that cannot be carried over is 400, and the
    acceptance stays.
43. A list of observations has 1 to 500 rows, 50 unless asked, and starts at row 10,000 at most, the
    newest first. `source` stands for `provider`, and `setId` for `expansionId`, where that one is
    left out. A set is found by its id or its name, for `tcgdex` in small or capital letters alike.
    `status=eligible` is what was observed or has changed. A search looks for whole words.
44. What a provider sent is told without what is secret or a price, by the names of its members
    (`<redacted>`). `picture_url` is the first picture at an address known for the provider, or null.
45. The evidence of an observation says whether the caller can promote it. That needs `catalog.manage`.
    What was promoted or rejected cannot be, nor what is linked to an item already. Kinds of contents
    have their English name, or that of their default language, or else their key. When the names cannot
    be read, their ids are told.
46. What sayings were joined to is listed like 43, but `limit` and `offset` are read as far as they are
    digits, and a search looks for a part of a text, in small or capital letters.
47. A job about many of these is told as in 30. `active` looks through the 50 oldest that have not
    ended. With a `scopeRecordId`, a `kind`, a `status` or a `cursor` it lists the caller's jobs
    about joined sayings instead, 50 at a time. `status` can only be `completed`, and only that list has
    a `cursor`. Anything else is 400 `invalid_filter` or `invalid_cursor`. The list of failed ones needs
    a `scopeRecordId`.
48. A job that an operator cancelled has the status `cancelled`, and `cancellation` says how many were
    `done` and how many were `left`. A job whose result does not add up is 500.
49. The outcome of a promotion is read from the last event of its job. Until that says how the job ended,
    the answer is 202 with a null `outcome`.
50. The evidence of an observation is 500 when it cannot be read as the Catalog stores one: without a
    `kind` or a `name`, with references that are no list or that lack a provider or a key, or with
    contents that do not add up. So is a job whose payload is no object. The TypeScript API answers some
    of these without what is missing, or with it left out of a text.
51. A confirmed change of many is 202 with the job, once it is stored. Its records are those that are
    named, or those a list holds just then, each once. It needs at least one. A record that is not there,
    or cannot be changed so, is for the job to tell, and so are an action there is none of and an edit
    without its id or its tags. Only an edit whose `action` is unknown is 400.
52. Confirming the same again queues it again. When the answer is 500 because the outcome of storing the
    job is unknown, `active` tells whether there is one.
53. Publishing names its items in `itemIds`, and only texts count. Without one it is 400, and so is a
    body for it that is no JSON. An `action` that JavaScript cannot write as text, a text with the
    character NUL and a body that is null are 400 for every change of many. The TypeScript API answers 500.
54. When providers are read is a policy in the code. Each answer about it first stores that policy, and
    keeps what an operator paused and when a provider was read. A pause may have a `reason`, which is
    none unless it is a text with something in it. A key is looked for without the blanks around it and
    in small letters, and one the Catalog does not know is 404 `provider_refresh_schedule_not_found`.
    A key or a pause's body with the character NUL is 400. Storing the policy locks every provider's
    row. If PostgreSQL ends it because a run is claiming several of them just then, the answer is 500,
    nothing is stored, and asking again is safe.
55. Only an observation that is observed can be rejected, and it needs a `reason`. A decision about a
    merge candidate needs one too. One that was promoted or ignored cannot be decided about again.
56. A promotion, a split and an update say in `expectedVersion` which version of the candidate their
    caller saw. On any other version, or when someone else decides just then, they are 409
    `stale_merge_candidate`. To ignore or to defer needs none.
57. A promotion needs a resolution in `conflictResolutions` for each conflict that blocks, and a
    candidate that is not stale. Each resolution names its conflict, its reason and its observations.
    Anything else is 400.
58. An update changes what its `edit` names and keeps the rest. Of the facts it corrects only those that
    are text, each with `manual` provenance. An edit with a member of the wrong shape is 400
    `edit_required`. A split leaves each side an observation and a reference of its own. Its new
    candidate gets its id from the observations it takes.
59. A review of many names its observations in `observationIds`, each counted once, or else has a `scope`
    that narrows them down. With neither it is 400 `selection_required`. A scope finds what is observed or
    has changed, unless its `status` asks for one of them or for what was promoted. Any other `status`
    finds nothing, and the job is empty. A rejection needs a reason.
60. A review of a set's candidates takes all that can still need it just then. Its `kind` is
    `merge-candidate-promote` or `merge-candidate-defer`. Whether a candidate can take it is for the job
    to tell. A promotion is 409 `set_import_running` while the set is being imported: while it waits in a
    batch that is queued or running, or while a provider's import for it is open, one that another sync
    started and its own only joined included. What the sync says of itself does not count.
61. A cancelled job begins no other candidate, and the one in progress is finished. Cancelling it again
    counts what ended since. A job that already ended is 409 `bulk_job_already_ended`, and one of another
    user, or about observations, is 404.
62. A body that is null, a decision about a candidate nobody created, a resolution of the wrong shape and
    a text with the character NUL are 400 for these routes too. So are an update of a candidate without a
    member, as one is that another replaced, and a split whose new candidate exists already. The
    TypeScript API answers 500 to most of them.
63. The host leaves the four routes that queue a review of many (`/bulk-defer/jobs`, `/bulk-reject`,
    `/bulk-reject/jobs` and `/merge-candidate-bulk-jobs`) to the TypeScript API unless
    `CATALOG_PROVIDER_SEND_WINDOW_ENABLED` is `false` or unset. That API binds such a job to the window in
    which its workers may ask the providers, and this crate does not. A host that answers Catalog has to
    be given the setting.
64. A profile version is found by the provider, without the blanks around it and in small letters, and the
    version, without the blanks around it. When several profiles of the provider have that version, the
    query says which one is meant in `profileKey` or `ingestionUnitKey` (or `unitKey`); without them it
    is 409 `profile_version_ambiguous`. A version nobody made is 404 `profile_version_not_found`.
65. A rollback, a retirement and a deprecation have to be confirmed: `lifecycleConfirmation` is
    `confirm:provider-profile.{action}:{providerKey}:{profileVersion}`, as the address writes the last
    two. Anything else is 400. While an import, a reapply or a promotion of many is queued or running for the
    provider, or for one it does not name, each of them is 409 `profile_lifecycle_job_conflict`, whoever
    queued it. `blockingJobCount` counts them all, and `blockingJobs` names up to ten of the caller's own.
    Rejecting and deferring many hold nothing up.
66. A copy is a draft, or a version for tests when `lifecycle` is `test`. It replaces a draft or a version
    for tests of the same name, and any other one makes it 409 `profile_version_immutable`. It is made by
    the caller at the time of the copy.
67. A rollback makes the version the active one of its unit and deprecates the one that was. It needs a
    version that lacks nothing. A version that is active, or that observations were read with, cannot be
    retired. Each of these is 400 `validation_failed` with the reason, as is a copy whose profile names
    another provider.
68. The TypeScript API answers 500 to what rule 67 refuses, to a rollback or a deprecation of a missing
    version, and to a name with the character NUL or one that cannot be read as text.
69. A stored version with a unit that cannot be read, or in which a member the rules read is of the wrong
    kind or, as the key of a dimension, is missing, is 500. The TypeScript API tells some of these. A
    command that would leave such a version stores nothing.
70. Every version is told whole in the list. When all of them need more memory than the host gives one
    answer, it leaves the list to the TypeScript API. By an estimate that is at about 1.2 MB of stored JSON.
    A command reads all versions of its provider and is left to TypeScript at the same size of those.
    The history of an observation to reject, and of a container whose contents are to be authored, is read
    500 events at a time, and only what the answer needs of it is kept. So it may be of any length. A
    container's page is left to the TypeScript API when 500 events in a row hold more than about 6 MB.
71. A Product Measure Profile keeps its id and its key. It names a Blueprint, a Category, a Field value or
    an Option, and matches the Products that have everything it names. A new size, weight, flag or way of
    stacking needs `confidence` with it, and counts up the version that Orders and Listings name.
72. What a change names for the first time has to be there and not be archived. Another profile's key, also
    that of an archived one, is refused.
73. Of the profiles that match a Product, the one with the lowest `precedence`, then `key`, gives its size.
    A change that moves items between two profiles is 400 with both, unless `acceptedProfileIds` names the
    other one. A preview tells the same moves and stores nothing.
74. A profile is compared by its values. Creating it again as it is, or revising it to what it already
    says, stores no event and answers with the profile as it is.
75. The body of these routes may be something else than JSON, which then says nothing. An archived profile
    cannot be revised or created again, and archiving it again changes nothing.
76. An import and the sync of a set are told as in 30. `active` has the caller's 50 oldest imports that
    have not ended, and says in `completeness` whether there are more. An import whose worker is lost is
    told as `stale` in `operatorStatus`, and a sync tells nothing of an import someone else asked for.
    One that is stored in another shape than the Catalog writes is 500.
77. Cancelling, repeating and resuming answer 202 with the import. One that already is what is asked for
    is told as it is, so sending the same again changes nothing more. An import of another caller, or none,
    is 404. A reapplication, a sync, and an import from TCGplayer that no browser does, are 409
    `unsupported_action`, though such an import can still be cancelled. What has ended cannot be
    cancelled, what ended without a failure cannot be repeated, and only what has not ended can be
    resumed: 409 `unsupported_state`. An import from Scrydex that would have to wait for a worker again is
    409 `credit_limit_required`: its requests cost credits, and only a batch has a limit of them. The body is
    not read.
78. A repeated import keeps the outcomes that did not fail. One whose worker is lost goes on where it was,
    whether it is repeated or resumed.
79. What the browser extension is asked for has a request beside its job. Cancelling closes the request,
    and an answer that comes later is refused. Repeating makes a new one, unless the same is being asked
    for another job: 409 `unsupported_state`.
80. An item of the attention queue is put aside for good, until a time, or taken back. An item that is
    already as asked stores no event and answers with its version. `itemKey` can be any text, and no one
    looks whether such an item waits.
81. `deferredUntil` is a time in ISO 8601. The seconds may be left out, the zone too, which is UTC then,
    or all but the day. Without one, `deferHours` counts from now. A time written in another way is 400
    `attention_queue_defer_time_required`, where TypeScript reads some of them, and so is one after the
    year 9999.
82. A batch of sets that are imported together is told to the user who started it, for the account it was
    started for, with how far each set is. Another one is 404. `circuitOpenProviders` names the providers
    that failed for as many of its sets as its budget allows. A set that was not imported for want of a
    provider's credits does not count.
83. Cancelling a batch first cancels the imports of its sets that are under way, each as in 77, and then
    the sets that have not ended and the batch, in one transaction, and after that what the batch still
    imports from Scrydex. An import that cannot be cancelled does not keep the batch from it. Resuming queues
    the sets that were cancelled, and a retry queues one that failed or was cancelled. A batch or a set that
    is in another state is told as it is. The body is not read.

    A set is imported from Scrydex by one batch at a time. While another one that holds the same unit of a
    set has not ended, or an import it started has not, resuming and trying the set again are 409
    `scope_sync_batch_overlap` with its `batchId`, whoever started it, and nothing changes. Each of the
    three takes the lock of the credits (`catalog-count:<account>`, as the workers do), the batch and its
    sets, in this order. The account is that of `DEPLOYMENT_ENVIRONMENT`, or else of `NODE_ENV`.
84. Planning, confirming and counting stay with TypeScript. `counts` is the id of no batch, so it is 404
    here.
85. What providers have of a set is told by provider. One it is to be read from is there even when nothing
    of it was ever proposed: one whose active profile imports sayings, promotes them to items and serves
    the set's game and kind, unless an operator said for that unit that the provider has no such set. A
    provider is as far as its accepted name for the set, or else as its first name. What it was read and
    published of is counted by the cards that wait for the set, or by what was imported under its accepted
    names where that is more. Only the versions that are active are read. Another set is 404.
86. A price may have been decided on what an item is in. Before an item is put into a category or taken out
    of one, the requests that rest on it are ended, and what is stored closes it to them in the same
    transaction. When nobody can say the end of such a request, the change is 409 `conflict` and nothing
    is stored but that no other request may rest on it until a change is made.
87. A profile version is edited one part at a time, by the fields of that part's form. A field that is
    left out or blank keeps what is stored, but for a box, which a form leaves out when it is not ticked,
    and the repository and the commit of a source, which a blank takes away. A field of another part, one
    that is no text and another value for one that is fixed are 400 `invalid_profile_section_command`, as
    is a part that would write how records are read for a version that reads none.
88. `If-Match` has to name the part as it was read, by its entry in `sectionFingerprints`. Without one it
    is 428 `profile_section_fingerprint_required`. When the part has changed since, it is 409
    `profile_section_changed`. Changes of other parts do not count and are kept: the version is read and
    written while nobody else can change it. Jobs under way hold an edit up as in 65, and only a draft or
    a version for tests can be edited, as in 66.
89. Evidence for a change of how records are read is stamped with who gave it, when, and what tells apart
    how the active version and this one read theirs. A field named as something every JavaScript object
    has, such as `constructor`, is refused in other words than the TypeScript API's.
90. What an activation, a rollback, a deprecation or a retirement of a version would touch is counted from
    the observations that name it, and what a new reading would touch from the provider's observations that
    its scope lets through. Each lists the first of what it counts. Jobs under way are counted as in 65,
    and a new reading names up to ten of the caller's own.
91. A version nobody stored is 404 `profile_version_not_found` in rule 90, and one that several profiles have
    is 409. A preview of a change can tell them apart with `profileKey` or the unit, a new reading cannot.
    For a new reading the TypeScript API answers 500 to both.
92. A new reading is only of what was promoted. With another `status` in its scope nothing is eligible.
93. How far a set is says what each provider's last import left behind, and is empty for a set nobody asked
    for. Its scope needs a `reference` with a `kind` and a `scopeRecordId`, and a `productDomain`.
94. In rules 90 and 93 a body of `null` is one that names nothing, where the TypeScript API answers 500.
95. A file of the sets somebody holds is a form with that one file in it, whose header says nothing but its
    name, its field and its kind. Its rows are read by the columns `Product Line` and `Set Name`, each of
    which it has once, and an empty line is a row too. A file of another form, one that is no UTF-8 or no CSV
    and one of more than 100,000 rows are 400, with what is wrong with it. Nothing of a file is stored or
    logged.
96. The host leaves a body over 8 MiB to the TypeScript API, which takes files of up to 16 MiB, and so it does
    with a file that names more than 10,000 sets or has more than 2 MiB of their names. The three limits grow with
    the memory of the host.
97. A set of a file is looked for by its name among the English sets and expansions that were listed for its game,
    without regard to capitals and blanks. It is one of ours when exactly one of them has the name and exactly
    one of our sets was accepted for that. Every other is told with the reason why it is not.
98. How far the promotion of a set is says the open job that runs first, or else the one that was started last,
    whoever started it. `ahead` counts the open jobs that run before a queued one. Only to who started it is the
    job named, in `ownJobId`. A set that was never promoted has `null`. `newerCards` counts the set's promoted
    cards that need another promotion: an import changed a source record of theirs after the last finished
    promotion was queued, or that promotion failed for them. Without a finished one, a card counts when a record
    of it differs from the reviewed one. `importing` is whether an import of the set has to end before it can be
    promoted.

## Proof

`deployables/platform-api/__tests__/native-catalog-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer, then every row and event. It is run like the
one for
[Collections](../../../../collections/features/saved-lists/api/collections-api/README.md#proof), on a
cluster of its own.
