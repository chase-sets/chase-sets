# Bulk Reprice Ingestion (`features/bulk-reprice-ingestion/`)

## Purpose

The bulk on-ramp for sellers who reprice via spreadsheet or their own pricing algorithm today, while the
real destination -- signal-driven Repricing Policies (`features/repricing-policies/`) -- comes online.
Diff-first: rows whose price already matches the current listing price are dropped with an `unchanged`
outcome before anything is written, so a typical re-upload of a mostly-unchanged 250k-row file costs close
to nothing.

See issue #4328 and epic #4335 for the full design brief.

## Design constraint: this feature is a removable on-ramp, not load-bearing

Per the m113 milestone thesis, bulk ingestion is explicitly a **temporary, deletable** feature -- a sunset
gate (#4334, a later slice) measures when it can be removed entirely once Repricing Policies covers seller
demand. To keep that promise honest, `features/bulk-reprice-ingestion/` is built so removal is small and
mechanical:

- **Everything this feature owns lives in that directory**: domain (CSV parsing, policy dials), read-model
  (job tables, row-outcome table), api (job engine, HTTP routes), and localization (the English
  catalog and its metadata contribution).
- **Nothing outside that directory imports from it**, except the handful of documented mount points listed
  below. Verified by `bounded-contexts/pricing/tests/bulk-reprice-ingestion-removability.test.ts`, which
  greps the whole repo for imports of the feature directory and fails if anything beyond the documented
  mount points shows up.
- **The throughput machinery this feature calls (chunked-append, terms-session, no-op suppression) lives
  OUTSIDE that directory**, in Marketplace's listings feature (#4325/#4326/#4327) -- that machinery serves
  the Repricing Policy engine too and is permanent. This feature only ever calls it through the injected
  `BulkRepriceMarketplaceListingGateway` port; it never appends events itself.
- **Native-SKU resolution reuses Inventory's import-batches machinery (m71)** through a small, dedicated
  batch-resolution endpoint (`POST /api/inventory/import-batches/account-sku-mappings/resolve-inventory-items`)
  rather than re-implementing SKU-mapping/ambiguity rules here.
- **Mount gate is a policy boolean** (`domain/policy.ts`'s `enabled` field), following the same
  policy-boolean-at-route-layer precedent as `marketplace/features/seller-metrics/domain/behavioral-metrics-policy.ts`.

## What it does

1. **Ingestion surface**: CSV upload (multipart or raw `csvText`) or JSON row batch via
   `POST /api/marketplace/account/bulk-reprice`. Rows are `(sellerSku or listingId, newPrice)`.
2. **Diff-first**: every wave resolves rows to a listing and its current price via Pricing's own local
   `pricing_market_listing_inputs` read model (already projected from Marketplace's listing events) before
   ever calling Marketplace -- unchanged rows never leave this feature.
3. **Chunked apply**: deltas are pushed through Marketplace's `applyBulkListingPriceUpdates` port (the same
   one `pricing/features/recommendations` uses), one Marketplace call per wave, respecting the chunk-size
   and yield-interval dials this feature declares independently in `domain/policy.ts`.
4. **Per-row outcomes**: when a job ends, every row has one result in `pricing_bulk_reprice_rows`, downloadable
   as a results CSV (`GET /api/marketplace/account/bulk-reprice/jobs/:jobId/results.csv`): `applied`,
   `unchanged`, `failed` with its reason, or `unconfirmed` when nobody could tell whether the price changed.
   Some rows are `failed` without being sent to Marketplace: the row is invalid, its SKU or listing cannot be
   found, the listing is not active or draft or has no price currency, or an earlier row in the file already
   changes the same listing. A SKU stands for every item of its product and options, and only the active and draft
   listings of those items count. When there are several, the row is `failed` and names them, so that the seller can
   give the listing ID; the job never picks one.
   When a job ends early, a row it did not send is `failed` only when that is certain: the
   job was cancelled before it started, or the one worker that ran it had not reached the row. Otherwise the row is
   `unconfirmed`. A later result replaces `unconfirmed`; nothing replaces a known result with it. An ended job's counts are read from these rows and add up to the rows in the file.
   Cancelling a job, or ending it after its last attempt, stores the missing results in the same transaction. The
   event stored in `pricing_bulk_reprice_job_events` keeps the state of the moment the job ended, so readers of an
   ended job use the job and its rows, not that event.
   An error that passes (a lock timeout, a deadlock, a lost connection) does not end a job. It goes back to the queue
   until its attempts are used up. The next attempt leaves rows with a known result alone. It sends every other row
   that was already sent to the same listing under the same attempt key, so Marketplace answers from its receipt and
   does not change a price twice. Only Marketplace's answer can make such a row `failed`: when its listing is gone or
   has no currency any more, or Marketplace answers that the request changed, the row stays `unconfirmed`. After the
   last attempt the job ends, and a row that was sent without an answer is
   `unconfirmed`. A row that was never sent is `failed` and says so when every attempt gave the job back. When a
   worker died, nobody knows how far it got, so that row is `unconfirmed` too.
5. **Guardrails**: one active job per account and a create-job rate limit, both declared in
   `domain/policy.ts` / `api/route.ts`; mid-run cancellation is checked at wave boundaries so a cancelled
   job stops promptly instead of finishing every remaining wave.

## Removal checklist

Delete the feature directory, then retire the composition and test entries that refer to it. Keep the
shared clients, policies and test cases that cover the remaining features.

### 1. Delete the directory and stage the deletion

```sh
git rm -r -- bounded-contexts/pricing/features/bulk-reprice-ingestion/
```

This removes all domain logic, the read-model schema (job tables + row-outcome table), the job engine, the
HTTP routes, and the feature-owned localization catalog and `metadata.json`.
The metadata generator discovers tracked catalogs through the Git index, so the catalog deletion
must be staged before regeneration. If the directory was already deleted from the worktree,
stage its deletion with `git add -u -- bounded-contexts/pricing/features/bulk-reprice-ingestion/`.

### 2. Remove feature references outside that directory

| File | Change |
| --- | --- |
| `bounded-contexts/pricing/api.ts` | Remove the `createBulkRepriceIngestionRoutes` import and the `app.route("/account/bulk-reprice", ...)` line. |
| `bounded-contexts/pricing/index.ts` | Remove the `createBulkRepriceIngestionJobRunners` import and its registration in the Pricing module's scheduled-job exports. |
| `bounded-contexts/pricing/server.ts` | Remove the `BulkRepriceIngestionServices` type export and the `bulkRepriceIngestionPolicy` and `createBulkRepriceIngestionJobRunners` re-exports. |
| `bounded-contexts/pricing/support/runtime-support/services.ts` | Remove the `createBulkRepriceIngestionRuntime` import, the `bulkRepriceIngestion` field on `PricingServices`, and its construction. |
| `bounded-contexts/pricing/support/runtime-support/schema.ts` | Remove the `pricingBulkRepriceIngestionSchemaSql` and `pricingBulkRepriceIngestionSchemaMigrations` imports, their entries in `pricingSchemaSql` and `pricingFeatureSchemaMigrations`, and the comments for Bulk Reprice Ingestion. Keep the `platformPolicySchemaSql` entry used by market-stat hygiene and market-analytics display. Leave the historical tables in place unless a separate data-purge decision is approved. |
| `bounded-contexts/pricing/support/runtime-support/worker-jobs.ts` | Remove `createBulkRepriceIngestionJobRunners`, including its read of `pricing?.bulkRepriceIngestion`. Keep the other Pricing runners and generic worker composition. |
| `bounded-contexts/pricing/support/runtime-support/policy-console-source.ts` | Remove the `bulkRepriceIngestionPolicy` import and its entry in the Pricing policy-definition list. |
| `bounded-contexts/pricing/context.source.mjs` | Remove the feature's metadata import and the `bulkRepriceIngestion` references in `localeCatalogs`, `slices`, `ownedNouns`, `directoryIntent`, `scheduledJobs`, `mutationConsistencyInventory`, and the Marketplace route list. Keep neighboring contributions. Remove `@chase-sets/inventory` from `allowedContextDependencies` only if Pricing no longer uses it. Regenerate `context.json`; do not edit it by hand. |
| `bounded-contexts/pricing/package.json` | Remove the `@chase-sets/inventory` dependency (same condition as above). |
| `bounded-contexts/pricing/GLOSSARY.md` | Remove the "Bulk Reprice Job" entry. |
| `bounded-contexts/pricing/docs/bulk-reprice-ingestion.md` | Delete this doc. |
| `contracts/localization/locales/en/pricing.ts` | In the same change as deleting the feature catalog, remove both complete generated compatibility blocks (`BULK REPRICE INGESTION` and `BULK REPRICE ROUTE`, including their begin and end markers). Leave the `PRICING HEALTH` block intact. Remove the separately authored `pricing.features.recommendations.ui.recommendationListPage.bulk.reprice` key when removing its link. |
| `deployables/platform-worker/src/config.ts` | Remove the three `pricingBulkRepriceJob*` config fields. |
| `deployables/platform-worker/.env.example` | Remove the three `PRICING_BULK_REPRICE_JOB_*` env lines. |
| `deployables/platform-worker/__tests__/scheduled-runners-registry.test.ts` | In `expectedCensus`, retire only `job:pricing.bulk-reprice-jobs.lane-1` and `job:pricing.bulk-reprice-jobs.lane-2`. Keep the historical census fixture and exact comparisons for all other runners. |
| `bounded-contexts/inventory/features/import-batches/read-model/account-sku-mappings.ts`, `api/runtime.ts`, `api/route.ts`, `client.ts`, `server.ts`, `support/request-support/api-client.ts` | The batch SKU-resolution endpoint (`resolveAccountSellerSkusToInventoryItems` and its HTTP surface) may be kept -- it is Inventory-owned, general-purpose, and has no dependency back on this feature -- or removed if nothing else has adopted it by then. |
| `bounded-contexts/pricing/tests/bulk-reprice-ingestion-removability.test.ts` | Delete this guard test along with the feature. |
| `bounded-contexts/marketplace/features/listings/api/pricing-worker-audit.test.ts` | Remove the `bulk-reprice` case, `bulkRepriceIngestion` test service, `pricingBulkRepriceJob*` test config, and dedicated runner import and selection branch. Keep the recommendation and evaluation cases on `createPricingJobRunners`. |
| `scripts/check-structure/policy-console-registration.test.mjs` | Remove only `bulkRepriceIngestionPolicy` from the fixed registration expectations and update the test title to five policies. Lower the exact cross-context registration and corresponding missing-wiring violation counts by one each (currently 32 to 31 and 33 to 32). Keep coverage for all remaining policies and do not add an exception. |
| `scripts/check-structure/marketplace-listing-price-pair-callers.test.mjs` | Remove only the Bulk Reprice Ingestion runtime entry from `registeredCallers`. Keep the worker, recommendation and repricing-engine entries. |
| `scripts/check-structure/marketplace-attempt-callers.mjs` | Retire the two Bulk Reprice Ingestion caller-identity entries and the `wave-outcomes.ts` special case. Keep the unrelated caller rules. |
| `bounded-contexts/public-presence/features/policies/domain/founders-offer-terms.test.ts` | Remove the two Bulk Reprice Ingestion citations (`api/runtime.ts` and `api/wave-outcomes.ts`) and change the shared bulk route test title to two Pricing callers. Keep the remaining Pricing callers and the Marketplace route assertions. |

The Corten Pilot owner must retire the feature's Pilot callers before the source copy and route go
away. In the same removal change, regenerate the Pilot copy and link exports via
`node --import tsx deployables/corten-pilot/scripts/export.mjs` and check with the same command plus
`--check`. Remove the Bulk Reprice messages and the `account-bulk-reprice` link; preserve the other
Recommendation and Pricing Health outputs.

If a purge is separately approved, inventory the five owned tables in the feature DDL before
designing a migration: `pricing_bulk_reprice_jobs`, `pricing_bulk_reprice_job_events`,
`pricing_bulk_reprice_job_inputs`, `pricing_bulk_reprice_rows`, and
`pricing_bulk_reprice_create_rate_limit_buckets`. Removing application code is not a purge.

### 3. Verify

With the feature catalog deletion staged, run `pnpm run sync:workspace-metadata` to regenerate the Pricing manifest and the shared English catalog,
then `node scripts/sync-workspace-metadata.mjs --check` to verify the generated outputs.
Run `node scripts/check-structure/generate-sql-execution-surface-partition.mjs` and the
`scripts/check-structure/sql-execution-surface.test.mjs` equality check. Review the inventory diff
for the retired paths, keeping unrelated classifications.

Run `pnpm --filter @chase-sets/pricing run test`, `pnpm --filter @chase-sets/inventory run test` (if the
Inventory endpoint was also removed), and `pnpm run check:structure`. Run the affected retained
Pricing, worker, Marketplace, Public Presence and script test files above using their owning
Vitest configurations to check the remaining callers and registrations.
