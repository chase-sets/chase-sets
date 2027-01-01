# Scope Sync Batches

A Scope Sync Batch lets a Catalog operator preview and execute Scope Sync across explicit Catalog Scope Record ids or a server-resolved matching scope. The browser submits selection intent; Catalog resolves the complete eligible set without paging through the admin list.

## Held-set entry

The admin Scope Sync Batches page accepts a TCGplayer Live Held-Set Export of at most 16 MiB and 100,000 logical rows. Catalog reads only the exact `Product Line` and `Set Name` columns, collapses case-insensitive whitespace-normalized pairs, and returns resolved and unresolved tables without retaining or logging the upload. Resolved Scope Record ids enter the unchanged explicit-id preview and confirmation flow. Unresolved pairs link to the unmapped-scope inbox for the resolved product domain; Catalog never auto-proposes a mapping from the upload.

Resolution is closed to five unresolved reasons:

- `product-line-unresolved`: the product-line label names zero or multiple configured TCGplayer single-card units.
- `set-unresolved`: the unit's discovery observations contain no exact normalized set or expansion label.
- `set-ambiguous`: several observations in that unit have the exact normalized label.
- `mapping-missing`: the unique observation external id has no Provider Scope Mapping.
- `mapping-not-accepted`: the observation does not resolve to exactly one accepted or auto-accepted mapping and Catalog Scope Record.

## Preview and confirmation

Matching-scope preview includes active Catalog Scope Records; an explicitly selected inactive record remains visible as a blocker. Only accepted or auto-accepted Provider Scope Mappings participate. Each record is passed through the same provider participation planner used by individual Scope Sync. The resulting evidence includes Scope Record and mapping versions, active profile/unit versions, rollout and credential readiness, provider transport blockers, provider-unit totals, and request or credit estimates.

Catalog hashes selection, budgets, scope and mapping versions, profile/unit versions, and the complete participation previews into a plan fingerprint. Confirmation repeats resolution and rejects a changed fingerprint. Missing Scrydex usage or credit evidence and a configured credited-provider request limit are independent fail-closed controls.

The preview counts the chosen sets that are already imported (`alreadyImportedScopes`): every provider unit the set selects is settled, so a sync would skip it. The count and the skip itself use the same rules. The request and credit estimates still include those sets, so an estimate is what importing all of them would use.

## Durable execution

One durable batch unit represents one Catalog Scope Record. A leased worker turn claims no more than the configured bounded number of units and delegates each to the existing Scope Sync Run. The batch stores only the Scope Run id and support-safe outcome; provider jobs, profiles, payload outcomes, retry behavior, and settled-unit freshness remain authoritative in the existing per-scope workflow.

