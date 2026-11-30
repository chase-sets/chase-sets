import {
  Banner,
  Button,
  DataTable,
  HiddenInput,
  Inline,
  KeyValueList,
  LinkText,
  Page,
  PageHeader,
  PageSection,
  Select,
  Stack,
  StatusPill,
  Text,
  TextInput,
  WorkbenchForm,
  type DataColumn,
} from "@chase-sets/design-system";
import { t } from "../localization/translator";
import type { FormEventHandler } from "react";
import { catalogScopeProductDomains } from "../../scope-registry/domain/contract";
import type { ScopeSyncBatchPreview } from "../domain/batch";
import type { HeldSetResolution } from "../domain/held-set-export";
import type { ScopeSyncBatchSnapshot, ScopeSyncBatchUnitSnapshot } from "../read-model/store";
import type { CountQuote } from "../domain/count-acquisition";

export function ScopeSyncBatchPage({
  preview,
  heldSetResolution,
  batch,
  error,
  heldSetSubmitting = false,
  onHeldSetSubmit,
  countQuote = null,
  countSubmitting = false,
}: Readonly<{
  preview: ScopeSyncBatchPreview | null;
  heldSetResolution: HeldSetResolution | null;
  batch: ScopeSyncBatchSnapshot | null;
  error: string | null;
  heldSetSubmitting?: boolean;
  onHeldSetSubmit?: FormEventHandler<HTMLFormElement>;
  countQuote?: CountQuote | null;
  countSubmitting?: boolean;
}>) {
  return (
    <Page>
      <PageHeader
        eyebrow={t("catalog.features.scopeSyncBatches.ui.page.catalog.operations")}
        title={t("catalog.features.scopeSyncBatches.ui.page.title")}
        description={t("catalog.features.scopeSyncBatches.ui.page.description")}
        actions={
          <LinkText href="/catalog/scopes">{t("catalog.features.scopeSyncBatches.ui.page.back.to.scopes")}</LinkText>
        }
      />
      {error ? (
        <Banner
          tone="danger"
          title={t("catalog.features.scopeSyncBatches.ui.page.batch.command.blocked")}
          description={error}
        />
      ) : null}
      <HeldSetExportSection resolution={heldSetResolution} submitting={heldSetSubmitting} onSubmit={onHeldSetSubmit} />
      <PageSection title={t("catalog.features.scopeSyncBatches.ui.page.new.batch")}>
        <WorkbenchForm variant="surface" method="post" action="/catalog/scopes/sync-batches">
          <Stack gap={4}>
            <Inline gap={3} wrap>
              <Select
                name="selectionMode"
                label={t("catalog.features.scopeSyncBatches.ui.page.selection")}
                defaultValue="matching-scope"
                items={[
                  { label: t("catalog.features.scopeSyncBatches.ui.page.matching.scope"), value: "matching-scope" },
                  { label: t("catalog.features.scopeSyncBatches.ui.page.explicit.scope.record.ids"), value: "ids" },
                ]}
              />
              <Select
                name="productDomain"
                label={t("catalog.features.scopeSyncBatches.ui.page.product.domain")}
                defaultValue="pokemon"
                items={catalogScopeProductDomains.map((value) => ({ label: value, value }))}
              />
              <Select
                name="scopeKind"
                label={t("catalog.features.scopeSyncBatches.ui.page.scope.kind")}
                defaultValue="set"
                items={["product-line", "series", "expansion", "set"].map((value) => ({ label: value, value }))}
              />
              <TextInput
                name="languageCode"
                label={t("catalog.features.scopeSyncBatches.ui.page.language")}
                defaultValue="en"
              />
              <TextInput
                name="scopeRecordIds"
                label={t("catalog.features.scopeSyncBatches.ui.page.scope.record.ids")}
                description={t("catalog.features.scopeSyncBatches.ui.page.scope.record.ids.description")}
              />
            </Inline>
            <Inline gap={3} wrap>
              <TextInput
                name="maxScopesPerTurn"
                label={t("catalog.features.scopeSyncBatches.ui.page.scopes.per.worker.turn")}
                type="number"
                defaultValue="1"
              />
              <TextInput
                name="defaultProviderConcurrency"
                label={t("catalog.features.scopeSyncBatches.ui.page.default.provider.concurrency")}
                type="number"
                defaultValue="1"
              />
              <TextInput
                name="scrydexConcurrency"
                label={t("catalog.features.scopeSyncBatches.ui.page.scrydex.concurrency")}
                type="number"
                defaultValue="1"
              />
              <TextInput
                name="tcgdexRequestLimit"
                label={t("catalog.features.scopeSyncBatches.ui.page.tcgdex.request.limit")}
                type="number"
                defaultValue="1000"
              />
              <TextInput
                name="scrydexRateRequestLimit"
                label={t("catalog.features.scopeSyncBatches.ui.page.scrydex.rate.request.limit")}
                type="number"
                defaultValue="1000"
              />
              <TextInput
                name="scrydexRequestLimit"
                label={t("catalog.features.scopeSyncBatches.ui.page.scrydex.credit.limit")}
                type="number"
                defaultValue="0"
              />
              <TextInput
                name="providerFailureThreshold"
                label={t("catalog.features.scopeSyncBatches.ui.page.circuit.breaker.failures")}
                type="number"
                defaultValue="3"
              />
            </Inline>
            <Inline gap={2}>
              <Button type="submit" name="intent" value="preview">
                {t("catalog.features.scopeSyncBatches.ui.page.preview.batch")}
              </Button>
              <TextInput
                name="countCap"
                type="number"
                min={0}
                max={10000}
                label={t("catalog.features.scopeSyncBatches.count.cap")}
                defaultValue="0"
              />
              <Button type="submit" name="intent" value="count-quote">
                {t("catalog.features.scopeSyncBatches.count.quote")}
              </Button>
            </Inline>
          </Stack>
        </WorkbenchForm>
      </PageSection>
      {preview ? <PreviewSection preview={preview} /> : null}
      {countQuote ? <CountQuoteSection quote={countQuote} submitting={countSubmitting} /> : null}
      {batch ? <BatchSection batch={batch} /> : null}
    </Page>
  );
}

