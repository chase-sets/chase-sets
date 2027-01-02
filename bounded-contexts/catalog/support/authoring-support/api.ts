import { Hono } from "hono";
import type { ResolvedActor } from "@chase-sets/auth-context";
import { t } from "./localization/translator";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createDurableJobEventStream } from "@chase-sets/platform-runtime/durable-job-events";
import type { CatalogServices } from "./services";
import { catalogAliasRoutes } from "../../features/alias-equivalence/api/route";
import { catalogAttentionQueueRoutes } from "../../features/attention-queue/api/route";
import { blueprintRoutes } from "../../features/blueprints/api/route";
import { catalogItemRoutes } from "../../features/catalog-items/api/route";
import { categoryRoutes } from "../../features/categories/api/route";
import { componentRoutes } from "../../features/components/api/route";
import { dimensionRoutes } from "../../features/dimensions/api/route";
import { displayTemplateRoutes } from "../../features/display-templates/api/route";
import { fieldRoutes } from "../../features/fields/api/route";
import { productContentRoutes } from "../../features/product-contents/api/route";
import { productMeasureProfileRoutes } from "../../features/product-measures/api/route";
import { providerScopeMappingRoutes } from "../../features/provider-scope-mapping/api/route";
import { providerScopeDiscoveryRoutes } from "../../features/provider-scope-discovery/api/route";
import { referenceArtworkRoutes } from "../../features/reference-artwork/api/route";
import { referenceDataRoutes } from "../../features/reference-data/api/route";
import { catalogScopeRegistryRoutes, scopeRecordDetailFromRow } from "../../features/scope-registry/api/route";
import { sourceObservationRoutes } from "../../features/source-observations/api/route";
import { scopeSyncBatchRoutes } from "../../features/scope-sync-batches/api/route";
import { operatorSessionAdminRoutes } from "../../features/operator-session/api/route";

export type CatalogAuthoringEnv = {
  Variables: {
    actor:
      | (Pick<ResolvedActor, "permissions"> & Partial<Pick<ResolvedActor, "roleKey" | "userId" | "membershipId">>)
      | null;
    context: EventStoreContext;
  };
};

export function buildCatalogAuthoringApi(services: CatalogServices) {
  const app = new Hono<CatalogAuthoringEnv>();
  app.route("/operator-session", operatorSessionAdminRoutes(services.operatorSession));

  app.get("/bulk-authoring-jobs/active", async (c) => {
    const items = await services.authoringBulkJobs.listActive(c.get("context"));
    return c.json({ items, total: items.length, count: items.length });
  });

  app.get("/bulk-authoring-jobs/:jobId", async (c) => {
    const job = await services.authoringBulkJobs.get(c.req.param("jobId"), c.get("context"));
    if (!job) {
      return c.json(
        {
          error: {
            code: "not_found",
            message: t("catalog.support.authoringSupport.api.bulk.authoring.job.not.found"),
          },
        },
        404,
      );
    }

    return c.json(job);
  });

  app.get("/bulk-authoring-jobs/:jobId/events", async (c) => {
    const jobId = c.req.param("jobId");
    const job = await services.authoringBulkJobs.get(jobId, c.get("context"));
    if (!job) {
      return c.json(
        {
          error: {
            code: "not_found",
            message: t("catalog.support.authoringSupport.api.bulk.authoring.job.not.found"),
          },
        },
        404,
      );
    }

    return createDurableJobEventStream({
      request: c.req.raw,
      signal: c.req.raw.signal,
      streamLimitKey: catalogAuthoringStreamLimitKey(c.get("context")),
      loadEvents: async (afterSequence) =>
        (await services.authoringBulkJobs.listEvents(jobId, afterSequence, c.get("context"))).map((event) => ({
          sequence: event.sequence,
          eventName: event.eventName,
          data: event.job,
        })),
      loadCurrentSnapshot: () => services.authoringBulkJobs.get(jobId, c.get("context")),
      waitForEvents: (_afterSequence, signal) => services.authoringBulkJobs.waitForEvents(jobId, signal),
      isTerminal: (event) => event.data.status === "completed" || event.data.status === "failed",
      isTerminalSnapshot: (snapshot) => snapshot.status === "completed" || snapshot.status === "failed",
    });
  });

  app.route("/dimensions", dimensionRoutes(services.dimensions, services.authoringBulkJobs));
  app.route("/display-templates", displayTemplateRoutes(services.displayTemplates));
  app.route("/fields", fieldRoutes(services.fields, services.authoringBulkJobs));
  app.route("/", referenceDataRoutes(withOperatorReferenceRecords(services.referenceData), services.authoringBulkJobs));
  app.route("/", referenceArtworkRoutes(services.referenceArtwork));
  app.route("/components", componentRoutes(services.components, services.authoringBulkJobs));
  app.route("/blueprints", blueprintRoutes(services.blueprints, services.authoringBulkJobs));
  app.route("/categories", categoryRoutes(services.categories, services.authoringBulkJobs));
  app.route("/items", catalogItemRoutes(services.items, services.authoringBulkJobs));
  app.route("/product-contents", productContentRoutes(services.productContents));
  app.route("/product-measure-profiles", productMeasureProfileRoutes(services.productMeasureProfiles));
  app.route(
    "/source-observations",
    sourceObservationRoutes(
      services.sourceObservations,
      services.providerIntegrationProfiles,
      () => services.scopeSyncBatches.countSpend({}),
      // Partial service compositions remain fail-soft at request time.
      async () => {
        if (typeof services.providerScopeDiscovery.listRefreshSchedules !== "function") {
          throw new Error("Provider refresh schedules unavailable.");
        }
        return services.providerScopeDiscovery.listRefreshSchedules();
      },
      // Scope Detail's daily journey is composed for the Scope Record its path names.
      async (scopeRecordId) => {
        const row = await services.scopeRegistry.getScopeRecord(scopeRecordId);
        return row ? scopeRecordDetailFromRow(row, new Date().toISOString()) : null;
      },
      (input) => services.catalogAliases.getCatalogAliasReviewReadModel(input),
    ),
  );
  app.route("/alias-review", catalogAliasRoutes(services.catalogAliases));
  app.route("/attention-queue", catalogAttentionQueueRoutes(services.attentionQueue));
  app.route("/provider-scope-mappings", providerScopeMappingRoutes(services.providerScopeMappings));
  app.route(
    "/scope-records",
    catalogScopeRegistryRoutes(services.scopeRegistry, (input) =>
      services.catalogAliases.getCatalogAliasReviewReadModel(input),
    ),
  );
  app.route("/provider-scope-discovery", providerScopeDiscoveryRoutes(services.providerScopeDiscovery));
  app.route("/scope-sync-batches", scopeSyncBatchRoutes(services.scopeSyncBatches));

  return app;
}

/** What an operator writes goes through the handler that also refuses a held set key. */
function withOperatorReferenceRecords(
  referenceData: CatalogServices["referenceData"],
): CatalogServices["referenceData"] {
  return { ...referenceData, referenceRecordCommandHandler: referenceData.operatorReferenceRecordCommandHandler };
}

function catalogAuthoringStreamLimitKey(context: CatalogAuthoringEnv["Variables"]["context"]) {
  return `account:${context.audit.forAccountId}:user:${context.audit.performedByUserId}`;
}
