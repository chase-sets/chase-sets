import {
  Badge,
  Inline,
  OperationalStatusBanner,
  ProgressiveDisclosure,
  Select,
  StatusPill,
  Text,
  Button,
  HiddenInput,
  WorkbenchForm,
  Stack,
  type BadgeTone,
  type DataColumn,
} from "@chase-sets/design-system";
import { t as tAttentionQueue } from "../../../../attention-queue/ui/localization/translator";
import { t } from "../../localization/translator";
import { useSearchParams } from "react-router";
import { catalogScopeProductDomains } from "../../../../scope-registry/domain/contract";
import { EntityListPage } from "../../../../../support/shell-support/ui/entity-list-page";
import {
  useCatalogListQueryControls,
  type CatalogListQuery,
} from "../../../../../support/shell-support/list-query-state";
import type {
  CatalogScopeLandingReadModel,
  CatalogScopeLandingRow,
  CatalogScopePromotionReadiness,
  CatalogScopeSyncFreshness,
} from "./scope-landing-read-model";
import type { CatalogDeferredAttentionQueueResult } from "../../../../attention-queue/api/contracts";
import { CatalogAttentionQueuePanel } from "../../../../attention-queue/ui/attention-queue-panel";
import type { CatalogAliasReviewReadModel } from "../../../../alias-equivalence/api/alias-review-admin-contracts";
import { CatalogIntegrationAliasReviewWorkspace } from "../alias-review/alias-review-workspace";
import type { CatalogPrimaryWorkbenchCommandFeedback } from "../../primary-workbench-command-feedback";
import { CatalogCommandFeedbackBanner } from "../../workbench-shell";
import type { CatalogPrimaryWorkbenchReadModel } from "../../../api/primary-workbench-admin-contracts";
import { CatalogControlPlaneEvidenceDrawer } from "../evidence/catalog-control-plane-evidence-drawer";

const ALL_VALUE = "__all__";

const LIFECYCLE_STATUS_VALUES = ["draft", "active", "deprecated", "archived"] as const;

const promotionReadinessTone: Record<CatalogScopePromotionReadiness, BadgeTone> = {
  unpublished: "warning",
  live: "success",
  deprecated: "neutral",
  archived: "neutral",
};

const syncFreshnessTone: Record<CatalogScopeSyncFreshness, BadgeTone> = {
  fresh: "success",
  stale: "warning",
};

function promotionReadinessLabel(readiness: CatalogScopePromotionReadiness): string {
  switch (readiness) {
    case "unpublished":
      return t("catalog.features.sourceObservations.ui.scopeLanding.promotion.unpublished");
    case "live":
      return t("catalog.features.sourceObservations.ui.scopeLanding.promotion.live");
    case "deprecated":
      return t("catalog.features.sourceObservations.ui.scopeLanding.promotion.deprecated");
    case "archived":
      return t("catalog.features.sourceObservations.ui.scopeLanding.promotion.archived");
  }
}

function syncFreshnessLabel(freshness: CatalogScopeSyncFreshness): string {
  switch (freshness) {
    case "fresh":
      return t("catalog.features.sourceObservations.ui.scopeLanding.sync.fresh");
    case "stale":
      return t("catalog.features.sourceObservations.ui.scopeLanding.sync.stale");
  }
}

export type CatalogScopeLandingPageProps = Readonly<{
  readModel: CatalogScopeLandingReadModel;
  query: CatalogListQuery;
  productDomain: string;
  loading: boolean;
  error: string | null;
  actionHref?: string;
  canManage?: boolean;
  attentionQueue?: CatalogDeferredAttentionQueueResult;
  generalAliasReview?: CatalogAliasReviewReadModel | null;
  generalAliasReviewFailed?: boolean;
  commandFeedback?: CatalogPrimaryWorkbenchCommandFeedback | null;
  attentionItemKey?: string;
  auditEvidence?: CatalogPrimaryWorkbenchReadModel["auditEvidence"] | null;
  evidenceFailed?: boolean;
}>;