function CountQuoteSection({ quote, submitting }: { quote: CountQuote; submitting: boolean }) {
  return (
    <PageSection title={t("catalog.features.scopeSyncBatches.count.title")}>
      <Stack gap={3}>
        <Banner
          tone={
            quote.state === "complete"
              ? "success"
              : quote.state === "uncertain" || quote.state === "failed"
                ? "danger"
                : "info"
          }
          title={t("catalog.features.scopeSyncBatches.count.separate")}
          description={t("catalog.features.scopeSyncBatches.count.no.batch")}
        />
        <LinkText href={`/catalog/scopes/sync-batches?quoteId=${encodeURIComponent(quote.quoteId)}`}>
          {t("catalog.features.scopeSyncBatches.count.retained")}
        </LinkText>
        <KeyValueList
          items={[
            { key: t("catalog.features.scopeSyncBatches.count.planned"), value: String(quote.plannedCredits) },
            { key: t("catalog.features.scopeSyncBatches.count.cap"), value: String(quote.cap) },
            {
              key: t("catalog.features.scopeSyncBatches.count.cards"),
              value: String(quote.targets.filter((target) => target.query.kind === "cards" && !target.source).length),
            },
            {
              key: t("catalog.features.scopeSyncBatches.count.sealed"),
              value: String(quote.targets.filter((target) => target.query.kind === "sealed" && !target.source).length),
            },
            {
              key: t("catalog.features.scopeSyncBatches.count.reused"),
              value: String(quote.targets.filter((target) => target.source).length),
            },
            { key: t("catalog.features.scopeSyncBatches.count.expires"), value: quote.expiresAt },
            {
              key: t("catalog.features.scopeSyncBatches.count.state"),
              value: <StatusPill tone={quote.state === "complete" ? "success" : "neutral"}>{quote.state}</StatusPill>,
            },
          ]}
        />
        {quote.targets.map((target) => (
          <KeyValueList
            key={`${target.scopeRecordId}:${target.query.kind}`}
            items={[
              {
                key: t("catalog.features.scopeSyncBatches.count.kind"),
                value: `${target.scopeRecordId} / ${target.query.kind}`,
              },
              { key: t("catalog.features.scopeSyncBatches.count.cost"), value: String(target.source ? 0 : 1) },
              {
                key: t("catalog.features.scopeSyncBatches.count.observed"),
                value: target.source?.observedAt ?? t("catalog.features.scopeSyncBatches.count.unobserved"),
              },
            ]}
          />
        ))}
        {quote.state === "quoted" && quote.plannedCredits > 0 ? (
          <WorkbenchForm variant="button" method="post" action="/catalog/scopes/sync-batches">
            <HiddenInput name="intent" value="count-acquire" />
            <HiddenInput name="quoteId" value={quote.quoteId} />
            <HiddenInput name="countFingerprint" value={quote.fingerprint} />
            <Button
              type="submit"
              disabled={
                submitting ||
                !quote.authority.allowed ||
                quote.targets.some((target) => target.blocked) ||
                quote.cap === 0
              }
            >
              {t(
                submitting
                  ? "catalog.features.scopeSyncBatches.count.acquiring"
                  : "catalog.features.scopeSyncBatches.count.approve",
              )}
            </Button>
          </WorkbenchForm>
        ) : null}
      </Stack>
    </PageSection>
  );
}

