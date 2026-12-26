# Bulk Reprice Ingestion

This feature is the removable m113 bulk-reprice on-ramp. It owns CSV and
JSON ingestion, durable-job orchestration, local identity/eligibility
resolution, per-row outcomes, results CSV generation, the English words, and
every feature-specific policy dial. Marketplace's authoritative append path
alone decides whether a requested price is unchanged; Pricing's projection
may be stale and is never authoritative for that outcome.

The feature calls two stable ports and does not recreate either one:

- Marketplace's bulk listing-price update port owns chunked appends,
  per-account terms sessions, conflict isolation, and the domain no-op
  backstop.
- Inventory's account seller-SKU resolution port owns native-SKU mapping.

## Removal boundary

No other feature slice may import this feature directory. Product exposure is gated
by `pricing.bulk-reprice-ingestion.enabled` at the single API mount in
`bounded-contexts/pricing/api.ts`; it defaults disabled under the repo's
pre-launch gated-surface convention, and disabling it hides the entire route tree.
The Pricing composition root may import this directory only to assemble its
schema, runtime, API, route adapter, and cross-context ports.
`bounded-contexts/pricing/context.source.mjs` imports only this feature's
`metadata.json` to compose the locale catalog, slice, noun, directory intent,
job schedule, mutation evidence and Marketplace route. It does not import runtime code.
`bounded-contexts/pricing/support/runtime-support/policy-console-source.ts`
is the composition-only adapter that imports the feature's policy definition
for the operator console; it does not mount the feature. The repo-wide
guard in `bounded-contexts/pricing/tests/bulk-reprice-ingestion-removability.test.ts`
fails if another slice or an undocumented composition seam imports it.

Removal is deliberately mechanical: delete this feature directory and stage
the deletion before regenerating workspace metadata (the generator reads
catalog paths from the Git index). Delete the one
`app.route("/account/bulk-reprice", ...)` product-mount line, then remove the
guard-listed composition references. Remove the metadata import and references,
and remove both generated Bulk Reprice compatibility blocks together with the
catalog owner before regenerating workspace metadata. See the
[removal checklist](../../../docs/bulk-reprice-ingestion.md#removal-checklist).
The permanent Marketplace chunked-append, terms-session, and no-op machinery
must remain.
The feature-owned partial unique index enforces one active job per account,
and its Postgres request buckets apply the m110 create-rate rule across API replicas.

The optional `storageLocationId` CSV/API disambiguator and resolved-location
result column are owned by the multi-location contract slice #4366. They must
be added here, without changing the dependency direction, when #4364 permits
the same seller SKU at multiple locations.