export function CatalogScopeLandingPage({
  readModel,
  query,
  productDomain,
  loading,
  error,
  actionHref = "/catalog/scopes",
  canManage = false,
  attentionQueue,
  generalAliasReview = null,
  generalAliasReviewFailed = false,
  commandFeedback = null,
  attentionItemKey,
  auditEvidence = null,
  evidenceFailed = false,
}: CatalogScopeLandingPageProps) {
  const controls = useCatalogListQueryControls(query);
  const [searchParams, setSearchParams] = useSearchParams();

  function setProductDomain(value: string) {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (value) {
          next.set("productDomain", value);
        } else {
          next.delete("productDomain");
        }
        next.delete("page");
        return next;
      },
      { preventScrollReset: true },
    );
  }

  const activeFilterCount = [controls.search, controls.status, controls.language, productDomain].filter(Boolean).length;

  const columns: DataColumn<CatalogScopeLandingRow>[] = [
    {
      key: "scope",
      header: t("catalog.features.sourceObservations.ui.scopeLanding.column.scope"),
      cell: (row) => (
        <Inline gap={2} align="center">
          <Text weight="semibold">{row.name}</Text>
          {row.officialSetCode ? <StatusPill tone="neutral">{row.officialSetCode}</StatusPill> : null}
        </Inline>
      ),
    },
    {
      key: "domain",
      header: t("catalog.features.sourceObservations.ui.scopeLanding.column.domain"),
      cell: (row) => (
        <Text>
          {row.productDomain} · {row.scopeKind}
        </Text>
      ),
    },
    {
      key: "coverage",
      header: t("catalog.features.sourceObservations.ui.scopeLanding.column.coverage"),
      cell: (row) =>
        row.languageEditionCount > 0 ? (
          <Text>
            {t("catalog.features.sourceObservations.ui.scopeLanding.coverage.editions", {
              count: row.languageEditionCount,
              editions: row.languageEditions.join(", "),
            })}
          </Text>
        ) : (
          <Text tone="secondary">{t("catalog.features.sourceObservations.ui.scopeLanding.coverage.none")}</Text>
        ),
    },
    {
      key: "promotion",
      header: t("catalog.features.sourceObservations.ui.scopeLanding.column.promotion"),
      cell: (row) => (
        <Badge tone={promotionReadinessTone[row.promotionReadiness]}>
          {promotionReadinessLabel(row.promotionReadiness)}
        </Badge>
      ),
    },
    {
      key: "sync",
      header: t("catalog.features.sourceObservations.ui.scopeLanding.column.sync"),
      cell: (row) => <Badge tone={syncFreshnessTone[row.syncFreshness]}>{syncFreshnessLabel(row.syncFreshness)}</Badge>,
    },
  ];

  const supplementary =
    attentionQueue ||
    generalAliasReview ||
    generalAliasReviewFailed ||
    commandFeedback ||
    auditEvidence ||
    evidenceFailed ? (
      <Stack element="section" data-catalog-scope-home-review="true">
        {auditEvidence ? (
          <CatalogControlPlaneEvidenceDrawer key={auditEvidence.selection.reference} auditEvidence={auditEvidence} />
        ) : null}
        {evidenceFailed ? (
          <OperationalStatusBanner
            tone="warning"
            title={t("catalog.features.sourceObservations.ui.auditEvidence.banner.unavailable.title")}
          />
        ) : null}
        {commandFeedback ? <CatalogCommandFeedbackBanner feedback={commandFeedback} /> : null}
        {attentionItemKey && commandFeedback?.status === "success" ? (
          <WorkbenchForm variant="button" method="post" action={actionHref}>
            <HiddenInput name="_intent" value="restore-attention-item" />
            <HiddenInput name="itemKey" value={attentionItemKey} />
            <Button type="submit" size="sm" tone="secondary" disabled={!canManage}>
              {tAttentionQueue("catalog.features.attentionQueue.action.restore")}
            </Button>
          </WorkbenchForm>
        ) : null}
        {attentionQueue ? (
          <AttentionQueueHomeSlot result={attentionQueue} actionHref={actionHref} canManage={canManage} />
        ) : null}
        {generalAliasReview ? (
          <ProgressiveDisclosure
            title={t("catalog.features.sourceObservations.ui.aliasReview.allScopes.title")}
            description={t("catalog.features.sourceObservations.ui.aliasReview.allScopes.description")}
            summary={t("catalog.features.sourceObservations.ui.aliasReview.allScopes.summary", {
              count: generalAliasReview.counts.needsReview,
            })}
            defaultOpen={false}
            tone={generalAliasReview.counts.needsReview > 0 ? "warning" : "neutral"}
          >
            <CatalogIntegrationAliasReviewWorkspace
              readModel={generalAliasReview}
              actionHref={actionHref}
              canManageAliases={canManage}
              evidenceLocation={`${actionHref}?${searchParams.toString()}`}
            />
          </ProgressiveDisclosure>
        ) : generalAliasReviewFailed ? (
          <OperationalStatusBanner
            tone="warning"
            role="status"
            title={t("catalog.features.sourceObservations.ui.aliasReview.title")}
            description={t("catalog.features.sourceObservations.ui.primaryWorkbench.copy.label.unavailable")}
          />
        ) : null}
      </Stack>
    ) : null;

  return (
    <EntityListPage<CatalogScopeLandingRow>
      supplementary={supplementary}
      title={t("catalog.features.sourceObservations.ui.scopeLanding.title")}
      entityName={t("catalog.features.sourceObservations.ui.scopeLanding.entityName")}
      items={readModel.rows as CatalogScopeLandingRow[]}
      total={readModel.counts.total}
      loading={loading}
      error={error}
      columns={columns}
      getRowId={(row) => row.scopeRecordId}
      getHref={(row) => row.detailHref}
      search={controls.search}
      onSearchChange={controls.setSearch}
      statusFilter={controls.status}
      onStatusFilterChange={controls.setStatus}
      statusOptions={LIFECYCLE_STATUS_VALUES.map((value) => ({ label: value, value }))}
      activeFilterCount={activeFilterCount}
      page={controls.page}
      pageSize={controls.pageSize}
      onPageChange={controls.setPage}
      extraFilters={
        <>
          <Select
            key="productDomain"
            label={t("catalog.features.sourceObservations.ui.scopeLanding.filter.productDomain")}
            value={productDomain || ALL_VALUE}
            onValueChange={(value) => setProductDomain(value === ALL_VALUE ? "" : value)}
            items={[
              { label: t("catalog.features.sourceObservations.ui.scopeLanding.filter.allDomains"), value: ALL_VALUE },
              ...catalogScopeProductDomains.map((value) => ({ label: value, value })),
            ]}
          />
          <Select
            key="language"
            label={t("catalog.features.sourceObservations.ui.scopeLanding.filter.language")}
            value={controls.language || ALL_VALUE}
            onValueChange={(value) => controls.setLanguage(value === ALL_VALUE ? "" : value)}
            items={[
              {
                label: t("catalog.features.sourceObservations.ui.scopeLanding.filter.allLanguages"),
                value: ALL_VALUE,
              },
              ...readModel.facets.languageEditions.map((value) => ({ label: value, value })),
            ]}
          />
        </>
      }
    />
  );
}

function AttentionQueueHomeSlot({
  result,
  actionHref,
  canManage,
}: Readonly<{
  result: CatalogDeferredAttentionQueueResult;
  actionHref: string;
  canManage: boolean;
}>) {
  return result.status === "ready" ? (
    <CatalogAttentionQueuePanel
      readModel={result.readModel}
      actionHref={actionHref}
      canManage={canManage}
      navigation={result.navigation}
    />
  ) : (
    <OperationalStatusBanner
      tone="warning"
      role="status"
      title={tAttentionQueue("catalog.features.attentionQueue.unavailable.title")}
      description={tAttentionQueue("catalog.features.attentionQueue.unavailable.description")}
    />
  );
}