Running units are reconciled from their Scope Sync Runs after restart. A failure marks only its scope unit failed. Cancel prevents new work and cancels active child imports when possible; resume requeues only cancelled work; per-unit retry requeues only the selected failed unit. Completed units are never reset by recovery commands. Cancelling a batch does not stop a bulk promotion or deferral of merge candidates; that is a separate job with its own cancel (`POST /source-observations/merge-candidate-bulk-jobs/:jobId/cancel`, the `catalog.cancel-merge-candidate-bulk-job` tool, or Cancel job on the scope's page).

Provider concurrency, provider request limits, and credited-provider request limits are configured independently. The worker admits a scope unit only when every provider involved has capacity. Repeated provider failures open the batch circuit at the configured threshold, leaving remaining queued work durable for operator recovery.

If confirmation finds a completed batch with the same account, operator, and plan fingerprint, it returns that settled batch as a fast no-op. Existing Scope Sync Run freshness policy remains the authority for provider-unit fast-forward.

A set that still has blocked merge candidates (`has-conflicts`) is the exception. Confirming it again starts a new batch, and its Scope Sync Run asks the free providers that Catalog calls itself again, even when they are settled. The candidates are then checked against the current matching rules, and one whose conflict no longer applies becomes ready. Promoted and rejected candidates keep their decision. Providers that spend credits, and requests the browser extension answers, are not repeated for this. A set without blocked candidates stays a no-op.

A provider unit that is skipped says so. The batch reports how many provider units each set has and how many of them were skipped (`providerUnitCount`, `skippedProviderUnitCount`), and its row on the page says when all or some of them were skipped.

## Credits when a set of a batch starts

Confirming a batch checks its credit limit once. A batch can start its sets much later, when a set has grown or the month's credits are used up. So before an import of Scrydex is queued, Catalog checks both limits again, from its own rows. The check asks Scrydex nothing.

- **The batch's limit** is the one its operator confirmed (`creditedProviderRequestLimits.scrydex`). Every import that the batch's sets asked for counts, whatever became of it, so a set that is tried again pays again.
- **The month's limit** is 50,000 credits or the account's allowance, whichever is less. What was used comes from the last complete usage read, however old it is, and from what Catalog has recorded since 30 minutes before it: counts, usage reads of captures, open quotes, the whole limit of every other open batch, and imports that had not ended by then.

An import costs the largest of what it is planned with now, what the operator confirmed and what it reported, for each of its attempts. An import whose cost is not known, or a month whose use is not known, is refused.

A refused import does not stop anything else. The set's other providers are still asked, and so are the batch's other sets. The set ends as failed, and its reason names the numbers, for example "This import takes 5 Scrydex requests. The batch may make 4 and has used 0." Retrying the set checks again. A refusal does not count towards the failures that open the batch's circuit, because the provider was not asked. An import that is already under way is joined without a check, because it costs nothing more. Starts of one batch take turns, so two workers can't both use what is left.

Three things take attempts off an import's count, and what those asked is known only from the next usage read: an operator's retry of the import job, a worker that stops and hands the import back, and a turn of an import of several sets that finished one. The limits are checked when an import is queued, not again for each attempt of it.

## Credits when syncing one set

A sync of one set (`POST /source-observations/catalog-sync-scope/runs`, the Sync form on the set's page) has no credit limit. It may skip a selected Scrydex unit that is already imported, but it never asks Scrydex. When a selected Scrydex unit would be asked, for the first time or again, the request is refused with 409 `credit_limit_required` before a run or job exists. A repeated request while the same sync is still under way returns that run.

A set's page and a batch find each other's imports, although the page names a language and, for most sets, a product form, and a batch may name neither. The latest attempt of a provider unit counts, and it is skipped only when it would send the provider the same request. So after a batch has imported a set, a sync on the set's page skips its Scrydex units.

On the set's page, a Scrydex unit that a sync would be refused for starts unchecked, with the reason beside its box, so Start as the page shows it works. When the page cannot tell, it leaves every Scrydex unit unchecked. A set with no other unit to sync has nothing to start there. The page offers the batch preview for that set instead, where the credit limit applies. There is no agent tool that syncs one set; agents use the batch tools.

This does not cover an import of a single provider unit (`POST /source-observations/integration-jobs`), which starts one provider job and has no credit limit.

## Importing a set again

An operator can choose to import sets again. The choice is `importAgain: true` on the batch preview and confirm requests (`POST /scope-sync-batches/preview` and `POST /scope-sync-batches/confirm`), on the `catalog.preview-scope-sync-batch` and `catalog.confirm-scope-sync-batch` tools, and on `POST /source-observations/catalog-sync-scope/runs` for one set. On the admin pages it is the "Import again what is already imported" checkbox. It needs the same permission as any other sync. Left out or `false`, nothing changes: a set that is already imported calls no provider.

- The choice is part of the plan fingerprint, so a preview without it cannot confirm a batch with it.
- In a batch, every provider the set selects is asked again, including Scrydex. Scrydex requests spend credits, so the batch's credit limit and credit evidence apply as they do for a batch's first import.
- A sync of one set refuses to import a Scrydex unit again. See "Credits when syncing one set".
- The import runs as a Scope Sync Run, so merge candidates are built from what the providers answer. A card that is new since the last import gets a candidate. A candidate that was promoted or rejected keeps its decision, and the Catalog Item it made is not created again or changed.
- A set is promoted again after its import. While an import of it is queued or running, **Promote all ready** is refused with the set's name (`set_import_running`), because the promotion would pass cards the import has yet to change. Other sets are not held up, and an import that completed, failed or was cancelled no longer counts. A set that waits in a batch counts as queued, also behind a stopped provider: retry or cancel the batch then. An import that starts after the promotion was taken is not stopped; the set's page then counts the cards it changed as cards to promote again.
- One confirmed preview starts at most one batch. The confirm request names its preview with `previewedAt`, the preview's `resolvedAt`, which is required with `importAgain`. Repeating the confirm returns the batch it started, also when both arrive at the same moment or the batch has finished. A batch of the same plan that was still under way when the preview was made answers it too. This is so whatever became of the batch, also when it failed or was cancelled: retry or resume it, or preview again after it has ended to start a new import.
- This holds for each operator. A batch is readable only by the operator who confirmed it, so two operators who each confirm their own preview start two batches.
- A sync of one set takes `previewedAt` as well: the time the operator read the set. Provider units imported since then are skipped, so a repeated request does not ask those providers again.

Batch summaries expose ids, state, counts, profile/mapping versions, bounded samples, estimates, and redacted diagnostics. They do not expose provider payloads, URLs, credentials, account identifiers, or paid-provider usage bodies.
