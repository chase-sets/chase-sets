# Catalog Display Identity Propagation Runbook

Catalog owns resolved Catalog Item display identity. Display Templates are authoring policy; downstream contexts consume the item-level `catalog.catalog-item.display-identity-resolved` fact and must not consume `catalog.display-template.*` events.

## Source Of Truth

Use Catalog as the source of truth:

- `catalog_display_templates` stores authoring templates.
- `catalog_item_display_identities` stores the resolved item-level fact by `catalog_item_id` and `language_code`.
- `catalog_item_display_identity_recompute_work` stores pending bounded recomputation work.
- Catalog Item streams publish `catalog.catalog-item.display-identity-resolved` when the resolved title or subtitle differs from the last published one. A new hash with the same words, for example after an unrelated Field change, updates the stored row and publishes nothing. The last fact in the item's stream decides this, not the hash stored beside the row.

What each title does today and after the job runs:

- **The Title box in admin has no effect on the search and item pages, with or without the job, for a single card.** Discovery takes a title when the item is created and from the resolved fact. From a later metadata change it takes only the description. The new title is stored on the item.
- **Single cards lose any words beyond the card name and number.** The seeded single-card templates build the title from the card name and card number Fields; the default Pokemon template can add the printed card count. A title such as "Pikachu 58 Staff Promo" becomes the name and number. Set, variant and rarity go to the subtitle when their Fields are set. To change what buyers see, change the Field.
- **A typed title does reach those pages through the job** where the item's own title is used: for sealed products, whose seeded templates use it, and for an item whose template misses a required Field.
- **The cart keeps the old title.** See Turn It On.
- **An item made by hand without a title gets its resolved one when it is published**, with or without the job. Admin stores the item's own ID as its title until then. Publishing such a draft, alone or in bulk, publishes the resolved title and subtitle just before the item itself. An item with any other title is left to the job, except in the next case, and so is one that was published with its ID as title before this rule.
- **A Magic item titled with a printed name nobody can read gets its English name when its set is imported and promoted again**, with or without the job. This covers cards printed in Phyrexian, Tengwar and ancient Greek that were promoted under that name. The promotion revises the title and the card name Field and publishes the title and subtitle in the same step, so the cart gets the new title too, except for lines already in a cart. An item that never had a resolved title published keeps the form it was imported in: the new name as its title, and its subtitle unchanged. The job replaces that with the template's words once it runs. An item that had one gets its template's words at once. The item's old address redirects to the new one. An item whose title or card name Field somebody edited keeps both.
- **A Japanese Pokemon card gets its English name when its candidate is promoted**, with or without the job: "Floragato (ニャローテ)". Only cards whose own facts settle the name get one; see Species Card Names in [Catalog Alias Source Governance](../../bounded-contexts/catalog/docs/catalog-alias-source-governance.md). Promoting the set again adds the name to items that are already public, and publishes an English name an operator has accepted since. It writes nothing for an item that already shows its name. The item's own title, name Field, language, id and references do not change. Its address is built from the shown title, so it changes and the old one redirects. An item somebody retitled keeps their words. The subtitle, and so the set's name, stays as imported until the job runs. The cart keeps the Japanese name.

Resolved aliases follow the same rule in `catalog.catalog-item.aliases-resolved` and `catalog.reference-record.aliases-resolved`; see [Catalog Resolved Aliases](../../bounded-contexts/catalog/docs/resolved-aliases.md). The same job publishes them.

Resolved display identity never changes `catalog_item_id`, `product_id`, selected Options, product-resolution validity, or provider references.

## Scheduled Job

The platform worker job `catalog.display-identity-recompute` processes the display identity queue and then the two alias queues. It is **off by default**. While it is off, work is queued but nothing resolves or publishes it, so buyers keep seeing the title each item was imported with, or the one it was given when it was published, and search does not learn of alias changes.

