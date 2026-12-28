import { t } from "../../ui/localization/translator";
import { Hono } from "hono";
import type { CatalogAuthoringEnv } from "../../../../support/authoring-support/api";
import { redactCatalogIntegrationProviderData } from "../governance/catalog-integration-data-governance";
import type { SourceObservationReadServices, SourceObservationReviewServices } from "../runtime";
import {
  CatalogIntegrationRolloutControlError,
  rolloutControlErrorResponse,
} from "../governance/catalog-integration-rollout-controls";
import { requireCatalogIntegrationControlPlanePermission } from "../admin/admin-control-plane-rbac";
import { knownPictureUrl } from "../providers/picture-hosts";
import { parsePromoteAsDraft } from "./route-helpers";
import { sourceObservationEvidenceFor } from "../admin/source-observation-evidence-read";
import type { CatalogPrimaryWorkbenchSourceObservationEvidenceRouteData } from "../admin/primary-workbench-admin-contracts";
import type { SourceObservationListItem } from "../../ui/contracts";

export type SourceObservationReadReviewRouteServices = SourceObservationReadServices & SourceObservationReviewServices;

export function sourceObservationListParamsFromRecord(record: Readonly<Record<string, unknown>>) {
  const text = (key: string) =>
    typeof record[key] === "string" && String(record[key]).trim() ? String(record[key]).trim() : undefined;
  const expansionId = text("expansionId");
  return {
    search: text("search"),
    status: text("status"),
    limit: record.limit === undefined ? undefined : Number(record.limit) || undefined,
    offset: record.offset === undefined ? undefined : Number(record.offset) || undefined,
    provider: text("provider") ?? text("source"),
    language: text("language"),
    ...(text("productLineId") ? { productLineId: text("productLineId") } : {}),
    ...(text("seriesId") ? { seriesId: text("seriesId") } : {}),
    ...(expansionId ? { expansionId } : {}),
    setId: expansionId ?? text("setId"),
  };
}

export function sourceObservationReadReviewRoutes(services: SourceObservationReadReviewRouteServices) {
  const app = new Hono<CatalogAuthoringEnv>();

  app.get("/", async (c) => {
    const permissionError = requireCatalogIntegrationControlPlanePermission(c, "source-observation-read");
    if (permissionError) {
      return permissionError;
    }

    const result = await services.listSourceObservations(sourceObservationListParamsFromRecord(c.req.query()));
    return c.json({ items: result.items, total: result.total, count: result.items.length });
  });

  app.get("/:id", async (c) => {
    const permissionError = requireCatalogIntegrationControlPlanePermission(c, "source-observation-read");
    if (permissionError) {
      return permissionError;
    }

    const observation = await services.getSourceObservationDetail(c.req.param("id"));
    if (!observation) {
      return c.json(
        {
          error: {
            code: "not_found",
            message: t("catalog.features.sourceObservations.api.route.source.observation.not.found"),
          },
        },
        404,
      );
    }

    return c.json({
      ...observation,
      source_payload: redactCatalogIntegrationProviderData(observation.source_payload),
      picture_url: knownPictureUrl(observation),
    });
  });

  // The evidence sheet a daily workbench review row opens. Its promotion readiness, command
  // disposition and Product contents states are worked out here, so every client shows the same.
  app.get("/:id/evidence", async (c) => {
    const permissionError = requireCatalogIntegrationControlPlanePermission(c, "source-observation-read");
    if (permissionError) {
      return permissionError;
    }

    const observationId = c.req.param("id");
    const observation = await services.getSourceObservationDetail(observationId);
    if (!observation) {
      return c.json(
        {
          error: {
            code: "not_found",
            message: t("catalog.features.sourceObservations.api.route.source.observation.not.found"),
          },
        },
        404,
      );
    }
    // Labels fall back to the content type and policy keys when they cannot be read.
    const labels = (await services.listProductContentsEvidenceLabels?.().catch(() => null)) ?? null;
    // The composer reads the record as this route's GET /:id answers it.
    const record = JSON.parse(
      JSON.stringify({
        ...observation,
        source_payload: redactCatalogIntegrationProviderData(observation.source_payload),
      }),
    ) as SourceObservationListItem;

    return c.json({
      observationId,
      detail: sourceObservationEvidenceFor({
        observation: record,
        canManage: c.get("actor")?.permissions.includes("catalog.manage") ?? false,
        labels,
      }),
    } satisfies CatalogPrimaryWorkbenchSourceObservationEvidenceRouteData);
  });

  app.post("/:id/promote", async (c) => {
    const permissionError = requireCatalogIntegrationControlPlanePermission(c, "source-observation-review");
    if (permissionError) {
      return permissionError;
    }

    // The single-row promotion carries the same explicit, fail-closed draft
    // choice as the bulk path: only a literal boolean true counts.
    const body = (await c.req.json().catch(() => ({}))) as { promoteAsDraft?: unknown };
    let result;
    try {
      result = await services.promoteObservation({
        observationId: c.req.param("id"),
        context: c.get("context"),
        promoteAsDraft: parsePromoteAsDraft(body.promoteAsDraft),
      });
    } catch (error) {
      if (error instanceof CatalogIntegrationRolloutControlError) {
        return c.json(rolloutControlErrorResponse(error), 403);
      }
      throw error;
    }

    return c.json(result);
  });

  app.post("/:id/reject", async (c) => {
    const permissionError = requireCatalogIntegrationControlPlanePermission(c, "source-observation-review");
    if (permissionError) {
      return permissionError;
    }

    const body = await c.req.json().catch(() => ({}));
    const reason = String(body.reason ?? "").trim();
    if (!reason) {
      return c.json(
        {
          error: {
            code: "reason_required",
            message: t("catalog.features.sourceObservations.api.route.rejection.requires.reason"),
          },
        },
        400,
      );
    }

    const result = await services.rejectObservation({
      observationId: c.req.param("id"),
      reason,
      context: c.get("context"),
    });

    return c.json(result);
  });

  return app;
}
