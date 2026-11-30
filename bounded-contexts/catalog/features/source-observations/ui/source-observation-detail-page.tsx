import { t } from "../localization/translator";
import { useState } from "react";
import { Button, Image, Inline, KeyValueList, Stack, TextInput } from "@chase-sets/design-system";
import { EntityDetailPage } from "../../../support/shell-support/ui/entity-detail-page";
import { useToasts } from "../../../support/shell-support/ui/toasts";
import { promoteSourceObservation, rejectSourceObservation, useSourceObservation } from "./use-source-observations";
import type { SourceObservationDetail } from "./contracts";

export function SourceObservationDetailPage({
  id,
  initialData,
}: {
  id: string;
  initialData?: Parameters<typeof useSourceObservation>[1];
}) {
  const { data, loading, error, refresh } = useSourceObservation(id, initialData);
  const { addToast } = useToasts();
  const [rejectReason, setRejectReason] = useState("");
  const imageUrl = data ? firstImageUrl(data) : undefined;

  // A refused review leaves the observation as it was and says why.
  async function review(write: () => Promise<unknown>, successTitle: string) {
    try {
      await write();
    } catch (reviewError) {
      addToast(
        t("catalog.features.sourceObservations.ui.detail.reviewRefused"),
        "danger",
        reviewError instanceof Error ? reviewError.message : undefined,
      );
      return;
    }
    addToast(successTitle, "success");
    refresh();
  }

  function handlePromote() {
    return review(() => promoteSourceObservation(id), t("catalog.features.sourceObservations.ui.detail.promoted"));
  }

  function handleReject() {
    return review(
      () =>
        rejectSourceObservation(id, rejectReason || t("catalog.features.sourceObservations.ui.detail.rejected.reason")),
      t("catalog.features.sourceObservations.ui.detail.rejected"),
    );
  }

  return (
    <EntityDetailPage
      title={data?.normalized.name ?? t("catalog.features.sourceObservations.ui.detail.source.observation")}
      breadcrumbs={[
        {
          label: t("catalog.features.sourceObservations.ui.detail.source.observations"),
          href: "/catalog/integrations?section=workbench",
        },
        { label: data?.normalized.name ?? id },
      ]}
      actions={
        data && (data.status === "observed" || data.status === "changed") ? (
          <Inline gap={2}>
            <Button size="sm" onClick={handlePromote}>
              {t("catalog.features.sourceObservations.ui.detail.promote")}
            </Button>
            {data.status === "observed" ? (
              <Button tone="danger" size="sm" onClick={handleReject}>
                {t("catalog.features.sourceObservations.ui.detail.reject")}
              </Button>
            ) : null}
          </Inline>
        ) : undefined
      }
      loading={loading}
      notFound={!loading && !data}
      error={error}
    >
      {data && (
        <Stack gap={4}>
          {imageUrl && (
            <Image
              alt={t("catalog.features.sourceObservations.ui.detail.card.image")}
              src={imageUrl}
              width={180}
              fit="contain"
              rounded
            />
          )}
          <KeyValueList
            items={[
              { key: t("catalog.features.sourceObservations.ui.detail.status"), value: data.status },
              { key: t("catalog.features.sourceObservations.ui.detail.provider"), value: data.provider_key },
              { key: t("catalog.features.sourceObservations.ui.detail.external.key"), value: data.external_key },
              { key: t("catalog.features.sourceObservations.ui.detail.language"), value: data.language_code },
              {
                key: t("catalog.features.sourceObservations.ui.detail.source.profile"),
                value: `${data.source_profile_key}@${data.source_profile_version}`,
              },
              {
                key: t("catalog.features.sourceObservations.ui.detail.source.mapping.fingerprint"),
                value: data.source_mapping_fingerprint,
              },
              ...pokemonCardDetailItems(data),
              { key: t("catalog.features.sourceObservations.ui.detail.hash"), value: data.source_record_hash },
              { key: t("catalog.features.sourceObservations.ui.detail.source.url"), value: data.source_url },
              {
                key: t("catalog.features.sourceObservations.ui.detail.promoted.catalog.item"),
                value: data.promoted_catalog_item_id ?? "—",
              },
              {
                key: t("catalog.features.sourceObservations.ui.detail.promotion.profile"),
                value:
                  data.promotion_profile_key && data.promotion_profile_version
                    ? `${data.promotion_profile_key}@${data.promotion_profile_version}`
                    : "—",
              },
              {
                key: t("catalog.features.sourceObservations.ui.detail.promotion.plan.fingerprint"),
                value: data.promotion_plan_fingerprint ?? "—",
              },
              ...providerProductDetailItems(data),
            ]}
          />
          {data.status === "observed" && (
            <TextInput
              label={t("catalog.features.sourceObservations.ui.detail.reject.reason")}
              value={rejectReason}
              onChange={(event) => setRejectReason(event.target.value)}
            />
          )}
        </Stack>
      )}
    </EntityDetailPage>
  );
}

// Reference-data observations such as a YGOJSON set are stored without imageUrls.
function firstImageUrl(data: SourceObservationDetail): string | undefined {
  const imageUrls: unknown = data.normalized.imageUrls;
  const first: unknown = Array.isArray(imageUrls) ? imageUrls[0] : undefined;
  return typeof first === "string" ? first : undefined;
}

function pokemonCardDetailItems(data: SourceObservationDetail) {
  if (data.normalized.kind !== "pokemon-card") {
    return [];
  }

  return [
    {
      key: t("catalog.features.sourceObservations.ui.detail.expansion"),
      value: data.normalized.expansionName ?? data.normalized.setName,
    },
    {
      key: t("catalog.features.sourceObservations.ui.detail.card.number"),
      value: data.normalized.cardNumber,
    },
    {
      key: t("catalog.features.sourceObservations.ui.detail.card.variant"),
      value: data.normalized.cardVariantLabel,
    },
    { key: t("catalog.features.sourceObservations.ui.detail.rarity"), value: data.normalized.rarity ?? "—" },
    {
      key: t("catalog.features.sourceObservations.ui.detail.image.note"),
      value: data.normalized.imageDisclaimer ?? "—",
    },
    {
      key: t("catalog.features.sourceObservations.ui.detail.card.illustrator"),
      value: data.normalized.illustrator ?? "—",
    },
    {
      key: t("catalog.features.sourceObservations.ui.detail.release.date"),
      value: data.normalized.releaseDate ?? "—",
    },
  ];
}

function providerProductDetailItems(data: SourceObservationDetail) {
  if (data.normalized.kind !== "provider-product") {
    return [];
  }

  return [
    {
      key: t("catalog.features.sourceObservations.ui.detail.product.id"),
      value: data.normalized.providerProductId,
    },
    {
      key: t("catalog.features.sourceObservations.ui.detail.product.line"),
      value: data.normalized.productLineName ?? "—",
    },
    {
      key: t("catalog.features.sourceObservations.ui.detail.product.category"),
      value: data.normalized.productCategoryName ?? "—",
    },
    {
      key: t("catalog.features.sourceObservations.ui.detail.sku.count"),
      value: String(data.normalized.skuReferences.length),
    },
    {
      key: t("catalog.features.sourceObservations.ui.detail.sku.evidence"),
      value: data.normalized.skuReferences.map((reference) => reference.externalKey).join(", ") || "—",
    },
  ];
}
