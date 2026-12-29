export const catalogScopeSyncBatchesEnglishTranslations = {
  "catalog.features.scopeSyncBatches.api.planner.scrydex.credit.readiness.not.checked":
    "Scrydex credit readiness was not checked for this provider unit.",
  "catalog.features.scopeSyncBatches.api.planner.catalog.scope.record.not.active":
    "Catalog Scope Record is not active.",
  "catalog.features.scopeSyncBatches.api.planner.accepted.provider.scope.mapping.missing":
    "Catalog Scope Record has no accepted Provider Scope Mapping.",
  "catalog.features.scopeSyncBatches.api.planner.selected.provider.units.missing":
    "Catalog Scope Record has no selected provider units.",
  "catalog.features.scopeSyncBatches.api.planner.no.provider.work":
    "Every provider unit this Catalog Scope Record requires has an accepted no-equivalent disposition, so it has no provider work and is excluded from the batch.",
  "catalog.features.scopeSyncBatches.api.route.not.found": "Scope Sync Batch was not found.",
  "catalog.features.scopeSyncBatches.api.route.request.body.required": "Scope Sync Batch request body is required.",
  "catalog.features.scopeSyncBatches.api.route.plan.fingerprint.required": "planFingerprint is required.",
  "catalog.features.scopeSyncBatches.api.route.selection.required": "selection is required.",
  "catalog.features.scopeSyncBatches.api.route.scope.record.ids.must.be.array":
    "selection.scopeRecordIds must be an array.",
  "catalog.features.scopeSyncBatches.api.route.scope.record.id.required": "scopeRecordId is required.",
  "catalog.features.scopeSyncBatches.api.route.scope.kind.invalid": "selection.query.scopeKind is invalid.",
  "catalog.features.scopeSyncBatches.api.route.selection.mode.invalid": "selection.mode must be ids or matching-scope.",
  "catalog.features.scopeSyncBatches.api.route.import.again.invalid": "importAgain must be true or false.",
  "catalog.features.scopeSyncBatches.api.route.previewed.at.required":
    "previewedAt is required to import again. Send the preview's resolvedAt.",
  "catalog.features.scopeSyncBatches.routes.admin.meta.title": "Scope Sync Batches | Catalog admin",
  "catalog.features.scopeSyncBatches.ui.page.catalog.operations": "Catalog operations",
  "catalog.features.scopeSyncBatches.ui.page.title": "Scope Sync Batches",
  "catalog.features.scopeSyncBatches.ui.page.description":
    "Preview and run bounded synchronization across server-resolved Catalog Scope Records.",
  "catalog.features.scopeSyncBatches.ui.page.back.to.scopes": "Back to scopes",
  "catalog.features.scopeSyncBatches.ui.heldSet.title": "From held-set export",
  "catalog.features.scopeSyncBatches.ui.heldSet.description":
    "Resolve the Product Line and Set Name pairs in a TCGplayer Live export before previewing the existing batch flow.",
  "catalog.features.scopeSyncBatches.ui.heldSet.file": "Held-set export CSV",
  "catalog.features.scopeSyncBatches.ui.heldSet.file.description":
    "CSV only; at most 16 MiB and 100,000 logical rows. Only Product Line and Set Name are read.",
  "catalog.features.scopeSyncBatches.ui.heldSet.resolve": "Resolve held sets",
  "catalog.features.scopeSyncBatches.ui.heldSet.summary.title": "Held sets resolved",
  "catalog.features.scopeSyncBatches.ui.heldSet.summary":
    "{resolved} resolved pairs and {unresolved} unresolved pairs across {rows} rows.",
  "catalog.features.scopeSyncBatches.ui.heldSet.pair": "Held-set pair",
  "catalog.features.scopeSyncBatches.ui.heldSet.pair.value": "{productLine} / {setName}",
  "catalog.features.scopeSyncBatches.ui.heldSet.domain.value": "{productDomain} / {scopeKind}",
  "catalog.features.scopeSyncBatches.ui.heldSet.rows": "Rows",
  "catalog.features.scopeSyncBatches.ui.heldSet.reason": "Reason",
  "catalog.features.scopeSyncBatches.ui.heldSet.open.inbox": "Open unmapped-scope inbox",
  "catalog.features.scopeSyncBatches.ui.heldSet.resolved.caption": "Resolved held sets",
  "catalog.features.scopeSyncBatches.ui.heldSet.unresolved.caption": "Unresolved held sets",
  "catalog.features.scopeSyncBatches.ui.heldSet.none.resolved":
    "No held sets resolved. Review provider scope mappings in the unmapped-scope inbox.",
  "catalog.features.scopeSyncBatches.ui.heldSet.preview": "Preview resolved sets",
  "catalog.features.scopeSyncBatches.ui.page.batch.command.blocked": "Batch command blocked",
  "catalog.features.scopeSyncBatches.ui.page.new.batch": "New batch",
  "catalog.features.scopeSyncBatches.ui.page.selection": "Selection",
  "catalog.features.scopeSyncBatches.ui.page.matching.scope": "Matching scope",
  "catalog.features.scopeSyncBatches.ui.page.explicit.scope.record.ids": "Explicit Scope Record ids",
  "catalog.features.scopeSyncBatches.ui.page.product.domain": "Product domain",
  "catalog.features.scopeSyncBatches.ui.page.scope.kind": "Scope kind",
  "catalog.features.scopeSyncBatches.ui.page.language": "Language",
  "catalog.features.scopeSyncBatches.ui.page.scope.record.ids": "Scope Record ids",
  "catalog.features.scopeSyncBatches.ui.page.scope.record.ids.description":
    "Comma-separated; used only for explicit selection.",
  "catalog.features.scopeSyncBatches.ui.page.scopes.per.worker.turn": "Scopes per worker turn",
  "catalog.features.scopeSyncBatches.ui.page.default.provider.concurrency": "Default provider concurrency",
  "catalog.features.scopeSyncBatches.ui.page.scrydex.concurrency": "Scrydex concurrency",
  "catalog.features.scopeSyncBatches.ui.page.tcgdex.request.limit": "TCGdex request limit",
  "catalog.features.scopeSyncBatches.ui.page.scrydex.rate.request.limit": "Scrydex rate request limit",
  "catalog.features.scopeSyncBatches.ui.page.scrydex.credit.limit": "Scrydex credit limit",
  "catalog.features.scopeSyncBatches.ui.page.circuit.breaker.failures": "Circuit-breaker failures",
  "catalog.features.scopeSyncBatches.ui.page.preview.batch": "Preview batch",
  "catalog.features.scopeSyncBatches.ui.page.import.again": "Import again what is already imported",
  "catalog.features.scopeSyncBatches.ui.page.import.again.description":
    "Without this, scopes that are already imported are skipped. With it, their providers are asked again. Scrydex spends credits each time.",
  "catalog.features.scopeSyncBatches.ui.page.scope.record": "Scope Record",
  "catalog.features.scopeSyncBatches.ui.page.providers": "Providers",
  "catalog.features.scopeSyncBatches.ui.page.estimated.requests": "Estimated requests",
  "catalog.features.scopeSyncBatches.ui.page.unavailable": "Unavailable",
  "catalog.features.scopeSyncBatches.ui.page.evidence.versions": "Evidence versions",
  "catalog.features.scopeSyncBatches.ui.page.no.mapping": "No mapping",
  "catalog.features.scopeSyncBatches.ui.page.no.profile": "No profile",
  "catalog.features.scopeSyncBatches.ui.page.blockers": "Blockers",
  "catalog.features.scopeSyncBatches.ui.page.preview": "Preview",
  "catalog.features.scopeSyncBatches.ui.page.batch.ready": "Batch is ready",
  "catalog.features.scopeSyncBatches.ui.page.batch.needs.attention": "Batch needs attention",
  "catalog.features.scopeSyncBatches.ui.page.preview.summary":
    "{readyScopes} ready scopes, {blockedScopes} blocked scopes, {providerUnits} provider units.",
  "catalog.features.scopeSyncBatches.ui.page.plan.fingerprint": "Plan fingerprint",
  "catalog.features.scopeSyncBatches.ui.page.resolved.at": "Resolved at",
  "catalog.features.scopeSyncBatches.ui.page.scope.count": "Scope count",
  "catalog.features.scopeSyncBatches.ui.page.already.imported": "Already imported",
  "catalog.features.scopeSyncBatches.ui.page.already.imported.skipped":
    "{count} of {scopes} scopes are already imported and will be skipped. The estimates still count them.",
  "catalog.features.scopeSyncBatches.ui.page.already.imported.again":
    "{count} of {scopes} scopes are already imported and will be imported again. The estimates count them.",
  "catalog.features.scopeSyncBatches.ui.page.provider.units.and.requests": "{providerKey} units / requests",
  "catalog.features.scopeSyncBatches.ui.page.preview.sample.caption": "Bounded Scope Sync Batch preview sample",
  "catalog.features.scopeSyncBatches.ui.page.confirm.and.enqueue": "Confirm and enqueue",
  "catalog.features.scopeSyncBatches.ui.page.excluded.units": "Units with no equivalent: {units}",
  "catalog.features.scopeSyncBatches.ui.page.state": "State",
  "catalog.features.scopeSyncBatches.ui.page.attempts": "Attempts",
  "catalog.features.scopeSyncBatches.ui.page.unit.reason": "Reason: {reason}",
  "catalog.features.scopeSyncBatches.ui.page.unit.skipped": "Skipped: already imported, so no provider was asked.",
  "catalog.features.scopeSyncBatches.ui.page.unit.partly.skipped":
    "{skipped} of {total} provider units were already imported and skipped.",
  "catalog.features.scopeSyncBatches.ui.page.recovery": "Recovery",
  "catalog.features.scopeSyncBatches.ui.page.retry.unit": "Retry unit",
  "catalog.features.scopeSyncBatches.ui.page.batch.progress": "Batch progress",
  "catalog.features.scopeSyncBatches.ui.page.batch.progress.summary":
    "{completed} completed · {failed} failed · {running} running · {queued} queued",
  "catalog.features.scopeSyncBatches.ui.page.cancel.batch": "Cancel batch",
  "catalog.features.scopeSyncBatches.ui.page.cancel.batch.note":
    "This stops the batch's imports. It does not stop a candidate promotion; cancel that on the scope's page.",
  "catalog.features.scopeSyncBatches.ui.page.resume.batch": "Resume batch",
  "catalog.features.scopeSyncBatches.ui.page.provider.circuit.open": "Provider circuit open",
  "catalog.features.scopeSyncBatches.ui.page.provider.circuit.open.description":
    "New work is paused for: {providers}. Retry a failed unit after the provider is healthy.",
  "catalog.features.scopeSyncBatches.ui.page.already.settled": "Already settled",
  "catalog.features.scopeSyncBatches.ui.page.already.settled.description":
    "The unchanged settled plan completed as a fast no-op.",
  "catalog.features.scopeSyncBatches.ui.page.units.caption": "Scope Sync Batch units",
} as const;
