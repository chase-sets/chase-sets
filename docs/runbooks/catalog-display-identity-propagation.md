# Catalog Display Identity Propagation Runbook

Catalog owns resolved Catalog Item display identity. Display Templates are authoring policy; downstream contexts consume the item-level `catalog.catalog-item.display-identity-resolved` fact and must not consume `catalog.display-template.*` events.

## Source Of Truth

Use Catalog as the source of truth:

- `catalog_display_templates` stores authoring templates.
- `catalog_item_display_identities` stores the resolved item-level fact by `catalog_item_id` and `language_code`.
- `catalog_item_display_identity_recompute_work` stores pending bounded recomputation work.
- Catalog Item streams publish `catalog.catalog-item.display-identity-resolved` when the resolved title or subtitle differs from the last published one. A new hash with the same words, for example after an unrelated Field change, updates the stored row, is recorded as already published, and publishes nothing.

A resolved title can replace one an operator typed. The seeded single-card templates build the title from Fields (card name and card number), so once this job publishes a single card, a title typed by hand no longer shows to buyers. It stays stored on the item. To change what buyers see, change the Field. A typed title still shows where a required Field is missing, and for sealed products, whose seeded templates use the item's own title.

Resolved display identity never changes `catalog_item_id`, `product_id`, selected Options, product-resolution validity, or provider references.

## Scheduled Job

The platform worker job `catalog.display-identity-recompute` processes the queue. It is **off by default**. While it is off, work is queued but nothing resolves or publishes it, so buyers keep seeing the title each item was imported with.

- Switch: `CATALOG_DISPLAY_IDENTITY_RECOMPUTE_ENABLED` on the platform worker. It is read at startup. The interval is fixed in code.
- Pass: every 60 seconds, at most 50 items. A pass stops taking new items after 5 seconds and finishes the one in hand. That is at most 3,000 items an hour, and fewer when items are slow.
- Projection guard: before each pass the job checks that `catalog-item-projection` is current, because it publishes what that projection's rows say. While the projection is behind, replaying, blocked on an item, waiting for a rebuild, or not mounted in the worker, the pass does nothing, logs `Catalog display identity recompute skipped: the catalog item projection is not current.` with its state, and is not a failure. One blocked item holds the whole job until it is repaired.
- Settle delay: a queued item waits 2 minutes, so an import can finish writing it. Each new change restarts the wait, up to 15 minutes after the item was first queued. Items that are due longest go first.
- Claim: a worker claims each item just before processing it, with a conditional update, so two workers never hold the same claim.
- Recovery: an item left `running` for 15 minutes belongs to a worker that stopped. The next pass claims it again. A late worker cannot close a newer claim.
- Failure: a failed item goes back to `pending` with its error. The retry delay starts at one minute and doubles up to 256 minutes, with no limit on attempts. A new change to the item clears the error and the delay. The pass still handles its other items. It then reports an error, so the worker logs it, but only for an item that failed for the first time or with a different error. Repeats of the same error show in `pendingWithError` and in the pass result.

### Turn It On

Turning it on publishes everything already queued, not only new changes. Titles and subtitles change for buyers and sellers, public item addresses change (old ones redirect), and Discovery, Google Shopping, Marketplace, Inventory, Pricing and Collections all process the new facts.

An item with no earlier resolved fact is always published, even when its words match the imported ones. The first run therefore publishes almost every item, at up to 3,000 an hour, so it can take days on a large catalog. **Tell Architecture before turning it on in any environment**, and agree on the time.

Checkout does not take the resolved fact. Its catalog copy takes the title from the item's creation and later metadata changes, so the cart keeps the imported title while other pages show the resolved one.

**Do not turn it on in production** until there is a recorded decision on the titles this sends to Google Shopping. Staging evidence does not replace that decision.

1. Start with staging, at a time without a catalog import. Items already queued for more than 15 minutes have used up their settle delay. Read the queue size first: `durableWorkflows` in the worker's `/internal/workers/status` has a `catalog.display-identity-recompute` entry, also while the job is off.
2. Set `CATALOG_DISPLAY_IDENTITY_RECOMPUTE_ENABLED: "true"` in `doksStagingWorkerEnvOverrides` in `scripts/render-platform-helm-values.mjs`, regenerate the values with `node ./scripts/render-platform-helm-values.mjs`, and release it through the normal reviewed path.
3. Find the log line `Catalog display identity recompute queue before the first pass.` It records the queue each worker process found when it started.
4. Follow `Catalog display identity recompute sweep completed.` Each line has the pass result and the queue health. `pending` should fall and `pendingWithError` should stay at zero. If passes keep being skipped, repair `catalog-item-projection` first.
5. Watch projection lag, checkout projections included, while the queue drains. If it grows and does not recover, turn the job off.
6. Complete the staging checks under Rollout Verification.