function HeldSetExportSection({
  resolution,
  submitting,
  onSubmit,
}: {
  resolution: HeldSetResolution | null;
  submitting: boolean;
  onSubmit?: FormEventHandler<HTMLFormElement>;
}) {
  const resolvedColumns: DataColumn<HeldSetResolution["resolved"][number]>[] = [
    {
      key: "pair",
      header: t("catalog.features.scopeSyncBatches.ui.heldSet.pair"),
      cell: (row) => (
        <Text>
          {t("catalog.features.scopeSyncBatches.ui.heldSet.pair.value", {
            productLine: row.productLine,
            setName: row.setName,
          })}
        </Text>
      ),
    },
    {
      key: "scope",
      header: t("catalog.features.scopeSyncBatches.ui.page.scope.record"),
      cell: (row) => <Text>{row.scopeRecordId}</Text>,
    },
    {
      key: "domain",
      header: t("catalog.features.scopeSyncBatches.ui.page.product.domain"),
      cell: (row) => (
        <Text>
          {t("catalog.features.scopeSyncBatches.ui.heldSet.domain.value", {
            productDomain: row.productDomain,
            scopeKind: row.scopeKind,
          })}
        </Text>
      ),
    },
    {
      key: "rows",
      header: t("catalog.features.scopeSyncBatches.ui.heldSet.rows"),
      cell: (row) => <Text>{row.rowCount}</Text>,
    },
  ];
  const unresolvedColumns: DataColumn<HeldSetResolution["unresolved"][number]>[] = [
    {
      key: "pair",
      header: t("catalog.features.scopeSyncBatches.ui.heldSet.pair"),
      cell: (row) => (
        <Text>
          {t("catalog.features.scopeSyncBatches.ui.heldSet.pair.value", {
            productLine: row.productLine,
            setName: row.setName,
          })}
        </Text>
      ),
    },
    {
      key: "reason",
      header: t("catalog.features.scopeSyncBatches.ui.heldSet.reason"),
      cell: (row) => <StatusPill tone="warning">{row.reason}</StatusPill>,
    },
    {
      key: "rows",
      header: t("catalog.features.scopeSyncBatches.ui.heldSet.rows"),
      cell: (row) => <Text>{row.rowCount}</Text>,
    },
    {
      key: "inbox",
      header: "",
      cell: (row) => (
        <LinkText
          href={
            row.productDomain
              ? `/catalog/scope-coverage?productDomain=${encodeURIComponent(row.productDomain)}`
              : "/catalog/scope-coverage"
          }
        >
          {t("catalog.features.scopeSyncBatches.ui.heldSet.open.inbox")}
        </LinkText>
      ),
    },
  ];

  return (
    <PageSection title={t("catalog.features.scopeSyncBatches.ui.heldSet.title")}>
      <Stack gap={4}>
        <Text>{t("catalog.features.scopeSyncBatches.ui.heldSet.description")}</Text>
        <WorkbenchForm
          variant="surface"
          method="post"
          action="/catalog/scopes/sync-batches"
          encType="multipart/form-data"
          submitting={submitting}
          onSubmit={onSubmit}
        >
          <Stack gap={3}>
            <TextInput
              name="file"
              type="file"
              required
              label={t("catalog.features.scopeSyncBatches.ui.heldSet.file")}
              description={t("catalog.features.scopeSyncBatches.ui.heldSet.file.description")}
            />
            <Inline>
              <Button type="submit" name="intent" value="resolve-held-sets" loading={submitting}>
                {t("catalog.features.scopeSyncBatches.ui.heldSet.resolve")}
              </Button>
            </Inline>
          </Stack>
        </WorkbenchForm>
        {resolution ? (
          <Stack gap={3}>
            <Banner
              tone={resolution.unresolved.length === 0 ? "success" : "warning"}
              title={t("catalog.features.scopeSyncBatches.ui.heldSet.summary.title")}
              description={t("catalog.features.scopeSyncBatches.ui.heldSet.summary", {
                resolved: resolution.totals.resolvedPairs,
                unresolved: resolution.totals.unresolvedPairs,
                rows: resolution.totals.rows,
              })}
            />
            {resolution.resolved.length > 0 ? (
              <DataTable
                rows={[...resolution.resolved]}
                columns={resolvedColumns}
                caption={t("catalog.features.scopeSyncBatches.ui.heldSet.resolved.caption")}
                getRowId={(row) => `${row.productDomain}:${row.scopeRecordId}`}
                density="compact"
              />
            ) : (
              <Stack gap={2}>
                <Text>{t("catalog.features.scopeSyncBatches.ui.heldSet.none.resolved")}</Text>
                <LinkText href="/catalog/scope-coverage">
                  {t("catalog.features.scopeSyncBatches.ui.heldSet.open.inbox")}
                </LinkText>
              </Stack>
            )}
            {resolution.unresolved.length > 0 ? (
              <DataTable
                rows={[...resolution.unresolved]}
                columns={unresolvedColumns}
                caption={t("catalog.features.scopeSyncBatches.ui.heldSet.unresolved.caption")}
                getRowId={(row) => `${row.productLine}:${row.setName}`}
                density="compact"
              />
            ) : null}
            {resolution.resolved.length > 0 ? (
              <WorkbenchForm variant="button" method="post" action="/catalog/scopes/sync-batches">
                <HiddenInput name="selectionMode" value="ids" />
                <HiddenInput
                  name="scopeRecordIds"
                  value={resolution.resolved.map((row) => row.scopeRecordId).join(",")}
                />
                <HiddenInput name="maxScopesPerTurn" value="1" />
                <HiddenInput name="defaultProviderConcurrency" value="1" />
                <HiddenInput name="scrydexConcurrency" value="1" />
                <HiddenInput name="tcgdexRequestLimit" value="1000" />
                <HiddenInput name="scrydexRateRequestLimit" value="1000" />
                <HiddenInput name="scrydexRequestLimit" value="0" />
                <HiddenInput name="providerFailureThreshold" value="3" />
                <Button type="submit" name="intent" value="preview">
                  {t("catalog.features.scopeSyncBatches.ui.heldSet.preview")}
                </Button>
                <TextInput
                  name="countCap"
                  type="number"
                  min={0}
                  max={10000}
                  label={t("catalog.features.scopeSyncBatches.count.cap")}
                  defaultValue="0"
                />
                <Button type="submit" name="intent" value="count-quote">
                  {t("catalog.features.scopeSyncBatches.count.quote")}
                </Button>
              </WorkbenchForm>
            ) : null}
          </Stack>
        ) : null}
      </Stack>
    </PageSection>
  );
}