- Switch: `CATALOG_DISPLAY_IDENTITY_RECOMPUTE_ENABLED` on the platform worker. It is read at startup. The interval is fixed in code.
- Pass: every 60 seconds, at most 50 items. A pass stops taking new items after 5 seconds and finishes the one in hand. That is at most 3,000 items an hour, and fewer when items are slow.
- Projection guard: each pass first chooses its items and then checks the four projections whose rows the resolver reads: `catalog-item-projection`, `catalog-field-projection`, `catalog-display-template-projection` and `catalog-alias-projection`. While one of them is behind, replaying, blocked, waiting for a rebuild, or not mounted in the worker, the pass does nothing, logs `Catalog display identity recompute held: a projection it reads is not current.` with the reason, and is not a failure. One blocked stream in any of the four holds the whole job until it is repaired.
- Item guard: an item that was queued again after it was chosen waits for a later pass. An item whose row has not taken its newest change is put back for a minute, and so is one that changes just before its words are published: the publication names the stream version it was resolved from, and the event store refuses it if the stream has moved on. The pass result counts both as `postponed`. They are not failures, until the same item has been put back 15 times without being finished. The next time it fails instead, with `Postponed too many times:` and the cause, and is retried like any other failure. An item whose row was written before the row recorded its newest change has nothing to compare, so it skips the first of these checks until its next change. If a Field, Display Template or alias changes while a pass runs, that pass can still publish the earlier words. The change queues the item again, so a later pass publishes the new ones. An operator replay is the exception: starting one for the Field, Display Template or alias projection while a pass runs can let that pass publish old words, and the replay does not queue the item again. Turn the job off before replaying any of the four projections, and turn it on again when they are current. Before replaying the Catalog Item projection, also wait until the admin Catalog Item projection is current. Don't change a Display Template, Blueprint or Category while the Catalog Item projection is replayed, and don't release a change to a seeded one. Each of these queues the items it is for by what their rows say at that moment, and a replay writes earlier values into the rows on its way. If one changed meanwhile, queue all Catalog Items afterwards; see Backfill Or Repair.
- Settle delay: a queued item waits 2 minutes, so an import can finish writing it. Each new change restarts the wait, up to 15 minutes after the item was first queued. Items that are due longest go first.
- Claim: a worker claims each item just before processing it, with a conditional update, so two workers never hold the same claim. A worker checks its claim again just before it publishes, but one that loses it at that moment can still publish words it read earlier. A worker that finds its claim gone after it started writing queues the item once more, unless it is already waiting, and the next pass publishes the current words if the public ones are different. This can put work that another worker holds back to waiting, which costs that item one more pass. If the late worker stops or loses the database before it can queue the item, the old words stay until the item is queued again; use Backfill Or Repair.
- Recovery: an item left `running` for 15 minutes belongs to a worker that stopped. The next pass claims it again. A late worker cannot close a newer claim.
- Failure: a failed item goes back to `pending` with its error. The retry delay starts at one minute and doubles up to 256 minutes, with no limit on attempts. A new change to the item keeps the error and the number of attempts, because most changes do not fix a failing item, but it shortens the remaining delay to 15 minutes at most. A change that arrives while the retry itself is running can make the item due again at once. That costs one extra attempt, and the longer delay applies again after it. Finishing the item clears them for its next change. The pass still handles its other items. It then reports an error, so the worker logs it, but only for an item that failed for the first time or with a different error. Repeats of the same error show in `pendingWithError` and in the pass result.

### Alias Queues

After the display identities, the same pass takes up to 50 items and then up to 50 reference records whose aliases changed. Each queue stops taking new targets after 2 seconds. With the 5 seconds for display identities, a pass takes about 9 seconds plus the target in hand in each queue.

- Projection guard: when the check above holds the display identities, the alias queues wait too.
- What is due: the last alias fact for each language in the target's own stream is compared with the aliases accepted now. A publish that failed is therefore still due on the next attempt. A target that was never created, or whose draft was removed, counts as `missing` and is closed.
- Postponed: if the target's stream moves on while its fact is being published, the target is put back for a minute. This is not a failure and has no limit.
- Claim, recovery, and failure work as described above: a claim lasts 15 minutes, and a failed target retries after 1 to 256 minutes with no limit on attempts. Two things differ. There is no settle delay, and a new alias change clears the error and the attempts and makes the target due at once.
- Health: `pending`, `running`, `completed`, `pendingWithError` and `latestFailureMessage` mean the same as under Health Checks. `oldestPendingAt` is when the unfinished target that has been left alone longest was last queued, tried or put back, so here a retry does move it.

### On The Native Host

A worker whose `WORKER_NATIVE_JOBS` lists `catalog.display-identity-recompute` hands the job to its native host. No environment lists it. The switch above still decides whether the job runs at all, and the rules above hold there too, except for these:

- One transaction stores the new words or aliases, publishes them and closes the claim. A worker that loses its claim has therefore written nothing and does not queue the target again.
- The log line is `Native scheduled job completed.` with the type `catalog.display-identity-recompute`. `due` is the number of targets the pass took, `ran` how many it finished and `acted` for how many of those it published something. A target that failed for the first time, or otherwise than before, has a line of its own.
- While a projection holds the job, `due` is the number of projections that are not current and `ran` is 0. Which ones they are is in the projection entries of `/internal/workers/status`; `held` stays `null`.
- The health of the queues in `/internal/workers/status` is the same for both runtimes.

### Turn It On

Turning it on publishes everything already queued, not only new changes. Titles and subtitles change for buyers and sellers, public item addresses change (old ones redirect), and Discovery, Google Shopping, Marketplace, Inventory, Pricing and Collections all process the new facts. Queued alias changes are published as well, and Discovery adds those of items to search.

An item with no earlier resolved fact is always published, even when its words match the imported ones. The first run therefore publishes almost every item, at up to 3,000 an hour, so it can take days on a large catalog. **Tell Architecture before turning it on in any environment**, and agree on the time.

Checkout does not take the resolved fact. Its catalog copy takes the title from the item's creation and later metadata changes, and a cart line keeps the title it was added with. So the cart shows the imported or typed title while other pages show the resolved one.

**Do not turn it on in production** until there is a recorded decision on the titles this sends to Google Shopping. Staging evidence does not replace that decision.

1. Start with staging, at a time without a catalog import. Items already queued for more than 15 minutes have used up their settle delay. Read the queue size first: `durableWorkflows` in the worker's `/internal/workers/status` has a `catalog.display-identity-recompute` entry, also while the job is off.
2. Set `CATALOG_DISPLAY_IDENTITY_RECOMPUTE_ENABLED: "true"` in `doksStagingWorkerEnvOverrides` in `scripts/render-platform-helm-values.mjs`, regenerate the values with `node ./scripts/render-platform-helm-values.mjs`, and release it through the normal reviewed path.
3. Find the log line `Catalog display identity recompute queue before the first pass.` It records the queue each worker process found when it started.
4. Follow `Catalog display identity recompute sweep completed.` Each line has the pass result and the queue health. `pending` should fall and `pendingWithError` should stay at zero. If passes keep being held, repair the projections named in `held.reason` first.
5. Watch projection lag, checkout projections included, while the queue drains. If it grows and does not recover, turn the job off.
6. Complete the staging checks under Rollout Verification.

To stop, remove the setting or set it to `false` and release. Queued work stays queued. Facts already published are not undone.

## Health Checks

`getDisplayIdentityRecomputeHealth()` reports the queue. The same summary is in the worker's `/internal/workers/status` under `durableWorkflows` and in the job's log lines:

- `pending`: work waiting for a worker, including items in their settle or retry delay.
- `running`: work currently claimed, including claims a stopped worker left behind.
- `completed`: work completed.
- `pendingWithError`: pending work retrying after failure.
- `oldestPendingAt`: when the unfinished item that has waited longest was first queued. Retries, postponements and new changes do not move it, so an old time means an item that is not getting finished.
- `lastCompletedAt`: when any worker last finished an item, or `null` when nothing was finished yet or the finished rows were purged. It comes from the queue table, so neither a worker restart nor a new change to the item resets it. If it stands still while `pending` is not zero, the job is held, stopped or off, or every item it tries fails.
- `latestFailureMessage`: most recent failure among items not yet completed, cut to 500 characters in the status and logs.
- `held` (status and logs only): `null`, or why the job is holding back. `reason` names each projection that is not current and its state, `since` is the first held pass in a row, and `checkedAt` is the latest one. Each worker process keeps its own, and a restart starts it again, so `since` can be later than the real start. `lastCompletedAt` shows how long nothing has been finished. With more than one worker, use the entry with the newest `checkedAt`, or the log lines.
- `itemAliases` and `referenceRecordAliases` (status and logs only): the health of the two alias queues. See Alias Queues.

Completed work rows are retained only for short-term operational diagnosis. Use `purgeCompletedDisplayIdentityRecomputeWork()` after a successful rollout or repair window to delete completed rows older than the default retention cutoff. Pending, running, and failed rows must remain visible until operators resolve them.

Expected operator thresholds:

- Investigate if pending work grows for more than one deploy window.
- Investigate if `held` lasts longer than a projection rebuild normally takes, or if `lastCompletedAt` is that old while `pending` is not zero. Nothing alerts on either.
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