To stop, remove the setting or set it to `false` and release. Queued work stays queued. Facts already published are not undone.

## Health Checks

`getDisplayIdentityRecomputeHealth()` reports the queue. The same summary is in the worker's `/internal/workers/status` under `durableWorkflows` and in the job's log lines:

- `pending`: work waiting for a worker, including items in their settle or retry delay.
- `running`: work currently claimed, including claims a stopped worker left behind.
- `completed`: work completed.
- `pendingWithError`: pending work retrying after failure.
- `oldestPendingAt`: when the longest-waiting pending item was last queued or last failed. A failed attempt moves it forward, so read it together with `pendingWithError`.
- `latestFailureMessage`: most recent failure among items not yet completed, cut to 500 characters in the status and logs.

Completed work rows are retained only for short-term operational diagnosis. Use `purgeCompletedDisplayIdentityRecomputeWork()` after a successful rollout or repair window to delete completed rows older than the default retention cutoff. Pending, running, and failed rows must remain visible until operators resolve them.

Expected operator thresholds:

- Investigate if pending work grows for more than one deploy window.
- Investigate immediately if `pendingWithError` is non-zero after retry. The worker does not log an error again for the same failure.
- Stop rollout if changed identities publish but downstream projection lag does not recover.

Metric/log labels must stay bounded. Do not label by item ID, template key, rendered title, or raw template text.

## Backfill Or Repair

1. Confirm the Display Template row has the expected status, target, priority, title template, subtitle template, and required field keys.
2. Confirm the affected Catalog Item has the expected blueprint, categories, field values, and reference records.
3. Enqueue all affected items, or all Catalog Items for a broad repair, with reason `manual-backfill` or `repair`.
4. Let the scheduled job drain the queue: wait until `pending` and `running` are zero. If the job is off in that environment, the work stays queued.
5. Confirm `catalog_item_display_identities` has the expected title, subtitle, template key, hash, resolver version, and resolved timestamp.
6. Confirm a new `catalog.catalog-item.display-identity-resolved` fact exists only when the title or subtitle changed.
7. Confirm downstream projections have consumed the fact.
8. After verification, purge completed recompute work beyond the retention cutoff so health summaries do not accumulate stale completed work forever.

Downstream repair checks:

- Discovery: verify search source row, derived search item, item detail row, slug redirect/canonical behavior.
- Google Shopping: verify feed row source title/subtitle and feed export freshness.
- Marketplace: verify catalog item projection, listing/offer labels, and publication snapshots.
- Inventory: verify catalog item projection and inventory item labels.
- Pricing: verify catalog input projection and recommendation labels.

If downstream rows remain stale, repair downstream projections in this order: Discovery search/detail, Google Shopping feed rows, Marketplace, Inventory, Pricing. Use each context projection rebuild/repair operation when available, then re-check against Catalog's `catalog_item_display_identities` row.

## Rollout Verification

Before staging:

- #864 start-gate decisions are recorded in the implementation PR.
- #872 repair workflow is available.
- #873 recompute health is available.
- #874 regression/replay coverage or approved manual verification is recorded.

Staging must verify:

- Template-driven display identity change.
- Seed Display Template reconciliation.
- Backfill/rebuild processing.
- Downstream stale-data diagnosis and repair.
- No unexpected `catalog_item_id` or `product_id` changes.
- No stale title/subtitle snapshots in sampled downstream records.

Seed reconciliation uses a narrow idempotent publish guard for stale seed projection reads. Treat that guard as bootstrap compatibility behavior only; normal downstream display updates still come from the item-level resolved display identity fact.

Production rollout stops if:

- Recompute work repeatedly fails.
- Display identity hashes change unexpectedly for unrelated items.
- Downstream lag does not recover.
- Slug/canonical URL behavior differs from the documented policy.