function PreviewSection({ preview }: { preview: ScopeSyncBatchPreview }) {
  const sampleColumns: DataColumn<ScopeSyncBatchPreview["samples"][number]>[] = [
    {
      key: "scope",
      header: t("catalog.features.scopeSyncBatches.ui.page.scope.record"),
      cell: (sample) => <Text>{sample.scopeRecordId}</Text>,
    },
    {
      key: "providers",
      header: t("catalog.features.scopeSyncBatches.ui.page.providers"),
      cell: (sample) => <Text>{sample.providerKeys.join(", ")}</Text>,
    },
    {
      key: "requests",
      header: t("catalog.features.scopeSyncBatches.ui.page.estimated.requests"),
      cell: (sample) => (
        <Text>{sample.estimatedRequestCount ?? t("catalog.features.scopeSyncBatches.ui.page.unavailable")}</Text>
      ),
    },
    {
      key: "versions",
      header: t("catalog.features.scopeSyncBatches.ui.page.evidence.versions"),
      cell: (sample) => (
        <Text>
          {sample.mappingVersions.map((mapping) => `${mapping.mappingId}@${mapping.version}`).join(", ") ||
            t("catalog.features.scopeSyncBatches.ui.page.no.mapping")}
          {" · "}
          {sample.profileVersions
            .map((profile) => `${profile.providerKey}/${profile.profileKey}@${profile.profileVersion}`)
            .join(", ") || t("catalog.features.scopeSyncBatches.ui.page.no.profile")}
        </Text>
      ),
    },
    {
      key: "blockers",
      header: t("catalog.features.scopeSyncBatches.ui.page.blockers"),
      cell: (sample) => <Text>{sample.blockerCount}</Text>,
    },
  ];
  return (
    <PageSection title={t("catalog.features.scopeSyncBatches.ui.page.preview")}>
      <Stack gap={3}>
        <Banner
          tone={preview.confirmAllowed ? "success" : "warning"}
          title={
            preview.confirmAllowed
              ? t("catalog.features.scopeSyncBatches.ui.page.batch.ready")
              : t("catalog.features.scopeSyncBatches.ui.page.batch.needs.attention")
          }
          description={t("catalog.features.scopeSyncBatches.ui.page.preview.summary", {
            readyScopes: preview.counts.readyScopes,
            blockedScopes: preview.counts.blockedScopes,
            providerUnits: preview.counts.providerUnits,
          })}
        />
        <KeyValueList
          items={[
            { key: t("catalog.features.scopeSyncBatches.ui.page.plan.fingerprint"), value: preview.planFingerprint },
            { key: t("catalog.features.scopeSyncBatches.ui.page.resolved.at"), value: preview.resolvedAt },
            { key: t("catalog.features.scopeSyncBatches.ui.page.scope.count"), value: String(preview.counts.scopes) },
          ]}
        />
        <KeyValueList
          items={Object.keys(preview.providerUnitTotals).map((providerKey) => ({
            key: t("catalog.features.scopeSyncBatches.ui.page.provider.units.and.requests", { providerKey }),
            value: `${preview.providerUnitTotals[providerKey] ?? 0} / ${preview.providerRequestEstimates[providerKey] ?? t("catalog.features.scopeSyncBatches.ui.page.unavailable")}`,
          }))}
        />
        <DataTable
          rows={[...preview.samples]}
          columns={sampleColumns}
          caption={t("catalog.features.scopeSyncBatches.ui.page.preview.sample.caption")}
          getRowId={(sample) => sample.scopeRecordId}
          density="compact"
        />
        {preview.blockers.map((blocker, index) => (
          <Banner
            key={`${blocker.code}-${blocker.scopeRecordId ?? "batch"}-${index}`}
            tone="warning"
            title={blocker.code}
            description={blocker.message}
          />
        ))}
        {preview.confirmAllowed ? (
          <WorkbenchForm variant="button" method="post" action="/catalog/scopes/sync-batches">
            <HiddenInput name="intent" value="confirm" />
            <HiddenInput name="planFingerprint" value={preview.planFingerprint} />
            <HiddenInput name="selectionMode" value={preview.selection.mode} />
            {preview.selection.mode === "ids" ? (
              <HiddenInput name="scopeRecordIds" value={preview.selection.scopeRecordIds.join(",")} />
            ) : (
              <>
                <HiddenInput name="productDomain" value={preview.selection.query.productDomain ?? ""} />
                <HiddenInput name="scopeKind" value={preview.selection.query.scopeKind ?? ""} />
                <HiddenInput name="languageCode" value={preview.selection.query.languageCode ?? ""} />
              </>
            )}
            <HiddenInput name="maxScopesPerTurn" value={String(preview.budget.maxScopesPerTurn)} />
            <HiddenInput name="defaultProviderConcurrency" value={String(preview.budget.defaultProviderConcurrency)} />
            <HiddenInput name="scrydexConcurrency" value={String(preview.budget.providerConcurrency.scrydex ?? 1)} />
            <HiddenInput name="tcgdexRequestLimit" value={String(preview.budget.providerRequestLimits.tcgdex ?? 0)} />
            <HiddenInput
              name="scrydexRateRequestLimit"
              value={String(preview.budget.providerRequestLimits.scrydex ?? 0)}
            />
            <HiddenInput
              name="scrydexRequestLimit"
              value={String(preview.budget.creditedProviderRequestLimits.scrydex ?? 0)}
            />
            <HiddenInput name="providerFailureThreshold" value={String(preview.budget.providerFailureThreshold)} />
            <Button type="submit">{t("catalog.features.scopeSyncBatches.ui.page.confirm.and.enqueue")}</Button>
          </WorkbenchForm>
        ) : null}
      </Stack>
    </PageSection>
  );
}

function BatchSection({ batch }: { batch: ScopeSyncBatchSnapshot }) {
  const columns: DataColumn<ScopeSyncBatchUnitSnapshot>[] = [
    {
      key: "scope",
      header: t("catalog.features.scopeSyncBatches.ui.page.scope.record"),
      cell: (unit) => <Text>{unit.scopeRecordId}</Text>,
    },
    {
      key: "providers",
      header: t("catalog.features.scopeSyncBatches.ui.page.providers"),
      cell: (unit) => <Text>{unit.providerKeys.join(", ")}</Text>,
    },
    {
      key: "state",
      header: t("catalog.features.scopeSyncBatches.ui.page.state"),
      cell: (unit) => (
        <StatusPill tone={unit.state === "completed" ? "success" : unit.state === "failed" ? "danger" : "neutral"}>
          {unit.state}
        </StatusPill>
      ),
    },
    {
      key: "attempts",
      header: t("catalog.features.scopeSyncBatches.ui.page.attempts"),
      cell: (unit) => <Text>{unit.attemptCount}</Text>,
    },
    {
      key: "recovery",
      header: t("catalog.features.scopeSyncBatches.ui.page.recovery"),
      cell: (unit) =>
        unit.state === "failed" || unit.state === "cancelled" ? (
          <WorkbenchForm variant="button" method="post" action="/catalog/scopes/sync-batches">
            <HiddenInput name="intent" value="retry-unit" />
            <HiddenInput name="batchId" value={batch.batchId} />
            <HiddenInput name="scopeRecordId" value={unit.scopeRecordId} />
            <Button type="submit" size="sm">
              {t("catalog.features.scopeSyncBatches.ui.page.retry.unit")}
            </Button>
          </WorkbenchForm>
        ) : (
          <Text tone="secondary">—</Text>
        ),
    },
  ];
  return (
    <PageSection title={t("catalog.features.scopeSyncBatches.ui.page.batch.progress")}>
      <Stack gap={3}>
        <Inline gap={2} align="center">
          <StatusPill
            tone={batch.status === "completed" ? "success" : batch.status === "failed" ? "danger" : "neutral"}
          >
            {batch.status}
          </StatusPill>
          <Text>
            {t("catalog.features.scopeSyncBatches.ui.page.batch.progress.summary", {
              completed: batch.counts.completed,
              failed: batch.counts.failed,
              running: batch.counts.running,
              queued: batch.counts.queued,
            })}
          </Text>
        </Inline>
        <Inline gap={2}>
          {batch.status === "queued" || batch.status === "running" ? (
            <BatchCommand
              batchId={batch.batchId}
              intent="cancel"
              label={t("catalog.features.scopeSyncBatches.ui.page.cancel.batch")}
            />
          ) : null}
          {batch.status === "cancelled" ? (
            <BatchCommand
              batchId={batch.batchId}
              intent="resume"
              label={t("catalog.features.scopeSyncBatches.ui.page.resume.batch")}
            />
          ) : null}
        </Inline>
        {batch.circuitOpenProviders.length > 0 ? (
          <Banner
            tone="warning"
            title={t("catalog.features.scopeSyncBatches.ui.page.provider.circuit.open")}
            description={t("catalog.features.scopeSyncBatches.ui.page.provider.circuit.open.description", {
              providers: batch.circuitOpenProviders.join(", "),
            })}
          />
        ) : null}
        {batch.fastNoOp ? (
          <Banner
            tone="info"
            title={t("catalog.features.scopeSyncBatches.ui.page.already.settled")}
            description={t("catalog.features.scopeSyncBatches.ui.page.already.settled.description")}
          />
        ) : null}
        <DataTable
          rows={[...batch.units]}
          columns={columns}
          caption={t("catalog.features.scopeSyncBatches.ui.page.units.caption")}
          getRowId={(unit) => unit.scopeRecordId}
          density="compact"
        />
      </Stack>
    </PageSection>
  );
}

function BatchCommand({ batchId, intent, label }: { batchId: string; intent: string; label: string }) {
  return (
    <WorkbenchForm variant="button" method="post" action="/catalog/scopes/sync-batches">
      <HiddenInput name="intent" value={intent} />
      <HiddenInput name="batchId" value={batchId} />
      <Button type="submit" tone={intent === "cancel" ? "danger" : "primary"}>
        {label}
      </Button>
    </WorkbenchForm>
  );
}
